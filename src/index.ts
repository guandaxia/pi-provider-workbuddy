/**
 * pi-provider-workbuddy — connect WorkBuddy (CodeBuddy) models to Pi.
 *
 * Two providers are registered, one per region:
 *   - `workbuddy`         → domestic gateway  (copilot.tencent.com)
 *   - `workbuddy-global`  → international gateway (www.workbuddy.ai /
 *     www.codebuddy.ai — two brand domains, one gateway stack)
 *
 * A region with a usable account exposes its models; without one it lists
 * nothing (a request would fail anyway) while the provider itself stays
 * registered, because its /login flow IS the sign-in entry.
 *
 * Model names embed the upstream's credit multiplier (e.g. `GLM-5.3 · x0.79`),
 * image input follows the vendor-documentation table (not the platform's
 * over-broad `supportsImages`), and thinking levels map only the efforts the
 * upstream actually declares for each model.
 *
 * Upstream protocol, measured wire behaviour and error classification follow
 * dingminhua/dsh-connect-workbuddy (MIT), which credits
 * corrinehu/dsh-workbuddy-connect, Sliverkiss/workbuddy2api and
 * hawklithm/workbuddy2api (all MIT).
 *
 * RISK NOTE: WorkBuddy restricts non-official clients; upstream changes can
 * break this provider at any time. Every call spends YOUR OWN account's
 * credits at the upstream's stated multiplier.
 */

import type { ExtensionAPI, ProviderConfig } from '@earendil-works/pi-coding-agent'
import type { Model, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai/compat'

import { nativeImageInput, REFUSES_OFF_MODEL_IDS } from './catalog.ts'
import { WorkBuddyCredentialStore } from './store.ts'
import type { WorkBuddyUpstreamModel } from './store.ts'
import { WorkBuddyUpstreamClient, prepareChatBody } from './client.ts'
import { createWorkBuddyStream } from './stream.ts'
import type { PoolResolver } from './stream.ts'
import { oauthPoll, oauthStart, regionOfOAuthAccount } from './oauth.ts'
import { CN_CHAT_BASE, GLOBAL_BASE, regionOf } from './upstream.ts'
import type { WorkBuddyRegion } from './upstream.ts'
import {
  beijingDay,
  describeCheckinToday,
  runDailyCheckin,
  saveCheckinRecord,
} from './checkin.ts'
import {
  clearFailure,
  effectiveMembers,
  pickAccount,
  readPoolState,
  recordFailure,
  writePoolState,
  type PoolMember,
} from './pool.ts'

const PROVIDER_IDS: Readonly<Record<WorkBuddyRegion, string>> = {
  cn: 'workbuddy',
  global: 'workbuddy-global',
}

const PROVIDER_NAMES: Readonly<Record<WorkBuddyRegion, string>> = {
  cn: 'WorkBuddy (CN)',
  global: 'WorkBuddy AI (Global)',
}

/** Regions whose credential domains the two providers serve. */
const REGIONS: readonly WorkBuddyRegion[] = ['cn', 'global']

const stores = new Map<WorkBuddyRegion, WorkBuddyCredentialStore>()
const catalogs = new Map<WorkBuddyRegion, readonly WorkBuddyUpstreamModel[]>()
const catalogFetchedAt = new Map<WorkBuddyRegion, number>()
/** Login sessions for /login, keyed by `${region}:${loginId}`. */
const loginSessions = new Map<string, { loginId: string; region: WorkBuddyRegion }>()

const CATALOG_REFRESH_MS = 10 * 60 * 1000

function storeFor(region: WorkBuddyRegion): WorkBuddyCredentialStore {
  let store = stores.get(region)
  if (store === undefined) {
    store = new WorkBuddyCredentialStore(region, message => console.warn(`[pi-provider-workbuddy] ${message}`))
    stores.set(region, store)
  }
  return store
}

/**
 * The pool resolver for one region.
 *
 * With the pool disabled it yields exactly the one account the user picked
 * (or the only account there is), so a failure is reported as it is and
 * nothing is rotated. With it enabled it yields the ranked members.
 */
function poolResolverFor(region: WorkBuddyRegion): PoolResolver {
  return {
    async candidates(): Promise<PoolMember[]> {
      const store = storeFor(region)
      const state = readPoolState(region)
      const members = await store.poolMembers()
      if (!state.enabled) {
        const picked = pickAccount(members, Date.now(), state)
        return picked === undefined ? [] : [picked]
      }
      const memberIds = new Set(state.memberIds)
      const poolMembers = members.filter(member => memberIds.has(member.id))
      // The ranking is applied here so the stream tries the best account
      // first and moves down the list on a failure.
      const ordered = pickAccount(poolMembers, Date.now(), { ...state, enabled: true })
      if (ordered !== undefined) {
        const rest = poolMembers.filter(member => member.id !== ordered.id)
        return [ordered, ...rest]
      }
      return []
    },
    recordFailure(accountId: string, kind: string, detail?: string): void {
      const state = readPoolState(region)
      writePoolState(region, recordFailure(state, accountId, poolFailureKind(kind), detail))
    },
    clearFailure(accountId: string): void {
      const state = readPoolState(region)
      writePoolState(region, clearFailure(state, accountId))
    },
  }
}

/**
 * How many accounts this region knows about.
 *
 * Counting is enough for the status line: the pool view lists them, and
 * the status line only needs to say that the single account it printed is
 * not the only one on the machine.
 */
async function countPoolMembers(region: WorkBuddyRegion): Promise<number> {
  try {
    return (await storeFor(region).poolMembers()).length
  } catch {
    // A count that cannot be read must not break the status line.
    return 0
  }
}

/**
 * The note the status line prints for a region that holds more than one
 * account.
 *
 * The status line reports ONE account - the one that serves. Without this
 * note a single name reads as "this is the only account", which is not
 * what the machine has.
 *
 * `undefined` for zero or one account: there is nothing to disambiguate.
 */
export function multiAccountNote(count: number, region: WorkBuddyRegion): string | undefined {
  if (count <= 1) return undefined
  return `  本区有 ${count} 个账号，上面显示的是服务当前请求的那个；`
    + `全部账号与各自积分见 /workbuddy.pool ${region}`
}

/**
 * Map an upstream error kind onto the pool's exclusion vocabulary.
 *
 * The kinds that never reach here are the ones the pool does not rotate on.
 */
function poolFailureKind(kind: string): 'rate-limited' | 'credits-exhausted' | 'credential-rejected' | 'account-restricted' | 'transport' | 'model-missing' {
  switch (kind) {
    case 'hard_credit': return 'credits-exhausted'
    case 'soft_rate': return 'rate-limited'
    case 'session_dead': return 'credential-rejected'
    case 'account_restricted': return 'account-restricted'
    case 'not_found': return 'model-missing'
    case 'gateway_auth': return 'transport'
    default: return 'transport'
  }
}

/** Model display name: bare name, or `name · x0.79` with the parsed multiplier. */
function workBuddyDisplayName(info: WorkBuddyUpstreamModel): string {
  return info.creditMultiplier === undefined
    ? info.name
    : `${info.name} · x${info.creditMultiplier.toFixed(2)}`
}

/**
 * Map only the thinking levels the model actually advertises; undeclared
 * levels stay unavailable (`null`). `off` is offered exactly when the model
 * declares it AND is not on the measured refusal table.
 */
function thinkingLevelMapFor(info: WorkBuddyUpstreamModel): Record<string, string | null> | undefined {
  const supported = info.reasoning?.supportedEfforts?.filter(effort =>
    ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort))
  if (supported === undefined || supported.length === 0) return undefined
  const map: Record<string, string | null> = {}
  for (const level of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
    map[level] = supported.includes(level) ? level : null
  }
  // pi-ai treats `off: null` as "this level is not supported" and withholds
  // thinking-disabled requests; the refusal table is re-checked here so the
  // wall does not depend on every caller remembering to stamp first.
  map['off'] = info.reasoning?.canDisableThinking === true && !REFUSES_OFF_MODEL_IDS.has(info.id)
    ? 'off'
    : null
  return map
}

