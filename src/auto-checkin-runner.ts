/**
 * The background runner that checks in while pi runs.
 *
 * The rules live in `auto-checkin.ts` (pure functions over plain data, no
 * clock and no timer); this file owns the timer, the disk, and the network.
 * The split lets the rules be tested without a network or a fake clock.
 *
 * ## Why a re-arming one-shot instead of `setInterval`
 *
 * The interval is not constant: a failure walks a widening backoff, a
 * finished day idles, and a day rollover resets everything. `setInterval`
 * can only express a fixed period, so the delay is computed per tick and
 * the timer is re-armed from the tick's own `finally`. The alternative - a
 * 30-minute `setInterval` plus an "is it due?" check inside - would sleep
 * past the short first retries (30 s, 60 s) and make a transient fault
 * look like a 30-minute outage.
 *
 * ## Why the timer never stops
 *
 * Even when the day is finished the timer re-arms at
 * `AUTO_CHECKIN_IDLE_MS`. A timer that stops after its first successful
 * day cannot notice the next day's reset, so the feature would silently
 * work exactly once - the failure mode this whole design exists to avoid.
 * The idle tick costs no request: `isDue` answers "nothing pending" before
 * any I/O.
 *
 * ## Why it is safe to run alongside a manual press
 *
 * `runDailyCheckin` reads the status first and reports `done` WITHOUT a
 * claim, so two overlapping runs cannot double-claim. The batch is also
 * serial, so the worst case is one redundant status request per account.
 *
 * ## Why the timer does not keep pi alive
 *
 * A pending check-in is a convenience, not a reason to hold the process
 * open: a host that is shutting down should not wait 30 minutes for it.
 * The timer is unref'd for that reason.
 */

import {
  AUTO_CHECKIN_IDLE_MS,
  autoCheckinLockPath,
  autoCheckinRegions,
  emptyAutoCheckinState,
  foldAttempt,
  isDue,
  localDayKey,
  nextDelayMs,
  pendingTargets,
  readAutoCheckinState,
  todaySummary,
  writeAutoCheckinState,
  type AutoCheckinAttemptRow,
  type AutoCheckinState,
} from './auto-checkin.ts'
import { runDailyCheckin, saveCheckinRecord, beijingDay } from './checkin.ts'
import { workbuddyAccountId } from './auth.ts'
import { withFileLock } from './credential-file.ts'
import { readPoolState, writePoolState, effectiveMembers, type PoolMember } from './pool.ts'
import type { WorkBuddyRegion } from './upstream.ts'

/** What the runner needs from the outside world. */
export interface AutoCheckinDeps {
  /** The pool's members, in the pool's own order. */
  members(): Promise<PoolMember[]>
  /** Log a line; never throws. */
  log(message: string): void
}

interface Runner {
  timer?: ReturnType<typeof setTimeout>
  state?: AutoCheckinState
  running: boolean
}

const runners = new Map<WorkBuddyRegion, Runner>()

function runnerFor(region: WorkBuddyRegion): Runner {
  let runner = runners.get(region)
  if (runner === undefined) {
    runner = { running: false }
    runners.set(region, runner)
  }
  return runner
}

/** Whether the user asked for the background check-in on this region. */
export function autoCheckinEnabled(region: WorkBuddyRegion): boolean {
  const state = readPoolState(region)
  return state.autoSign === true
}

/** Arm the next tick, replacing any pending one. */
function scheduleAutoCheckin(region: WorkBuddyRegion, delayMs: number, deps: AutoCheckinDeps): void {
  const runner = runnerFor(region)
  if (runner.timer !== undefined) clearTimeout(runner.timer)
  const timer = setTimeout(() => { void autoCheckinTick(region, deps) }, delayMs)
  // A pending check-in must not hold the pi process open.
  timer.unref?.()
  runner.timer = timer
}

/**
 * One tick: decide, run, fold, persist, re-arm.
 *
 * Deliberately never throws - a background feature that could take down the
 * extension over a disk error would be worse than not having it.
 */
