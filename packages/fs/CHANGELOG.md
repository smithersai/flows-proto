# /fs

## [Unreleased]

### Fixed

- `Directive.compile` rejects unsupported placement values with a `TypeError` instead of returning `undefined`.
- `CommandSurface.call` now returns `unknown_command` for an unmatched route suffix without loading the parent flow.

### Added

- Added file-system flow routing, generation, and command projections with `incur` 0.4.20.