function toModelConfigs(region: WorkBuddyRegion, models: readonly WorkBuddyUpstreamModel[]): ProviderConfig['models'] {
  return models.map((info) => {
    const image = nativeImageInput(info.id)
    const thinkingLevelMap = thinkingLevelMapFor(info)
    return {
      id: info.id,
      name: workBuddyDisplayName(info),
      reasoning: thinkingLevelMap !== undefined,
      ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
      input: image === true ? ['text', 'image'] : ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: info.contextWindow,
      maxTokens: info.maxTokens,
      compat: {
        // The gateways reject the `developer` role (11128) and count
        // `reasoning_effort` from the model's own ladder only.
        supportsDeveloperRole: false,
        supportsReasoningEffort: thinkingLevelMap !== undefined,
        maxTokensField: 'max_tokens',
        supportsStore: false,
      },
    }
  })
}

async function fetchCatalog(region: WorkBuddyRegion, force = false): Promise<readonly WorkBuddyUpstreamModel[]> {
  const fetchedAt = catalogFetchedAt.get(region) ?? 0
  const cached = catalogs.get(region)
  if (!force && cached !== undefined && Date.now() - fetchedAt < CATALOG_REFRESH_MS) return cached

  const store = storeFor(region)
  try {
    const credential = await store.resolve()
    const client = new WorkBuddyUpstreamClient()
    const models = await client.fetchModels(credential)
    if (models.length > 0) {
      catalogs.set(region, models)
      catalogFetchedAt.set(region, Date.now())
      return models
    }
  } catch (error) {
    console.warn(`[pi-provider-workbuddy] ${region} catalog refresh failed:`,
      error instanceof Error ? error.message : error)
  }
  if (cached !== undefined) return cached
  const { fallbackModelsFor } = await import('./catalog.ts')
  const fallback = fallbackModelsFor(region)
  catalogs.set(region, fallback)
  catalogFetchedAt.set(region, Date.now())
  return fallback
}

