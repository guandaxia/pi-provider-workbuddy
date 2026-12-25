/**
 * Credential store: resolves the credential a request should use for one
 * region, refreshing expired tokens through the upstream refresh endpoint.
 *
 * Source precedence (fresher wins):
 *   1. the plugin's own refreshed copy — a token the plugin refreshed is
 *      strictly newer than what the app last wrote, and re-reading the live
 *      file would resurrect the stale copy every restart;
 *   2. the desktop app's live auth file — the app's current sign-in;
 *   3. OAuth vault accounts — explicit sign-ins, selectable via /login.
 *
 * Security red line: the chat path NEVER carries the refresh token. The
 * refresh endpoint's `X-Refresh-Token` header is the only place it travels.
 */

import {
  desktopSourceDisabled,
  ownAuthPath,
  parseWorkBuddyAuth,
  piAuthPath,
  readDesktopCredential,
  readOwnCredential,
  readSharedCredential,
  readVaultAccounts,
  saveOwnCredential,
  saveVaultAccount,
  serializeForFile,
  sharedAuthActive,
  sharedAuthPath,
  workbuddyAccountId,
  type ReadCredentialResult,
  type WorkBuddyCredential,
} from './auth.ts'
import { issuedAtMs } from './auth.ts'
import { CHAT_PATH, chatBase, JSON_TIMEOUT_MS, REFRESH_PATH, regionOf } from './upstream.ts'
import type { WorkBuddyRegion } from './upstream.ts'
import { readAtRestKey } from './at-rest.ts'
import { readTextIfPresent, withFileLock, writeFileAtomic } from './credential-file.ts'
import { join } from 'node:path'
import {
  isAuthoritativeVaultOwner,
  isRenewableCredentialOwner,
  ownerOfSource,
  type WorkBuddyCredentialOwner,
} from './credential-owner.ts'
import { readPoolState, type PoolMember, type PoolState } from './pool.ts'

export interface WorkBuddyAuthStatus {
  region: WorkBuddyRegion
  /** True when a usable credential is available. */
  signedIn: boolean
  label?: string
  /** Epoch ms the access token expires; 0 = unknown. */
  expiresAtMs?: number
  source?: WorkBuddyCredential['source']
  /** Which session owns the credential, and whether it may be renewed. */
  owner?: WorkBuddyCredentialOwner
  /** The shared credential file, when one is configured. */
  shared?: string
  /**
   * Whether the shared file is actually in play - it exists and holds the
   * session. A configured path whose file has not arrived yet is reported
   * without this flag, so the user can tell "not shared yet" from
   * "shared and working".
   */
  sharedActive?: boolean
  /** Skipped candidate paths with reasons (diagnostics, no secrets). */
  candidates: ReadCredentialResult['candidates']
}

/** Envelope of the refresh endpoint answer. */
interface WorkBuddyRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresInSec?: number
  domain?: string
}

/** The provider id pi stores this region's credential under. */
const PROVIDER_IDS: Readonly<Record<WorkBuddyRegion, string>> = {
  cn: 'workbuddy',
  global: 'workbuddy-global',
}

export class WorkBuddyCredentialStore {
  /** Cache of the last resolved credential, keyed by region. */
  private readonly resolved = new Map<WorkBuddyRegion, WorkBuddyCredential>()

  constructor(
    private readonly region: WorkBuddyRegion,
    private readonly log?: (message: string) => void,
  ) {}

  getRegion(): WorkBuddyRegion {
    return this.region
  }

