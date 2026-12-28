# /gateway

## [Unreleased]

### Fixed

- CommonJS consumers now resolve CommonJS declarations for the package root
  and subpaths, including `@smthrs/gateway/SuperviseRuntime`. ESM imports
  continue to select ESM declarations.
