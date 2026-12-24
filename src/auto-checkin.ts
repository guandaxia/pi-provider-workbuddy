/**
 * The daily check-in, run by the plugin instead of by a command.
 *
 * ## Why this is an opt-in switch
 *
 * Claiming a daily reward is a real WRITE on the user's account, and a
 * feature that does it unasked is the plugin making a decision that belongs
 * to its owner. So the switch is off by default, and nothing here runs
 * until the user turns it on.
 *
 * What the switch does NOT change: the check-in is idempotent upstream and
 * costs no credits, so enabling it is cheap; and a missed day resets the
 * streak, which is the reason to want it at all.
 *
 * ## The four properties that make it safe
 *
 * 1. **Idempotent by construction.** It calls the same `runDailyCheckin`
 *    the manual command calls, which reads the status first and reports
 *    `done` WITHOUT sending a claim. A restart, a retry, or a duplicate
 *    timer tick cannot claim twice - there is no second code path that
 *    could.
 * 2. **Scoped to the pool the user checked in.** Membership is the existing
 *    "yes, spend this account's credits" consent. An account not in the pool
 *    is not checked in, exactly as it is not tested or rotated.
 * 3. **Bounded retries, then a slow poll.** A transient failure retries on
 *    a widening backoff and then settles into a slow poll until the day
 *    rolls over. It never hammers the upstream, and it never gives up for
 *    good on the day.
 * 4. **Observable.** The state says what happened, so a background action is
 *    never invisible.
 *
 * ## Why the scheduling is pure
 *
 * Every decision - "is it time?", "which accounts?", "what do I report?" -
 * lives in exported functions over plain data. This module holds no timer
 * and reads no clock; the extension entry point owns the timer and the
 * disk. That split lets the rules be tested without a network or a fake
 * clock.
 *
 * ## What "automatic" means here
 *
 * pi is an interactive agent: the process only lives while a session is
 * open. The runner therefore checks in while pi RUNS - on startup, and on
 * a timer - and the next startup catches up on a day that was missed.
 * There is no resident daemon and nothing keeps running after pi exits.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { pluginDataDir } from './auth.ts'

/**
 * Regions that have a daily check-in at all.
 *
 * The CN gateway runs the campaign; the international one ships with it off,
 * so there is nothing to schedule there.
 */
export function autoCheckinRegions(): readonly 'cn'[] {
  return ['cn']
}

/**
 * Retry backoff after a failed attempt, in milliseconds.
 *
 * Five widening steps and then a slow poll. The shape matters more than the
 * numbers: the first retry is soon (a transient socket fault clears in
 * seconds), and the tail is slow (an upstream outage should not be probed
 * every minute for the rest of the day). After the last entry,
 * {@link AUTO_CHECKIN_TAIL_MS} repeats until the day rolls over.
 */
export const AUTO_CHECKIN_BACKOFF_MS: readonly number[] = [
  30_000,
  60_000,
  2 * 60_000,
  5 * 60_000,
  15 * 60_000,
]

/** The steady-state retry interval once {@link AUTO_CHECKIN_BACKOFF_MS} is spent. */
export const AUTO_CHECKIN_TAIL_MS = 30 * 60_000

/**
 * How long after a completed day the runner waits before trying again.
 *
 * Not a retry: this is the "everything is done, come back tomorrow" interval.
 * It exists so the timer keeps a slow heartbeat rather than stopping dead -
 * a stopped timer cannot notice the day rolling over, and re-arming from a
 * one-shot is how a background feature silently dies after its first day.
 */
export const AUTO_CHECKIN_IDLE_MS = 30 * 60_000

/**
 * The campaign's day, as `YYYY-MM-DD`.
 *
 * The campaign counts in UTC+8 (see `beijingDay` in checkin.ts), not in the
 * host's local zone: the reward resets at Beijing midnight, and a runner
 * keyed to the host's zone would think 00:05 local is a new day and try to
 * claim twice - or think the day was done while the reward was still
 * claimable.
 */
