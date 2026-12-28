# Changelog

## [Unreleased]

### Fixed

- A trigger with an invalid schedule or excessive backlog no longer blocks
  later triggers in the same poll. `runOnce` still reports the first error.

- Return an empty schedule when the occurrence limit is zero or negative.

### Added

- Added Effect Cron-backed declarations, overlap and bounded catch-up
  policies, durable CAS fire claims, a scoped scheduler, authority-free
  channels, and verified raw-byte webhooks.