  /**
   * Resolve the credential for the next request, refreshing when the token
   * is expired (or has no stated expiry and was never refreshed). Throws a
   * plain Error with the actionable advice when nothing usable exists.
   *
   * Only a credential the plugin itself issued may be refreshed. A desktop
   * file's refresh token belongs to the desktop app's session, and the
   * upstream's refresh token is single-use — rotating it here would log the
   * desktop app out. See `credential-owner.ts`.
   */
  async resolve(): Promise<WorkBuddyCredential> {
    const cached = this.resolved.get(this.region)
    if (cached !== undefined && !this.needsRefresh(cached)) return cached

    const own = readOwnCredential(this.region)
    const shared = this.readSharedSource()
    const desktop = await this.readDesktop()
    const vault = readVaultAccounts(this.region)

    // The shared file follows pi's OWN credential store.
    //
    // pi persists the provider's credential in `~/.pi/agent/auth.json`, and
    // `pi login` writes ONLY that file - the plugin's sign-in path is not
    // involved. So after a `pi login` the shared file still holds the
    // PREVIOUS pair, and since the shared file outranks everything, the
    // plugin would keep serving a session the upstream has already revoked.
    //
    // Measured: `pi login` at 11:22 wrote a fresh pair to auth.json while
    // the shared file still held the 09:55 one; the plugin served the dead
    // pair and every request was refused.
    //
    // So the newer pair wins - and it is written back to the shared file,
    // which is what the other machine reads.
    const reconciled = this.reconcileWithPiStore(shared)
    const effectiveShared = reconciled ?? shared

    // Best source: the shared file > the plugin copy > the desktop live file
    // > the most recent vault entry.
    //
    // `own` and `shared` can be the SAME FILE (in shared mode the plugin's
    // own copy IS the shared file), so when the reconciliation replaced the
    // shared file's content, `own` must be replaced too - otherwise the
    // stale copy, read a moment earlier, would outrank the fresh one on
    // the source ranking.
    const effectiveOwn = reconciled !== undefined ? { ...reconciled, source: 'plugin' as const } : own
    const best = this.pickBest(effectiveOwn, desktop, vault, effectiveShared)
    if (best === undefined) {
      throw new Error(
        `workbuddy ${this.region}: no usable credential. Sign in to the WorkBuddy desktop app `
        + `(or run /login workbuddy${this.region === 'global' ? '-global' : ''}), then retry.`,
      )
    }

    let credential = best
    // The refresh token travels to the refresh endpoint and NOWHERE else.
    // Only the plugin's own session may be rotated there.
    if (this.mayRefresh(credential) && this.needsRefresh(credential) && credential.refreshToken !== '') {
      credential = await this.refreshShared(credential)
    }

    // A read-only credential is NOT cached: its file may be rewritten by the
    // desktop app at any moment (a fresh sign-in lands as a new file), and a
    // cached copy would keep serving the token that was just replaced. The
    // read is cheap — the at-rest key stays in memory.
    if (this.isCacheable(credential)) {
      this.resolved.set(this.region, credential)
    } else {
      this.resolved.delete(this.region)
    }
    return credential
  }

