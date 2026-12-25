/**
 * The WorkBuddy stream implementation.
 *
 * Rather than re-implementing the OpenAI Completions wire handling, this
 * delegates to pi-ai's `openai-completions` implementation and overlays the
 * WorkBuddy specifics through the seams it provides:
 *
 * - `options.onPayload` rewrites the serialized body per request (forced
 *   `stream: true`, flattened `tool_choice`, `developer`→`system`, guaranteed
 *   system head, channel-fingerprint neutralisation) AND swaps in the
 *   WorkBuddy headers via `options.headers` — Bearer access token, the
 *   conversation-identity triple, `X-User-Id`/`X-Enterprise-Id`/`X-Domain`,
 *   the CLI user agent.
 * - `options.fetch` posts to the real upstream with those headers, so the
 *   SDK's streaming parse, usage accounting, and cancellation all keep
 *   working; the access token never appears in `apiKey` (the SDK still
 *   requires one, so a placeholder is passed and the real header overrides).
 * - Error text is normalized (queue positions, overflow marker) so pi's
 *   retry/compaction machinery sees recognizable conditions.
 */

import {
  createAssistantMessageEventStream,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai/compat'

import { WorkBuddyUpstreamClient, prepareChatBody, declaredTools, failureMessage, KIND_STATUS, classifyUpstreamError } from './client.ts'
import type { UpstreamErrorKind } from './client.ts'
import { CHAT_PATH } from './upstream.ts'
import { DsmlStreamBuffer, parseToolCalls, stripMarkup } from './dsml.ts'
import type { RecoveredToolCall } from './dsml.ts'
import type { WorkBuddyCredential } from './store.ts'
import { pickAccount, shouldRotateOn, type PoolMember } from './pool.ts'

const client = new WorkBuddyUpstreamClient()

/**
 * A credential the stream can resolve per request. The store refreshes
 * tokens; the stream asks it afresh on every call so a mid-session refresh
 * applies without a reload.
 */
export type CredentialResolver = () => Promise<WorkBuddyCredential>

/**
 * Supplies the accounts that may serve a request, in the order they should
 * be tried, and records what happened to each.
 *
 * Absent means the pool is not in play: the single resolved credential
 * serves every request and failures are reported as they are.
 */
export interface PoolResolver {
  /** The accounts that may serve, best first. */
  candidates(): Promise<PoolMember[]>
  /** Record an account-level failure so the next request skips it. */
  recordFailure(accountId: string, kind: string, detail?: string): void
  /** Forget an account's failure - it is known to work again. */
  clearFailure(accountId: string): void
}

function placeholderMessage(model: Model<Api>, errorMessage: string, aborted: boolean): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? 'aborted' : 'error',
    errorMessage,
    timestamp: Date.now(),
  }
}

/**
 * Stream one chat completion through the WorkBuddy gateway.
 *
 * The heavy lifting (request conversion, tool handling, usage accounting,
 * abort) belongs to pi-ai's openai-completions implementation; this wrapper
 * exists to (a) put the WorkBuddy headers and body rewrites on the wire and
 * (b) recover DSML tool-call markup the model writes into text instead of
 * `delta.tool_calls` — which the inner stream cannot know about.
 */
