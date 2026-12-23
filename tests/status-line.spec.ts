/**
 * The multi-account line in `/workbuddy.status`.
 *
 * The status line reports ONE account - the one that serves. When the
 * machine has more, it must say so, or a single name reads as "this is the
 * only account".
 *
 * The wording is a function of the count, so it is pinned here.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { multiAccountNote } from '../src/index.ts'

test('one account needs no note', () => {
  assert.equal(multiAccountNote(1, 'cn'), undefined)
  assert.equal(multiAccountNote(0, 'cn'), undefined)
})

test('several accounts get a note naming the count and the pool view', () => {
  const line = multiAccountNote(3, 'cn')
  assert.ok(line !== undefined)
  assert.match(line, /3 个账号/)
  assert.match(line, /服务当前请求的那个/)
  assert.match(line, /\/workbuddy\.pool cn/)
})

test('the note names the region it is about', () => {
  const line = multiAccountNote(2, 'global')
  assert.ok(line !== undefined)
  assert.match(line, /\/workbuddy\.pool global/)
  assert.doesNotMatch(line, /\/workbuddy\.pool cn/)
})

test('the count is the number of accounts, not the number in the pool', () => {
  // The count is what the machine holds, whether or not the pool is on.
  const line = multiAccountNote(5, 'cn')
  assert.ok(line !== undefined)
  assert.match(line, /5 个账号/)
})
