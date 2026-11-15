# @rasputin-ai/browser

## 0.16.0

### Minor Changes

- 3da6450: Remove the `scrubPII` init option. Ingest no longer classifies personal data with an LLM. Default sensitive property names and `redactKeys` still mask captured values.

## 0.15.1

## 0.15.0

## 0.14.0

## 0.13.1

### Patch Changes

- 796dc2a: Require `environment` to be `local`, `staging`, or `production`. Missing or any other value leaves the SDK inert.

## 0.13.0

### Minor Changes

- f5a44c2: Uploaded instrumentation manifests and browser artifacts no longer include function `params`, call-site `argIdentifiers`, or `destructures`. Recordings attach parameter names on `runtime_state.functions` instead. Browser artifact uploads also omit local remapping and classification fields that stay in the Vite build cache.

## 0.12.1

## 0.12.0

## 0.11.4

## 0.11.3

## 0.11.2

## 0.11.1

## 0.11.0

## 0.10.2

### Patch Changes

- 4e52886: Pin the TypeScript compiler used by `@rasputin-ai/browser` and `@rasputin-ai/sveltekit` to 5.x. TypeScript 7 no longer ships the compiler API the Vite plugins need, so `>=5` could resolve to 7 and crash `vite build`.

## 0.10.1

## 0.10.0

### Patch Changes

- 71d9b07: Captured values are no longer redacted in the SDK. `redactKeys` is sent with ingest batches and applied by Rasputin with the default sensitive names. Exact environment-variable secret matching is removed; remaining secret-shaped strings are still classified at ingest. Raw bounded values now reach Rasputin before that pass.
- e3a61ec: `scrubPII` now defaults to `false`. Set `scrubPII: true` to redact personal data such as names, emails, and phone numbers during ingest. Authentication secrets are still always redacted.

## 0.9.1

### Patch Changes

- b0e9063: `logSuccess` now defaults to `false`. Set `logSuccess: true` to print the one-time configuration summary on successful setup. Failure warnings are unchanged.

## 0.9.0

### Minor Changes

- 3c29b43: Remove the unused `runtimeStateTargetBytes` and `maxRuntimeStateBytes` recorder options. Error snapshots are capped at 256 KiB.

## 0.8.0

### Minor Changes

- 5aa6ff1: Include throw-site line and column in the burst key so two positions in the same function do not share a grouping_ref.
- 5aa6ff1: Attach ingest grouping_ref on events and summaries, split burst buckets by route/method/message (without the generic id token), and raise the ingest request timeout to 20s so mixed Jev classify can finish.

### Patch Changes

- a9be97b: Narrow default key redaction to names that are the secret itself (password, cookie, authorization, secret). Ambiguous names such as token and apiKey are left for ingest.
- a9be97b: Add a `scrubPII` init option, default true, so ingest can skip personal-data redaction while still stripping secrets.
- 032401f: Abort unreachable ingest connects in 2s without treating a live classify as timed out. Flush uses one abort timer (ref'd only when something is waiting) so shutdown cannot hang on Bun.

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
