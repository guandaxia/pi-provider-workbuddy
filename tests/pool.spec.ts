/**
 * The account pool's decision rules.
 *
 * These are the rules a wrong answer would quietly cost the user money, so
 * they are pinned here rather than left to the code that uses them:
 *
 *   - which failures may rotate, and which may not;
 *   - the ranking order;
 *   - the empty-pool guard;
 *   - the difference between "the account is at fault" and "the request is".
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  clearFailure,
  effectiveMembers,
  emptyPoolState,
  exclusionOf,
  failureActive,
  pickAccount,
  rankPool,
  recordFailure,
  shouldRotateOn,
  type PoolMember,
  type PoolState,
} from '../src/pool.ts'

function member(id: string, overrides: Partial<PoolMember> = {}): PoolMember {
  return {
    id,
    credential: {
      accessToken: 'token',
      refreshToken: '',
      expiresAtMs: 0,
      domain: 'www.codebuddy.cn',
      uid: id,
      source: 'oauth',
      filePath: '(test)',
    },
    expiresAtMs: 0,
    ...overrides,
  }
}

test('the four request-level failures never rotate', () => {
  // The request is invalid, the model is loaded, the platform is queuing,
  // and the channel fingerprint was rejected: every account answers the
  // same way, so rotating would burn quota to learn nothing.
  for (const kind of ['client', 'model_busy', 'model_queue', 'channel_reject']) {
    assert.equal(shouldRotateOn(kind), false, `${kind} must not rotate`)
  }
})

test('account-level failures rotate', () => {
  for (const kind of ['hard_credit', 'soft_rate', 'session_dead', 'server', 'account_restricted']) {
    assert.equal(shouldRotateOn(kind), true, `${kind} must rotate`)
  }
})

test('a model the region does not offer does not rotate', () => {
  assert.equal(shouldRotateOn('not_found'), false)
})

test('usable members rank before excluded ones', () => {
  const now = Date.now()
  const members = [
    member('excluded', { failure: { kind: 'credential-rejected', untilMs: 0, atMs: now } }),
    member('usable'),
  ]
  const ranked = rankPool(members, now)
  assert.equal(ranked[0]?.id, 'usable')
  assert.equal(ranked[1]?.id, 'excluded')
})

test('a failure with a deadline expires by itself', () => {
  const now = Date.now()
  const past = { kind: 'rate-limited' as const, untilMs: now - 1, atMs: now - 1000 }
  const future = { kind: 'rate-limited' as const, untilMs: now + 60_000, atMs: now }
  assert.equal(failureActive(past, now), false)
  assert.equal(failureActive(future, now), true)
  assert.equal(exclusionOf(member('a', { failure: past }), now), 'none')
  assert.equal(exclusionOf(member('a', { failure: future }), now), 'rate-limited')
})

test('a failure without a deadline never expires on its own', () => {
  // A refused credential needs a manual test; the upstream said the
  // account is wrong, and only a fresh measurement can say otherwise.
  const now = Date.now()
  const permanent = { kind: 'credential-rejected' as const, untilMs: 0, atMs: now }
  assert.equal(failureActive(permanent, now + 10 * 24 * 3600_000), true)
})

test('the balance decides, then the expiry, then the id', () => {
  const now = Date.now()
  const ranked = rankPool([
    member('bbb', { credits: { total: 100 } }),
    member('aaa', { credits: { total: 100 } }),
    member('ccc', { credits: { total: 500 } }),
  ], now)
  assert.deepEqual(ranked.map(m => m.id), ['ccc', 'aaa', 'bbb'])
})

test('an unknown balance never outranks a known one', () => {
  // A failing credits route must not capture all the traffic.
  const ranked = rankPool([
    member('unknown'),
    member('known', { credits: { total: 10 } }),
  ], Date.now())
  assert.equal(ranked[0]?.id, 'known')
})

test('an empty pool never degrades into every account', () => {
  const members = [member('a'), member('b')]
  const state: PoolState = { ...emptyPoolState(), enabled: true, memberIds: [] }
  assert.equal(pickAccount(members, Date.now(), state), undefined)
  assert.deepEqual(effectiveMembers(members, state), [])
})

test('with the pool disabled the selected account serves', () => {
  const members = [member('a'), member('b')]
  const state: PoolState = { ...emptyPoolState(), enabled: false, selectedId: 'b' }
  assert.equal(pickAccount(members, Date.now(), state)?.id, 'b')
})

test('with the pool disabled and no selection the only account serves', () => {
  const members = [member('a')]
  const state: PoolState = { ...emptyPoolState(), enabled: false }
  assert.equal(pickAccount(members, Date.now(), state)?.id, 'a')
})

test('with the pool disabled and several accounts nobody is picked', () => {
  // Picking one arbitrarily would bill an account the user did not choose.
  const members = [member('a'), member('b')]
  const state: PoolState = { ...emptyPoolState(), enabled: false }
  assert.equal(pickAccount(members, Date.now(), state), undefined)
})

test('a recorded failure is remembered and can be cleared', () => {
  let state = emptyPoolState()
  state = recordFailure(state, 'a', 'credits-exhausted', '积分不足')
  assert.equal(state.failures['a']?.kind, 'credits-exhausted')
  assert.equal(state.failures['a']?.detail, '积分不足')
  state = clearFailure(state, 'a')
  assert.equal(state.failures['a'], undefined)
})

test('a recorded rate limit gets a fallback cooldown', () => {
  const state = recordFailure(emptyPoolState(), 'a', 'rate-limited')
  assert.ok((state.failures['a']?.untilMs ?? 0) > Date.now())
})