export function createWorkBuddyStream(
  resolveCredential: CredentialResolver,
  pool?: PoolResolver,
  onSessionDead?: () => void,
  recover?: (deadAccessToken?: string) => Promise<WorkBuddyCredential | undefined>,
): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream()

    void (async () => {
      try {
        // The accounts that may serve this request, best first. Without a
        // pool there is exactly one: the resolved credential, and a failure
        // is reported as it is.
        const members = await (pool === undefined
          ? [{ id: 'single', credential: await resolveCredential(), expiresAtMs: 0 }] as PoolMember[]
          : await pool.candidates())

        // A pool with no member cannot serve a request. Rather than fail on
        // an undefined credential, fall back to the resolved credential -
        // the account the user actually signed in with. An empty pool means
        // "I did not choose any account for automatic routing", not "the
        // plugin should refuse to talk to the upstream".
        if (members.length === 0) {
          members.push({ id: 'single', credential: await resolveCredential(), expiresAtMs: 0 })
        }

        // The DSML gate rides on the request's own tool declarations, read
        // from the transcript's system messages (the same source the inner
        // api reads; the request body itself is only fully known inside
        // onPayload, which is where prepareChatBody runs).
        const declaredTools = getCurrentTools(context.messages)
        const gateNames = new Set(declaredTools.map(tool => tool.name))
        const buffer = gateNames.size > 0
          ? new DsmlStreamBuffer({
              declaredNames: gateNames,
              requiredParameters: new Map(declaredTools.map((tool) => {
                const parameters = (tool as { parameters?: { required?: string[] } }).parameters
                return [tool.name, Array.isArray(parameters?.required) ? parameters.required : []]
              })),
              acceptedParameters: new Map(declaredTools.map((tool) => {
                const parameters = (tool as { parameters?: { properties?: Record<string, unknown> } }).parameters
                return [tool.name, new Set(Object.keys(parameters?.properties ?? {}))]
              })),
            })
          : undefined

        const { chatHeadersFor, upstreamBaseFor } = await import('./wire.ts')
        const upstream = new WorkBuddyUpstreamClient()

        // Which account is serving right now. It starts as the best-ranked
        // member and moves on only when a failure says the ACCOUNT is at
        // fault.
        let serving = members[0]
        let attempted = 0

        // Delegate to the built-in openai-completions implementation and
        // overlay the WorkBuddy specifics through its seams: headers carry
        // the real identity, onPayload forces the stream flag, and the
        // custom fetch forwards to the upstream client so classification,
        // queue notices and credential handling stay in one place.
        const innerOptions: SimpleStreamOptions = {
          ...options,
          apiKey: 'workbuddy-managed',
          headers: chatHeadersFor(serving.credential),
          onPayload: (payload: unknown) => {
            const params = payload as Record<string, unknown>
            params['stream'] = true
            return params
          },
          fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const bodyJson = typeof init?.body === 'string' ? init.body : ''
            const prepared = prepareChatBody(bodyJson)
            const signal = init?.signal ?? options?.signal
            // One recovery attempt per request: a second "session dead"
            // after the re-read means the session really is gone, and
            // retrying forever would just spin.
            let recoveredFromDeadSession = false

            // Try this account; on an account-level failure, move to the
            // next one and try the SAME request again.
            for (;;) {
              const credential = serving.credential
              // The URL and the headers are rebuilt for the account that is
              // serving now: the gateway base follows the credential's own
              // domain, so a rotated account may need a different host.
              //
              // The PATH is the upstream's own chat path, NOT the path the
              // SDK happened to build. The SDK's OpenAI client appends its
              // own `/chat/completions` to the base URL, so inheriting that
              // path would ask the gateway for `.../chat/completions` -
              // which the CN gateway answers with the web console's HTML
              // page, not an SSE stream. The result is a 200 that carries no
              // `finish_reason`, which pi reports as "Stream ended without
              // finish_reason" with no output at all.
              const target = new URL(upstreamBaseFor(credential))
              target.pathname = CHAT_PATH

              const merged = new Headers(init?.headers)
              for (const [name, value] of Object.entries(chatHeadersFor(credential))) merged.set(name, value)

              const result = await upstream.chatStream(credential, prepared, signal, target.href, merged)
              if (result.ok) {
                if (pool !== undefined && serving.failure !== undefined) {
                  pool.clearFailure(serving.id)
                }
                // Post-process the SSE stream: recover DSML tool calls
                // written into delta.content before the inner api parses
                // the frames.
                if (buffer === undefined || result.response === undefined) {
                  return result.response ?? new Response(null, { status: 200 })
                }
                return transformSse(result.response, buffer)
              }

              const kind: UpstreamErrorKind = result.kind ?? 'server'
              const status = KIND_STATUS[kind]
              const message = failureMessage(kind, result.status, result.message ?? '')

              // A DEAD SESSION means the stored credential is no longer the
              // live one. The plugin's cache must go, or the next request
              // would serve the same revoked token again.
              //
              // With a SHARED file the re-read IS the recovery: the other
              // machine has already rotated the pair, and the file - not
              // the cache - holds the live one. So the request is retried
              // once with the pair the file now names.
              if (kind === 'session_dead' && !recoveredFromDeadSession) {
                recoveredFromDeadSession = true
                onSessionDead?.()
                const fresh = await recover?.(credential.accessToken)
                if (fresh !== undefined && fresh.accessToken !== credential.accessToken) {
                  serving = { ...serving, credential: fresh }
                  continue
                }
              }

              // A failure that is about the REQUEST is not worth another
              // account: every account would answer the same way, and each
              // attempt would burn real quota. Report it as it is.
              const mayRotate = pool !== undefined && shouldRotateOn(kind) && attempted + 1 < members.length
              if (!mayRotate) {
                const error = new Error(message) as Error & { status?: number; headers?: Headers }
                error.status = status
                const responseHeaders = new Headers()
                // A queue is a 429 in the sense the host understands, but
                // retrying a position in the thousands only spends real
                // requests: tell every retrying client not to.
                if (kind === 'model_queue') responseHeaders.set('x-should-retry', 'false')
                error.headers = responseHeaders
                throw error
              }

              // The account is at fault: record it so the next request
              // starts from an account that is known to work, and move on.
              pool.recordFailure(serving.id, kind, result.message)
              attempted++
              serving = members[attempted]!
            }
          }) as typeof fetch,
        }

        const { openAICompletionsApi } = await import('@earendil-works/pi-ai/compat')
        const api = openAICompletionsApi()
        const inner = api.streamSimple({ ...model, baseUrl: upstreamBaseFor(serving.credential) }, context, innerOptions)
        for await (const event of inner) stream.push(event)
        stream.end()
      } catch (error) {
        stream.push({
          type: 'error',
          reason: options?.signal?.aborted ? 'aborted' : 'error',
          error: placeholderMessage(model, error instanceof Error ? error.message : String(error), options?.signal?.aborted === true),
        })
        stream.end()
      }
    })()

    return stream
  }
}

