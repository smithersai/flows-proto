# Changelog

## [Unreleased]

### Fixed

- Queued scorers can interrupt themselves without stopping the worker pool.
- Store errors and defects leave batch results available. Interruption still propagates.
- Bindings preserve a scorer's custom error type.

### Added

- Added flow-native scorers, ground-truth and deterministic sampling bindings,
  durable repeated and inconclusive observations, and scoped queue/batch
  runners.