  /**
   * Rotate a renewable credential's token pair, and write the new pair where
   * the other machine will find it.
   *
   * TWO MACHINES, ONE SESSION
   *
   * The upstream's refresh token is single-use and the account keeps one
   * session, so a refresh is a one-shot resource: whoever rotates first
   * invalidates everyone else's copy. When the credential file is SHARED
   * (`WORKBUDDY_SHARED_AUTH_FILE`), the rotation therefore happens under
   * the file's lock and the result is written back to that file, so the
   * other machine reads the new pair on its next request.
   *
   * WITHOUT a shared file the lock still matters, because pi's extensions
   * are GLOBAL: every pi instance on the machine loads this plugin and
   * touches the same account, whatever directory it was started in. Two
   * instances refreshing at once would kill each other's session.
   *
   * The loser of the race is not a failure: the winner has already written
   * the new pair to the file, so re-reading it IS the fix. That re-read
   * happens UNDER the lock, because the lock may have been held by an
   * instance that rotated while this one waited.
   */
  private async refreshShared(credential: WorkBuddyCredential): Promise<WorkBuddyCredential> {
    const sharedPath = sharedAuthActive(this.region) ? sharedAuthPath(this.region) : undefined

    // The file the rotation is guarded by, and the file the new pair is
    // written to. In shared mode they are the same file; otherwise the
    // lock is a fixed name in the plugin's own directory, so every
    // instance on the machine contends for it.
    const ownPath = ownAuthPath(this.region)
    const lockTarget = sharedPath ?? ownPath

    /**
     * Is the file already holding a NEWER pair than the one in hand?
     *
     * This is the guard that keeps two pi instances from killing each
     * other. The upstream's refresh token is single-use and its reuse
     * detection revokes the whole family when a rotated token is
     * presented again - so an instance that refreshes a pair another
     * instance has already rotated gets BOTH sessions revoked.
     *
     * Measured: a session signed in at 14:15 died 96 seconds later while a
     * second pi instance was running.
     */
    const newerExists = (): WorkBuddyCredential | undefined => {
      const current = sharedPath !== undefined ? this.readShared(sharedPath) : this.readOwn(ownPath)
      if (current === undefined) return undefined
      if (current.accessToken === credential.accessToken) return undefined
      const currentIssued = issuedAtMs(current.accessToken)
      const mineIssued = issuedAtMs(credential.accessToken)
      if (currentIssued !== 0 && (mineIssued === 0 || currentIssued > mineIssued)) return current
      return undefined
    }

    // Before taking the lock: a newer pair may already be there.
    const alreadyNewer = newerExists()
    if (alreadyNewer !== undefined) {
      this.log?.(`workbuddy ${this.region}: adopted the newer credential from the file`)
      this.resolved.set(this.region, alreadyNewer)
      return alreadyNewer
    }

    const rotate = async (): Promise<WorkBuddyCredential> => {
      try {
        const refreshed = await this.refresh(credential)
        if (sharedPath !== undefined) {
          writeFileAtomic(sharedPath, serializeForFile(refreshed))
        } else {
          saveOwnCredential(this.region, refreshed)
        }
        return refreshed
      } catch (error) {
        this.log?.(`workbuddy ${this.region}: token refresh failed: ${String(error)}`)
        // The file may already hold the pair another instance just
        // rotated. Re-reading it is the recovery; only if that fails too is
        // this machine's credential really dead.
        const latest = sharedPath !== undefined ? this.readShared(sharedPath) : this.readOwn(ownPath)
        if (latest !== undefined && latest.accessToken !== credential.accessToken) {
          this.log?.(`workbuddy ${this.region}: adopted the token pair another instance rotated`)
          return latest
        }
        // An expired token with a failed refresh is still worth trying once —
        // some gateways answer 200 past the stated expiry.
        if (credential.expiresAtMs !== 0 && credential.expiresAtMs <= Date.now()) {
          throw error
        }
        return credential
      }
    }

    try {
      return await withFileLock(lockTarget, async () => {
        // The lock may have been held by ANOTHER instance that rotated the
        // pair while this one waited. Re-read under the lock: rotating a
        // pair that is already stale would get the family revoked.
        const current = newerExists()
        if (current !== undefined) {
          this.log?.(`workbuddy ${this.region}: adopted the newer credential another instance rotated`)
          this.resolved.set(this.region, current)
          return current
        }
        return await rotate()
      })
    } catch (error) {
      // The lock could not be taken (another instance holds it for longer
      // than the timeout). Re-read the file: the holder may have finished.
      const latest = sharedPath !== undefined ? this.readShared(sharedPath) : this.readOwn(ownPath)
      if (latest !== undefined && !this.needsRefresh(latest)) return latest
      throw error
    }
  }

  /** Read the shared credential file, if it holds a usable credential. */
  private readShared(path: string): WorkBuddyCredential | undefined {
    const text = readTextIfPresent(path)
    if (text === undefined) return undefined
    try {
      return parseWorkBuddyAuth(text, 'plugin', path)
    } catch {
      return undefined
    }
  }

  /** Read a specific credential file, if it holds a usable credential. */
  private readOwn(path: string): WorkBuddyCredential | undefined {
    const text = readTextIfPresent(path)
    if (text === undefined) return undefined
    try {
      return parseWorkBuddyAuth(text, 'plugin', path)
    } catch {
      return undefined
    }
  }

  /** The shared credential file's content, when one is configured. */
  private readSharedSource(): WorkBuddyCredential | undefined {
    if (!sharedAuthActive(this.region)) return undefined
    const path = sharedAuthPath(this.region)
    if (path === undefined) return undefined
    return readSharedCredential(path)
  }

  /**
   * pi's own credential store, when it holds one for this provider.
   *
   * pi persists the provider's credential in `~/.pi/agent/auth.json` under
   * the provider's id. `pi login` writes that file and nothing else - the
   * plugin's own sign-in path is not involved - so this is where a
   * credential signed in outside the plugin ends up.
   */
  private readPiStore(): WorkBuddyCredential | undefined {
    const path = piAuthPath()
    const text = readTextIfPresent(path)
    if (text === undefined) return undefined
    try {
      const document = JSON.parse(text) as Record<string, unknown>
      const entry = document[PROVIDER_IDS[this.region]]
      if (typeof entry !== 'object' || entry === null) return undefined
      const record = entry as Record<string, unknown>
      const access = typeof record['access'] === 'string' ? record['access'] : ''
      if (access === '') return undefined
      return parseWorkBuddyAuth(JSON.stringify({
        auth: {
          accessToken: access,
          refreshToken: typeof record['refresh'] === 'string' ? record['refresh'] : '',
          expiresAt: typeof record['expires'] === 'number' ? record['expires'] : 0,
          domain: typeof record['domain'] === 'string' ? record['domain'] : '',
        },
        account: { uid: typeof record['uid'] === 'string' ? record['uid'] : '' },
      }), 'oauth', path)
    } catch {
      return undefined
    }
  }

