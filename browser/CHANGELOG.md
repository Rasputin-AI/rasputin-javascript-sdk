# @rasputin-ai/browser

## 0.6.2

## 0.6.1

### Patch Changes

- 7d8dc29: The Vite plugin no longer boots `RasputinInit` or infers a release SHA from git/env. Call `RasputinInit` yourself and pass the same git SHA as `release` to both the plugin and init. Core now validates that SHA with `parseReleaseSha` instead of `detectRelease`.

## 0.6.0

### Minor Changes

- bd732e5: Ship `@rasputin-ai/browser` with a Vite plugin that instruments frontend apps, uploads BrowserArtifacts on production builds (including a repository-relative source path), and reports errors with a public ingest DSN. `RasputinInit` now requires that DSN on Node and Elysia as well; a missing or invalid DSN leaves the SDK fully inert.
