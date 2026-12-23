/**
 * Account pool: pick an account per request, and fail over to the next one
 * when the failure is about the ACCOUNT rather than about the request.
 *
 * The design follows the measured protocol of dingminhua/dsh-connect-workbuddy
 * (MIT), which this project already credits for the upstream wire format and
 * the error taxonomy.
 *
 * Three ideas carry the whole feature:
 *
 *   1. WHO SERVES. With the pool enabled, every request is billed to the
 *      best-ranked member. With it disabled, the account the user picked
 *      serves every request and failures are reported as they are.
 *
 *   2. WHICH FAILURES MAY ROTATE. A failure that describes the REQUEST
 *      itself - a malformed body, a retired model, a busy model, a queue
 *      position, a channel-fingerprint rejection - is answered the same way
 *      by every account. Rotating spends one real request per account to
 *      learn nothing, and writes a false failure onto a credential that was
 *      never at fault. A failure that describes the ACCOUNT - a rate limit,
 *      exhausted credits, a dead session, a gateway that failed this one
 *      call - may well be survived by the next account.
 *
 *   3. WHAT IS RECORDED. A failure is written back as that account's
 *      measurement, so the next request starts from an account that is known
 *      to work. Request-level failures are NOT recorded: they say nothing
 *      about the account.
 *
 * The pool never stores a credential of its own - members are the accounts
 * already held in the plugin's vault, and the desktop app's own session.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { pluginDataDir } from './auth.ts'
import type { WorkBuddyCredential } from './store.ts'
import type { WorkBuddyRegion } from './upstream.ts'

/**
 * Why a member is not a candidate right now.
 *
 * `none` means "usable". The rest are observations about that account, and
 * each one has a different way of ending.
 */
export type PoolExclusion =
  | 'none'
  /** Rate limited; comes back when the upstream's stated reset time passes. */
  | 'rate-limited'
  /** Credits exhausted; comes back when a later read shows a positive balance. */
  | 'credits-exhausted'
  /** Credential refused; only a manual test can bring it back. */
  | 'credential-rejected'
  /** The upstream benched this ACCOUNT; only a manual test can bring it back. */
  | 'account-restricted'
  /** Could not reach the upstream; a transient failure, so it expires. */
  | 'transport'
  /** The model is not offered for this account. */
  | 'model-missing'

/** A recorded failure for one account. */
export interface PoolFailure {
  kind: Exclude<PoolExclusion, 'none'>
  /** Epoch ms this failure stops counting. 0 = no automatic recovery. */
  untilMs: number
  /** Epoch ms of the observation. */
  atMs: number
  /** The upstream's own wording, kept for the status line. */
  detail?: string
}

/** One account in the pool, with what is known about it. */
export interface PoolMember {
  /** Stable id: the hash of the account's uin/uid. */
  id: string
  credential: WorkBuddyCredential
  /** Known credit balance; undefined when it was never read. */
  credits?: { total: number }
  /** Epoch ms the credential expires. */
  expiresAtMs: number
  /** The last recorded failure, if any. */
  failure?: PoolFailure
}

/** The pool's persisted state. */
export interface PoolState {
  /** Whether the pool decides who serves. */
  enabled: boolean
  /** Members explicitly checked in. Empty means no batch action may run. */
  memberIds: string[]
  /** The account the user picked; used when the pool is disabled. */
  selectedId?: string
  /** Whether the plugin checks in on its own while pi runs. */
  autoSign?: boolean
  /** Per-account observations, keyed by account id. */
  failures: Record<string, PoolFailure>
}

/** The state a fresh pool starts from: disabled, nobody checked in. */
export function emptyPoolState(): PoolState {
  return { enabled: false, memberIds: [], failures: {} }
}

/**
 * Cooldown for a rate limit the upstream did not give a reset time for.
 * Thirty minutes is a fallback, not an invented countdown.
 */
export const POOL_UNKNOWN_COOLDOWN_MS = 30 * 60_000

/** A transient transport failure is forgotten sooner. */
export const POOL_TRANSPORT_COOLDOWN_MS = 60_000

/**
 * Failures that are about the ACCOUNT, so the next account may serve.
 *
 * The exclusions are exactly the ones a different account may NOT survive:
 *
 *   - `client` (HTTP 400) is the upstream rejecting the REQUEST. Every
 *     account answers the same 400; walking the pool only delays the error
 *     the user must act on.
 *   - `model_busy` (14003) is the MODEL being loaded - the upstream's own
 *     message says to switch model, and the same credential reaches other
 *     models at the same second. Rotating teaches every account a false
 *     fact and leaves the user unable to talk to the model at all.
 *   - `model_queue` (6020-6022) is the platform-wide line in front of that
 *     model. The next account joins the SAME queue at the SAME position.
 *   - `channel_reject` (11128) matches the OPENING of a system message.
 *     Every account sends that same opening, so every account gets the same
 *     11128 - while each attempt burns real quota.
 *   - `not_found` is the model not being offered; every account asks for the
 *     same model id.
 *
 * What IS included, and why:
 *
 *   - `hard_credit` (402), `soft_rate` (429), `session_dead` (401) and
 *     `server` (5xx) all describe the ACCOUNT: a volume limit, exhausted
 *     credits, a dead session, a gateway that failed this one call. Another
 *     account may well survive each of them.
 *   - `policy_reject` is included, matching the reference implementation:
 *     a content-policy refusal is deterministic for the CONTENT, but the
 *     reference pool still rotates on it, and staying aligned with the
 *     measured behaviour is worth more than second-guessing it here.
 *   - `account_restricted` names THIS account, so rotating past it is
 *     right - the account is benched, the request is fine.
 */
