# Changelog

## [Unreleased]

### Added

- Added fixed suites, deterministic evaluation runs, baselines, regression reports, and score gates.

### Fixed

- Compare baselines within the selected suite, preserve explicit null expectations and allow inline scoring without a runner service.
- Show target errors in reports and CI summaries. Serialize dates, bigints, maps, sets and cyclic references in JSON reports.