/**
 * Pass an upstream SSE response through a DSML recovery buffer, rewriting
 * `delta.content` frames: recovered calls leave as real `delta.tool_calls`
 * deltas; markup that failed the gates leaves verbatim (gate 4).
 */
function transformSse(response: Response, buffer: DsmlStreamBuffer): Response {
  const decoder = new TextDecoder()
  let carry = ''
  const reader = response.body!.getReader()

  const textStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          const flushed = buffer.flush()
          if (flushed.text !== '') {
            // The flushed tail is plain text inside the LAST content chunk;
            // re-emit it as its own content delta frame so nothing held is
            // lost when the upstream ends mid-answer.
            controller.enqueue(encodeFrame(contentDeltaFrame(flushed.text)))
          }
          controller.enqueue(ENCODER.encode('data: [DONE]\n\n'))
          controller.close()
          return
        }
        carry += decoder.decode(value, { stream: true })
        // Frames are separated by blank lines; keep the trailing partial.
        let newline: number
        while ((newline = carry.indexOf('\n\n')) !== -1) {
          const frame = carry.slice(0, newline + 2)
          carry = carry.slice(newline + 2)
          for (const rewritten of processFrame(frame, buffer)) {
            controller.enqueue(encodeFrame(rewritten))
          }
        }
      } catch (error) {
        controller.error(error)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })

  return new Response(textStream, {
    status: response.status,
    headers: response.headers,
  })
}

const ENCODER = new TextEncoder()

function encodeFrame(frame: string): Uint8Array {
  return ENCODER.encode(frame.endsWith('\n\n') ? frame : frame.endsWith('\n') ? `${frame}\n` : `${frame}\n\n`)
}

/** One minimal OpenAI chunk frame carrying a content delta. */
function contentDeltaFrame(text: string): string {
  const chunk = {
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  }
  return `data: ${JSON.stringify(chunk)}\n\n`
}

/**
 * Rewrite one SSE frame: recover calls from its `delta.content`, replace the
 * content with what survived, and append any recovered calls as native
 * `delta.tool_calls` deltas.
 */
function processFrame(frame: string, buffer: DsmlStreamBuffer): string[] {
  if (!frame.startsWith('data:')) return [frame]
  const payload = frame.slice(5).trim()
  if (payload === '' || payload === '[DONE]') return [frame]
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return [frame]
  }
  if (typeof parsed !== 'object' || parsed === null) return [frame]
  const chunk = parsed as Record<string, unknown>
  const choices = chunk['choices']
  if (!Array.isArray(choices) || choices.length === 0) return [frame]
  const choice = choices[0] as Record<string, unknown>
  const delta = typeof choice['delta'] === 'object' && choice['delta'] !== null
    ? choice['delta'] as Record<string, unknown>
    : undefined
  if (delta === undefined) return [frame]

  const content = delta['content']
  if (typeof content !== 'string' || content === '') {
    // Reasoning content passes through untouched; no content means nothing
    // for the buffer to see.
    return [frame]
  }

  const outcome = buffer.add(content)
  delta['content'] = outcome.text

  if (outcome.calls !== undefined && outcome.calls.length > 0) {
    const toolCalls = outcome.calls.map((call, index) => ({
      index,
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }))
    delta['tool_calls'] = toolCalls
  }

  return [`data: ${JSON.stringify(chunk)}\n\n`]
}
