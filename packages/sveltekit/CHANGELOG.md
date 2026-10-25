# @rasputin-ai/sveltekit

## 0.11.4

### Patch Changes

- Updated dependencies [51aade0]
  - @rasputin-ai/node@0.11.4
  - @rasputin-ai/core@0.11.4
  - @rasputin-ai/browser@0.11.4

## 0.11.3

### Patch Changes

- Updated dependencies [e60668e]
  - @rasputin-ai/node@0.11.3
  - @rasputin-ai/core@0.11.3
  - @rasputin-ai/browser@0.11.3

## 0.11.2

### Patch Changes

- Updated dependencies [4ca55fc]
  - @rasputin-ai/core@0.11.2
  - @rasputin-ai/browser@0.11.2
  - @rasputin-ai/node@0.11.2

## 0.11.1

### Patch Changes

- Updated dependencies [289ec5e]
  - @rasputin-ai/node@0.11.1
  - @rasputin-ai/core@0.11.1
  - @rasputin-ai/browser@0.11.1

## 0.11.0

### Patch Changes

- Updated dependencies [6c7b2b4]
  - @rasputin-ai/core@0.11.0
  - @rasputin-ai/browser@0.11.0
  - @rasputin-ai/node@0.11.0

## 0.10.2

### Patch Changes

- 4e52886: Pin the TypeScript compiler used by `@rasputin-ai/browser` and `@rasputin-ai/sveltekit` to 5.x. TypeScript 7 no longer ships the compiler API the Vite plugins need, so `>=5` could resolve to 7 and crash `vite build`.
- Updated dependencies [4e52886]
  - @rasputin-ai/browser@0.10.2
  - @rasputin-ai/core@0.10.2
  - @rasputin-ai/node@0.10.2

## 0.10.1

### Patch Changes

- 6fcca22: Pin `@rasputin-ai/sveltekit`'s `typescript` dependency to 5.x. TypeScript 7 no longer ships the compiler API the Vite plugin needs, so `>=5` could resolve to 7 and crash `vite build`.
  - @rasputin-ai/core@0.10.1
  - @rasputin-ai/node@0.10.1
  - @rasputin-ai/browser@0.10.1

## 0.10.0

### Minor Changes

- 71d9b07: Captured values are no longer redacted in the SDK. `redactKeys` is sent with ingest batches and applied by Rasputin with the default sensitive names. Exact environment-variable secret matching is removed; remaining secret-shaped strings are still classified at ingest. Raw bounded values now reach Rasputin before that pass.

### Patch Changes

- e3a61ec: `scrubPII` now defaults to `false`. Set `scrubPII: true` to redact personal data such as names, emails, and phone numbers during ingest. Authentication secrets are still always redacted.
- Updated dependencies [71d9b07]
- Updated dependencies [e3a61ec]
  - @rasputin-ai/core@0.10.0
  - @rasputin-ai/node@0.10.0
  - @rasputin-ai/browser@0.10.0

## 0.9.1

### Patch Changes

- b0e9063: `logSuccess` now defaults to `false`. Set `logSuccess: true` to print the one-time configuration summary on successful setup. Failure warnings are unchanged.
- Updated dependencies [b0e9063]
  - @rasputin-ai/core@0.9.1
  - @rasputin-ai/node@0.9.1
  - @rasputin-ai/browser@0.9.1

## 0.9.0

### Minor Changes

- 3c29b43: Remove the unused `runtimeStateTargetBytes` and `maxRuntimeStateBytes` recorder options. Error snapshots are capped at 256 KiB.

### Patch Changes

- Updated dependencies [3c29b43]
  - @rasputin-ai/core@0.9.0
  - @rasputin-ai/node@0.9.0
  - @rasputin-ai/browser@0.9.0

## 0.8.0

### Minor Changes

- 5aa6ff1: Include throw-site line and column in the burst key so two positions in the same function do not share a grouping_ref.
- 5aa6ff1: Attach ingest grouping_ref on events and summaries, split burst buckets by route/method/message (without the generic id token), and raise the ingest request timeout to 20s so mixed Jev classify can finish.

### Patch Changes

- a9be97b: Narrow default key redaction to names that are the secret itself (password, cookie, authorization, secret). Ambiguous names such as token and apiKey are left for ingest.
- a9be97b: Add a `scrubPII` init option, default true, so ingest can skip personal-data redaction while still stripping secrets.
- 032401f: Abort unreachable ingest connects in 2s without treating a live classify as timed out. Flush uses one abort timer (ref'd only when something is waiting) so shutdown cannot hang on Bun.
- Updated dependencies [5aa6ff1]
- Updated dependencies [a9be97b]
- Updated dependencies [5aa6ff1]
- Updated dependencies [a9be97b]
- Updated dependencies [a9be97b]
- Updated dependencies [032401f]
  - @rasputin-ai/core@0.8.0
  - @rasputin-ai/node@0.8.0
  - @rasputin-ai/browser@0.8.0

## 0.7.1

### Patch Changes

- c56e6df: Gzip browser-artifact and instrumentation-manifest uploads above 10KB. Drop source-map `sourcesContent` from uploaded browser artifacts so remapping still works without shipping original file text. The Rasputin API must accept `Content-Encoding: gzip` on `/browserArtifacts` and `/instrumentationManifest` before this SDK version is used in production builds.
- Updated dependencies [c56e6df]
  - @rasputin-ai/core@0.7.1
  - @rasputin-ai/browser@0.7.1
  - @rasputin-ai/node@0.7.1

## 0.7.0

### Minor Changes

- d1d6a88: Attach runtime evidence only from an opaque failure observation minted at a trusted boundary. Bare `captureException(error)` still reports the exception, but no longer attaches ambient ALS execution state. `scope.associateError` is replaced by `scope.observeError`. Successful executions discard evidence permanently, caught instrumented throws no longer consume the retained-error budget, and SvelteKit Request fallback stays unique-or-fail-closed.

### Patch Changes

- 6981aa9: Record functions that only return a literal so replay includes helpers that were previously skipped as overhead.
- 6981aa9: Install window error and unhandledrejection listeners from SvelteKit client hooks by default so event-handler throws are reported.
- 6981aa9: Skip SvelteKit client recapture of serialized server failures, read nested object `.message` fields instead of `[object Object]`, and let `node()` turn capture on after an inert first start.
- 1ccbb20: Strip workspace ranges from the published SvelteKit package and leave `node()` process-global handlers off unless the app opts in.
- 6981aa9: Keep client source maps in the uploaded SvelteKit browser artifact so ingest can remap hashed chunk stacks into a source culprit.
- 6981aa9: Upload SvelteKit production client and SSR artifacts from memory instead of writing unused `.rasputin` files. Pass `projectApiKey` on `rasputin()`; it stays build-only.
- Updated dependencies [d1d6a88]
- Updated dependencies [6981aa9]
- Updated dependencies [6981aa9]
  - @rasputin-ai/core@0.7.0
  - @rasputin-ai/node@0.7.0
  - @rasputin-ai/browser@0.7.0

## 0.6.1

### Minor Changes

- Initial SvelteKit integration: portable server runtime, Node adapter, documented client/server hooks, and a single Vite build coordinator.