async function autoCheckinTick(region: WorkBuddyRegion, deps: AutoCheckinDeps): Promise<void> {
  const runner = runnerFor(region)
  if (runner.running) return
  runner.running = true
  try {
    // Read the switch EVERY tick, not once at startup: turning it off must
    // stop the next tick.
    if (!autoCheckinEnabled(region)) return
    const nowMs = Date.now()
    const today = localDayKey(nowMs)

    // THE WHOLE TICK RUNS UNDER A LOCK.
    //
    // pi's extensions are GLOBAL, so every pi instance on the machine runs
    // its own timer over the SAME accounts. Without a lock they would all
    // claim at once, and each would overwrite the shared state file's
    // record of what happened - so the second instance's write would erase
    // the first instance's progress.
    //
    // The state is re-read INSIDE the lock, because the holder may have
    // done the work while this instance was waiting for it. That is what
    // makes the second instance a no-op instead of a duplicate.
    let folded: AutoCheckinState | undefined
    let claimed = 0
    let already = 0
    try {
      await withFileLock(autoCheckinLockPath(), async () => {
        const stored = readAutoCheckinState()
        // A new campaign day resets everything. `day` is the only field that
        // decides this, so a clock change simply starts a fresh day rather than
        // trusting a stale `doneAccountIds`.
        const state = stored === undefined || stored.day !== today
          ? emptyAutoCheckinState(today)
          : stored
        runner.state = state

        const members = effectiveMembers(await deps.members(), readPoolState(region))
        const targets = pendingTargets(
          members.map(member => ({ accountId: member.id, member })),
          state,
        )
        if (!isDue(state, targets.length, nowMs)) {
          // Nothing owed right now. Do NO I/O - this is the branch that
          // makes an idle day cost nothing.
          folded = state
          return
        }

        const rows: AutoCheckinAttemptRow[] = []
        for (const target of targets) {
          const credential = target.member.credential
          try {
            const result = await runDailyCheckin(credential)
            if (result.outcome === 'failed') {
              rows.push({ accountId: target.accountId, status: 'failed', message: result.message })
              continue
            }
            // Only a real answer for the day is recorded; a failure records
            // nothing, so the status line never claims a day that did not
            // happen.
            saveCheckinRecord(region, credential, {
              day: beijingDay(nowMs),
              at: nowMs,
              outcome: result.outcome,
              ...(result.credit === undefined ? {} : { credit: result.credit }),
              ...(result.streakDays === undefined ? {} : { streakDays: result.streakDays }),
              ...(result.message === '' ? {} : { message: result.message }),
            })
            rows.push({
              accountId: target.accountId,
              status: result.outcome === 'claimed' ? 'claimed' : 'already',
              message: result.message,
            })
          } catch (error) {
            // One account's failure marks only that row; the batch continues.
            rows.push({
              accountId: target.accountId,
              status: 'failed',
              message: error instanceof Error ? error.message : String(error),
            })
          }
        }

        // `scopeSize` is the count this attempt was measured against: the
        // pending targets PLUS whatever the day already settled, which is
        // the honest denominator for "N of M" even after a membership
        // edit.
        folded = foldAttempt(state, rows, nowMs, targets.length + state.doneAccountIds.length)
        runner.state = folded
        writeAutoCheckinState(folded)

        claimed = rows.filter(row => row.status === 'claimed').length
        already = rows.filter(row => row.status === 'already').length
      })
    } catch (error) {
      // The lock could not be taken (another instance holds it), or the
      // batch threw. Neither is fatal: the next tick tries again.
      deps.log(`workbuddy 自动签到未执行（其他实例可能正在签到）：${error instanceof Error ? error.message : String(error)}`)
      scheduleAutoCheckin(region, AUTO_CHECKIN_IDLE_MS, deps)
      return
    }

    if (claimed > 0 || already > 0) {
      deps.log(`workbuddy 自动签到：${claimed} 个已领取，${already} 个此前已签`)
    }

    // The pending count is recomputed from the state the lock left
    // behind, so an instance that waited for another one sees the finished
    // work instead of repeating it.
    const settled = folded ?? { day: today, doneAccountIds: [], scopeSize: 0, failures: 0 }
    const pending = pendingTargets(
      effectiveMembers(await deps.members(), readPoolState(region))
        .map(member => ({ accountId: member.id, member })),
      settled,
    ).length
    scheduleAutoCheckin(region, nextDelayMs(settled, pending) ?? AUTO_CHECKIN_IDLE_MS, deps)
  } finally {
    runner.running = false
  }
}

/**
 * Arm or disarm every region to match the saved switches.
 *
 * Called at startup and again whenever the switch changes, so flipping it
 * takes effect without a restart. Disarming CLEARS the timer rather than
 * leaving it to notice: an off switch must stop the work immediately, not
 * at the next tick.
 *
 * Only the regions that HAVE a campaign are scheduled. The international
 * build ships with the campaign off, so arming a timer there would tick
 * every half hour for a check-in that can never succeed.
 */
export function syncAutoCheckin(deps: AutoCheckinDeps): void {
  for (const region of autoCheckinRegions()) {
    if (autoCheckinEnabled(region)) {
      const runner = runnerFor(region)
      if (runner.timer === undefined) scheduleAutoCheckin(region, 0, deps)
      continue
    }
    const runner = runnerFor(region)
    if (runner.timer !== undefined) {
      clearTimeout(runner.timer)
      delete runner.timer
    }
  }
}

/** Stop every timer; used when the session ends. */
export function stopAutoCheckin(): void {
  for (const runner of runners.values()) {
    if (runner.timer !== undefined) {
      clearTimeout(runner.timer)
      delete runner.timer
    }
  }
}

/**
 * Turn the switch on or off and arm or disarm accordingly.
 *
 * The switch lives in the pool state, so it is remembered across restarts.
 */
export function setAutoCheckin(region: WorkBuddyRegion, enabled: boolean, deps: AutoCheckinDeps): void {
  const state = readPoolState(region)
  writePoolState(region, { ...state, autoSign: enabled })
  syncAutoCheckin(deps)
}

/**
 * Today's summary for the status line.
 *
 * The state file is shared by every region that has a campaign, and today
 * only the CN build does, so the region is not part of the lookup.
 */
export function autoCheckinStatus(_region: WorkBuddyRegion): string | undefined {
  const state = readAutoCheckinState()
  if (state === undefined) return undefined
  const summary = todaySummary(state, Date.now())
  if (summary === undefined) return undefined
  return `今日自动签到：${summary.done}/${summary.total}`
}
