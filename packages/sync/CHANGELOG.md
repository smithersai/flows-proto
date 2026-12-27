# @smthrs/sync

## [Unreleased]

### Fixed

- Keep the first cursor for a run when a read request contains duplicates and
  the page returns no entries for that run.

## [0.1.0] - 2026-08-05

### Added

- Added the workspace read-path sync protocol with its server, client, and
  run catalog.
- Added the shared branch protocol — presence, projection, commands, share,
  and RPCs — with authorization enforced on the server.
