/**
 * The chat request must go to the upstream's own chat path.
 *
 * The SDK's OpenAI client appends `/chat/completions` to the base URL it is
 * given, so the URL the plugin's fetch seam sees is
 * `<base>/chat/completions` - which is NOT where WorkBuddy serves chat.
 * The CN gateway answers that path with the web console's HTML page: a 200
 * carrying no SSE frames, no `finish_reason` and no model output.
 *
 * This test pins the path so the regression cannot come back silently.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createWorkBuddyStream } from '../src/stream.ts'
import { CHAT_PATH } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/store.ts'

const CREDENTIAL: WorkBuddyCredential = {
  accessToken: 'token-a',
  refreshToken: '',
  expiresAtMs: 0,
  domain: 'www.codebuddy.cn',
  uid: 'a',
  source: 'oauth',
  filePath: '(test)',
}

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

test('the chat request goes to the upstream chat path, not the SDK path', async () => {
  const requested: string[] = []

  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    requested.push(url)
    return new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )
  }) as typeof fetch

  try {
    const stream = createWorkBuddyStream(async () => CREDENTIAL)
    for await (const _ of stream(MODEL, CONTEXT, {})) {
      // Drain the stream so the request is actually made.
    }
  } finally {
    globalThis.fetch = originalFetch
  }

  assert.equal(requested.length, 1, 'exactly one request must be made')
  assert.equal(
    requested[0],
    `https://copilot.tencent.com${CHAT_PATH}`,
    'the request must use the upstream chat path',
  )
  assert.ok(
    !requested[0]!.endsWith('/chat/completions') || requested[0]!.endsWith(CHAT_PATH),
    'the request must not fall back to the SDK\'s bare /chat/completions path',
  )
})

test('the upstream chat path is the versioned one', () => {
  assert.equal(CHAT_PATH, '/v2/chat/completions')
})
