# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Session ownership.** Every credential now carries an owner: `plugin`
  (the plugin's own `/login`), `desktop` (the desktop app's file),
  `import` (a credential the user brought in) or `unknown`. The owner
  travels with the document, so it survives a restart.
- **`/workbuddy.export` and `/workbuddy.import`.** Export the region's
  accounts to a transfer file and import them on another machine. The file
  format is the one sibling tools for the same upstream use (a JSON array
  with `access_token` / `refresh_token` / `uid` / `domain` / `expiresAt`,
  optionally wrapped in `accounts` / `data` / `records`), so a file they
  wrote can be imported here. The desktop app's own login is never
  exported - handing away its refresh token would break that session.
- **`WORKBUDDY_IGNORE_DESKTOP=1`.** Turns the desktop app's auth file off
  entirely, for machines that do not use the desktop app.
- **A credential file that two machines share.**
  `WORKBUDDY_SHARED_AUTH_FILE` points at a file both machines can read and
  write (a synced folder, a shared volume). There is then ONE token pair
  for the account, in ONE place, instead of two machines holding two copies
  of a one-time secret. A refresh takes the file's lock, rotates the pair,
  and writes it back, so the other machine reads the new pair on its next
  request. The loser of a rotation race re-reads the file and adopts the
  winner's pair rather than reporting the credential as dead.
- **`/workbuddy.share <路径>`.** Writes the plugin's own session into a
  shared file, and REMEMBERS the path (in
  `~/.pi/agent/workbuddy/shared-auth.json`), so the environment variable
  is a convenience rather than a requirement. On a machine that has no
  session of its own it only remembers the path - the file arrives through
  the sync and is picked up from then on. The shared mode engages only
  once the file actually exists: a remembered path whose file has not
  arrived yet must not cut a working local session off.
  The desktop app's login is not shareable: its refresh token belongs to
  the desktop app, and rotating it here would log the app out.

### Fixed

- **The automatic check-in is safe with several pi instances running.**
  pi's extensions are GLOBAL, so every pi instance on the machine runs its
  own check-in timer over the SAME accounts. Without coordination they all
  claim at once - the upstream's check-in is idempotent, so the credit is
  not double-spent, but the duplicate requests are noise, and the second
  instance's write to the shared state file would erase the first
  instance's record of what happened. The whole tick now runs under a
  lock, and the state is re-read INSIDE it, so an instance that waited
  for another one sees the finished work instead of repeating it.
- **The rotation is locked even without a shared file.** pi's extensions are
  GLOBAL: every pi instance on the machine loads this plugin and touches
  the same account, whatever directory it was started in. Without a shared
  file there was no lock at all, so two instances could refresh at once.
  The lock is now the credential file's own lock in shared mode, and a
  fixed name in the plugin's directory otherwise - so every instance on
  the machine contends for it.
- **A second instance no longer kills the session.** The upstream's refresh
  token is single-use AND the upstream does reuse detection: when any member
  of a token family presents a rotated refresh token, the WHOLE family is
  revoked. So two pi instances refreshing the same account killed each
  other's session - measured: a session signed in at 14:15 died 96 seconds
  later, with a second pi instance running (pi's extensions are global, so
  every pi instance loads this plugin and touches the same account).
  The store now checks the shared file BEFORE rotating: if it already
  holds a newer pair, that pair is adopted instead of refreshing. The
  same check runs under the file lock, because the lock may have been held
  by an instance that rotated while this one waited.
- **A sign-in replaces the account's vault entry.** The vault entry is a
  COPY of the token pair, and leaving the previous generation in place
  meant two copies of a single-use secret. A sign-in now writes the vault
  entry as well as the shared file. Other accounts keep their own entries.
- **A stale vault copy cannot serve, and is not even a pool member.** In
  shared mode the shared file is the account's one session, so a vault
  entry issued BEFORE it is a dead generation - presenting its refresh
  token would get the live one revoked too. Such an entry no longer
  outranks the shared file and no longer reaches a batch action (the
  automatic check-in).
- **A revoked session no longer reads as "still valid".** The upstream
  leaves `expiresAt` untouched when it revokes a session, so a revoked
  credential can claim another 28 days of validity while every request is
  refused. `/workbuddy.status` now says so when the two disagree, and
  names the likely cause (the same account signed in elsewhere).
- **A dead session recovers from the shared file.** When the upstream
  reports the session dead, the cached credential is dropped and the
  shared file re-read; if the other machine has already rotated the pair,
  the newer pair is adopted and the request is retried once. A second
  refusal after that means the session really is gone.