  /**
   * Adopt pi's credential when it is NEWER than the shared file's, and
   * write it back to the shared file.
   *
   * "Newer" is decided by the JWT's issuance time, not by the file's
   * mtime: a file can be rewritten with the same pair, and the pair's own
   * issuance is the only fact that orders two sessions.
   */
  private reconcileWithPiStore(shared: WorkBuddyCredential | undefined): WorkBuddyCredential | undefined {
    const fromPi = this.readPiStore()
    if (fromPi === undefined) return undefined

    if (shared === undefined) {
      // No shared file yet: nothing to reconcile against, but the shared
      // path may still be configured, so seed it.
      const path = sharedAuthPath(this.region)
      if (path !== undefined && sharedAuthActive(this.region)) {
        writeFileAtomic(path, serializeForFile(fromPi))
        this.log?.(`workbuddy ${this.region}: seeded the shared credential file from pi's store`)
      }
      return fromPi
    }

    if (fromPi.accessToken === shared.accessToken) return undefined
    if (issuedAtMs(fromPi.accessToken) <= issuedAtMs(shared.accessToken)) return undefined

    // pi holds a newer pair. It becomes the shared file's content, so the
    // other machine picks it up too.
    const path = sharedAuthPath(this.region)
    if (path !== undefined && sharedAuthActive(this.region)) {
      writeFileAtomic(path, serializeForFile(fromPi))
      this.log?.(`workbuddy ${this.region}: adopted the newer credential from pi's store`)
    }
    return fromPi
  }

  /** Current status, without network I/O (reads the at-rest key lazily). */
  async status(): Promise<WorkBuddyAuthStatus> {
    const desktop = await this.readDesktop()
    const own = readOwnCredential(this.region)
    const shared = this.readSharedSource()
    const vault = readVaultAccounts(this.region)
    const best = this.pickBest(own, desktop, vault, shared)
    // The CONFIGURED path is reported whether or not the file has arrived:
    // "you pointed at a shared file that is not here yet" is exactly what
    // the user needs to know, and reporting nothing would look like the
    // setting had been forgotten.
    const sharedPath = sharedAuthPath(this.region)
    return {
      region: this.region,
      signedIn: best !== undefined,
      ...best === undefined ? {} : {
        label: best.nickname ?? best.displayName ?? best.uid,
        expiresAtMs: best.expiresAtMs,
        source: best.source,
        owner: this.ownerOf(best),
      },
      ...sharedPath === undefined ? {} : {
        shared: sharedPath,
        sharedActive: sharedAuthActive(this.region),
      },
      candidates: desktop.candidates,
    }
  }

  /** Invalidate the cached resolution (after a credential rejection). */
  invalidate(): void {
    this.resolved.delete(this.region)
  }

  /**
   * Recover from a session the upstream declared dead.
   *
   * The upstream keeps one session per account, and signing in elsewhere
   * revokes the one here. The stored expiry does NOT show this: the
   * upstream leaves `expiresAt` untouched when it revokes, so a revoked
   * session can read as "valid for another 28 days".
   *
   * With a SHARED file there is a real chance the other machine has
   * already rotated the pair, and the file holds the live one - so the
   * file is re-read and its pair adopted. Without one, there is nothing
   * to re-read and the caller must sign in again.
   *
   * Returns the recovered credential, or undefined when there is nothing
   * better to offer.
   */
  async recoverFromDeadSession(deadAccessToken?: string): Promise<WorkBuddyCredential | undefined> {
    const previousToken = deadAccessToken ?? this.resolved.get(this.region)?.accessToken
    this.invalidate()
    if (!sharedAuthActive(this.region)) return undefined
    const sharedPath = sharedAuthPath(this.region)
    if (sharedPath === undefined) return undefined
    const latest = readSharedCredential(sharedPath)
    if (latest === undefined || latest.accessToken === '') return undefined
    // Only a DIFFERENT pair is a recovery; caching the same dead token again
    // would just serve the revoked session on the next call.
    if (previousToken !== undefined && latest.accessToken === previousToken) return undefined
    this.resolved.set(this.region, latest)
    return latest
  }

