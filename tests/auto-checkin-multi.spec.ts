/**
 * The automatic check-in under MULTIPLE pi instances.
 *
 * pi's extensions are GLOBAL: every pi instance on the machine loads this
 * plugin, so every instance runs its own check-in timer over the SAME
 * accounts. Two things then go wrong without coordination:
 *
 *   1. Both instances claim at once. The upstream's check-in is
 *      idempotent, so the credit is not double-spent - but the duplicate
 *      requests are noise, and the second instance's write to the shared
 *      state file would erase the first instance's record of what
 *      happened.
 *   2. The second instance's state is stale: it computed "these accounts
 *      are pending" from a state file the first instance has already
 *      advanced. It would redo the work.
 *
 * The fix is a lock around the whole tick, and a re-read of the state
 * INSIDE it.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  autoCheckinLockPath,
  emptyAutoCheckinState,
  foldAttempt,
  localDayKey,
  pendingTargets,
  readAutoCheckinState,
  writeAutoCheckinState,
} from '../src/auto-checkin.ts'
import { withFileLock } from '../src/credential-file.ts'

test('the lock path is in the plugin directory, not in the state file', () => {
  // The state file is rewritten atomically on every attempt, so a lock
  // that lived in it could not outlive the rewrite.
  assert.notEqual(autoCheckinLockPath(), autoCheckinStatePath())
  assert.match(autoCheckinLockPath(), /auto-checkin\.lock$/)
})

function autoCheckinStatePath(): string {
  return autoCheckinLockPath().replace(/\.lock$/, '.json')
}

test('the state is re-read inside the lock, so the second instance is a no-op', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-checkin-'))
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = dir

    const day = localDayKey(Date.now())
    const accountId = 'acct-1'

    // Instance A claims the account and writes the state.
    const stateA = foldAttempt(
      emptyAutoCheckinState(day),
      [{ accountId, status: 'claimed' }],
      Date.now(),
      1,
    )
    writeAutoCheckinState(stateA)

    // Instance B takes the lock and reads the state INSIDE it - which is
    // the whole point: the state it sees is A's, so the account is no
    // longer pending.
    let pending = 0
    await withFileLock(autoCheckinLockPath(), async () => {
      const onDisk = readAutoCheckinState()
      assert.ok(onDisk !== undefined)
      pending = pendingTargets([{ accountId }], onDisk).length
    })
    assert.equal(pending, 0)
  } finally {
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})

test('two instances cannot hold the check-in lock at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-checkin2-'))
  const previousData = process.env['WORKBUDDY_PLUGIN_DATA_DIR']
  try {
    process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = dir

    const order: string[] = []
    const first = withFileLock(autoCheckinLockPath(), async () => {
      order.push('first:enter')
      await new Promise(resolve => setTimeout(resolve, 120))
      order.push('first:exit')
    })
    const second = withFileLock(autoCheckinLockPath(), async () => {
      order.push('second:enter')
      order.push('second:exit')
    })
    await Promise.all([first, second])
    assert.deepEqual(order, ['first:enter', 'first:exit', 'second:enter', 'second:exit'])
  } finally {
    if (previousData === undefined) delete process.env['WORKBUDDY_PLUGIN_DATA_DIR']
    else process.env['WORKBUDDY_PLUGIN_DATA_DIR'] = previousData
    rmSync(dir, { recursive: true, force: true })
  }
})
