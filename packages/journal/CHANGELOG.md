# @smthrs/journal

## [Unreleased]

### Breaking Changes

- The stores and `SqlJournal` now require Effect's `SqlClient` service plus
  `DurableWriter` (the renamed `Database` service) instead of the bundled
  `Database` service.

### Fixed

- Keep the lossy writer running after a sink or compaction interruption and
  drain later accepted batches during shutdown even after a write fails.
- Keep transactions moving when concurrent emits wait on the database.
- Discard notifications from rolled-back savepoints and count each committed
  batch once per run for automatic compaction.

### Changed

- `RunStore.get` and the `claimAndOwn` snapshot-loss check run as plain reads
  instead of write transactions.

## [0.1.0] - 2026-08-05

### Fixed

- Kept journal admission, JSON validation, persistence normalization, and
  ownership heartbeat loss in typed Effect failure/interruption channels.
- Replaced structural `_tag` probing with Schema and Effect SQL error guards.

### Added

- Added the non-blocking journal, fenced run and attempt stores, run coordinator, migrations, and content-addressed cache.
- Added migration 0002 for durable deferred completions and absolute clock deadlines.
