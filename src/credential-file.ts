/**
 * Cross-process coordination for a credential file that more than one
 * machine (or process) may share.
 *
 * WHY THIS EXISTS
 *
 * The upstream keeps ONE session per account, and its refresh token is
 * single-use: presenting it yields a new pair and invalidates the old one.
 * So a credential file shared by two machines has one session in it, and
 * both machines must agree on who owns the current pair. Two problems
 * follow, and this module answers both:
 *
 *   1. CONCURRENT REFRESH. Machine A and machine B both notice the token is
 *      expiring and both refresh. A wins; B's refresh is refused with
 *      `invalid_grant`, and - worse - B may write its stale result over
 *      A's fresh pair. A lock around the refresh-and-write makes the
 *      rotation happen once.
 *
 *   2. THE LOSER'S RECOVERY. The machine that lost the race must not treat
 *      its own failure as "this credential is dead": the winner has
 *      already written the new pair to the shared file, and re-reading it
 *      is the fix. That re-read belongs to the caller (see
 *      `WorkBuddyCredentialStore.refreshShared`), because only the caller
 *      knows how to report it.
 *
 * The lock is a lock FILE created with the exclusive-create flag. It is
 * advisory: it protects processes that use this module, which is the set
 * that matters (the plugin itself, on either machine).
 *
 * A stale lock must never wedge the credential forever: if the holder died,
 * its lock file would sit there with nobody to release it. So a lock older
 * than {@link LOCK_STALE_MS} is treated as abandoned and taken over.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

/** How long a lock may be held before it is considered abandoned. */
const LOCK_STALE_MS = 60_000

/** How often a waiting process retries the lock. */
const LOCK_POLL_MS = 150

/** How long a process waits for the lock before giving up. */
const LOCK_TIMEOUT_MS = 20_000

/** The lock file that guards a credential file. */
export function lockPathFor(path: string): string {
  return `${path}.lock`
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Whether a lock file looks abandoned (its holder died without releasing). */
function isStale(lockPath: string): boolean {
  try {
    return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS
  } catch {
    return false
  }
}

/**
 * Run `fn` while holding an exclusive lock on the credential file's lock.
 *
 * The lock is released on every path out of `fn`, including a throw.
 */
export async function withFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = lockPathFor(path)
  try {
    mkdirSync(join(lockPath, '..'), { recursive: true })
  } catch {
    // An unwritable directory is reported by the caller's own write, not here.
  }

  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let fd: number | undefined
  for (;;) {
    try {
      fd = openSync(lockPath, 'wx')
      break
    } catch {
      if (isStale(lockPath)) {
        // The holder died. Take the lock over rather than waiting forever.
        try {
          unlinkSync(lockPath)
        } catch {
          // Someone else got there first; the next iteration retries.
        }
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for the credential lock at ${lockPath}`)
      }
      await sleep(LOCK_POLL_MS)
    }
  }

  try {
    // The content is diagnostic only: it says who holds the lock and since
    // when, so a stuck lock can be identified rather than guessed at.
    writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
    return await fn()
  } finally {
    try {
      closeSync(fd)
    } catch {
      // Already closed.
    }
    try {
      unlinkSync(lockPath)
    } catch {
      // Someone took the lock over as stale; theirs must not be removed.
    }
  }
}

/**
 * Write a file atomically enough for a credential: write a temp file, then
 * rename over the target. The temp name carries the pid, so two processes
 * sharing a directory never write the same temp file.
 */
export function writeFileAtomic(path: string, content: string, options?: { mode?: number }): void {
  try {
    mkdirSync(join(path, '..'), { recursive: true })
  } catch {
    // Reported by the write below.
  }
  const tmp = `${path}.tmp.${process.pid}`
  const writeOptions = options?.mode === undefined
    ? { encoding: 'utf8' as const }
    : { encoding: 'utf8' as const, mode: options.mode }
  writeFileSync(tmp, content, writeOptions)
  try {
    renameSync(tmp, path)
  } catch {
    // A rename can fail across some network filesystems; fall back to a
    // direct write, which is still better than losing the credential.
    writeFileSync(path, content, writeOptions)
    try {
      unlinkSync(tmp)
    } catch {
      // Best effort.
    }
  }
  if (options?.mode !== undefined) {
    try {
      chmodSync(path, options.mode)
    } catch {
      // Best effort; Windows relies on profile ACLs.
    }
  }
}

/** Read a file's text, or undefined when it does not exist. */
export function readTextIfPresent(path: string): string | undefined {
  if (!existsSync(path)) return undefined
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}