export function localDayKey(nowMs: number): string {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** What one region's runner remembers between ticks. */
export interface AutoCheckinState {
  /** The campaign day this state describes; a different day resets everything. */
  day: string
  /**
   * Accounts confirmed done TODAY: `claimed` or `already`.
   *
   * A `failed` row is deliberately NOT recorded, so the next tick retries it
   * while leaving the successful accounts alone.
   */
  doneAccountIds: readonly string[]
  /**
   * How many accounts were IN SCOPE on the last tick.
   *
   * Recorded HERE rather than recomputed, because membership can change
   * mid-day: the number this day's progress was measured against is the
   * only honest denominator for "N of M".
   */
  scopeSize: number
  /**
   * Consecutive failed attempts today, which selects the backoff step.
   *
   * Reset to 0 whenever an attempt adds at least one account to
   * {@link doneAccountIds}: progress means the upstream is reachable, so the
   * next failure deserves a fresh (short) backoff rather than the tail.
   */
  failures: number
  /** When the last attempt finished, in epoch ms. */
  lastAttemptAtMs?: number
  /** Why the last attempt failed, for the status line. Absent after a clean run. */
  lastError?: string
}

/** A state for a day with nothing done yet. */
export function emptyAutoCheckinState(day: string): AutoCheckinState {
  return { day, doneAccountIds: [], scopeSize: 0, failures: 0 }
}

/**
 * Fold one attempt's rows into the day's state.
 *
 * `doneAccountIds` accumulates ACROSS attempts within a day, because a batch
 * can fail halfway: the accounts that answered stay done, and the next tick
 * only has to retry the rest. Recomputing the set from this attempt alone
 * would make the runner re-check accounts that already succeeded.
 *
 * `failures` counts CONSECUTIVE failures, and an attempt that made progress
 * resets it.
 */
export function foldAttempt(
  previous: AutoCheckinState,
  rows: readonly AutoCheckinAttemptRow[],
  nowMs: number,
  scopeSize: number = previous.scopeSize,
): AutoCheckinState {
  const done = new Set(previous.doneAccountIds)
  let progressed = false
  const failures: string[] = []
  for (const row of rows) {
    if (row.status === 'claimed' || row.status === 'already') {
      if (!done.has(row.accountId)) {
        done.add(row.accountId)
        progressed = true
      }
      continue
    }
    if (row.status === 'failed') failures.push(row.message ?? row.accountId)
  }
  const nextFailures = progressed ? 0 : previous.failures + (failures.length > 0 ? 1 : 0)
  return {
    day: previous.day,
    doneAccountIds: [...done],
    scopeSize,
    failures: nextFailures,
    lastAttemptAtMs: nowMs,
    ...failures.length === 0 ? {} : { lastError: failures[0] },
  }
}

/** One account's outcome in one attempt. */
export interface AutoCheckinAttemptRow {
  accountId: string
  status: 'claimed' | 'already' | 'skipped' | 'failed'
  message?: string
}

/**
 * How long to wait before the next attempt.
 *
 * Returns `undefined` when there is nothing left to do today - the caller
 * then arms {@link AUTO_CHECKIN_IDLE_MS} instead of a retry, which is how
 * the timer stays alive to notice the day rolling over without re-running
 * the batch.
 */
export function nextDelayMs(state: AutoCheckinState, pending: number): number | undefined {
  if (pending === 0) return undefined
  const step = AUTO_CHECKIN_BACKOFF_MS[Math.min(state.failures, AUTO_CHECKIN_BACKOFF_MS.length - 1)]
  return state.failures >= AUTO_CHECKIN_BACKOFF_MS.length ? AUTO_CHECKIN_TAIL_MS : step
}

/**
 * Whether an attempt is due now.
 *
 * `pending === 0` is "nothing to do", which is NOT "due": arming a retry for
 * an empty set would spin the timer every backoff step to discover the same
 * thing.
 */
export function isDue(state: AutoCheckinState, pending: number, nowMs: number): boolean {
  if (pending === 0) return false
  if (state.lastAttemptAtMs === undefined) return true
  const delay = nextDelayMs(state, pending)
  if (delay === undefined) return false
  return nowMs - state.lastAttemptAtMs >= delay
}

/** The accounts an attempt should address, in the pool's own order. */
export function pendingTargets<T extends { accountId: string }>(
  targets: readonly T[],
  state: AutoCheckinState,
): T[] {
  const done = new Set(state.doneAccountIds)
  return targets.filter(target => !done.has(target.accountId))
}

/** The runner's summary of today. */
export interface AutoCheckinSummary {
  /** Accounts confirmed done today. */
  done: number
  /** Accounts in scope today. */
  total: number
  /** Attempts still owed today; 0 means the day is finished. */
  pending: number
  /** Why the last attempt failed, when it did. */
  lastError?: string
}

/**
 * Build the summary.
 *
 * Takes the STATE alone: the denominator was recorded when the day's first
 * attempt ran, so membership edits mid-day cannot silently rewrite the
 * progress being reported.
 */
export function summarizeAutoCheckin(state: AutoCheckinState): AutoCheckinSummary {
  const inScope = Math.max(0, state.scopeSize)
  const done = Math.min(state.doneAccountIds.length, inScope)
  return {
    done,
    total: inScope,
    pending: Math.max(0, inScope - done),
    ...state.lastError === undefined ? {} : { lastError: state.lastError },
  }
}

/**
 * Today's summary - `undefined` when `state` is not today's.
 *
 * The day check is not a nicety: the state is only rewritten when a tick
 * runs, and after a finished day the next tick is an idle heartbeat up to
 * {@link AUTO_CHECKIN_IDLE_MS} away - so for the first half hour of a new
 * day the state still describes YESTERDAY. Summarizing it as today would
 * claim "all checked in" while every account underneath reads 未签到.
 */
export function todaySummary(state: AutoCheckinState, nowMs: number): AutoCheckinSummary | undefined {
  if (state.day !== localDayKey(nowMs)) return undefined
  return summarizeAutoCheckin(state)
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/** The runner's state file. */
export function autoCheckinStatePath(): string {
  return join(pluginDataDir(), 'auto-checkin.json')
}

/**
 * The lock that serializes the check-in across processes.
 *
 * pi's extensions are GLOBAL: every pi instance on the machine loads this
 * plugin, so every instance runs its own check-in timer over the SAME
 * accounts. Without a lock they would all claim at once - and although
 * the upstream's check-in is idempotent, the duplicate requests are
 * noise, and the second instance's write to the shared state file would
 * overwrite the first instance's record of what happened.
 *
 * The lock is a separate file, not the state file: the state file is
 * rewritten atomically on every attempt, and a lock that lives in it
 * could not outlive the rewrite.
 */
export function autoCheckinLockPath(): string {
  return join(pluginDataDir(), 'auto-checkin.lock')
}

/**
 * Read the persisted state.
 *
 * A file that does not parse yields `undefined` rather than throwing: the
 * state is a convenience, and an unreadable one must never break a
 * command.
 */
export function readAutoCheckinState(): AutoCheckinState | undefined {
  const path = autoCheckinStatePath()
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AutoCheckinState>
    if (typeof parsed.day !== 'string') return undefined
    return {
      day: parsed.day,
      doneAccountIds: Array.isArray(parsed.doneAccountIds)
        ? parsed.doneAccountIds.filter((id): id is string => typeof id === 'string')
        : [],
      scopeSize: typeof parsed.scopeSize === 'number' ? parsed.scopeSize : 0,
      failures: typeof parsed.failures === 'number' ? parsed.failures : 0,
      ...(typeof parsed.lastAttemptAtMs === 'number' ? { lastAttemptAtMs: parsed.lastAttemptAtMs } : {}),
      ...(typeof parsed.lastError === 'string' ? { lastError: parsed.lastError } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Persist the state (atomic write-then-rename).
 *
 * The write goes through the atomic rename, so a reader either sees the
 * whole previous state or the whole new one - never a half-written file.
 */
export function writeAutoCheckinState(state: AutoCheckinState): void {
  const path = autoCheckinStatePath()
  try {
    mkdirSync(join(path, '..'), { recursive: true })
  } catch {
    return
  }
  const tmp = `${path}.tmp.${process.pid}`
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    renameSync(tmp, path)
  } catch {
    // A read-only data dir only costs the next day's bookkeeping.
    try {
      unlinkSync(tmp)
    } catch {
      // Best effort.
    }
  }
}
