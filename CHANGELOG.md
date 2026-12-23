# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