  /**
   * Every account this region knows about, as pool members.
   *
   * The members are the accounts already held locally - the plugin's own
   * refreshed copy, the desktop app's live session, and the OAuth vault.
   * The pool stores no credential of its own.
   */
  async poolMembers(): Promise<PoolMember[]> {
    const own = readOwnCredential(this.region)
    const shared = this.readSharedSource()
    const desktop = await this.readDesktop()
    const vault = readVaultAccounts(this.region)

    // In shared mode the SHARED FILE is the account's one session. A vault
    // entry that holds an OLDER generation of the same account's token
    // pair is a second copy of a single-use secret - and the upstream's
    // reuse detection revokes the whole family when any member of it
    // presents a rotated refresh token.
    //
    // Measured: a sign-in at 14:15 put the new pair in the shared file
    // while the vault kept the 11:22 one. Two generations of one account
    // on one machine, and the fresh session died 96 seconds later.
    //
    // So in shared mode the vault contributes only entries that are NOT
    // older than the shared file's.
    const sharedIssuedAt = shared === undefined ? undefined : issuedAtMs(shared.accessToken)

    const byId = new Map<string, PoolMember>()
    const add = (credential: WorkBuddyCredential): void => {
      const id = workbuddyAccountId(credential)
      if (byId.has(id)) return
      if (sharedIssuedAt !== undefined && shared !== undefined) {
        const issued = issuedAtMs(credential.accessToken)
        // A vault copy issued BEFORE the shared file's is a stale
        // generation of the same account: it is not a second account, it
        // is a second copy of a dead one.
        if (issued !== 0 && issued < sharedIssuedAt) return
      }
      byId.set(id, {
        id,
        credential,
        expiresAtMs: credential.expiresAtMs,
      })
    }
    if (shared !== undefined) add(shared)
    if (own !== undefined) add(own)
    if (desktop?.credential !== undefined) add(desktop.credential)
    for (const credential of vault.values()) add(credential)

    const state = readPoolState(this.region)
    for (const member of byId.values()) {
      const failure = state.failures[member.id]
      if (failure !== undefined) member.failure = failure
    }
    return [...byId.values()]
  }

  /** The pool's persisted state for this region. */
  poolState(): PoolState {
    return readPoolState(this.region)
  }

  /** Run the OAuth flow's collected account through the vault + selection. */
  acceptOAuthCredential(credential: WorkBuddyCredential): string {
    const owned: WorkBuddyCredential = { ...credential, owner: 'plugin' }
    // The vault is written TOO, even in shared mode.
    //
    // Leaving it out leaves a copy of the PREVIOUS generation of the
    // token pair on disk, and the upstream's reuse detection revokes the
    // whole family when any member of it presents a rotated refresh token.
    // Measured: a sign-in at 14:15 left the 11:22 vault entry in place
    // while the shared file got the new pair - two copies of two
    // generations, and the fresh session died 96 seconds later.
    //
    // The entry is keyed by the account id, so this REPLACES that
    // account's entry. Other accounts - a different WorkBuddy login on
    // the same machine - have their own sessions and are untouched.
    const accountId = workbuddyAccountId(owned)
    saveVaultAccount(this.region, owned)

    // The shared file is the account's session when one is configured: the
    // other machine reads that file, and a session that exists only in
    // this machine's vault would be the second, competing session the
    // shared file exists to avoid.
    const sharedPath = sharedAuthActive(this.region) ? sharedAuthPath(this.region) : undefined
    if (sharedPath !== undefined) {
      writeFileAtomic(sharedPath, serializeForFile(owned))
    }
    this.resolved.set(this.region, owned)
    return accountId
  }

  private needsRefresh(credential: WorkBuddyCredential): boolean {
    if (credential.refreshToken === '') return false
    if (credential.expiresAtMs === 0) return true
    // Refresh a minute early; clock skew should not produce a 401.
    return credential.expiresAtMs <= Date.now() + 60_000
  }

