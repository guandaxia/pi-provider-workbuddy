/**
 * Credentials: the WorkBuddy desktop app's auth file (read-only), the
 * plugin's own refreshed copies, and the OAuth vault.
 *
 * Measured shapes (from dsh-connect-workbuddy's live取证):
 *
 * - Desktop live file: `<CodeBuddyExtension>/Data/Public/auth/workbuddy-desktop.info`,
 *   in `{auth:{accessToken,refreshToken,expiresAt,domain}, account:{uid,...}}`
 *   nested form or the flat panel form. Timestamped backups sit beside it and
 *   their tokens are REVOKED upstream even when `expiresAt` is in the future —
 *   the live file always wins.
 * - Windows builds from 5.6.0 encrypt `accessToken` / `refreshToken` (and
 *   `nickname`) as `{"$wbEncrypted":1,"envelope":"…"}` AES-256-GCM envelopes
 *   keyed by a build-time constant inside the app's own native module. The key
 *   is obtained by asking the app itself (see `at-rest.ts`); without it the
 *   document is reported as unreadable, never half-decrypted.
 * - Plugin-owned refreshed copies live under the plugin data dir, one file per
 *   region so two simultaneously signed-in regions never overwrite each other.
 * - The OAuth vault holds one file per account, named by the account's stable id.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { regionOf } from './upstream.ts'
import type { WorkBuddyRegion } from './upstream.ts'
import {
  isWorkBuddyCredentialOwner,
  ownerOfSource,
  type WorkBuddyCredentialOwner,
} from './credential-owner.ts'
import { writeFileAtomic } from './credential-file.ts'

/** One WorkBuddy credential, whatever file it came from. */
export interface WorkBuddyCredential {
  accessToken: string
  refreshToken: string
  /** Epoch ms; 0 = the upstream did not state an expiry. */
  expiresAtMs: number
  /** The login domain — decides region AND which global gateway accepts it. */
  domain: string
  uid: string
  enterpriseId?: string
  nickname?: string
  displayName?: string
  uin?: string
  /** Where this credential was read from (diagnostics only). */
  source: 'desktop' | 'plugin' | 'oauth' | 'env'
  /** File this credential was read from (diagnostics only; never logged). */
  filePath?: string
  /**
   * Which SESSION owns this credential, and therefore whether the plugin may
   * renew it. Absent means "cannot be attributed" -> read-only.
   *
   * This is not the same as `source`: `source` names the file, `owner` names
   * the session. The desktop file's token belongs to the desktop app's
   * session even when the plugin reads it.
   */
  owner?: WorkBuddyCredentialOwner
}

/** Basename of the live WorkBuddy desktop auth file. */
const WORKBUDDY_LIVE_FILENAME = 'workbuddy-desktop.info'

/** Env variable that overrides the desktop auth-file location. */
export const WORKBUDDY_AUTH_FILE_ENV = 'WORKBUDDY_AUTH_FILE'

/** Env variable that overrides the plugin credential file location. */
export const WORKBUDDY_PLUGIN_AUTH_ENV = 'WORKBUDDY_PLUGIN_AUTH_FILE'

/**
 * Env variable pointing at a credential file SHARED with another machine.
 *
 * The file must live somewhere both machines can read and write (a synced
 * folder, a shared volume). It holds ONE token pair for the account, so
 * the two machines never hold competing copies of a one-time secret.
 */
export const WORKBUDDY_SHARED_AUTH_ENV = 'WORKBUDDY_SHARED_AUTH_FILE'

/**
 * Env variable that turns the desktop app's auth file OFF.
 *
 * `WORKBUDDY_IGNORE_DESKTOP=1` makes the plugin ignore that file entirely.
 *
 * Use it on a machine that does not use the WorkBuddy desktop app: probing
 * for the app costs a filesystem walk on every credential resolution, and
 * the file's session can be revoked from another machine without the local
 * file ever saying so.
 */
export const WORKBUDDY_IGNORE_DESKTOP_ENV = 'WORKBUDDY_IGNORE_DESKTOP'

