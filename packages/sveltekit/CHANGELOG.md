# @rasputin-ai/sveltekit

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