export default async function (pi: ExtensionAPI) {
  const streamFor = (region: WorkBuddyRegion) =>
    createWorkBuddyStream(
      async () => storeFor(region).resolve(),
      poolResolverFor(region),
      // The upstream said the session is dead. Drop the cached credential
      // so the next request re-reads the file - and with a SHARED file that
      // re-read is the recovery: the other machine has already rotated the
      // pair, and the file holds the live one.
      () => storeFor(region).invalidate(),
      // Adopt the pair the shared file now names, if it is a different
      // one. Returns undefined when there is nothing better to offer.
      async (deadAccessToken?: string) => storeFor(region).recoverFromDeadSession(deadAccessToken),
    )

  const registerRegion = (region: WorkBuddyRegion, models: readonly WorkBuddyUpstreamModel[]) => {
    pi.registerProvider(PROVIDER_IDS[region], {
      name: PROVIDER_NAMES[region],
      baseUrl: region === 'cn' ? CN_CHAT_BASE : GLOBAL_BASE,
      api: 'workbuddy-api',
      models: toModelConfigs(region, models),
      oauth: {
        name: PROVIDER_NAMES[region],
        async login(callbacks) {
          const region2 = region
          const started = await oauthStart(region2)
          if ('error' in started) throw new Error(started.error)
          callbacks.onAuth({
            url: started.verificationUri,
            instructions: '在浏览器中打开该链接并登录 WorkBuddy（国内版扫码，国际版网页登录），完成后此处会自动继续',
          })
          callbacks.onProgress?.('等待你在浏览器中完成登录…')
          const deadline = Date.now() + started.expiresIn * 1000
          while (Date.now() < deadline) {
            if (callbacks.signal?.aborted) throw new Error('登录已取消')
            await new Promise(resolve => setTimeout(resolve, 2000))
            const polled = await oauthPoll(started.loginId, region2)
            if (!polled.done) continue
            if ('error' in polled) throw new Error(polled.error)
            const account = polled.account
            const credentialRegion = regionOfOAuthAccount(account)
            if (credentialRegion !== region2) {
              throw new Error(`该账号属于${credentialRegion === 'global' ? '国际版' : '国内版'}，请使用对应的 /login 入口`)
            }
            const store = storeFor(region2)
            store.acceptOAuthCredential({
              accessToken: account.accessToken,
              refreshToken: account.refreshToken,
              expiresAtMs: account.expiresAtMs,
              domain: account.domain,
              uid: account.uid,
              ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
              ...(account.uin === undefined ? {} : { uin: account.uin }),
              ...(account.enterpriseId === undefined ? {} : { enterpriseId: account.enterpriseId }),
              source: 'oauth',
              filePath: '(oauth)',
            })
            // Refresh the model catalog right away so the region's models
            // appear without a restart. Reuse `registerRegion` so `oauth`
            // and `streamSimple` stay intact on the re-registered provider.
            const models2 = await fetchCatalog(region2, true)
            registerRegion(region2, models2)
            return {
              refresh: account.refreshToken,
              access: account.accessToken,
              expires: account.expiresAtMs,
              domain: account.domain,
              uid: account.uid,
            }
          }
          throw new Error('登录超时，请重试')
        },
        async refreshToken(credentials, signal) {
          // Token refresh goes through the store, which owns the upstream
          // endpoint and the plugin-owned copy. The returned credential shape
          // is what pi persists in auth.json.
          const store = storeFor(region)
          store.invalidate()
          // The store may find that the credential is ALREADY fresh - the
          // shared file may hold a pair another instance rotated while this
          // one was not looking. In that case nothing is refreshed, and the
          // fresh pair is returned as-is.
          //
          // This matters because a refresh is DESTRUCTIVE: the upstream's
          // refresh token is single-use, and its reuse detection revokes
          // the WHOLE token family when a rotated token is presented again.
          // Two pi instances refreshing the same account would kill each
          // other's session - measured: a session signed in at 14:15 died
          // 96 seconds later, with a second pi instance running.
          const credential = await store.resolve()
          void signal
          return {
            refresh: credential.refreshToken || credentials.refresh,
            access: credential.accessToken,
            expires: credential.expiresAtMs || (Date.now() + 3600 * 1000),
            domain: credential.domain,
            uid: credential.uid,
          }
        },
        getApiKey: credentials => credentials.access,
      },
      streamSimple: streamFor(region),
    })
  }

  // Startup: read credentials, fetch catalogs, register both regions.
  for (const region of REGIONS) {
    const store = storeFor(region)
    try {
      const status = await store.status()
      if (status.signedIn) {
        const models = await fetchCatalog(region, true)
        registerRegion(region, models)
      } else {
        const { fallbackModelsFor } = await import('./catalog.ts')
        // Provider stays registered with the region's OWN fallback roster:
        // its settings/login card is the region's sign-in entry, and a
        // region with no account lists models that could only fail.
        registerRegion(region, fallbackModelsFor(region).slice(0, 3))
      }
    } catch (error) {
      console.warn(`[pi-provider-workbuddy] ${region} startup failed:`,
        error instanceof Error ? error.message : error)
    }
  }

  // Automatic check-in ------------------------------------------------------
  //
  // The runner checks in while pi RUNS: at startup it catches up on a day
  // that was missed, and a timer keeps it current while the session stays
  // open. There is no resident daemon - pi is an interactive agent, and
  // nothing here keeps running after it exits.
  const autoCheckinDeps = {
    members: async () => storeFor('cn').poolMembers(),
    log: (message: string) => console.warn(`[pi-provider-workbuddy] ${message}`),
  }
  pi.on('session_start', async (_event, ctx) => {
    try {
      const { syncAutoCheckin } = await import('./auto-checkin-runner.ts')
      syncAutoCheckin(autoCheckinDeps)
    } catch (error) {
      console.warn('[pi-provider-workbuddy] auto check-in start failed:',
        error instanceof Error ? error.message : error)
    }
  })
  // The timers are unref'd, so they never hold the process open - but
  // clearing them on shutdown means a reload does not leave the previous
  // runtime's timer ticking alongside the new one.
  pi.on('session_shutdown', async () => {
    try {
      const { stopAutoCheckin } = await import('./auto-checkin-runner.ts')
      stopAutoCheckin()
    } catch {
      // A shutdown handler must never throw.
    }
  })

  // Register the custom API implementation that delegates to the built-in
  // openai-completions with WorkBuddy wire rewrites.
  try {
    const compat = await import('@earendil-works/pi-ai/compat')
    const register = compat.registerApiProvider
    if (typeof register === 'function') {
      register(
        {
          api: 'workbuddy-api',
          stream: (model, context, options) => {
            const region = providerRegionOf(model)
            return streamFor(region)(model, context, options as SimpleStreamOptions | undefined)
          },
          streamSimple: (model, context, options) => {
            const region = providerRegionOf(model)
            return streamFor(region)(model, context, options)
          },
        },
        'provider:workbuddy',
      )
    }
  } catch (error) {
    console.warn('[pi-provider-workbuddy] api registration failed:', error instanceof Error ? error.message : error)
  }

  // Commands -----------------------------------------------------------------

  pi.registerCommand('workbuddy.status', {
    description: 'Show WorkBuddy sign-in status and credit balance for both regions',
    handler: async (_args, ctx) => {
      const lines: string[] = []
      for (const region of REGIONS) {
        const store = storeFor(region)
        const status = await store.status()
        const label = PROVIDER_NAMES[region]
        if (!status.signedIn) {
          lines.push(`${label}: 未登录（运行 /login ${PROVIDER_IDS[region]} 登录）`)
          for (const candidate of status.candidates) {
            lines.push(`  · ${candidate.path}: ${candidate.reason}`)
          }
          continue
        }
        lines.push(`${label}: ${status.label ?? '已登录'}（来源 ${status.source}）`)
        // The owner says whether the plugin may renew this session. A
        // read-only owner (the desktop app's file, an imported copy) means
        // the token dies with its session and the plugin will not renew it.
        if (status.owner !== undefined && status.owner !== 'plugin') {
          lines.push(`  会话归属 ${status.owner}（只读：插件不会刷新它，token 过期后需要重新登录）`)
        }
        // A shared file means the session is deliberately shared with another
        // machine; saying so keeps "the token changed" from being a mystery.
        if (status.shared !== undefined) {
          lines.push(status.sharedActive === true
            ? `  共享会话：${status.shared}`
            : `  共享会话：${status.shared}（文件还没到，本机暂时用别的会话）`)
        }
        if (status.expiresAtMs !== undefined && status.expiresAtMs > 0) {
          const minutes = Math.round((status.expiresAtMs - Date.now()) / 60000)
          lines.push(`  token ${minutes >= 0 ? `${minutes} 分钟后过期` : '已过期，将在下次请求时刷新'}`)
        }
        let credential: Awaited<ReturnType<typeof store.resolve>> | undefined
        try {
          credential = await store.resolve()
          const client = new WorkBuddyUpstreamClient()
          const credits = await client.fetchCredits(credential)
          if (credits.total !== undefined) lines.push(`  积分余额: ${credits.total}`)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          lines.push(`  积分查询失败: ${message}`)
          // "还有 N 分钟过期" AND "上游已拒绝" can both be true: the stored
          // expiry is how long the token was SUPPOSED to live, and the
          // upstream does not rewrite it when it revokes the session. A
          // line that only shows the expiry therefore reads as "fine" for a
          // credential that is already dead - so say so here.
          // A gateway HTML 401/403 is an edge rejection, not proof that the
          // session was revoked — do not tell the user to re-login for it.
          if (
            status.expiresAtMs !== undefined
            && status.expiresAtMs > Date.now()
            && !message.includes('网关边缘拒绝')
          ) {
            lines.push('  ⚠ 上游已拒绝这份凭据（会话已被吊销），但文件里的过期时间还没到——需要重新登录')
            lines.push(`    常见原因：同一账号在别处重新登录过（桌面端、网页、另一台机器），旧会话被作废。`)
          }
        }
        // The check-in line stands on its own: credits failing to read says
        // nothing about today's campaign.
        if (region === 'cn' && credential !== undefined) {
          lines.push(`  ${await describeCheckinToday(region, credential)}`)
        }
        // The lines above report ONE account - the one that serves. When
        // more than one is signed in, say so, and point at the view that
        // lists them all: otherwise a single name reads as "this is the
        // only account", which is not what the machine has.
        const memberCount = await countPoolMembers(region)
        const note = multiAccountNote(memberCount, region)
        if (note !== undefined) lines.push(note)
      }
      await ctx.ui.notify(lines.join('\n'), 'info')
    },
  })

  pi.registerCommand('workbuddy.sign', {
    description: 'WorkBuddy（国内版）每日签到，领取今日积分；已签到会如实说明',
    handler: async (args, ctx) => {
      const target = args.trim().toLowerCase()
      if (target === 'global') {
        await ctx.ui.notify('国际版没有每日签到活动，无需签到（积分来自套餐与一次性 trial）', 'warning')
        return
      }
      if (target !== '' && target !== 'cn') {
        await ctx.ui.notify('用法：/workbuddy.sign [cn]（目前只有国内版有签到活动）', 'warning')
        return
      }
      const store = storeFor('cn')
      const status = await store.status()
      if (!status.signedIn) {
        await ctx.ui.notify(`${PROVIDER_NAMES['cn']}: 未登录，请先运行 /login ${PROVIDER_IDS['cn']}`, 'warning')
        return
      }
      try {
        const credential = await store.resolve()
        const day = beijingDay()
        const result = await runDailyCheckin(credential)
        // Only a real answer for the day is recorded; a failure records
        // nothing, so /workbuddy.status never claims a day that did not happen.
        if (result.outcome !== 'failed') {
          saveCheckinRecord('cn', credential, {
            day,
            at: Date.now(),
            outcome: result.outcome,
            ...(result.credit === undefined ? {} : { credit: result.credit }),
            ...(result.streakDays === undefined ? {} : { streakDays: result.streakDays }),
            ...(result.message === '' ? {} : { message: result.message }),
          })
        }
        await ctx.ui.notify(
          `WorkBuddy (CN) 签到（北京时间 ${day}）：${result.message}`,
          result.outcome === 'failed' ? 'error' : 'info',
        )
      } catch (error) {
        await ctx.ui.notify(
          `WorkBuddy (CN) 签到失败：${error instanceof Error ? error.message : String(error)}`,
          'error',
        )
      }
    },
  })

  pi.registerCommand('workbuddy.refresh', {
    description: 'Refresh the WorkBuddy model catalog from the upstream',
    handler: async (_args, ctx) => {
      const parts: string[] = []
      for (const region of REGIONS) {
        const models = await fetchCatalog(region, true)
        parts.push(`${PROVIDER_NAMES[region]}: ${models.length} 个模型`)
      }
      await ctx.ui.notify(parts.join('\n'), 'info')
      ctx.reload()
    },
  })

  pi.registerCommand('workbuddy.logout', {
    description: 'Clear the stored WorkBuddy credential for a region (cn | global, default both)',
    handler: async (args, ctx) => {
      const target = args.trim().toLowerCase()
      const regions = target === 'cn' ? (['cn'] as const)
        : target === 'global' ? (['global'] as const)
        : REGIONS
      const { clearStoredCredentials } = await import('./auth-io.ts')
      const { sharedAuthPath } = await import('./auth.ts')
      const notes: string[] = []
      for (const region of regions) {
        clearStoredCredentials(region)
        stores.get(region)?.invalidate()
        catalogs.delete(region)
        // A SHARED file IS the account's session - the plugin serves it
        // after this command, so clearing only the local copies would
        // leave the user signed in while the command says otherwise.
        //
        // The shared file is NOT deleted here: it is shared with another
        // machine, and deleting it would log THAT machine out too. The
        // command says so instead.
        const shared = sharedAuthPath(region)
        if (shared !== undefined) notes.push(`${PROVIDER_IDS[region]} 的共享文件仍在：${shared}`)
      }
      const message = `已清除 ${regions.map(region => PROVIDER_IDS[region]).join(', ')} 的本地凭据（不影响桌面端登录）`
      await ctx.ui.notify(
        notes.length === 0 ? message : `${message}\n${notes.join('\n')}\n共享文件没有删除——它同时被另一台机器使用；要停用共享请在两台上分别运行 /workbuddy.share。`,
        'info',
      )
    },
  })

  pi.registerCommand('workbuddy.export', {
    description: '导出本区的账号凭据到文件（可在另一台机器上导入）',
    handler: async (args, ctx) => {
      const target = args.trim().toLowerCase()
      const region: WorkBuddyRegion = target === 'global' ? 'global' : 'cn'
      const store = storeFor(region)
      const members = await store.poolMembers()
      const transferable = members.filter(member => member.credential.source !== 'desktop')
      if (transferable.length === 0) {
        await ctx.ui.notify(
          `${PROVIDER_NAMES[region]}：没有可导出的凭据。桌面端的登录态不导出——导出它会把桌面 App 的会话一并交给另一台机器。`,
          'warning',
        )
        return
      }
      const { exportTransferFile, transferExportPath, writeTransferFile } = await import('./transfer.ts')
      const path = transferExportPath(region)
      writeTransferFile(path, exportTransferFile(region, transferable.map(member => member.credential)))
      await ctx.ui.notify(
        `已导出 ${transferable.length} 个账号到 ${path}\n`
        + '把这个文件传到另一台机器，然后运行 /workbuddy.import <路径>。\n'
        + '注意：导入的凭据可以请求上游，但插件不会续期它（刷新令牌属于签发它的那次会话）。',
        'info',
      )
    },
  })

  pi.registerCommand('workbuddy.import', {
    description: '从凭据文件导入账号：/workbuddy.import <路径> [cn|global]',
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(part => part !== '')
      if (parts.length === 0) {
        await ctx.ui.notify('用法：/workbuddy.import <凭据文件路径> [cn|global]', 'warning')
        return
      }
      const path = parts[0]!
      const region: WorkBuddyRegion = parts[1] === 'global' ? 'global' : 'cn'
      try {
        const { importTransferRecords, readTransferFile } = await import('./transfer.ts')
        const records = readTransferFile(path)
        const result = importTransferRecords(region, records)
        stores.get(region)?.invalidate()
        const lines = [`${PROVIDER_NAMES[region]}：导入 ${result.imported} 个账号`]
        if (result.skipped > 0) {
          lines.push(`跳过 ${result.skipped} 个：${result.reasons.join('；')}`)
        }
        lines.push('导入的凭据只读：插件不会刷新它（刷新令牌属于签发它的那次会话）。')
        await ctx.ui.notify(lines.join('\n'), 'info')
        await fetchCatalog(region, true)
      } catch (error) {
        await ctx.ui.notify(`导入失败：${error instanceof Error ? error.message : String(error)}`, 'warning')
      }
    },
  })


  pi.registerCommand('workbuddy.share', {
    description: '两台机器共用一份会话：/workbuddy.share <共享文件路径> [cn|global]',
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(part => part !== '')
      if (parts.length === 0) {
        const { readSharedAuthConfig } = await import('./auth.ts')
        const remembered = readSharedAuthConfig()
        const lines: string[] = ['用法：/workbuddy.share <共享文件路径> [cn|global]']
        lines.push('这个文件要放在两台机器都能读写的地方（同步盘 / 共享盘）。')
        if (remembered['cn'] !== undefined) lines.push(`当前记住的路径：cn = ${remembered['cn']}`)
        if (remembered['global'] !== undefined) lines.push(`当前记住的路径：global = ${remembered['global']}`)
        await ctx.ui.notify(lines.join('\n'), 'warning')
        return
      }
      const path = parts[0]!
      const region: WorkBuddyRegion = parts[1] === 'global' ? 'global' : 'cn'
      const store = storeFor(region)
      const members = await store.poolMembers()
      const credential = members.find(member => member.credential.owner === 'plugin')?.credential
        ?? members.find(member => member.credential.source !== 'desktop')?.credential

      try {
        const { serializeForFile, writeSharedAuthConfig } = await import('./auth.ts')
        const { writeFileAtomic } = await import('./credential-file.ts')
        // Remember the path FIRST, and unconditionally: on the second
        // machine there is no session of its own to write, but the path has
        // to be remembered so the file (once the sync delivers it) is
        // picked up. The environment variable is then not required on
        // either machine.
        writeSharedAuthConfig(region, path)
        if (credential === undefined) {
          await ctx.ui.notify(
            `已记住共享文件路径：${path}\n`
            + '这台机器上还没有自己的会话，所以没有写入内容。\n'
            + '等同步盘把这个文件送过来（另一台机器上运行 /workbuddy.share <同一个文件>），之后这里就会用它。\n'
            + '在这之前，本机照常用桌面端或 /login 的会话。',
            'info',
          )
          return
        }
        writeFileAtomic(path, serializeForFile(credential))
        await ctx.ui.notify(
          `已写入共享文件：${path}\n`
          + '已记住这个路径（重启后仍然有效），不需要再设 WORKBUDDY_SHARED_AUTH_FILE。\n'
          + '另一台机器上运行 /workbuddy.share <同一个文件在它那边的路径> 即可。\n'
          + '注意：共享的是「一份会话」。谁先刷新 token，文件里的那一对就换新，两台都会读到新的。',
          'info',
        )
      } catch (error) {
        await ctx.ui.notify(`写入失败：${error instanceof Error ? error.message : String(error)}`, 'warning')
      }
    },
  })

  // Account pool -------------------------------------------------------------

  pi.registerCommand('workbuddy.pool', {
    description: '查看/开关账号池：/workbuddy.pool [on|off|add|rm|use <账号>]',
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(part => part !== '')
      const region: WorkBuddyRegion = parts[0] === 'global' ? 'global' : 'cn'
      const action = parts[0] === 'cn' || parts[0] === 'global' ? parts[1] : parts[0]
      const store = storeFor(region)
      const state = readPoolState(region)
      const members = await store.poolMembers()

      const describe = async (): Promise<string> => {
        const lines: string[] = []
        const known = new Set(members.map(member => member.id))
        const usableMembers = state.memberIds.filter(id => known.has(id))
        lines.push(`${PROVIDER_NAMES[region]} 账号池：${state.enabled ? '已开启（由账号池为每次请求挑号）' : '已关闭（你选的账号服务每一次请求）'}`)
        if (state.enabled && usableMembers.length === 0 && members.length > 0) {
          // The pool is ON but holds nothing that matches a known account -
          // a stale id left by an older version, most likely. The request
          // path falls back to the signed-in account, so it works; but
          // saying "the pool picks the account" would be a lie.
          lines.push('  ⚠ 池里没有有效成员（可能是旧版本留下的失效 id），实际由已登录的账号服务。')
          lines.push('  运行 /workbuddy.pool on 可修复。')
        }
        if (members.length === 0) {
          lines.push('  本区没有可用账号，请先运行 /login ' + PROVIDER_IDS[region])
          return lines.join('\n')
        }
        lines.push('  账号：')
        for (const member of members) {
          const inPool = state.memberIds.includes(member.id)
          const selected = state.selectedId === member.id
          const failure = member.failure
          const note = failure === undefined
            ? ''
            : failure.untilMs === 0
              ? `，已记录失败（${failure.kind}，需手动测试才回池）`
              : `，已记录失败（${failure.kind}，${Math.max(0, Math.ceil((failure.untilMs - Date.now()) / 60000))} 分钟后回池）`
          lines.push(`    ${member.id.slice(0, 8)}  ${member.credential.nickname ?? member.credential.displayName ?? member.credential.uid ?? '(未命名)'}`
            + `${inPool ? ' [在池中]' : ''}${selected ? ' [当前使用]' : ''}${note}`)
        }
        if (!state.enabled) {
          const picked = members.find(member => member.id === state.selectedId)
          lines.push(`  当前使用：${picked === undefined ? '未指定（将使用唯一账号）' : picked.id.slice(0, 8)}`)
        }
        lines.push(`  自动签到：${state.autoSign === true ? '已开启（pi 运行期间自动签）' : '已关闭'}`)
        const { autoCheckinStatus } = await import('./auto-checkin-runner.ts')
        const today = autoCheckinStatus(region)
        if (today !== undefined) lines.push(`  ${today}`)
        return lines.join('\n')
      }

      if (action === undefined || action === '' || action === 'status' || action === 'list') {
        await ctx.ui.notify(await describe(), 'info')
        return
      }

      if (action === 'on' || action === 'off') {
        // Enabling with nobody checked in would silently serve nothing.
        // Put every known account in the pool, which is what the user
        // asked for by turning it on.
        //
        // The condition is "no member id matches a KNOWN account", not
        // "the list is empty": a stale id left by an older version (this
        // machine had `memberIds: ["x"]`) is just as empty as no ids at
        // all, and enabling the pool with it would leave the pool serving
        // nothing while saying it is on.
        const known = new Set(members.map(member => member.id))
        const usable = state.memberIds.filter(id => known.has(id))
        if (action === 'on' && members.length > 0 && usable.length === 0) {
          writePoolState(region, { ...state, enabled: true, memberIds: members.map(member => member.id) })
        } else {
          writePoolState(region, { ...state, enabled: action === 'on' })
        }
        const next = readPoolState(region)
        await ctx.ui.notify(
          next.enabled
            ? `${PROVIDER_NAMES[region]} 账号池已开启：${next.memberIds.length} 个账号参与挑号。只有可换号的失败才换下一个——请求不合法、模型繁忙、平台排队、渠道校验这四类不换。`
            : `${PROVIDER_NAMES[region]} 账号池已关闭：你选的账号服务每一次请求，失败如实报错。`,
          'info',
        )
        return
      }

      if (action === 'add' || action === 'rm') {
        const target = parts.find(part => part !== 'cn' && part !== 'global' && part !== action)
        if (target === undefined) {
          await ctx.ui.notify(`用法：/workbuddy.pool ${action} <账号id 前8位>`, 'warning')
          return
        }
        const member = members.find(item => item.id.startsWith(target))
        if (member === undefined) {
          await ctx.ui.notify(`没有找到账号 ${target}`, 'warning')
          return
        }
        const memberIds = action === 'add'
          ? [...new Set([...state.memberIds, member.id])]
          : state.memberIds.filter(id => id !== member.id)
        writePoolState(region, { ...state, memberIds })
        await ctx.ui.notify(
          action === 'add'
            ? `${member.id.slice(0, 8)} 已加入账号池（当前 ${memberIds.length} 个）`
            : `${member.id.slice(0, 8)} 已移出账号池（当前 ${memberIds.length} 个）`,
          'info',
        )
        return
      }

      if (action === 'use') {
        const target = parts.find(part => part !== 'cn' && part !== 'global' && part !== action)
        if (target === undefined) {
          await ctx.ui.notify('用法：/workbuddy.pool use <账号id 前8位>', 'warning')
          return
        }
        const member = members.find(item => item.id.startsWith(target))
        if (member === undefined) {
          await ctx.ui.notify(`没有找到账号 ${target}`, 'warning')
          return
        }
        writePoolState(region, { ...state, selectedId: member.id })
        await ctx.ui.notify(
          state.enabled
            ? `已指定账号 ${member.id.slice(0, 8)}，但账号池开启时实际服务者由排序决定。`
            : `已指定账号 ${member.id.slice(0, 8)}：它服务每一次请求，失败如实报错。`,
          'info',
        )
        return
      }

      await ctx.ui.notify('用法：/workbuddy.pool [cn|global] [on|off|add <id>|rm <id>|use <id>]', 'warning')
    },
  })

  pi.registerCommand('workbuddy.pool.sign', {
    description: '给账号池中所有账号签到（仅国内版）',
    handler: async (args, ctx) => {
      const target = args.trim().toLowerCase()
      if (target === 'global') {
        await ctx.ui.notify('国际版没有每日签到活动', 'warning')
        return
      }
      const state = readPoolState('cn')
      const members = await storeFor('cn').poolMembers()
      const targets = effectiveMembers(members, state)
      if (targets.length === 0) {
        await ctx.ui.notify('账号池为空：没有勾选任何账号，拒绝执行（空池绝不退化成对全部账号执行）。', 'warning')
        return
      }
      const lines: string[] = []
      for (const member of targets) {
        const day = beijingDay()
        try {
          const result = await runDailyCheckin(member.credential)
          if (result.outcome !== 'failed') {
            saveCheckinRecord('cn', member.credential, {
              day,
              at: Date.now(),
              outcome: result.outcome,
              ...(result.credit === undefined ? {} : { credit: result.credit }),
              ...(result.streakDays === undefined ? {} : { streakDays: result.streakDays }),
              ...(result.message === '' ? {} : { message: result.message }),
            })
          }
          lines.push(`  ${member.id.slice(0, 8)}：${result.message}`)
        } catch (error) {
          // One account's failure marks only that row; the batch continues.
          lines.push(`  ${member.id.slice(0, 8)}：失败（${error instanceof Error ? error.message : String(error)}）`)
        }
      }
      await ctx.ui.notify(`账号池签到（北京时间 ${beijingDay()}，共 ${targets.length} 个账号）：\n${lines.join('\n')}`, 'info')
    },
  })

  pi.registerCommand('workbuddy.pool.auto-sign', {
    description: '开关自动签到：/workbuddy.pool.auto-sign [on|off]',
    handler: async (args, ctx) => {
      const target = args.trim().toLowerCase()
      if (target !== 'on' && target !== 'off') {
        const state = readPoolState('cn')
        await ctx.ui.notify(
          `自动签到：${state.autoSign === true ? '已开启' : '已关闭'}。\n`
          + '开启后，pi 运行期间会自动给账号池里所有账号签到；启动时会补签当天遗漏的。\n'
          + '用法：/workbuddy.pool.auto-sign on|off',
          'info',
        )
        return
      }
      const { setAutoCheckin } = await import('./auto-checkin-runner.ts')
      setAutoCheckin('cn', target === 'on', {
        members: async () => storeFor('cn').poolMembers(),
        log: (message: string) => console.warn(`[pi-provider-workbuddy] ${message}`),
      })
      if (target === 'on') {
        const state = readPoolState('cn')
        await ctx.ui.notify(
          `自动签到已开启：账号池里 ${state.memberIds.length} 个账号会在 pi 运行期间自动签到`
          + '（启动时补签当天遗漏的；国际版没有签到活动，不受影响）。',
          'info',
        )
      } else {
        await ctx.ui.notify('自动签到已关闭。', 'info')
      }
    },
  })
}

/** Which region a model belongs to, from its provider stamp. */
function providerRegionOf(model: { provider?: string }): WorkBuddyRegion {
  return model.provider === 'workbuddy-global' ? 'global' : 'cn'
}