/** Whether the desktop app's auth file is switched off. */
export function desktopSourceDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[WORKBUDDY_IGNORE_DESKTOP_ENV]?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

/** Platform-default directories holding the desktop app's auth file. */
export function defaultDesktopAuthDirs(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'darwin') {
    return [join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')]
  }
  if (platform === 'win32') {
    const local = nonEmpty(env['LOCALAPPDATA']) ?? join(home, 'AppData', 'Local')
    const roaming = nonEmpty(env['APPDATA']) ?? join(home, 'AppData', 'Roaming')
    return [
      join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      join(roaming, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ]
  }
  if (platform === 'linux') {
    const config = nonEmpty(env['XDG_CONFIG_HOME']) ?? join(home, '.config')
    return [join(config, 'CodeBuddyExtension', 'Data', 'Public', 'auth')]
  }
  return []
}

/** The live auth file's platform candidates, in probe order. */
export function defaultDesktopAuthCandidates(): string[] {
  return defaultDesktopAuthDirs().map(dir => join(dir, WORKBUDDY_LIVE_FILENAME))
}

/** Normalize an expiry that may arrive in seconds or milliseconds. */
export function expiryToMs(value: number): number {
  if (value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Stable account id derived from `uin` (or `uid` when uin is absent).
 * Never the raw identifier: `uin`/`uid` are opaque and may leak into logs.
 *
 * THE BASIS MUST BE THE SAME ON EVERY SOURCE. An account with a `uin` in
 * one file and only a `uid` in another is ONE account, and deriving the id
 * from whichever field happens to be present would give it TWO ids - the
 * account pool would then treat it as two accounts, bill both, and rotate
 * between two copies of the same session.
 *
 * `uid` is therefore the primary basis: it is present on every source (the
 * desktop file, the vault, the shared file, and the token's `sub` claim).
 * `uin` is only a fallback for a credential that has no uid at all.
 *
 * An account with NEITHER identifier hashes the empty string, which is the
 * same value for every such account - so two of them would collide in the
 * vault and in the account pool, one silently shadowing the other. The
 * access token is used as the basis instead: it is unique per session, and
 * the hash keeps the identifier opaque.
 */
export function workbuddyAccountId(
  credential: Pick<WorkBuddyCredential, 'uin' | 'uid' | 'accessToken'>,
): string {
  const basis = credential.uid !== undefined && credential.uid !== ''
    ? credential.uid
    : credential.uin !== undefined && credential.uin !== ''
      ? credential.uin
      : credential.accessToken
  return createHash('sha256').update(basis).digest('hex').slice(0, 16)
}

/** Account display name: nickname first, then masked identifiers. */
export function workbuddyAccountLabel(credential: Pick<WorkBuddyCredential, 'nickname' | 'displayName' | 'uin' | 'uid'>): string {
  const name = credential.nickname ?? credential.displayName
  if (name !== undefined && name !== '') return name
  const basis = credential.uin !== undefined && credential.uin !== '' ? credential.uin : credential.uid
  if (basis === undefined || basis === '') return '(unknown)'
  return basis.length <= 4 ? basis : `${basis.slice(0, 2)}***${basis.slice(-2)}`
}

/**
 * Parse a WorkBuddy auth document in either on-disk shape. Returns undefined
 * when the document carries no usable access token. Encrypted fields are
 * handled by the caller-supplied key (see `at-rest.ts`); when the key is
 * undefined an encrypted token resolves to undefined — "unreadable", never a
 * fabricated value.
 */
export function parseWorkBuddyAuth(
  text: string,
  source: WorkBuddyCredential['source'],
  filePath: string,
  openField?: (value: unknown) => string | undefined,
): WorkBuddyCredential | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const document = parsed as Record<string, unknown>
  let auth: Record<string, unknown>
  let identity: Record<string, unknown>
  if (typeof document['auth'] === 'object' && document['auth'] !== null) {
    auth = document['auth'] as Record<string, unknown>
    identity = typeof document['account'] === 'object' && document['account'] !== null
      ? document['account'] as Record<string, unknown>
      : {}
  } else {
    auth = document
    identity = document
  }
  const accessToken = openField !== undefined ? openField(auth['accessToken']) : asString(auth['accessToken'])
  const refreshToken = openField !== undefined ? openField(auth['refreshToken']) : asString(auth['refreshToken'])
  if (accessToken === undefined || accessToken === '') return undefined
  const expiresAtMs = typeof auth['expiresAt'] === 'number' ? expiryToMs(auth['expiresAt']) : 0
  // The owner may be stated by the document (a vault entry the plugin wrote,
  // or an imported one). Absent means it cannot be attributed, so it falls
  // back to the file's own source: a desktop file's token is the desktop
  // app's session, whatever read it.
  const stated = document['owner']
  const owner = isWorkBuddyCredentialOwner(stated) ? stated : ownerOfSource(source)
  const uid = (openField !== undefined ? openField(identity['uid']) : asString(identity['uid']))
    ?? uidFromAccessToken(accessToken)
    ?? ''
  return {
    accessToken,
    refreshToken: refreshToken ?? '',
    expiresAtMs,
    domain: (openField !== undefined ? openField(auth['domain']) : asString(auth['domain'])) ?? '',
    uid,
    ...optionalField('enterpriseId', openField !== undefined ? openField(identity['enterpriseId']) : asString(identity['enterpriseId'])),
    ...optionalField('nickname', openField !== undefined ? openField(identity['nickname']) : asString(identity['nickname'])),
    ...optionalField('displayName', openField !== undefined ? openField(identity['displayName']) : asString(identity['displayName'])),
    ...optionalField('uin', openField !== undefined ? openField(identity['uin']) : asString(identity['uin'])),
    source,
    filePath,
    owner,
  }
}

/**
 * The user id carried by an access token.
 *
 * The OAuth flow's account endpoint answers with nothing on the current
 * upstream (it replies `12151:not choose login account` for ANY
 * credential), so the plugin never learns the uid from the profile and
 * falls back to the TOKEN. The access token is a JWT whose `sub` claim is
 * the user id - the same value the desktop app's file carries in
 * `account.uid`.
 *
 * Without it the plugin sends `X-No-User-Id: 1` instead of `X-User-Id`,
 * which is a shape no real client sends, and every account that shares
 * one session collapses onto the same (empty) id - the account pool then
 * treats two different accounts as one.
 *
 * The token is read, never verified: the claim is used as an identifier
 * for the request headers and for de-duplication, and the UPSTREAM is the
 * one that decides whether the token is acceptable. A forged token would
 * gain nothing here - it would still be refused at the gateway.
 */
export function uidFromAccessToken(accessToken: string): string | undefined {
  const sub = accessTokenClaim(accessToken, 'sub')
  if (sub === undefined) return undefined
  // A `sub_type` of anything but "user" is not a user id (an enterprise or
  // a service account would carry something else).
  const type = accessTokenClaim(accessToken, 'sub_type')
  if (type !== undefined && type !== 'user') return undefined
  return sub
}

/**
 * When a token was issued, in epoch ms; 0 when it cannot be read.
 *
 * This is the only honest way to order two sessions of the same account.
 * The FILE's mtime cannot: a file can be rewritten with the same pair, and
 * a copy can be touched without changing its content.
 */
export function issuedAtMs(accessToken: string): number {
  const raw = accessTokenClaim(accessToken, 'iat')
  if (raw === undefined) return 0
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds <= 0) return 0
  return seconds * 1000
}

/** One claim from a JWT payload, read but never verified. */
function accessTokenClaim(accessToken: string, claim: string): string | undefined {
  const parts = accessToken.split('.')
  if (parts.length < 2) return undefined
  try {
    const padded = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
    const json = Buffer.from(padded, 'base64').toString('utf8')
    const parsed = JSON.parse(json) as Record<string, unknown>
    const value = parsed[claim]
    if (typeof value !== 'string' && typeof value !== 'number') return undefined
    const text = String(value)
    return text === '' ? undefined : text
  } catch {
    // Not a JWT, or not base64, or not JSON.
    return undefined
  }
}

function asString(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  return value
}

function optionalField(key: string, value: string | undefined): Record<string, string> {
  return value === undefined ? {} : { [key]: value }
}

/**
 * Every credential file the plugin knows about for one region, ranked: the
 * desktop live file first (its token is the only one guaranteed unrevoked),
 * then the plugin's own refreshed copy, then backups by recency of lastRefresh.
 */
export function desktopAuthCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const fromEnv = nonEmpty(env[WORKBUDDY_AUTH_FILE_ENV])
  if (fromEnv !== undefined) return [fromEnv]
  return defaultDesktopAuthCandidates()
}

export interface ReadCredentialResult {
  credential?: WorkBuddyCredential
  /** Why a candidate was skipped (diagnostics only, no secrets). */
  candidates: Array<{ path: string, reason: string }>
}

/**
 * Read the best available credential for one region from the desktop app's
 * auth directory. The desktop file is READ-ONLY — refresh results go to the
 * plugin's own file, never back to the app.
 */
export function readDesktopCredential(
  region: WorkBuddyRegion,
  openField?: (value: unknown) => string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ReadCredentialResult {
  const candidates = desktopAuthCandidates(env)
  const skipped: ReadCredentialResult['candidates'] = []
  for (const filePath of candidates) {
    if (!existsSync(filePath)) {
      skipped.push({ path: filePath, reason: '不存在' })
      continue
    }
    let text: string
    try {
      text = readFileSync(filePath, 'utf8')
    } catch (error) {
      skipped.push({ path: filePath, reason: `读不了: ${String(error)}` })
      continue
    }
    const credential = parseWorkBuddyAuth(text, 'desktop', filePath, openField)
    if (credential === undefined) {
      const encrypted = text.includes('$wbEncrypted')
      skipped.push({
        path: filePath,
        reason: encrypted && openField === undefined
          ? '字段已加密且拿不到密钥（需要已安装的 WorkBuddy 桌面端）'
          : '没有可用 token',
      })
      continue
    }
    const credentialRegion = regionOf(credential.domain)
    if (credentialRegion !== region) {
      skipped.push({ path: filePath, reason: `属于另一个地区（${credentialRegion === 'global' ? '国际版' : '国内版'}）` })
      continue
    }
    return { credential, candidates: skipped }
  }
  return { candidates: skipped }
}

// ---------------------------------------------------------------------------
// Plugin-owned credential store (refreshed tokens + OAuth vault)
// ---------------------------------------------------------------------------

/**
 * The plugin's own data directory. Under pi's agent dir by default so it
 * survives across sessions; `WORKBUDDY_PLUGIN_AUTH_ENV` overrides the single
 * credential file for portable setups.
 */
export function pluginDataDir(): string {
  const override = nonEmpty(process.env['WORKBUDDY_PLUGIN_DATA_DIR'])
  if (override !== undefined) return override
  const piDir = nonEmpty(process.env['PI_CODING_AGENT_DIR']) ?? join(homedir(), '.pi', 'agent')
  return join(piDir, 'workbuddy')
}

/**
 * Where the shared-file setting is remembered.
 *
 * The path has to survive a restart, and it has to be per-machine (each
 * machine's sync folder sits at a different path), so it lives beside the
 * plugin's other state instead of in the environment. The environment
 * variable still wins over it, for the case where the path is genuinely
 * different per shell.
 */
export function sharedAuthConfigPath(): string {
  return join(pluginDataDir(), 'shared-auth.json')
}

/** The remembered shared paths, one per region. */
export function readSharedAuthConfig(): Partial<Record<WorkBuddyRegion, string>> {
  const path = sharedAuthConfigPath()
  if (!existsSync(path)) return {}
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    const out: Partial<Record<WorkBuddyRegion, string>> = {}
    for (const region of ['cn', 'global'] as const) {
      const value = nonEmpty(parsed[region])
      if (value !== undefined) out[region] = value
    }
    return out
  } catch {
    return {}
  }
}

/** Remember (or forget) the shared path for one region. */
export function writeSharedAuthConfig(region: WorkBuddyRegion, path: string | undefined): void {
  const config = readSharedAuthConfig()
  if (path === undefined) {
    delete config[region]
  } else {
    config[region] = path
  }
  const filePath = sharedAuthConfigPath()
  try {
    mkdirSync(join(filePath, '..'), { recursive: true })
  } catch {
    // Reported by the write below.
  }
  writeFileSync(filePath, JSON.stringify(config, null, 2), 'utf8')
}

/**
 * The credential file two machines SHARE.
 *
 * The upstream keeps one session per account, and its refresh token is
 * single-use. Two machines that each hold their own copy of the same
 * credential therefore hold two copies of a one-time secret: whoever
 * refreshes first invalidates the other's, and the loser is left with a
 * token that the upstream has already revoked.
 *
 * Sharing ONE file removes the split: there is one token pair, in one
 * place. A refresh takes the file's lock, rotates the pair, and writes it
 * back, so the other machine reads the new pair on its next request.
 *
 * There is NO universal default path, and that is not an oversight: a
 * shared path is by definition machine-specific (the sync folder sits
 * somewhere different on each machine). What the plugin offers instead is
 * a remembered setting - `/workbuddy.share <path>` records it - so the
 * environment variable is a convenience, not a requirement.
 *
 * Resolution order: the environment variable, then the remembered
 * setting, then nothing (no shared file).
 */
export function sharedAuthPath(
  region: WorkBuddyRegion,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromEnv = nonEmpty(env[WORKBUDDY_SHARED_AUTH_ENV])
  if (fromEnv !== undefined) return fromEnv
  return readSharedAuthConfig()[region]
}

/**
 * Whether the shared file is actually in play.
 *
 * The setting may be remembered on a machine that has not yet received the
 * file (the other machine has not uploaded it yet). Until the file exists,
 * the shared mode must NOT take over: the desktop app's session and the
 * vault are still perfectly good, and suppressing them would log the user
 * out of a working setup.
 */
export function sharedAuthActive(region: WorkBuddyRegion): boolean {
  const path = sharedAuthPath(region)
  if (path === undefined) return false
  return existsSync(path)
}

/**
 * Where the plugin's own copy of the session lives.
 *
 * When a shared file is configured, THAT file is the session - one file,
 * one job. Otherwise it is the plugin's own directory, or the portable
 * override.
 */
export function ownAuthPath(region: WorkBuddyRegion): string {
  const shared = sharedAuthPath(region)
  if (shared !== undefined) return shared
  const override = nonEmpty(process.env[WORKBUDDY_PLUGIN_AUTH_ENV])
  if (override !== undefined) return override
  return join(pluginDataDir(), `auth.${region}.json`)
}

/**
 * pi's own credential store.
 *
 * pi persists each provider's credential in `<agent dir>/auth.json` under
 * the provider's id. `pi login` writes that file and nothing else, so a
 * credential signed in outside the plugin ends up there - and the plugin
 * has to look there too, or it keeps serving a stale shared file.
 */
export function piAuthPath(): string {
  const piDir = nonEmpty(process.env['PI_CODING_AGENT_DIR']) ?? join(homedir(), '.pi', 'agent')
  return join(piDir, 'auth.json')
}

function vaultDir(region: WorkBuddyRegion): string {
  return join(pluginDataDir(), 'workbuddy-vault', region)
}

/** Serialize a credential to the plugin's on-disk document (nested form). */
function serializeCredential(credential: WorkBuddyCredential, accountKey: string): string {
  return JSON.stringify({
    format: 1,
    accountId: accountKey,
    // The owner travels with the credential: a vault entry the user copied
    // in must stay read-only after a restart, and the plugin's own entries
    // must stay renewable. Without this line a restart would re-derive the
    // owner from the file name and lose the distinction.
    owner: credential.owner ?? ownerOfSource(credential.source),
    auth: {
      accessToken: credential.accessToken,
      refreshToken: credential.refreshToken,
      expiresAt: credential.expiresAtMs,
      domain: credential.domain,
    },
    account: {
      uid: credential.uid,
      ...optionalField('enterpriseId', credential.enterpriseId),
      ...optionalField('nickname', credential.nickname),
      ...optionalField('displayName', credential.displayName),
      ...optionalField('uin', credential.uin),
    },
  }, null, 2)
}

/**
 * Serialize a credential for a file another machine reads.
 *
 * The owner is stated as `plugin` because the file holds the plugin's own
 * renewable session - that is the point of sharing it: ONE token pair, in
 * ONE place, so the two machines never hold competing copies of a
 * one-time secret.
 */
export function serializeForFile(credential: WorkBuddyCredential): string {
  return serializeCredential({ ...credential, owner: 'plugin' }, workbuddyAccountId(credential))
}

/**
 * Read a credential from a file the user pointed at (the shared file).
 *
 * The owner comes from the document; a file without one is treated as the
 * plugin's own session, because that is what this path is for.
 */
export function readSharedCredential(path: string): WorkBuddyCredential | undefined {
  if (!existsSync(path)) return undefined
  try {
    return parseWorkBuddyAuth(readFileSync(path, 'utf8'), 'plugin', path)
  } catch {
    return undefined
  }
}

/**
 * Write the plugin's refreshed copy for one region, atomically enough for a
 * credential file: write-then-rename inside the plugin's own directory.
 */
export function saveOwnCredential(region: WorkBuddyRegion, credential: WorkBuddyCredential): void {
  const filePath = ownAuthPath(region)
  writeFileAtomic(filePath, serializeCredential(credential, workbuddyAccountId(credential)))
}

/** Read the plugin's own refreshed copy for one region. */
export function readOwnCredential(region: WorkBuddyRegion): WorkBuddyCredential | undefined {
  const filePath = ownAuthPath(region)
  if (!existsSync(filePath)) return undefined
  try {
    return parseWorkBuddyAuth(readFileSync(filePath, 'utf8'), 'plugin', filePath)
  } catch {
    return undefined
  }
}

/** Read one vault account file. */
function readVaultAccount(region: WorkBuddyRegion, fileName: string): WorkBuddyCredential | undefined {
  const filePath = join(vaultDir(region), fileName)
  try {
    return parseWorkBuddyAuth(readFileSync(filePath, 'utf8'), 'oauth', filePath)
  } catch {
    return undefined
  }
}

/** Every account in the OAuth vault for one region, keyed by account id. */
export function readVaultAccounts(region: WorkBuddyRegion): Map<string, WorkBuddyCredential> {
  const accounts = new Map<string, WorkBuddyCredential>()
  const dir = vaultDir(region)
  if (!existsSync(dir)) return accounts
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return accounts
  }
  for (const fileName of entries) {
    if (!fileName.endsWith('.json')) continue
    const credential = readVaultAccount(region, fileName)
    if (credential === undefined) continue
    accounts.set(workbuddyAccountId(credential), credential)
  }
  return accounts
}

