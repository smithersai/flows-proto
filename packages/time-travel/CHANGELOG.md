# Changelog

## [Unreleased]

### Fixed

- Rewind rejects empty continuation pages and stops on detached child read
  errors. A confirmed missing child still produces a warning.
- Rewind now rolls back each handler receipt once when a workspace snapshot
  or restore fails and records any cleanup failure in the audit.
- Kept fork history separate from the original run's children, checked live
  spawning ancestors, and limited attempt results to the fork frame.
- Preserved live history on SQL archive collisions and removed stale
  snapshot anchors when truncating history in both stores.
- Preserved migration errors during store setup and documented the schema prerequisites.

### Changed

- `SqlTimeTravelStore` now requires Effect's `SqlClient` service plus
  `DurableWriter` (the renamed `Database` service).

## [0.1.0] - 2026-08-05

### Added

- Initial durable replay, fork, and time-travel store contracts.

### Fixed

- Made SQL forks executable by cloning restartable engine state and durable attempts.