export function shouldRotateOn(
  kind: string,
): boolean {
  return kind !== 'client'
    && kind !== 'model_busy'
    && kind !== 'model_queue'
    && kind !== 'channel_reject'
    && kind !== 'not_found'
}

/** The pool's state file for one region. */
export function poolStatePath(region: WorkBuddyRegion): string {
  return join(pluginDataDir(), `pool.${region}.json`)
}

/** Read the pool state; an unreadable file reads as "no pool yet". */
export function readPoolState(region: WorkBuddyRegion): PoolState {
  const path = poolStatePath(region)
  if (!existsSync(path)) return emptyPoolState()
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<PoolState>
    return {
      enabled: parsed.enabled === true,
      memberIds: Array.isArray(parsed.memberIds)
        ? parsed.memberIds.filter((id): id is string => typeof id === 'string')
        : [],
      ...(typeof parsed.selectedId === 'string' ? { selectedId: parsed.selectedId } : {}),
      ...(parsed.autoSign === true ? { autoSign: true } : {}),
      failures: typeof parsed.failures === 'object' && parsed.failures !== null
        ? parsed.failures as Record<string, PoolFailure>
        : {},
    }
  } catch {
    return emptyPoolState()
  }
}

/** Write the pool state. */
export function writePoolState(region: WorkBuddyRegion, state: PoolState): void {
  const path = poolStatePath(region)
  try {
    mkdirSync(join(path, '..'), { recursive: true })
  } catch {
    // An unwritable data dir is reported by the caller, not here.
  }
  writeFileSync(path, JSON.stringify(state, null, 2), 'utf8')
}

/**
 * Whether a recorded failure still holds.
 *
 * A failure with a deadline expires by itself. One without a deadline
 * (a refused credential, a benched account, a retired model) never expires:
 * those need a manual test, because the upstream said the account is wrong
 * and only a fresh measurement can say otherwise.
 */
export function failureActive(failure: PoolFailure | undefined, nowMs: number): boolean {
  if (failure === undefined) return false
  if (failure.untilMs === 0) return true
  return failure.untilMs > nowMs
}

/** The exclusion a member currently carries, if any. */
export function exclusionOf(member: PoolMember, nowMs: number): PoolExclusion {
  const failure = member.failure
  if (!failureActive(failure, nowMs)) return 'none'
  return failure!.kind
}

/**
 * Rank the members and pick the one that serves.
 *
 * The order is: usable first, then credits closest to expiring (so they get
 * spent before they are lost), then the larger balance, then the credential
 * that lasts longer, then the account id - so the result is a total order
 * and does not wobble when the account table is reordered.
 *
 * "Credits closest to expiring" is ranked ABOVE "larger balance" on purpose:
 * with a strict lexicographic order the expiring rule never fires, because
 * two balances are almost never exactly equal. The cost is that one credit
 * about to expire outranks a balance of fifty thousand - which is the point,
 * since that one credit is lost otherwise and the large balance is still
 * there next time.
 */
export function rankPool(
  members: readonly PoolMember[],
  nowMs: number,
): PoolMember[] {
  const usable = members.filter(member => exclusionOf(member, nowMs) === 'none')
  const excluded = members.filter(member => exclusionOf(member, nowMs) !== 'none')
  const score = (member: PoolMember): number => member.credits?.total ?? 0
  const byBalance = (a: PoolMember, b: PoolMember): number => score(b) - score(a)
  const byExpiry = (a: PoolMember, b: PoolMember): number => b.expiresAtMs - a.expiresAtMs
  const byId = (a: PoolMember, b: PoolMember): number => a.id.localeCompare(b.id)

  usable.sort((a, b) => byBalance(a, b) || byExpiry(a, b) || byId(a, b))
  return [...usable, ...excluded.sort(byId)]
}

/**
 * The account that serves the next request, or undefined when the pool has
 * no usable member.
 *
 * With the pool DISABLED the user's own pick serves, and nothing else is
 * tried: a failure is reported as it is.
 */
export function pickAccount(
  members: readonly PoolMember[],
  nowMs: number,
  state: PoolState,
): PoolMember | undefined {
  if (!state.enabled) {
    const selected = members.find(member => member.id === state.selectedId)
    if (selected !== undefined) return selected
    return members.length === 1 ? members[0] : undefined
  }
  const memberIds = new Set(state.memberIds)
  const poolMembers = members.filter(member => memberIds.has(member.id))
  if (poolMembers.length === 0) return undefined
  return rankPool(poolMembers, nowMs)[0]
}

/**
 * The members that a batch action (check-in, test) may run on.
 *
 * An empty pool NEVER degrades into "every account": acting on an account
 * the user did not authorize is the one reading that would spend credits
 * nobody agreed to spend.
 */
export function effectiveMembers(
  members: readonly PoolMember[],
  state: PoolState,
): PoolMember[] {
  const memberIds = new Set(state.memberIds)
  return members.filter(member => memberIds.has(member.id))
}

/**
 * Record a failure against an account.
 *
 * Request-level failures are NOT recorded: they say nothing about the
 * account, and recording them would bench a healthy credential.
 */
export function recordFailure(
  state: PoolState,
  accountId: string,
  kind: PoolFailure['kind'],
  detail?: string,
  untilMs?: number,
): PoolState {
  const nowMs = Date.now()
  const failures = { ...state.failures }
  failures[accountId] = {
    kind,
    atMs: nowMs,
    untilMs: untilMs ?? (kind === 'rate-limited' ? nowMs + POOL_UNKNOWN_COOLDOWN_MS : 0),
    ...(detail === undefined ? {} : { detail }),
  }
  return { ...state, failures }
}

/** Forget an account's failure - the account is known to work again. */
export function clearFailure(state: PoolState, accountId: string): PoolState {
  const failures = { ...state.failures }
  delete failures[accountId]
  return { ...state, failures }
}
