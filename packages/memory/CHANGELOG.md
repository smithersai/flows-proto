# Changelog

## [Unreleased]

### Fixed

- Kept semantic recall usable alongside projections for other models and documented the existing recency curve.
- Matched full-text backfill to live writes, applied filters before the result limit, and collected expired fact projections in the same transaction.
- Rejected message IDs owned by another thread and note retries that request missing supersession edges.
- Kept new summaries ahead of messages with the same timestamp. Migration 0004 preserves existing tie ordering.
- Made the example runnable with the in-memory test layer and resolved hoisted TypeScript installations in the build script.

### Added

- Added durable memory schemas, SQL-backed storage, recall seams, and finite maintenance effects.
