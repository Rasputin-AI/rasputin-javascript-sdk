# @rasputin-ai/browser

## 0.7.1

### Patch Changes

- c56e6df: Gzip browser-artifact and instrumentation-manifest uploads above 10KB. Drop source-map `sourcesContent` from uploaded browser artifacts so remapping still works without shipping original file text. The Rasputin API must accept `Content-Encoding: gzip` on `/browserArtifacts` and `/instrumentationManifest` before this SDK version is used in production builds.

## 0.7.0

### Patch Changes

- 6981aa9: Record functions that only return a literal so replay includes helpers that were previously skipped as overhead.
- 6981aa9: Skip SvelteKit client recapture of serialized server failures, read nested object `.message` fields instead of `[object Object]`, and let `node()` turn capture on after an inert first start.

## 0.6.2

## 0.6.1

### Patch Changes

- 7d8dc29: The Vite plugin no longer boots `RasputinInit` or infers a release SHA from git/env. Call `RasputinInit` yourself and pass the same git SHA as `release` to both the plugin and init. Core now validates that SHA with `parseReleaseSha` instead of `detectRelease`.

## 0.6.0

### Minor Changes

- bd732e5: Ship `@rasputin-ai/browser` with a Vite plugin that instruments frontend apps, uploads BrowserArtifacts on production builds (including a repository-relative source path), and reports errors with a public ingest DSN. `RasputinInit` now requires that DSN on Node and Elysia as well; a missing or invalid DSN leaves the SDK fully inert.
