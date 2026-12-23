/**
 * The automatic check-in's decision rules.
 *
 * These rules decide when the plugin writes to the user's account, so the
 * ones that could spend or double-spend are pinned here rather than left to
 * the code that uses them.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  AUTO_CHECKIN_BACKOFF_MS,
  AUTO_CHECKIN_IDLE_MS,
  AUTO_CHECKIN_TAIL_MS,
  emptyAutoCheckinState,
  foldAttempt,
  isDue,
  localDayKey,
  nextDelayMs,
  pendingTargets,
  summarizeAutoCheckin,
  todaySummary,
  type AutoCheckinState,
} from '../src/auto-checkin.ts'

const DAY = '2026-12-23'

/** A timestamp inside the given campaign day (UTC+8). */
function at(day: string, hour: number, minute = 0): number {
  return Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`)
}

test('the campaign day is counted in UTC+8, not the host zone', () => {
  // 23:30 UTC+8 is still the 23rd, even though the host may be elsewhere.
  assert.equal(localDayKey(at(DAY, 23, 30)), DAY)
  // 00:30 UTC+8 is already the next day, while UTC is still on the 23rd.
  assert.equal(localDayKey(at('2026-12-24', 0, 30)), '2026-12-24')
})

test('a fresh state owes everything', () => {
  const state = emptyAutoCheckinState(DAY)
  assert.deepEqual(state.doneAccountIds, [])
  assert.equal(state.failures, 0)
  assert.equal(state.scopeSize, 0)
})

test('a claimed account is done and is not asked again', () => {
  let state = emptyAutoCheckinState(DAY)
  state = foldAttempt(state, [
    { accountId: 'a', status: 'claimed' },
    { accountId: 'b', status: 'already' },
  ], at(DAY, 9), 2)
  assert.deepEqual(state.doneAccountIds.sort(), ['a', 'b'])
  const targets = pendingTargets([{ accountId: 'a' }, { accountId: 'b' }], state)
  assert.deepEqual(targets, [])
})

test('a failed account stays owed so the next tick retries it', () => {
  let state = emptyAutoCheckinState(DAY)
  state = foldAttempt(state, [
    { accountId: 'a', status: 'claimed' },
    { accountId: 'b', status: 'failed', message: 'network' },
  ], at(DAY, 9), 2)
  const targets = pendingTargets([{ accountId: 'a' }, { accountId: 'b' }], state)
  assert.deepEqual(targets.map(t => t.accountId), ['b'], 'the failed account must still be owed')
})

test('a half-failed batch keeps the accounts that succeeded', () => {
  // The accounts that answered stay done across attempts; only the rest is
  // retried.
  let state = emptyAutoCheckinState(DAY)
  state = foldAttempt(state, [{ accountId: 'a', status: 'claimed' }], at(DAY, 9), 3)
  state = foldAttempt(state, [
    { accountId: 'a', status: 'claimed' },
    { accountId: 'b', status: 'claimed' },
    { accountId: 'c', status: 'failed' },
  ], at(DAY, 9, 5), 3)
  assert.deepEqual(state.doneAccountIds.sort(), ['a', 'b'])
})

test('progress resets the failure counter', () => {
  let state = emptyAutoCheckinState(DAY)
  state = foldAttempt(state, [{ accountId: 'a', status: 'failed' }], at(DAY, 9), 1)
  assert.equal(state.failures, 1)
  state = foldAttempt(state, [{ accountId: 'a', status: 'claimed' }], at(DAY, 9, 5), 1)
  assert.equal(state.failures, 0, 'progress means the upstream is reachable')
})

test('the backoff widens and then settles into a slow poll', () => {
  // The step is indexed by the failure COUNT, so the first failure waits
  // for the second entry. This matches the reference implementation exactly
  // (dingminhua/dsh-connect-workbuddy, src/auto-checkin.ts) - a first
  // attempt that fails therefore retries after a minute, not after thirty
  // seconds.
  let state = emptyAutoCheckinState(DAY)
  state = foldAttempt(state, [{ accountId: 'a', status: 'failed' }], at(DAY, 9), 1)
  assert.equal(state.failures, 1)
  assert.equal(nextDelayMs(state, 1), AUTO_CHECKIN_BACKOFF_MS[1])
  state = { ...state, failures: 2 }
  assert.equal(nextDelayMs(state, 1), AUTO_CHECKIN_BACKOFF_MS[2])
  state = { ...state, failures: AUTO_CHECKIN_BACKOFF_MS.length }
  assert.equal(nextDelayMs(state, 1), AUTO_CHECKIN_TAIL_MS)
})

test('the backoff never shortens as failures accumulate', () => {
  let state = emptyAutoCheckinState(DAY)
  let previous = 0
  for (let failures = 1; failures <= AUTO_CHECKIN_BACKOFF_MS.length; failures++) {
    const delay = nextDelayMs({ ...state, failures }, 1)
    assert.ok(delay !== undefined && delay >= previous, `step ${failures} must not shorten`)
    previous = delay ?? previous
  }
})

test('nothing pending means no delay and no due tick', () => {
  const state = emptyAutoCheckinState(DAY)
  assert.equal(nextDelayMs(state, 0), undefined)
  assert.equal(isDue(state, 0, at(DAY, 9)), false)
})

test('a first attempt is due immediately', () => {
  const state = emptyAutoCheckinState(DAY)
  assert.equal(isDue(state, 1, at(DAY, 9)), true)
})

test('a recent attempt is not due yet', () => {
  const state: AutoCheckinState = {
    ...emptyAutoCheckinState(DAY),
    lastAttemptAtMs: at(DAY, 9),
    failures: 1,
  }
  const delay = nextDelayMs(state, 1)!
  // Just before the backoff elapses the attempt is not due.
  assert.equal(isDue(state, 1, at(DAY, 9) + delay - 1), false, 'the backoff has not elapsed')
  // Once it has, the next attempt is due.
  assert.equal(isDue(state, 1, at(DAY, 9) + delay), true)
})

test('the summary reports the scope it was measured against', () => {
  const state: AutoCheckinState = {
    ...emptyAutoCheckinState(DAY),
    doneAccountIds: ['a'],
    scopeSize: 3,
  }
  const summary = summarizeAutoCheckin(state)
  assert.equal(summary.done, 1)
  assert.equal(summary.total, 3)
  assert.equal(summary.pending, 2)
})

test("yesterday's state does not claim today's progress", () => {
  // The state is only rewritten when a tick runs, so right after midnight
  // it still describes yesterday. Reporting it as today would claim a
  // check-in that has not happened.
  const yesterday: AutoCheckinState = {
    ...emptyAutoCheckinState('2026-12-22'),
    doneAccountIds: ['a'],
    scopeSize: 1,
  }
  assert.equal(todaySummary(yesterday, at(DAY, 0, 5)), undefined)
  assert.equal(todaySummary(yesterday, at(DAY, 9)), undefined)

  const today: AutoCheckinState = {
    ...emptyAutoCheckinState(DAY),
    doneAccountIds: ['a'],
    scopeSize: 1,
  }
  assert.notEqual(todaySummary(today, at(DAY, 9)), undefined)
  assert.equal(todaySummary(today, at(DAY, 9))?.done, 1)
})

test('the idle interval is longer than any backoff step', () => {
  // The idle tick is what keeps the timer alive across the day boundary;
  // it must not be shorter than a retry step or the timer would spin.
  for (const step of AUTO_CHECKIN_BACKOFF_MS) {
    assert.ok(AUTO_CHECKIN_IDLE_MS > step)
  }
})
