# Changelog

## [Unreleased]

### Fixed

- Seat providers can specify a positive integer `contextWindowTokens` for compaction. Omitted windows still default to 200,000 tokens.
- Fixed installed `smthrs-routes`, custom route directories and conflicting generated import names.
- Limited panes to direct children and fixed missing-layer errors for relative and trailing-slash roots.
- Fixed route updates on Windows and kept the dev watcher running after invalid changes.
- Preserved existing test fixtures when recording stops before the first call.

### Added

- Added `@smthrs/create-app`, its application templates, and the `create-app` scaffold command exposed by `@smthrs/build-cli`.
