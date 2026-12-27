# Changelog

## [Unreleased]

### Added

- Added the Schema-first `Flow` and pipeable `Node` builders, placement and
  effect annotations, markdown lowering, graph introspection, and digest-free
  key-material handoff.

### Fixed

- Preserved sequencing inside composite continuations and kept lane merges
  acyclic when writers mix parallel and serial conflict policies.
- Distinguished dotted member names from nested nodes, reported conflicting
  call-site and child flow effects, and rejected iteration of symbolic lists.
- Replaced the provisional `skill_parser_not_implemented` failure with complete
  Agent Skills YAML parsing. Callers now receive the stable
  `skill_missing_frontmatter`, `skill_invalid_frontmatter`,
  `skill_missing_name`, and `skill_missing_description` error codes.
