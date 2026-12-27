# Changelog

## [Unreleased]

### Fixed

- Debate participants retain stable transcript snapshots, and empty map-reduce
  callbacks run once per execution.
- Recursive flows validate parent bounds and require literal branch structure.
- Slot and decorator checks distinguish opaque top-level filters and transformations
  from plain schemas with the same encoded shape.
- Invalid `retryEffect` counts now fail through the Effect error channel. Its
  error type includes `PatternError` alongside the wrapped effect's errors.

### Added

- Added flow slots, envelope-narrowing decoration, retry, cache, approval, and
  bounded composite pattern declarations.
