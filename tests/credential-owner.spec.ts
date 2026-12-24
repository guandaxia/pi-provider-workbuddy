/**
 * Who may renew a credential, and which credential serves.
 *
 * Two upstream facts drive this file, and both were measured:
 *
 *   1. The refresh token is SINGLE-USE. Presenting it yields a new one and
 *      invalidates the old one. A refresh token read out of the desktop
 *      app's file IS the desktop app's refresh token, so renewing it here
 *      logs the desktop app out (`12153 invalid_grant`).
 *   2. The upstream keeps ONE active session per account per channel.
 *      Signing in on a second machine revokes the first one's session -
 *      measured: a `/login` on macOS made the Windows desktop app's stored
 *      token answer 401 while its `expiresAt` still read 2027-01-20.
 *
 * So a credential the plugin did not issue is READ-ONLY for the plugin, and
 * an explicitly chosen session outranks a desktop file that happens to
 * describe the same account.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  isAuthoritativeVaultOwner,
  isReadOnlyCredentialOwner,
  isRenewableCredentialOwner,
  ownerOfSource,
} from '../src/credential-owner.ts'
import { parseWorkBuddyAuth } from '../src/auth.ts'

test('only the plugin\'s own session may be renewed', () => {
  assert.equal(isRenewableCredentialOwner('plugin'), true)
  assert.equal(isRenewableCredentialOwner('desktop'), false)
  assert.equal(isRenewableCredentialOwner('import'), false)
  assert.equal(isRenewableCredentialOwner('unknown'), false)
})

test('everything but the plugin\'s own session is read-only', () => {
  assert.equal(isReadOnlyCredentialOwner('desktop'), true)
  assert.equal(isReadOnlyCredentialOwner('import'), true)
  assert.equal(isReadOnlyCredentialOwner('unknown'), true)
  assert.equal(isReadOnlyCredentialOwner('plugin'), false)
})

test('an explicit session outranks a desktop file', () => {
  assert.equal(isAuthoritativeVaultOwner('plugin'), true)
  assert.equal(isAuthoritativeVaultOwner('import'), true)
  assert.equal(isAuthoritativeVaultOwner('desktop'), false)
  assert.equal(isAuthoritativeVaultOwner('unknown'), false)
})

test('the owner follows the file the credential came from', () => {
  assert.equal(ownerOfSource('plugin'), 'plugin')
  assert.equal(ownerOfSource('oauth'), 'plugin')
  assert.equal(ownerOfSource('desktop'), 'desktop')
  assert.equal(ownerOfSource('env'), 'unknown')
})

test('a desktop file\'s credential belongs to the desktop app', () => {
  // The file is READ, but the session in it is the desktop app's. If this
  // ever read "plugin", the plugin would renew it and log the app out.
  const credential = parseWorkBuddyAuth(
    JSON.stringify({
      auth: { accessToken: 'at', refreshToken: 'rt', expiresAt: 1, domain: 'www.workbuddy.cn' },
      account: { uid: 'u' },
    }),
    'desktop',
    '/tmp/workbuddy-desktop.info',
  )
  assert.ok(credential !== undefined)
  assert.equal(credential.owner, 'desktop')
  assert.equal(isRenewableCredentialOwner(credential.owner!), false)
})

test('a vault entry keeps the owner it was written with', () => {
  // An imported credential must stay read-only after a restart: the owner
  // travels with the document, it is not re-derived from the file name.
  const credential = parseWorkBuddyAuth(
    JSON.stringify({
      format: 1,
      owner: 'import',
      auth: { accessToken: 'at', refreshToken: 'rt', expiresAt: 1, domain: 'www.workbuddy.cn' },
      account: { uid: 'u' },
    }),
    'oauth',
    '/tmp/vault/u.json',
  )
  assert.ok(credential !== undefined)
  assert.equal(credential.owner, 'import')
  assert.equal(isRenewableCredentialOwner(credential.owner!), false)
})

test('a vault entry with no owner falls back to its source', () => {
  // A legacy entry written before the owner existed: the file it lives in
  // is the plugin's own vault, but the session cannot be proven. Untrusted
  // means read-only.
  const credential = parseWorkBuddyAuth(
    JSON.stringify({
      auth: { accessToken: 'at', refreshToken: 'rt', expiresAt: 1, domain: 'www.workbuddy.cn' },
      account: { uid: 'u' },
    }),
    'oauth',
    '/tmp/vault/u.json',
  )
  assert.ok(credential !== undefined)
  assert.equal(credential.owner, 'plugin')
})
