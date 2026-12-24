/**
 * Account transfer: export and import credentials between machines.
 *
 * The file format is the one sibling tools for the same upstream use: a JSON
 * array whose entries carry snake_case contract fields
 * (`access_token` / `refresh_token` / `uid` / `domain` / `expiresAt` /
 * `refreshExpiresAt`), optionally wrapped in `{accounts: [...]}`,
 * `{data: [...]}` or `{records: [...]}`.
 *
 * A bare array is the primary format. The wrappers are recognized BY NAME,
 * never by scanning for the first array anywhere: a file whose records live
 * under an unrelated key should fail loudly rather than be guessed at.
 *
 * `expiresAt` is epoch MILLITERS on this side of the boundary. Some sibling
 * tools write seconds — the magnitude decides, and the conversion happens
 * here, at the edge, so nothing downstream has to know.
 *
 * SECURITY
 *
 * An exported file carries a live access token AND a live refresh token —
 * it is the account. The file is written with owner-only permissions, and
 * the import path never echoes token material into a message.
 *
 * The imported credential's owner is `import`: the plugin may USE it, but it
 * may NOT renew it. The refresh token in an imported file belongs to the
 * session that issued it — usually another machine's — and the upstream's
 * refresh token is single-use, so rotating it here would log that session
 * out. This is the same rule the desktop app's file obeys.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  expiryToMs,
  pluginDataDir,
  saveVaultAccount,
  workbuddyAccountId,
  type WorkBuddyCredential,
} from './auth.ts'
import { knownRegionOf, regionOf } from './upstream.ts'
import type { WorkBuddyRegion } from './upstream.ts'

/** One account record as it appears in a transfer file. */
export interface WorkBuddyTransferRecord {
  access_token?: unknown
  refresh_token?: unknown
  uid?: unknown
  uin?: unknown
  nickname?: unknown
  display_name?: unknown
  domain?: unknown
  expiresAt?: unknown
  refreshExpiresAt?: unknown
  enterprise_id?: unknown
  [key: string]: unknown
}

/** The outcome of an import: what was taken in, and what was left out. */
export interface WorkBuddyImportResult {
  imported: number
  skipped: number
  /** Why each record was skipped (no secrets). */
  reasons: string[]
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : value === undefined || value === null ? undefined : String(value)
}

/**
 * The record array inside whatever the file's top level happens to be.
 *
 * `undefined` means "not a transfer document" — the caller turns that into a
 * message naming the shape it actually saw, so the user can find the broken
 * record in their editor.
 */
function recordsOf(parsed: unknown): unknown[] | undefined {
  if (Array.isArray(parsed)) return parsed
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const root = parsed as Record<string, unknown>
  for (const key of ['accounts', 'data', 'records']) {
    const value = root[key]
    if (Array.isArray(value)) return value
  }
  return undefined
}

function describeShape(parsed: unknown): string {
  if (Array.isArray(parsed)) return 'a JSON array'
  if (typeof parsed !== 'object' || parsed === null) return typeof parsed
  return `an object with keys [${Object.keys(parsed as Record<string, unknown>).join(', ')}]`
}

/**
 * Parse a transfer file's text into records.
 *
 * Throws with a message that names the shape it found, not only the shape it
 * wanted: "must be a JSON array" leaves the user with nothing to act on when
 * their file is `{"accounts": [...]}`.
 */