  private async readDesktop(): Promise<ReadCredentialResult> {
    // The desktop app is one source among several, and on a machine that
    // does not use it, probing for it is pure cost: every miss walks the
    // app-bundle candidates and (with no app installed) finds nothing. The
    // switch turns the source off entirely.
    if (desktopSourceDisabled()) {
      return { candidates: [] }
    }
    // A SHARED credential file means the account's one session lives in that
    // file. The desktop app's file would then be a SECOND session for the
    // same account - exactly the thing sharing exists to avoid - and the
    // two would evict each other on every sign-in. So in shared mode the
    // desktop file is not consulted at all.
    if (sharedAuthActive(this.region)) {
      return { candidates: [] }
    }
    let openField: ((value: unknown) => string | undefined) | undefined
    try {
      const key = await readAtRestKey()
      if (key !== undefined) {
        const { isEncryptedFieldWrapper, openEncryptedField } = await import('./at-rest.ts')
        openField = (value: unknown): string | undefined => {
          if (typeof value === 'string') return value === '' ? undefined : value
          if (!isEncryptedFieldWrapper(value)) return undefined
          try {
            return openEncryptedField(value, key)
          } catch {
            return undefined
          }
        }
      }
    } catch {
      // No key — encrypted files will be reported as unreadable.
    }
    return readDesktopCredential(this.region, openField)
  }

  /** Best of the available sources. */
  private pickBest(
    own: WorkBuddyCredential | undefined,
    desktop: ReadCredentialResult | undefined,
    vault: Map<string, WorkBuddyCredential>,
    shared?: WorkBuddyCredential,
  ): WorkBuddyCredential | undefined {
    const candidates: WorkBuddyCredential[] = []
    // The shared file comes FIRST: when one is configured it IS the
    // account's single session, and every other source is a copy of it that
    // the other machine may already have invalidated.
    if (shared !== undefined) candidates.push(shared)
    if (own !== undefined) candidates.push({ ...own, source: 'plugin' })
    if (desktop?.credential !== undefined) candidates.push(desktop.credential)
    for (const credential of vault.values()) candidates.push(credential)
    if (candidates.length === 0) return undefined

    // Rank by OWNER first, then by file source.
    //
    // The owner is what decides authority, and authority is the whole point:
    // a credential the user explicitly signed in with (the plugin's own
    // `/login`, or an imported one) outranks a desktop file that merely
    // happens to describe the same account. The desktop file's session may
    // have been revoked on another machine — measured: a `/login` on macOS
    // made the Windows desktop app's stored token answer 401 while its
    // `expiresAt` still read 2027-01-20 — and preferring it would silently
    // move every request onto a dead session.
    //
    // Within one owner, the plugin's own refreshed copy wins (it is strictly
    // newer than what the app last wrote), then the desktop live file, then
    // whichever vault entry has the token furthest from expiry. Expiry is
    // only a tie-breaker: a revoked backup keeps a far-future expiresAt, so
    // it can never outrank a fresher session by itself.
    const ownerRank: Record<WorkBuddyCredentialOwner, number> = {
      plugin: 0,
      import: 1,
      desktop: 2,
      unknown: 3,
    }
    const sourceRank: Record<WorkBuddyCredential['source'], number> = { plugin: 0, oauth: 1, desktop: 2, env: 3 }
    // A shared file is the account's ONE session, so nothing older than it
    // may serve: a stale copy of the same account is a dead generation, and
    // presenting its refresh token would get the live one revoked too.
    // The shared file itself always wins.
    if (shared !== undefined) {
      const sharedIssued = issuedAtMs(shared.accessToken)
      if (sharedIssued !== 0) {
        const stale = candidates.filter(candidate =>
          candidate.accessToken !== shared.accessToken
          && issuedAtMs(candidate.accessToken) !== 0
          && issuedAtMs(candidate.accessToken) < sharedIssued)
        for (const candidate of stale) {
          const index = candidates.indexOf(candidate)
          if (index >= 0) candidates.splice(index, 1)
        }
      }
    }
    return candidates.sort((a, b) => ownerRank[this.ownerOf(a)] - ownerRank[this.ownerOf(b)]
      || sourceRank[a.source] - sourceRank[b.source]
      || b.expiresAtMs - a.expiresAtMs)[0]
  }