- **A credential the plugin did not issue is never renewed.** The
  upstream's refresh token is single-use: presenting it yields a new one
  and invalidates the old one. A refresh token read out of the desktop
  app's file IS the desktop app's refresh token, so renewing it here
  logged the desktop app out (`12153 invalid_grant`) while the plugin
  carried on with the new pair. The plugin now renews only its own
  sign-ins; desktop and imported credentials are read-only, and their
  expiry is reported honestly instead of being silently extended.
- **An explicitly chosen session outranks the desktop file.** The
  ranking used to put the desktop file ahead of the OAuth vault, so a
  `/login` was silently ignored in favour of the desktop app's file - which
  is exactly the file that a sign-in on another machine had revoked.
  Measured: a `/login` on macOS made the Windows desktop app's stored
  token answer 401 while its `expiresAt` still read 2027-01-20. The
  owner's session now wins.
- **A read-only credential is re-read on every request.** It was cached
  like any other, so the desktop app's fresh sign-in would never be
  picked up and the plugin kept serving the token that had just been
  replaced.

## [0.3.0]

The npm release is `0.2.0`; this fork's `0.3.0` adds the account pool and
the automatic check-in to it.

### Added

- **Account pool.** The accounts already held locally - the plugin's own
  refreshed copy, the desktop app's live session, and the OAuth vault -
  are collected into a pool, and the pool picks one per request. A failure
  that describes the ACCOUNT (402 exhausted credits, 429 rate limited, 401
  dead session, 5xx gateway, an account the upstream benched) moves on to
  the next account; a failure that describes the REQUEST does not, because
  every account would answer the same way and each attempt would burn real
  quota to learn nothing. Requests that are invalid (400), models that are
  loaded (14003), queues in front of a model (6020-6022) and channel
  fingerprint rejections (11128) are reported as they are.
- **`/workbuddy.pool`**, with `on`, `off`, `add`, `rm` and `use`; the region
  argument (`cn` / `global`) defaults to CN. Each region has its own pool.
- **Automatic daily check-in**, off by default: `/workbuddy.pool.auto-sign
  on`. While pi runs, the accounts in the pool are checked in - a startup
  catch-up for a day that was missed, and a timer while the session stays
  open. It is idempotent by construction, because it uses the same path
  the manual command does, which reads the status first and reports "done"
  without sending a claim.
- **`/workbuddy.pool.sign`**, a check-in for every account in the pool.
- **Test suite.** 38 tests over the pool's decision rules, the rotation
  behaviour, the check-in scheduler's timing rules, and the status line's
  multi-account note.

### Fixed

- **The desktop app is found on any drive.** The app is a per-user install
  and may live outside `%LOCALAPPDATA%` and the Program Files roots, where
  the fixed-path lookup could not see it. The at-rest key that decrypts the
  app's credentials can only be obtained from the app itself, so a missed
  lookup meant the credential could not be opened and the plugin silently
  fell back to an older stored one - which the upstream had already
  revoked. The uninstall registry is now consulted first, and the real
  Electron binary (`versions/<version>/WorkBuddy-app.exe`) is preferred
  over the launcher beside it.
- **The credit query's date format.** `PackageEndTimeRangeBegin` was
  formatted as `2026 12 23 11:00:29`; the upstream parses
  `yyyy-MM-dd HH:mm:ss` and answered 400. The credit balance and the
  check-in status both read correctly now.
- **An empty pool falls back to the signed-in account** instead of failing
  on an undefined credential. An empty pool means "no account was chosen
  for automatic routing", not "the plugin should refuse to talk to the
  upstream". The batch check-in keeps its stricter rule and refuses to run
  on an empty pool.
- **The automatic check-in only schedules the regions that have a
  campaign**, and its timers are cleared when the session ends.
- **`/workbuddy.status` says how many accounts a region holds** when there
  is more than one. The status line reports the account that serves the
  next request; without the count, a single name reads as "this is the
  only account" on a machine that has several.

### Changed

- The package metadata (author, homepage, repository, issues) points at
  this fork.
- The npm way of installing is no longer documented: the npm release does
  not carry the features above.
- The publish workflow is a manual dispatch instead of firing on a pushed
  tag.
- The CI workflow runs the test suite.

[0.3.0]: https://github.com/guandaxia/pi-provider-workbuddy/releases/tag/v0.3.0
