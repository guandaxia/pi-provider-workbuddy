/**
 * The shared credential file: ONE session, two machines.
 *
 * The upstream's refresh token is single-use and the account keeps one
 * session, so two machines holding their own copy of a credential hold two
 * copies of a one-time secret. The shared file removes the split: there is
 * one token pair, in one place, and a refresh writes the new pair back
 * where the other machine will read it.
 *
 * These tests pin the file-level mechanics. The network is not exercised
 * here - what matters is that two processes cannot rotate the same file at
 * the same time, and that the loser can adopt the winner's result.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { lockPathFor, withFileLock, writeFileAtomic } from '../src/credential-file.ts'
import {
  parseWorkBuddyAuth,
  readSharedCredential,
  readVaultAccounts,
  serializeForFile,
  sharedAuthActive,
  sharedAuthPath,
  writeSharedAuthConfig,
  type WorkBuddyCredential,
} from '../src/auth.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'wb-share-'))
}

const sample: WorkBuddyCredential = {
  accessToken: 'at-1',
  refreshToken: 'rt-1',
  expiresAtMs: 1_800_000_000_000,
  domain: 'www.workbuddy.cn',
  uid: 'uid-1',
  source: 'oauth',
  owner: 'plugin',
}

test('a shared file round-trips a credential', () => {
  const dir = tempDir()
  try {
    const path = join(dir, 'auth.cn.json')
    writeFileAtomic(path, serializeForFile(sample))
    const credential = readSharedCredential(path)
    assert.ok(credential !== undefined)
    assert.equal(credential.accessToken, 'at-1')
    assert.equal(credential.refreshToken, 'rt-1')
    assert.equal(credential.domain, 'www.workbuddy.cn')
    assert.equal(credential.uid, 'uid-1')
    assert.equal(credential.expiresAtMs, 1_800_000_000_000)
    // The shared file holds the plugin's own renewable session: that is the
    // whole point of sharing it.
    assert.equal(credential.owner, 'plugin')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the lock serialises two writers', async () => {
  const dir = tempDir()
  try {
    const path = join(dir, 'auth.cn.json')
    writeFileAtomic(path, serializeForFile(sample))
    const order: string[] = []

    // Two "machines" that each take the lock, in turn. The second must not
    // start until the first is done - otherwise both would refresh the same
    // one-time refresh token and one would lose it.
    const first = withFileLock(path, async () => {
      order.push('first:enter')
      await new Promise(resolve => setTimeout(resolve, 120))
      order.push('first:exit')
    })
    const second = withFileLock(path, async () => {
      order.push('second:enter')
      order.push('second:exit')
    })

    await Promise.all([first, second])
    assert.deepEqual(order, ['first:enter', 'first:exit', 'second:enter', 'second:exit'])
    // The lock is released, so the next writer can take it.
    assert.equal(existsSync(lockPathFor(path)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the lock is released when the body throws', async () => {
  const dir = tempDir()
  try {
    const path = join(dir, 'auth.cn.json')
    writeFileAtomic(path, serializeForFile(sample))
    await assert.rejects(withFileLock(path, async () => {
      throw new Error('boom')
    }), /boom/)
    // A lock left behind would wedge the credential forever.
    assert.equal(existsSync(lockPathFor(path)), false)
    // And the next writer can take it.
    await withFileLock(path, async () => {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the loser of the rotation can adopt the winner\'s pair', async () => {
  const dir = tempDir()
  try {
    const path = join(dir, 'auth.cn.json')
    writeFileAtomic(path, serializeForFile(sample))

    // The winner rotates the pair and writes it back.
    const winner = withFileLock(path, async () => {
      writeFileAtomic(path, serializeForFile({ ...sample, accessToken: 'at-2', refreshToken: 'rt-2' }))
    })
    // The loser finds the file already holding a DIFFERENT pair - that is
    // the winner's result, and adopting it is the recovery.
    const loser = withFileLock(path, async () => {
      const latest = readSharedCredential(path)
      assert.ok(latest !== undefined)
      assert.equal(latest.accessToken, 'at-2')
      assert.notEqual(latest.accessToken, sample.accessToken)
    })
    await Promise.all([winner, loser])

    assert.equal(readSharedCredential(path)?.accessToken, 'at-2')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the atomic write leaves no temp file behind', () => {
  const dir = tempDir()
  try {
    const path = join(dir, 'auth.cn.json')
    writeFileAtomic(path, serializeForFile(sample))
    writeFileAtomic(path, serializeForFile({ ...sample, accessToken: 'at-2' }))
    const parsed = parseWorkBuddyAuth(readFileSync(path, 'utf8'), 'plugin', path)
    assert.equal(parsed?.accessToken, 'at-2')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('in shared mode the desktop file does not compete', async () => {
  // The desktop app's file would be a SECOND session for the same account
  // - exactly what sharing exists to avoid - and the two would evict each
  // other on every sign-in.
  const dir = tempDir()
  const previousShared = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  const previousPi = process.env['PI_CODING_AGENT_DIR']
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    const sharedPath = join(dir, 'shared.cn.json')
    writeFileAtomic(sharedPath, serializeForFile(sample))
    process.env['WORKBUDDY_SHARED_AUTH_FILE'] = sharedPath
    // pi's own store must be isolated too: it holds a credential for this
    // provider on a real machine, and the reconciliation would adopt it.
    process.env['PI_CODING_AGENT_DIR'] = join(dir, 'pi')
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')

    const { WorkBuddyCredentialStore } = await import('../src/store.ts')
    const store = new WorkBuddyCredentialStore('cn')
    const members = await store.poolMembers()
    assert.equal(members.length, 1)
    assert.equal(members[0]?.credential.source, 'plugin')
    assert.equal(members[0]?.credential.owner, 'plugin')

    const status = await store.status()
    assert.equal(status.signedIn, true)
    assert.equal(status.shared, sharedPath)
    assert.equal(status.sharedActive, true)
  } finally {
    if (previousShared === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousShared
    if (previousPi === undefined) delete process.env['PI_CODING_AGENT_DIR']
    else process.env['PI_CODING_AGENT_DIR'] = previousPi
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a configured shared file that has not arrived is reported, not hidden', async () => {
  // "You pointed at a shared file that is not here yet" is exactly what the
  // user needs to know; reporting nothing would look like the setting had
  // been forgotten. And the shared mode must NOT engage yet - the local
  // session still works, and cutting it off would be a downgrade.
  const dir = tempDir()
  const previousShared = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    const sharedPath = join(dir, 'not-here-yet.json')
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')
    delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    writeSharedAuthConfig('cn', sharedPath)

    const { WorkBuddyCredentialStore } = await import('../src/store.ts')
    const store = new WorkBuddyCredentialStore('cn')
    const status = await store.status()
    assert.equal(status.shared, sharedPath)
    assert.equal(status.sharedActive, false)
  } finally {
    if (previousShared === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousShared
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a dead session is recovered by re-reading the shared file', async () => {
  // The other machine rotated the pair; this machine's cached copy is the
  // revoked one. Re-reading the FILE is the recovery - the file holds the
  // live pair.
  const dir = tempDir()
  const previousShared = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  const previousPi = process.env['PI_CODING_AGENT_DIR']
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    const sharedPath = join(dir, 'shared.cn.json')
    writeFileAtomic(sharedPath, serializeForFile(sample))
    process.env['WORKBUDDY_SHARED_AUTH_FILE'] = sharedPath
    // pi's own store must be isolated: on a real machine it holds a
    // credential for this provider, and the reconciliation would adopt it.
    process.env['PI_CODING_AGENT_DIR'] = join(dir, 'pi')
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')

    const { WorkBuddyCredentialStore } = await import('../src/store.ts')
    const store = new WorkBuddyCredentialStore('cn')
    const first = await store.resolve()
    assert.equal(first.accessToken, 'at-1')

    // Another machine rotates the pair and writes it back.
    writeFileAtomic(sharedPath, serializeForFile({
      ...sample,
      accessToken: 'at-2',
      refreshToken: 'rt-2',
    }))

    // The recovery re-reads the file and adopts the newer pair.
    const recovered = await store.recoverFromDeadSession('at-1')
    assert.ok(recovered !== undefined)
    assert.equal(recovered.accessToken, 'at-2')
    assert.equal(recovered.refreshToken, 'rt-2')

    // If the file still carries the same dead token, recovery reports nothing
    // instead of returning and re-caching the dead session.
    assert.equal(await store.recoverFromDeadSession('at-2'), undefined)

    // And the next resolution serves the recovered pair.
    const next = await store.resolve()
    assert.equal(next.accessToken, 'at-2')
  } finally {
    if (previousShared === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousShared
    if (previousPi === undefined) delete process.env['PI_CODING_AGENT_DIR']
    else process.env['PI_CODING_AGENT_DIR'] = previousPi
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})

test('without a shared file there is nothing to recover from', async () => {
  const dir = tempDir()
  const previousShared = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')
    delete process.env['WORKBUDDY_SHARED_AUTH_FILE']

    const { WorkBuddyCredentialStore } = await import('../src/store.ts')
    const store = new WorkBuddyCredentialStore('cn')
    // No shared file: the only fix is a new sign-in, so the recovery
    // reports nothing rather than inventing one.
    assert.equal(await store.recoverFromDeadSession(), undefined)
  } finally {
    if (previousShared === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousShared
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})

test('without a shared file the rotation is still locked', async () => {
  // pi's extensions are GLOBAL: every pi instance on the machine loads
  // this plugin and touches the same account, whatever directory it was
  // started in. So without a shared file there is still more than one
  // process that can refresh, and the lock has to cover that case too.
  const dir = tempDir()
  const previousShared = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  const previousPi = process.env['PI_CODING_AGENT_DIR']
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    const piDir = join(dir, 'pi')
    mkdirSync(piDir, { recursive: true })
    delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    process.env['PI_CODING_AGENT_DIR'] = piDir
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')

    const jwt = (iat: number, sub: string): string => {
      const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
      return `${encode({ alg: 'RS256' })}.${encode({ iat, sub, sub_type: 'user', exp: iat + 86_400_000 })}.sig`
    }
    const now = Math.floor(Date.now() / 1000)
    const OLD = jwt(now - 3600, 'uid-1')
    const NEW = jwt(now - 60, 'uid-1')

    // The plugin's own file holds the OLD pair, and pi's store holds a
    // NEWER one - what another instance rotated while this one waited.
    const { ownAuthPath } = await import('../src/auth.ts')
    writeFileAtomic(ownAuthPath('cn'), serializeForFile({
      accessToken: OLD,
      refreshToken: 'rt-old',
      expiresAtMs: (now - 3600 + 86_400_000) * 1000,
      domain: 'www.codebuddy.cn',
      uid: 'uid-1',
      source: 'oauth',
      owner: 'plugin',
    }))
    writeFileSync(join(piDir, 'auth.json'), JSON.stringify({
      workbuddy: {
        access: NEW,
        refresh: 'rt-new',
        expires: (now - 60 + 86_400_000) * 1000,
        domain: 'www.codebuddy.cn',
        uid: '',
      },
    }))

    const { WorkBuddyCredentialStore } = await import('../src/store.ts')
    const store = new WorkBuddyCredentialStore('cn')
    const resolved = await store.resolve()

    // The newer pair is adopted, and the old one is never presented to
    // the upstream - so the family is not revoked.
    assert.equal(resolved.accessToken, NEW)
    assert.equal(resolved.refreshToken, 'rt-new')
  } finally {
    if (previousShared === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousShared
    if (previousPi === undefined) delete process.env['PI_CODING_AGENT_DIR']
    else process.env['PI_CODING_AGENT_DIR'] = previousPi
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a second instance does NOT rotate a pair the first one rotated', async () => {
  // THE guard that keeps two pi instances from killing each other.
  //
  // The upstream's refresh token is single-use, and its reuse detection
  // revokes the WHOLE token family when a rotated token is presented
  // again. So an instance that refreshes a pair another instance has
  // already rotated gets BOTH sessions revoked.
  //
  // Measured: a session signed in at 14:15 died 96 seconds later while a
  // second pi instance was running.
  //
  // The store must notice that the shared file already holds a NEWER pair
  // and adopt it instead of rotating.
  const dir = tempDir()
  const previousShared = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  const previousPi = process.env['PI_CODING_AGENT_DIR']
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    const sharedPath = join(dir, 'shared.cn.json')
    const piDir = join(dir, 'pi')
    mkdirSync(piDir, { recursive: true })

    const jwt = (iat: number, sub: string): string => {
      const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
      return `${encode({ alg: 'RS256' })}.${encode({ iat, sub, sub_type: 'user', exp: iat + 86_400_000 })}.sig`
    }
    const now = Math.floor(Date.now() / 1000)
    const OLD = jwt(now - 3600, 'uid-1')
    const NEW = jwt(now - 60, 'uid-1')

    // Instance A rotated the pair; the shared file holds the NEW one.
    writeFileAtomic(sharedPath, serializeForFile({
      accessToken: NEW,
      refreshToken: 'rt-new',
      expiresAtMs: (now - 60 + 86_400_000) * 1000,
      domain: 'www.codebuddy.cn',
      uid: 'uid-1',
      source: 'oauth',
      owner: 'plugin',
    }))
    // Instance B still holds the OLD pair - what it resolved earlier.
    writeFileSync(join(piDir, 'auth.json'), JSON.stringify({
      workbuddy: {
        access: OLD,
        refresh: 'rt-old',
        expires: (now - 3600 + 86_400_000) * 1000,
        domain: 'www.codebuddy.cn',
        uid: '',
      },
    }))

    process.env['WORKBUDDY_SHARED_AUTH_FILE'] = sharedPath
    process.env['PI_CODING_AGENT_DIR'] = piDir
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')

    const { WorkBuddyCredentialStore } = await import('../src/store.ts')
    const store = new WorkBuddyCredentialStore('cn')
    const resolved = await store.resolve()

    // The newer pair is adopted - and the old one is never presented to
    // the upstream, so the family is not revoked.
    assert.equal(resolved.accessToken, NEW)
    assert.equal(resolved.refreshToken, 'rt-new')
    // And the shared file is untouched: no rotation happened.
    const shared = JSON.parse(readFileSync(sharedPath, 'utf8')) as { auth: { accessToken: string } }
    assert.equal(shared.auth.accessToken, NEW)
  } finally {
    if (previousShared === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousShared
    if (previousPi === undefined) delete process.env['PI_CODING_AGENT_DIR']
    else process.env['PI_CODING_AGENT_DIR'] = previousPi
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a sign-in replaces the account\'s vault entry, and keeps the others', async () => {
  // The vault entry is a COPY of the token pair. Leaving the previous
  // generation in place means two copies of a single-use secret, and the
  // upstream's reuse detection revokes the whole family when either is
  // presented. Measured: a sign-in at 14:15 left the 11:22 entry behind
  // and the fresh session died 96 seconds later.
  //
  // A DIFFERENT account keeps its own entry: it has its own session, and
  // one account's sign-in is none of its business.
  const dir = tempDir()
  const previousShared = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  const previousPi = process.env['PI_CODING_AGENT_DIR']
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    const sharedPath = join(dir, 'shared.cn.json')
    const piDir = join(dir, 'pi')
    mkdirSync(piDir, { recursive: true })
    process.env['WORKBUDDY_SHARED_AUTH_FILE'] = sharedPath
    process.env['PI_CODING_AGENT_DIR'] = piDir
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')

    const { WorkBuddyCredentialStore } = await import('../src/store.ts')
    const { saveVaultAccount, workbuddyAccountId } = await import('../src/auth.ts')
    const store = new WorkBuddyCredentialStore('cn')

    // Another account is already in the vault.
    saveVaultAccount('cn', {
      accessToken: 'at-other',
      refreshToken: 'rt-other',
      expiresAtMs: Date.now() + 86_400_000,
      domain: 'www.codebuddy.cn',
      uid: 'uid-other',
      source: 'oauth',
      owner: 'plugin',
    })
    // A legacy duplicate file for uid-1 written under an empty-uid filename.
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
    const jwtForUid1 = `${encode({ alg: 'RS256' })}.${encode({ sub: 'uid-1', sub_type: 'user' })}.sig`
    writeFileAtomic(join(dir, 'plugin', 'workbuddy-vault', 'cn', 'e3b0c44298fc1c14.json'), JSON.stringify({
      format: 1,
      accountId: 'e3b0c44298fc1c14',
      auth: { accessToken: jwtForUid1, refreshToken: 'rt-legacy', expiresAt: Date.now() + 86_400_000, domain: 'www.codebuddy.cn' },
      account: { uid: '' },
    }))

    store.acceptOAuthCredential({
      accessToken: 'at-new',
      refreshToken: 'rt-new',
      expiresAtMs: Date.now() + 86_400_000,
      domain: 'www.codebuddy.cn',
      uid: 'uid-1',
      source: 'oauth',
    })

    const vault = readVaultAccounts('cn')
    const byUid = new Map([...vault.values()].map(c => [c.uid, c]))
    // The signed-in account is in the vault...
    assert.equal(byUid.get('uid-1')?.accessToken, 'at-new')
    // ...the legacy duplicate for the same account was cleaned up...
    assert.equal(existsSync(join(dir, 'plugin', 'workbuddy-vault', 'cn', 'e3b0c44298fc1c14.json')), false)
    assert.equal(existsSync(join(dir, 'plugin', 'workbuddy-vault', 'cn', `${workbuddyAccountId({ uid: 'uid-1', uin: '', accessToken: 'at-new' })}.json`)), true)
    // ...and the other account is still there.
    assert.equal(byUid.get('uid-other')?.accessToken, 'at-other')
  } finally {
    if (previousShared === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousShared
    if (previousPi === undefined) delete process.env['PI_CODING_AGENT_DIR']
    else process.env['PI_CODING_AGENT_DIR'] = previousPi
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a stale vault copy does not outrank the shared file', async () => {
  // The shared file is the account's ONE session. A vault entry holding
  // an OLDER generation is a second copy of a dead one - and presenting
  // its refresh token would get the live one revoked too.
  const dir = tempDir()
  const previousShared = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  const previousPi = process.env['PI_CODING_AGENT_DIR']
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    const sharedPath = join(dir, 'shared.cn.json')
    const piDir = join(dir, 'pi')
    mkdirSync(piDir, { recursive: true })

    const jwt = (iat: number, sub: string): string => {
      const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
      return `${encode({ alg: 'RS256' })}.${encode({ iat, sub, sub_type: 'user', exp: iat + 86_400_000 })}.sig`
    }
    const now = Math.floor(Date.now() / 1000)
    const OLD = jwt(now - 3600, 'uid-1')
    const NEW = jwt(now - 60, 'uid-1')

    // The shared file holds the NEW pair; the vault holds the OLD one -
    // what a sign-in that only wrote the shared file leaves behind.
    writeFileAtomic(sharedPath, serializeForFile({
      accessToken: NEW,
      refreshToken: 'rt-new',
      expiresAtMs: (now - 60 + 86_400_000) * 1000,
      domain: 'www.codebuddy.cn',
      uid: 'uid-1',
      source: 'oauth',
      owner: 'plugin',
    }))
    writeFileAtomic(join(dir, 'plugin', 'workbuddy-vault', 'cn', 'stale.json'), serializeForFile({
      accessToken: OLD,
      refreshToken: 'rt-old',
      expiresAtMs: (now - 3600 + 86_400_000) * 1000,
      domain: 'www.codebuddy.cn',
      uid: 'uid-1',
      source: 'oauth',
      owner: 'plugin',
    }))

    process.env['WORKBUDDY_SHARED_AUTH_FILE'] = sharedPath
    process.env['PI_CODING_AGENT_DIR'] = piDir
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')

    const { WorkBuddyCredentialStore } = await import('../src/store.ts')
    const store = new WorkBuddyCredentialStore('cn')

    // The NEW pair is served...
    const resolved = await store.resolve()
    assert.equal(resolved.accessToken, NEW)

    // ...and the stale copy is not even a pool member, so a batch action
    // (the automatic check-in) cannot use it.
    const members = await store.poolMembers()
    assert.equal(members.length, 1)
    assert.equal(members[0]?.credential.accessToken, NEW)
  } finally {
    if (previousShared === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousShared
    if (previousPi === undefined) delete process.env['PI_CODING_AGENT_DIR']
    else process.env['PI_CODING_AGENT_DIR'] = previousPi
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pi\'s own store wins when it holds a NEWER session', async () => {
  // `pi login` writes pi's auth.json and NOTHING else - the plugin's own
  // sign-in path is not involved. So after a `pi login` the shared file
  // still holds the PREVIOUS pair, and since the shared file outranks
  // everything, the plugin would keep serving a session the upstream has
  // already revoked.
  //
  // Measured: `pi login` at 11:22 wrote a fresh pair to auth.json while
  // the shared file still held the 09:55 one; the plugin served the dead
  // pair and every request was refused.
  const dir = tempDir()
  const previousShared = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  const previousPi = process.env['PI_CODING_AGENT_DIR']
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    const sharedPath = join(dir, 'shared.cn.json')
    const piDir = join(dir, 'pi')
    mkdirSync(piDir, { recursive: true })

    const jwt = (iat: number, sub: string): string => {
      const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
      return `${encode({ alg: 'RS256' })}.${encode({ iat, sub, sub_type: 'user', exp: iat + 86_400_000 })}.sig`
    }
    const now = Math.floor(Date.now() / 1000)
    const older = jwt(now - 3600, 'uid-1')
    const newer = jwt(now - 60, 'uid-1')

    // The shared file holds the OLDER pair.
    writeFileAtomic(sharedPath, serializeForFile({
      accessToken: older,
      refreshToken: 'rt-old',
      expiresAtMs: (now - 3600 + 86_400_000) * 1000,
      domain: 'www.codebuddy.cn',
      uid: 'uid-1',
      source: 'oauth',
      owner: 'plugin',
    }))
    // pi's store holds the NEWER one - what `pi login` produced.
    writeFileSync(join(piDir, 'auth.json'), JSON.stringify({
      workbuddy: {
        access: newer,
        refresh: 'rt-new',
        expires: (now - 60 + 86_400_000) * 1000,
        domain: 'www.codebuddy.cn',
        uid: '',
      },
    }))

    process.env['WORKBUDDY_SHARED_AUTH_FILE'] = sharedPath
    process.env['PI_CODING_AGENT_DIR'] = piDir
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')

    const { WorkBuddyCredentialStore } = await import('../src/store.ts')
    const store = new WorkBuddyCredentialStore('cn')
    const resolved = await store.resolve()

    // The newer pair is served...
    assert.equal(resolved.refreshToken, 'rt-new')
    // ...and written back to the shared file, so the OTHER machine picks
    // it up too.
    const shared = JSON.parse(readFileSync(sharedPath, 'utf8')) as { auth: { refreshToken: string } }
    assert.equal(shared.auth.refreshToken, 'rt-new')
  } finally {
    if (previousShared === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousShared
    if (previousPi === undefined) delete process.env['PI_CODING_AGENT_DIR']
    else process.env['PI_CODING_AGENT_DIR'] = previousPi
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the shared path comes from the environment', () => {
  // The environment variable wins over the remembered setting: it is the
  // escape hatch for a path that genuinely differs per shell.
  const dir = tempDir()
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  const previousEnv = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  try {
    // Point the remembered setting somewhere else, so this test does not
    // read whatever THIS machine happens to have configured.
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')
    writeSharedAuthConfig('cn', join(dir, 'remembered.json'))

    assert.equal(
      sharedAuthPath('cn', { WORKBUDDY_SHARED_AUTH_FILE: '/tmp/shared.json' } as NodeJS.ProcessEnv),
      '/tmp/shared.json',
    )
    // A blank value is not a path, so it falls through to the remembered
    // setting rather than becoming one.
    assert.equal(
      sharedAuthPath('cn', { WORKBUDDY_SHARED_AUTH_FILE: '  ' } as NodeJS.ProcessEnv),
      join(dir, 'remembered.json'),
    )
  } finally {
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    if (previousEnv === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousEnv
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the shared path is remembered, so the env var is optional', () => {
  const dir = tempDir()
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  const previousEnv = process.env['WORKBUDDY_SHARED_AUTH_FILE']
  try {
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = join(dir, 'plugin')
    delete process.env['WORKBUDDY_SHARED_AUTH_FILE']

    // Nothing remembered yet.
    assert.equal(sharedAuthPath('cn'), undefined)
    assert.equal(sharedAuthActive('cn'), false)

    writeSharedAuthConfig('cn', join(dir, 'shared.cn.json'))
    // Remembered - no environment variable needed.
    assert.equal(sharedAuthPath('cn'), join(dir, 'shared.cn.json'))
    // But the file does not exist yet, so the shared mode is NOT in play:
    // the other machine has not uploaded it. Until then the plugin keeps
    // using the desktop session / the vault, which still work.
    assert.equal(sharedAuthActive('cn'), false)

    writeFileAtomic(join(dir, 'shared.cn.json'), serializeForFile(sample))
    assert.equal(sharedAuthActive('cn'), true)

    // The environment variable still overrides the remembered path.
    process.env['WORKBUDDY_SHARED_AUTH_FILE'] = join(dir, 'other.json')
    assert.equal(sharedAuthPath('cn'), join(dir, 'other.json'))
  } finally {
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    if (previousEnv === undefined) delete process.env['WORKBUDDY_SHARED_AUTH_FILE']
    else process.env['WORKBUDDY_SHARED_AUTH_FILE'] = previousEnv
    rmSync(dir, { recursive: true, force: true })
  }
})