  /** The session a credential belongs to. */
  private ownerOf(credential: WorkBuddyCredential): WorkBuddyCredentialOwner {
    return credential.owner ?? ownerOfSource(credential.source)
  }

  /**
   * Whether the plugin may rotate this credential's refresh token.
   *
   * Only the plugin's own sign-in may. A desktop file's refresh token IS
   * the desktop app's refresh token, and the upstream's refresh token is
   * single-use — rotating it here would log the desktop app out with
   * `12153 invalid_grant` while this plugin carried on with the new pair.
   */
  private mayRefresh(credential: WorkBuddyCredential): boolean {
    return isRenewableCredentialOwner(this.ownerOf(credential))
  }

  /**
   * Whether a resolved credential may be cached.
   *
   * A read-only credential is re-read on every request: the file it lives in
   * may be rewritten at any moment (the desktop app signs in again, the user
   * imports a new copy), and a cached copy would keep serving the token that
   * was just replaced. The read is cheap — the at-rest key stays in memory.
   */
  private isCacheable(credential: WorkBuddyCredential): boolean {
    return isAuthoritativeVaultOwner(this.ownerOf(credential))
  }

  /**
   * POST the refresh endpoint. The refresh token travels here and NOWHERE
   * else; chat requests never see it.
   */
  private async refresh(credential: WorkBuddyCredential): Promise<WorkBuddyCredential> {
    const headers: Record<string, string> = {
      'Accept': 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest',
      'X-Refresh-Token': credential.refreshToken,
      'X-Auth-Refresh-Source': 'workbuddy',
    }
    if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
      headers['X-Enterprise-Id'] = credential.enterpriseId
    }
    const response = await fetch(`${chatBase(credential)}${REFRESH_PATH}`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const text = await response.text()
    let envelope: Record<string, unknown>
    try {
      envelope = JSON.parse(text) as Record<string, unknown>
    } catch {
      throw new Error(`workbuddy token refresh returned non-JSON (http ${response.status})`)
    }
    const code = typeof envelope['code'] === 'number' ? envelope['code'] : 0
    if (!response.ok || code !== 0) {
      throw new Error(`workbuddy token refresh failed (http ${response.status}): ${text.slice(0, 160)}`)
    }
    const data = typeof envelope['data'] === 'object' && envelope['data'] !== null
      ? envelope['data'] as Record<string, unknown>
      : {}
    const accessToken = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
    if (accessToken === '') {
      throw new Error('workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app')
    }
    const expiresIn = typeof data['expiresIn'] === 'number' && data['expiresIn'] > 0 ? data['expiresIn'] : undefined
    return {
      ...credential,
      accessToken,
      ...(typeof data['refreshToken'] === 'string' && data['refreshToken'] !== ''
        ? { refreshToken: data['refreshToken'] as string }
        : {}),
      expiresAtMs: expiresIn !== undefined ? Date.now() + expiresIn * 1000 : credential.expiresAtMs,
      ...(typeof data['domain'] === 'string' && data['domain'] !== ''
        ? { domain: data['domain'] as string }
        : {}),
      source: 'plugin',
      // The refreshed pair is the plugin's own session, whatever it was
      // before. Only a plugin-owned credential reaches this method, but
      // stating it keeps the owner stable across the write.
      owner: 'plugin',
    }
  }
}

/**
 * The model catalog entry the upstream publishes, parsed from `/v3/config`
 * (and the legacy `/v2` CN fallback). Fields the parser cannot read stay
 * undefined rather than guessed.
 */
export interface WorkBuddyUpstreamModel {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  /** Credit multiplier parsed from the upstream `credits` string. */
  creditMultiplier?: number
  supportsImages?: boolean
  reasoning?: {
    supportedEfforts?: string[]
    defaultEffort?: string
    canDisableThinking?: boolean
  }
}

/**
 * Parse the upstream's `credits` string into a multiplier. Observed forms:
 * `"x0.79 credits"`, `"x0.05"`, `"x0.00 credits"`, absent. Unparsable values
 * yield undefined rather than a guess.
 */
