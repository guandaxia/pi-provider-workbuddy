/**
 * OAuth profile lookup fallback and catalog identity headers.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { oauthPoll, oauthStart } from '../src/oauth.ts'
import { WorkBuddyUpstreamClient, classifyUpstreamError, failureMessage } from '../src/client.ts'
import { chatHeadersFor } from '../src/wire.ts'
import { APP_CHANNEL_UA, CATALOG_CLI_UA, isGatewayAuthRejection } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/store.ts'

test('oauth tries /v2/plugin/account before /v2/plugin/login/account', async () => {
  const seen: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    seen.push(url)
    if (url.includes('/auth/state')) {
      return new Response(JSON.stringify({ code: 0, data: { state: 's1', authUrl: 'https://example.com/auth' } }), { status: 200 })
    }
    if (url.includes('/auth/token')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { accessToken: 'tok-1', refreshToken: 'rt-1', domain: 'www.codebuddy.cn', expiresIn: 3600 },
      }), { status: 200 })
    }
    if (url.endsWith('/v2/plugin/account')) {
      return new Response(JSON.stringify({ code: 0, data: { uid: 'u-from-account', nickname: 'Alice' } }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 12151, msg: 'not choose login account', data: {} }), { status: 200 })
  }) as typeof fetch
  try {
    const started = await oauthStart('cn')
    assert.ok('loginId' in started)
    const polled = await oauthPoll(started.loginId, 'cn')
    assert.equal(polled.done, true)
    assert.ok('account' in polled)
    assert.equal(polled.account.uid, 'u-from-account')
    assert.equal(polled.account.nickname, 'Alice')
    assert.equal(seen.some(u => u.endsWith('/v2/plugin/account')), true)
    assert.equal(seen.some(u => u.endsWith('/v2/plugin/login/account')), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('oauth falls back to /v2/plugin/login/account when /account has no uid', async () => {
  const seen: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    seen.push(url)
    if (url.includes('/auth/state')) {
      return new Response(JSON.stringify({ code: 0, data: { state: 's2', authUrl: 'https://example.com/auth' } }), { status: 200 })
    }
    if (url.includes('/auth/token')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { accessToken: 'tok-2', refreshToken: 'rt-2', domain: 'www.codebuddy.cn', expiresIn: 3600 },
      }), { status: 200 })
    }
    if (url.endsWith('/v2/plugin/account')) {
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    }
    if (url.endsWith('/v2/plugin/login/account')) {
      return new Response(JSON.stringify({ code: 0, data: { uid: 'u-legacy', nickname: 'Bob' } }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  try {
    const started = await oauthStart('cn')
    assert.ok('loginId' in started)
    const polled = await oauthPoll(started.loginId, 'cn')
    assert.equal(polled.done, true)
    assert.ok('account' in polled)
    assert.equal(polled.account.uid, 'u-legacy')
    assert.equal(polled.account.nickname, 'Bob')
    assert.equal(seen.some(u => u.endsWith('/v2/plugin/account')), true)
    assert.equal(seen.some(u => u.endsWith('/v2/plugin/login/account')), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchModels sends all identity headers together for enterprise accounts', async () => {
  const seen: Headers[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Headers(init?.headers))
    return new Response(JSON.stringify({
      code: 0,
      data: {
        models: [{ id: 'm1', name: 'M1', maxInputTokens: 1000, maxOutputTokens: 100 }],
        agents: [{ name: 'cli', models: ['m1'] }],
      },
    }), { status: 200 })
  }) as typeof fetch
  try {
    const client = new WorkBuddyUpstreamClient()
    const enterprise: WorkBuddyCredential = {
      accessToken: 'tok',
      refreshToken: '',
      expiresAtMs: 0,
      domain: 'www.codebuddy.cn',
      uid: 'uid-1',
      enterpriseId: 'ent-1',
      source: 'oauth',
    }
    await client.fetchModels(enterprise)
    assert.equal(seen[0]?.get('X-User-Id'), 'uid-1')
    assert.equal(seen[0]?.get('X-Enterprise-Id'), 'ent-1')
    assert.equal(seen[0]?.get('X-Tenant-Id'), 'ent-1')
    assert.equal(seen[0]?.get('X-Domain'), 'www.codebuddy.cn')

    // Without uid, enterprise headers must not be sent alone.
    await client.fetchModels({ ...enterprise, uid: '' })
    assert.equal(seen[1]?.get('X-User-Id'), null)
    assert.equal(seen[1]?.get('X-Enterprise-Id'), null)
    assert.equal(seen[1]?.get('X-Tenant-Id'), null)
    assert.equal(seen[1]?.get('X-Domain'), 'www.codebuddy.cn')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('global fetchModels merges CLI and app /v3/config rosters', async () => {
  const seenUAs: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    const ua = headers.get('User-Agent') ?? ''
    seenUAs.push(ua)
    assert.equal(headers.get('X-Product'), 'SaaS')
    assert.equal(headers.get('X-Requested-With'), 'XMLHttpRequest')
    assert.equal(headers.get('Connection'), 'close')
    const models = ua === CATALOG_CLI_UA
      ? [
          { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', maxInputTokens: 1000, maxOutputTokens: 100 },
          { id: 'shared', name: 'Shared', maxInputTokens: 1000, maxOutputTokens: 100 },
        ]
      : [
          { id: 'shared', name: 'Shared', maxInputTokens: 1000, maxOutputTokens: 100 },
          { id: 'app-only', name: 'App Only', maxInputTokens: 1000, maxOutputTokens: 100 },
        ]
    return new Response(JSON.stringify({ code: 0, data: { models } }), { status: 200 })
  }) as typeof fetch
  try {
    const client = new WorkBuddyUpstreamClient()
    const models = await client.fetchModels({
      accessToken: 'tok',
      refreshToken: '',
      expiresAtMs: 0,
      domain: 'www.workbuddy.ai',
      uid: 'u1',
      source: 'oauth',
    })
    assert.deepEqual(seenUAs, [CATALOG_CLI_UA, APP_CHANNEL_UA])
    assert.deepEqual(models.map(m => m.id), ['deepseek-v4.1-flash', 'shared', 'app-only'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('global fetchModels falls back when one channel fails', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const ua = new Headers(init?.headers).get('User-Agent') ?? ''
    if (ua === CATALOG_CLI_UA) return new Response('<html>openresty</html>', { status: 401 })
    return new Response(JSON.stringify({
      code: 0,
      data: { models: [{ id: 'app-only', name: 'App Only', maxInputTokens: 1000, maxOutputTokens: 100 }] },
    }), { status: 200 })
  }) as typeof fetch
  try {
    const client = new WorkBuddyUpstreamClient()
    const models = await client.fetchModels({
      accessToken: 'tok',
      refreshToken: '',
      expiresAtMs: 0,
      domain: 'www.workbuddy.ai',
      uid: 'u1',
      source: 'oauth',
    })
    assert.deepEqual(models.map(m => m.id), ['app-only'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('chat headers declare X-Private-Data: true', () => {
  const headers = chatHeadersFor({
    accessToken: 'tok',
    refreshToken: '',
    expiresAtMs: 0,
    domain: 'www.codebuddy.cn',
    uid: 'u1',
    source: 'oauth',
  })
  assert.equal(headers['X-Private-Data'], 'true')
})

test('gateway HTML 401/403 is classified as gateway_auth, not session_dead or client', () => {
  const html = '<html><head><title>401 Authorization Required</title></head><body><center>openresty</center></body></html>'
  assert.equal(isGatewayAuthRejection(401, html), true)
  assert.equal(isGatewayAuthRejection(403, 'APISIX error'), true)
  assert.equal(isGatewayAuthRejection(401, JSON.stringify({ code: 12153, msg: 'session expired' })), false)
  assert.equal(classifyUpstreamError(401, html), 'gateway_auth')
  assert.match(failureMessage('gateway_auth', 401, html), /网关边缘拒绝/)
  assert.equal(classifyUpstreamError(401, JSON.stringify({ code: 12153, msg: 'session expired' })), 'session_dead')
})
