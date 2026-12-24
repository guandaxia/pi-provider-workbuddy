/**
 * The transfer file: what it carries, and who may renew what it carries.
 *
 * The exported file is the account - a live access token AND a live refresh
 * token. The imported copy is therefore READ-ONLY for the plugin: the
 * refresh token in it belongs to the session that issued it (usually another
 * machine's), and the upstream's refresh token is single-use, so rotating it
 * here would log that other session out.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  credentialOfTransferRecord,
  exportTransferFile,
  parseTransferFile,
} from '../src/transfer.ts'
import { isRenewableCredentialOwner } from '../src/credential-owner.ts'

test('a bare array is a transfer file', () => {
  const records = parseTransferFile(JSON.stringify([
    { access_token: 'at', refresh_token: 'rt', uid: 'u', domain: 'www.workbuddy.cn' },
  ]))
  assert.equal(records.length, 1)
})

test('the wrappers sibling tools emit are accepted', () => {
  for (const key of ['accounts', 'data', 'records']) {
    const records = parseTransferFile(JSON.stringify({
      [key]: [{ access_token: 'at', uid: 'u', domain: 'www.workbuddy.cn' }],
    }))
    assert.equal(records.length, 1, `wrapper ${key}`)
  }
})

test('a file of the wrong shape says what it found', () => {
  // "must be a JSON array" leaves the user with nothing to act on.
  assert.throws(() => parseTransferFile('{"foo": 1}'), /必须是一个账号记录的 JSON 数组/)
  assert.throws(() => parseTransferFile('not json'), /不是合法的 JSON/)
})

test('a record without an access token yields no credential', () => {
  const credential = credentialOfTransferRecord({ refresh_token: 'rt', domain: 'www.workbuddy.cn' }, 'cn')
  assert.equal(credential, undefined)
})

test('a record for the other region yields no credential', () => {
  // The two regions are separate accounts; a CN gateway would refuse a
  // global token with an HTML 401.
  const credential = credentialOfTransferRecord(
    { access_token: 'at', uid: 'u', domain: 'www.workbuddy.ai' },
    'cn',
  )
  assert.equal(credential, undefined)
})

test('an imported credential is read-only', () => {
  const credential = credentialOfTransferRecord(
    { access_token: 'at', refresh_token: 'rt', uid: 'u', domain: 'www.workbuddy.cn', expiresAt: 1800000000000 },
    'cn',
  )
  assert.ok(credential !== undefined)
  assert.equal(credential.owner, 'import')
  assert.equal(isRenewableCredentialOwner(credential.owner!), false)
})

test('an expiry in seconds is read as milliseconds', () => {
  // The transfer contract is milliseconds, but some tools write seconds.
  const seconds = credentialOfTransferRecord(
    { access_token: 'at', uid: 'u', domain: 'www.workbuddy.cn', expiresAt: 1800000000 },
    'cn',
  )
  assert.ok(seconds !== undefined)
  assert.equal(seconds.expiresAtMs, 1800000000000)
})

test('export round-trips through import', () => {
  const exported = exportTransferFile('cn', [{
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs: 1800000000000,
    domain: 'www.workbuddy.cn',
    uid: 'u',
    source: 'oauth',
    owner: 'plugin',
  }])
  const records = parseTransferFile(exported)
  const credential = credentialOfTransferRecord(records[0]!, 'cn')
  assert.ok(credential !== undefined)
  assert.equal(credential.accessToken, 'at')
  assert.equal(credential.refreshToken, 'rt')
  assert.equal(credential.expiresAtMs, 1800000000000)
  assert.equal(credential.domain, 'www.workbuddy.cn')
  assert.equal(credential.uid, 'u')
})