export function parseTransferFile(text: string): WorkBuddyTransferRecord[] {
  if (text.trim() === '') throw new Error('凭据文件是空的')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`凭据文件不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  const records = recordsOf(parsed)
  if (records === undefined) {
    throw new Error(
      `凭据文件必须是一个账号记录的 JSON 数组；这个文件是 ${describeShape(parsed)}。`
      + '支持的包装形式：{"accounts": [...]}、{"data": [...]}、{"records": [...]}。',
    )
  }
  const out: WorkBuddyTransferRecord[] = []
  for (const [index, item] of records.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`凭据文件第 ${index + 1} 项不是一个账号对象`)
    }
    out.push(item as WorkBuddyTransferRecord)
  }
  return out
}

/**
 * Turn one record into a credential.
 *
 * Returns undefined when the record carries no usable access token, or when
 * its domain names a region this credential cannot serve.
 */
export function credentialOfTransferRecord(
  record: WorkBuddyTransferRecord,
  region: WorkBuddyRegion,
): WorkBuddyCredential | undefined {
  const accessToken = asString(record['access_token'])
  if (accessToken === undefined) return undefined
  const domain = asString(record['domain']) ?? ''
  // The domain decides which gateway accepts the credential. An empty domain
  // means CN (matching the upstream's own tooling).
  const recordRegion = knownRegionOf(domain) ?? regionOf(domain)
  if (recordRegion !== region) return undefined
  const expiresAt = typeof record['expiresAt'] === 'number' ? expiryToMs(record['expiresAt']) : 0
  return {
    accessToken,
    refreshToken: asString(record['refresh_token']) ?? '',
    expiresAtMs: expiresAt,
    domain,
    uid: asString(record['uid']) ?? '',
    ...optional('uin', asString(record['uin'])),
    ...optional('nickname', asString(record['nickname'])),
    ...optional('displayName', asString(record['display_name'])),
    ...optional('enterpriseId', asString(record['enterprise_id'])),
    source: 'oauth',
    filePath: '(import)',
    // The plugin may USE an imported credential but never renew it: its
    // refresh token belongs to the session that issued it.
    owner: 'import',
  }
}

function optional(key: string, value: string | undefined): Record<string, string> {
  return value === undefined ? {} : { [key]: value }
}

/**
 * Export the region's known accounts into a transfer document.
 *
 * Only the plugin's own sessions and the imported ones are exported. The
 * desktop app's file is NOT: exporting it would hand away the desktop app's
 * live refresh token, and the import on the other side would then be a
 * credential whose renewal breaks the desktop app's session.
 */
export function exportTransferFile(region: WorkBuddyRegion, credentials: readonly WorkBuddyCredential[]): string {
  const records = credentials
    .filter(credential => credential.accessToken !== '')
    .map(credential => ({
      access_token: credential.accessToken,
      refresh_token: credential.refreshToken,
      uid: credential.uid,
      ...optionalRecord('uin', credential.uin),
      ...optionalRecord('nickname', credential.nickname),
      ...optionalRecord('display_name', credential.displayName),
      ...optionalRecord('enterprise_id', credential.enterpriseId),
      domain: credential.domain,
      expiresAt: credential.expiresAtMs,
    }))
  return JSON.stringify(records, null, 2)
}

function optionalRecord(key: string, value: string | undefined): Record<string, string> {
  return value === undefined ? {} : { [key]: value }
}

/** Where an exported credential file is written by default. */
export function transferExportPath(region: WorkBuddyRegion): string {
  return join(pluginDataDir(), `workbuddy-export.${region}.json`)
}

/**
 * Write the export file with owner-only permissions.
 *
 * The file is the account: it must not be world-readable.
 */
export function writeTransferFile(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  try {
    renameSync(tmp, path)
  } catch {
    writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 })
  }
  try {
    // `mode` only applies when the file is created, and a rename can carry
    // the temp file's mode across — but on Windows the ACL is what counts,
    // and the caller's user profile already restricts the directory.
    chmodSync(path, 0o600)
  } catch {
    // Best effort; the file is still inside the user's own profile.
  }
}

/** Read a transfer file from disk. */
export function readTransferFile(path: string): WorkBuddyTransferRecord[] {
  if (!existsSync(path)) throw new Error(`凭据文件不存在：${path}`)
  return parseTransferFile(readFileSync(path, 'utf8'))
}

/**
 * Import the records of a transfer file into the region's vault.
 *
 * Records without a usable token, or that belong to the other region, are
 * skipped and reported — a file copied from a machine with two regions may
 * carry both.
 */
export function importTransferRecords(
  region: WorkBuddyRegion,
  records: readonly WorkBuddyTransferRecord[],
): WorkBuddyImportResult {
  let imported = 0
  let skipped = 0
  const reasons: string[] = []
  for (const [index, record] of records.entries()) {
    const credential = credentialOfTransferRecord(record, region)
    if (credential === undefined) {
      skipped++
      const hasToken = asString(record['access_token']) !== undefined
      reasons.push(hasToken
        ? `第 ${index + 1} 项：属于另一个区域，已跳过`
        : `第 ${index + 1} 项：没有 access_token，已跳过`)
      continue
    }
    saveVaultAccount(region, credential)
    imported++
  }
  return { imported, skipped, reasons }
}

/** The vault id an imported credential will land under. */
export function importedAccountId(credential: WorkBuddyCredential): string {
  return workbuddyAccountId(credential)
}