/** Persist one OAuth-signed-in account into the vault (one file per account). */
export function saveVaultAccount(region: WorkBuddyRegion, credential: WorkBuddyCredential): string {
  const accountId = workbuddyAccountId(credential)
  const dir = vaultDir(region)
  const targetName = `${accountId}.json`
  writeFileAtomic(join(dir, targetName), serializeCredential(credential, accountId))
  // Remove legacy duplicate files for this same account (e.g. files written
  // under `sha256("")` before uid fallback from the JWT `sub` claim).
  try {
    for (const fileName of readdirSync(dir)) {
      if (!fileName.endsWith('.json') || fileName === targetName) continue
      const existing = readVaultAccount(region, fileName)
      if (existing !== undefined && workbuddyAccountId(existing) === accountId) {
        try {
          unlinkSync(join(dir, fileName))
        } catch {
          // Best effort; the target file is already updated.
        }
      }
    }
  } catch {
    // Best effort.
  }
  return accountId
}

/** Delete one vault account; returns whether a file was removed. */
export function deleteVaultAccount(region: WorkBuddyRegion, accountId: string): boolean {
  const filePath = join(vaultDir(region), `${accountId}.json`)
  if (!existsSync(filePath)) return false
  try {
    unlinkSync(filePath)
    return true
  } catch {
    return false
  }
}