export function parseCreditMultiplier(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const match = /x\s*([0-9]*\.?[0-9]+)/iu.exec(value)
  if (match === null) return undefined
  const parsed = Number(match[1])
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/**
 * The effort vocabulary the upstream declares (live union across gateways).
 * Singular-form `effort` models fold into the full ladder.
 */
const SINGULAR_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const

function parseReasoning(value: unknown): WorkBuddyUpstreamModel['reasoning'] | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const effort = typeof raw['effort'] === 'string' ? raw['effort'] : undefined
  const supportedEfforts = Array.isArray(raw['supportedEfforts'])
    ? raw['supportedEfforts'].filter((entry): entry is string => typeof entry === 'string')
    : effort !== undefined
      ? ((SINGULAR_EFFORT_LADDER as readonly string[]).includes(effort) ? [...SINGULAR_EFFORT_LADDER] : [effort])
      : undefined
  const defaultEffort = typeof raw['defaultEffort'] === 'string' ? raw['defaultEffort'] : effort
  const canDisableThinking = typeof raw['canDisableThinking'] === 'boolean'
    ? raw['canDisableThinking']
    : (effort !== undefined && !Array.isArray(raw['supportedEfforts']) && typeof raw['defaultEffort'] !== 'string')
      ? true
      : undefined
  if (supportedEfforts === undefined && defaultEffort === undefined && canDisableThinking === undefined) {
    return undefined
  }
  return {
    ...(supportedEfforts === undefined || supportedEfforts.length === 0 ? {} : { supportedEfforts }),
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
    ...(canDisableThinking === undefined ? {} : { canDisableThinking }),
  }
}

/** Ids the upstream lists that are ROUTERS, not models. */
const ROUTER_MODEL_IDS: ReadonlySet<string> = new Set(['auto', 'default-model'])

/** Parse one catalog entry; entries without usable token limits are dropped. */
export function parseUpstreamModel(value: unknown): WorkBuddyUpstreamModel | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const id = typeof raw['id'] === 'string' ? raw['id'] : ''
  if (id === '' || raw['disabled'] === true) return undefined
  const input = typeof raw['maxInputTokens'] === 'number' ? raw['maxInputTokens'] : 0
  const output = typeof raw['maxOutputTokens'] === 'number' ? raw['maxOutputTokens'] : 0
  if (input <= 0 || output <= 0) return undefined
  const name = typeof raw['name'] === 'string' && raw['name'] !== '' ? raw['name'] : id
  const creditMultiplier = parseCreditMultiplier(raw['credits'])
  const reasoning = parseReasoning(raw['reasoning'])
  // `disabledMultimodal: true` is a hard veto on the platform's supportsImages.
  const supportsImages = raw['disabledMultimodal'] === true
    ? false
    : typeof raw['supportsImages'] === 'boolean' ? raw['supportsImages'] : undefined
  return {
    id,
    name,
    contextWindow: input,
    maxTokens: output,
    ...(creditMultiplier === undefined ? {} : { creditMultiplier }),
    ...(supportsImages === undefined ? {} : { supportsImages }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

/** Select the chat-capable models from a catalog document, in roster order. */
export function selectCliModels(rawModels: unknown, agents: unknown): WorkBuddyUpstreamModel[] {
  const byId = new Map<string, WorkBuddyUpstreamModel>()
  for (const model of Array.isArray(rawModels) ? rawModels : []) {
    const parsed = parseUpstreamModel(model)
    if (parsed !== undefined) byId.set(parsed.id, parsed)
  }
  let cliIds: readonly string[] | undefined
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (typeof agent === 'object' && agent !== null) {
      const wrapped = agent as Record<string, unknown>
      if (wrapped['name'] === 'cli' && Array.isArray(wrapped['models'])) {
        cliIds = wrapped['models'].filter((id): id is string => typeof id === 'string')
        break
      }
    }
  }
  const ids = cliIds !== undefined && cliIds.length > 0 ? cliIds : [...byId.keys()]
  return ids
    .filter(id => !ROUTER_MODEL_IDS.has(id))
    .map(id => byId.get(id))
    .filter((model): model is WorkBuddyUpstreamModel => model !== undefined)
}

export interface WorkBuddyCredits {
  total: number
  packages: ReadonlyArray<{ packageName: string, remain: number, size: number, monthly: boolean, refreshAtMs?: number, expiresAtMs?: number }>
  expiringSoon: number
  nearestExpiryMs?: number
}

export { CHAT_PATH, regionOf }
export type { WorkBuddyCredential, WorkBuddyRegion }
