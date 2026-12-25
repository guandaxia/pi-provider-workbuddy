/**
 * Does the pool actually rotate, and does it refuse to rotate where it must?
 *
 * The upstream is replaced by a stub that answers whatever the test asks
 * for, so the decision can be observed without spending real quota.
 *
 * The stub answers the FIRST account with a failure and the second with a
 * normal stream; the test then reads off which accounts were tried.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { shouldRotateOn } from '../src/pool.ts'
import { createWorkBuddyStream } from '../src/stream.ts'
import type { PoolResolver } from '../src/stream.ts'
import type { WorkBuddyCredential } from '../src/store.ts'

function credential(id: string): WorkBuddyCredential {
  return {
    accessToken: `token-${id}`,
    refreshToken: '',
    expiresAtMs: 0,
    domain: 'www.codebuddy.cn',
    uid: id,
    source: 'oauth',
    filePath: '(test)',
  }
}

/** The model shape pi-ai needs: `input` and `baseUrl` are both read. */
const MODEL = {
  id: 'm',
  provider: 'workbuddy',
  api: 'workbuddy-api',
  name: 'm',
  reasoning: false,
  baseUrl: 'https://copilot.tencent.com',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
} as any

const CONTEXT = {
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] },
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  ],
} as any

async function attempt(
  failingStatus: number,
  failingBody: string,
): Promise<{ tried: string[], recorded: string[], error?: string }> {
  const tried: string[] = []
  const recorded: string[] = []

  const members = [
    { id: 'a', credential: credential('a'), expiresAtMs: 0 },
    { id: 'b', credential: credential('b'), expiresAtMs: 0 },
  ]

  const resolver: PoolResolver = {
    async candidates() { return members },
    recordFailure(id, kind) { recorded.push(`${id}:${kind}`) },
    clearFailure() {},
  }

  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_input: any, init?: any) => {
    const auth = new Headers(init?.headers).get('Authorization') ?? ''
    const which = auth.includes('token-a') ? 'a' : 'b'
    tried.push(which)
    if (which === 'a') {
      return new Response(failingBody, {
        status: failingStatus,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )
  }) as typeof fetch

  try {
    const stream = createWorkBuddyStream(async () => members[0]!.credential, resolver)
    const out = stream(MODEL, CONTEXT, {})
    let error: string | undefined
    for await (const ev of out) {
      if (ev.type === 'error') error = ev.error.errorMessage
    }
    return { tried, recorded, ...(error === undefined ? {} : { error }) }
  } finally {
    globalThis.fetch = originalFetch
  }
}

test('an account-level failure moves to the next account', async () => {
  // 401 - the session died. Another account may well be signed in.
  const result = await attempt(401, JSON.stringify({ code: 12153, msg: 'session expired' }))
  assert.deepEqual(result.tried, ['a', 'b'], 'the second account must be tried')
  assert.deepEqual(result.recorded, ['a:session_dead'], 'the failure must be recorded against the account')
})

test('a rate limit moves to the next account', async () => {
  const result = await attempt(429, JSON.stringify({ code: 6004, msg: 'rate limited' }))
  assert.deepEqual(result.tried, ['a', 'b'])
})

test('a request-level failure does NOT move to the next account', async () => {
  // 400 - the request itself is invalid. Every account answers the same.
  const result = await attempt(400, JSON.stringify({ code: 1, msg: 'bad request' }))
  assert.deepEqual(result.tried, ['a'], 'the second account must NOT be tried')
  assert.deepEqual(result.recorded, [], 'a request-level failure must not be recorded against the account')
  assert.ok(result.error !== undefined, 'the failure must be reported')
})

test('a channel rejection does NOT move to the next account', async () => {
  // 11128 - the gateway matched the opening of the system message. Every
  // account sends that same opening.
  const result = await attempt(400, JSON.stringify({ code: 11128, msg: 'unapproved channel' }))
  assert.deepEqual(result.tried, ['a'], 'the second account must NOT be tried')
})

test('a queue does NOT move to the next account', async () => {
  // 6020 - the platform-wide queue in front of the model. The next account
  // joins the SAME queue at the SAME position.
  const result = await attempt(429, JSON.stringify({ code: 6020, msg: 'queued', data: { queue_position: 5 } }))
  assert.deepEqual(result.tried, ['a'], 'the second account must NOT be tried')
})

test('the four request-level kinds never rotate', () => {
  for (const kind of ['client', 'model_busy', 'model_queue', 'channel_reject']) {
    assert.equal(shouldRotateOn(kind), false)
  }
})

test('a successful request clears a recorded failure on the serving account', async () => {
  const cleared: string[] = []
  const members = [
    {
      id: 'a',
      credential: credential('a'),
      expiresAtMs: 0,
      failure: { kind: 'transport' as const, untilMs: Date.now() + 60_000, atMs: Date.now() },
    },
    { id: 'b', credential: credential('b'), expiresAtMs: 0 },
  ]
  const resolver: PoolResolver = {
    async candidates() { return members },
    recordFailure() {},
    clearFailure(id) { cleared.push(id) },
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(
    'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )) as typeof fetch
  try {
    const stream = createWorkBuddyStream(async () => members[0]!.credential, resolver)
    for await (const _ev of stream(MODEL, CONTEXT, {})) {
      // drain
    }
    assert.deepEqual(cleared, ['a'])
  } finally {
    globalThis.fetch = originalFetch
  }
})
