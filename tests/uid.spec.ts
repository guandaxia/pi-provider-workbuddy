/**
 * The user id, when the profile endpoint does not give one.
 *
 * The OAuth account endpoint answers with nothing on the current upstream
 * (it replies `12151:not choose login account` for ANY credential), so the
 * plugin never learns the uid from the profile. The TOKEN carries it: the
 * access token is a JWT whose `sub` claim is the user id.
 *
 * Without it the plugin sends `X-No-User-Id: 1` instead of `X-User-Id` -
 * a shape no real client sends - and every account that shares one session
 * collapses onto the same (empty) id, so two different accounts become one
 * in the account pool.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseWorkBuddyAuth, uidFromAccessToken, workbuddyAccountId } from '../src/auth.ts'

/** Build a JWT with the given payload (unsigned - it is only read). */
function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.signature`
}

test('the uid comes from the token when the profile has none', () => {
  const token = jwt({ sub: 'badba96b-ed73-4c7a-8793-ae687b5fce3a', sub_type: 'user' })
  assert.equal(uidFromAccessToken(token), 'badba96b-ed73-4c7a-8793-ae687b5fce3a')
})

test('a token without a usable sub yields no uid', () => {
  assert.equal(uidFromAccessToken(jwt({})), undefined)
  assert.equal(uidFromAccessToken(jwt({ sub: '' })), undefined)
  // A non-user subject is not a user id.
  assert.equal(uidFromAccessToken(jwt({ sub: 'svc-1', sub_type: 'service' })), undefined)
  // Not a JWT at all.
  assert.equal(uidFromAccessToken('not-a-jwt'), undefined)
  assert.equal(uidFromAccessToken('a.b'), undefined)
  // Base64 that is not JSON.
  assert.equal(uidFromAccessToken(`x.${Buffer.from('not json').toString('base64url')}.y`), undefined)
})

test('a credential with an empty uid falls back to the token', () => {
  const token = jwt({ sub: 'uid-from-token', sub_type: 'user' })
  const credential = parseWorkBuddyAuth(
    JSON.stringify({
      format: 1,
      auth: { accessToken: token, refreshToken: 'rt', expiresAt: 1, domain: 'www.codebuddy.cn' },
      account: { uid: '' },
    }),
    'oauth',
    '/tmp/vault/x.json',
  )
  assert.ok(credential !== undefined)
  assert.equal(credential.uid, 'uid-from-token')
})

test('an explicit uid in the document wins over the token', () => {
  const token = jwt({ sub: 'uid-from-token', sub_type: 'user' })
  const credential = parseWorkBuddyAuth(
    JSON.stringify({
      auth: { accessToken: token, refreshToken: 'rt', expiresAt: 1, domain: 'www.workbuddy.cn' },
      account: { uid: 'uid-from-document' },
    }),
    'desktop',
    '/tmp/workbuddy-desktop.info',
  )
  assert.ok(credential !== undefined)
  assert.equal(credential.uid, 'uid-from-document')
})

test('two accounts without a uid do not collapse onto one id', () => {
  // The empty string hashes to one value, so two such accounts would share
  // a vault file and one would shadow the other. The access token is the
  // basis instead: unique per session, and the hash keeps it opaque.
  const a = workbuddyAccountId({ uin: '', uid: '', accessToken: 'token-a' })
  const b = workbuddyAccountId({ uin: '', uid: '', accessToken: 'token-b' })
  assert.notEqual(a, b)
  // The id stays opaque: it is a hash, not the identifier.
  assert.match(a, /^[0-9a-f]{16}$/)
  assert.equal(a.includes('token-a'), false)
})

test('the id is stable for the same account', () => {
  const uid = 'badba96b-ed73-4c7a-8793-ae687b5fce3a'
  assert.equal(
    workbuddyAccountId({ uin: '', uid, accessToken: 'token-a' }),
    workbuddyAccountId({ uin: '', uid, accessToken: 'token-b' }),
  )
})

test('one account has one id across sources', () => {
  // The desktop file carries a `uin`; the vault entry (signed in via OAuth)
  // does not. Both describe the SAME account, so they must not get two
  // ids - the pool would then treat one account as two, bill both, and
  // rotate between two copies of the same session.
  const uid = 'badba96b-ed73-4c7a-8793-ae687b5fce3a'
  const fromDesktop = workbuddyAccountId({ uin: '330108035821', uid, accessToken: 'token-a' })
  const fromVault = workbuddyAccountId({ uin: '', uid, accessToken: 'token-b' })
  assert.equal(fromDesktop, fromVault)
})

test('a credential with no uid falls back to the uin', () => {
  const a = workbuddyAccountId({ uin: '330108035821', uid: '', accessToken: 'token-a' })
  const b = workbuddyAccountId({ uin: '330108035821', uid: '', accessToken: 'token-b' })
  assert.equal(a, b)
  assert.match(a, /^[0-9a-f]{16}$/)
})
