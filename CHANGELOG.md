# @rasputin-ai/core

## 1.2.0

## 1.1.0

## 1.0.2

### Patch Changes

- 2699c9b: On init, log when the installed SDK is behind the latest npm release. Set `RASPUTIN_DISABLE_SDK_UPDATE_CHECK=1` to skip.

## 1.0.1

### Patch Changes

- b9d8402: Include the Apache 2.0 license text and SPDX license identifier in every published SDK package.

## 1.0.0

### Major Changes

- 11fd031: Remove `@rasputin-ai/browser` and make `@rasputin-ai/sveltekit` server-only. `@rasputin-ai/sveltekit` no longer exports `./client` or `rasputinClientHooks`, and no longer depends on `@rasputin-ai/browser`. Publishing should run: `npm deprecate "@rasputin-ai/browser@*" "This package is no longer published. Use @rasputin-ai/node, @rasputin-ai/elysia, or @rasputin-ai/sveltekit."` as a release step. After that publish, pin Rasputin's web, API, and worker apps to the new lockstep version.

### Minor Changes

- de29285: Make adaptive execution recording the default on Node, Elysia, and SvelteKit. Omit `alwaysCaptureValues` or set it to `false` for light capture until a qualifying error; set `alwaysCaptureValues: true` to keep capturing values on every execution. Replace `adaptive.enabled` / `adaptive.fullCaptureDurationMs` with `alwaysCaptureValues` and `dynamicFullCaptureDurationMs` (default one hour).
- 81b8549: Add `scope.captureInput()` so an execution can keep one input snapshot even in light adaptive mode. Elysia captures the parsed request body automatically; jobs and custom scopes call it directly.
- 8fbd641: Add `@rasputin-ai/express` for Express 5. Node and Elysia now share runtime initialization through `@rasputin-ai/node/internal`.
- 95dabb7: Add `@rasputin-ai/fastify` for Fastify 5.12.8+ on Node and Bun, with automatic HTTP execution recording through one plugin.
- f61b9bc: Add `@rasputin-ai/hono` for Hono 4.8+ on Node and Bun, with automatic HTTP execution recording through one middleware.
- 11fd031: Replace the server instrumentation manifest with a deduplicated source-file inventory. Uploads and prebuilt artifacts no longer include functions or call sites; skip reasons and instrumentation counts are computed locally, and source verification still comes from the server.

## 0.16.0

### Minor Changes

- 3da6450: Remove the `scrubPII` init option. Ingest no longer classifies personal data with an LLM. Default sensitive property names and `redactKeys` still mask captured values.

## 0.15.1

### Patch Changes

- 7a69cd8: Skip uploading an instrumentation manifest the API already stored. Runtime and build-time uploads fingerprint the snapshot and ask the server before sending the JSON. Waiting builds wait long enough to take over an abandoned reservation.

## 0.15.0

### Minor Changes

- 375c58c: Function and execution metrics are always on for a valid SDK client. The `functionMetrics` and `executionMetrics` init options are removed. Execution recording `/sync` no longer registers execution types; metrics ingestion does. Periodic `/sync` polling is 30 seconds.

## 0.14.0

### Minor Changes

- b673fea: Collect execution-level volume, failure, and duration metrics independently of recordings.
- 5b8688c: Share one duration-sampling policy and one timing measurement between function metrics and lightweight execution recording.

  `dynamicDurationSampling` (default `false`) is an SDK-level option on Node, Elysia, and SvelteKit. It replaces `executionRecorder.adaptive.dynamicDurationSampling` and `functionMetrics.dynamicDurationSampling`. True counts every eligible call and failure, and measures durations on the existing progressive schedule per function, direct caller, and execution type. Counters reset hourly; the tail rate continues after 5,000 calls. Selected sessions, activations, and full capture still record every duration. Metric duration statistics follow the same schedule so incident traffic does not bias aggregates. Sampled uploads use `timing_sampled_v1`. Incomplete recordings include `durationSampling: { policy: "progressive" }`.

## 0.13.1

### Patch Changes

- 796dc2a: Require `environment` to be `local`, `staging`, or `production`. Missing or any other value leaves the SDK inert.
- 1a889d9: Add the function metrics batch contract. Metrics stay off; nothing is collected or uploaded.
- 1a889d9: Add the function metrics ingest URL. Nothing is collected or uploaded yet.
- 1a889d9: Include function metric identities and source metadata in server instrumentation manifests so the server can register functions before they execute. Preserve prebuilt inventory when runtime modules are loaded, and carry the same metadata through transform caches and SvelteKit server uploads.

  Require the declaration on every server manifest function so incomplete inventories fail explicitly.

## 0.13.0

### Minor Changes

- f5a44c2: Uploaded instrumentation manifests and browser artifacts no longer include function `params`, call-site `argIdentifiers`, or `destructures`. Recordings attach parameter names on `runtime_state.functions` instead. Browser artifact uploads also omit local remapping and classification fields that stay in the Vite build cache.

## 0.12.1

## 0.12.0

### Minor Changes

- fc1f1ee: Replace `executionRecorder.mode` with `adaptive.enabled`. Set `adaptive.enabled: true` to record calls and timings without values until a qualifying error activates full capture. The default stays full-value capture.

  Inactive adaptive can skip some call clocks with `adaptive.dynamicDurationSampling`. It defaults to `false`: enabling adaptive still times every eligible invocation. Set it to `true` to time each function more often at first, then less often as that function is called more from the same caller on the same execution type. Counters reset every hour. Invalid values are treated as `false`. Selected sessions and activations stay fully timed. Counts and call history are retained.

  Unsampled calls omit `timestampMs` and `durationMs`. Incomplete snapshots stay at version 4 and include `durationSampling: { policy: "progressive" }`. Fully timed recordings omit that field. The first unexpected error includes the recorded call history, including untimed calls.

  Node recorder defaults keep one detailed successful call per function under the same parent (`maxCapturedCallsPerFunction: 1`) and up to 1500 events per execution (`maxEventsPerExecution: 1500`). Further successful repeats are summarized. The browser recorder is unchanged.

## 0.11.4

## 0.11.3

## 0.11.2

### Patch Changes

- 4ca55fc: Release the socket, response body, and abort signal when an execution-recording sync finishes, so a long-running process no longer retains every successful sync.

## 0.11.1

## 0.11.0

### Minor Changes

- 6c7b2b4: Add adaptive execution recording for Node, Elysia, and SvelteKit. Set `executionRecorder.mode` to `"adaptive"` to register execution types with Rasputin, refresh server-directed capture windows, and upload bounded session recordings when errors qualify. Full-value capture remains the default. Export `resolveClientActivation` from `@rasputin-ai/core`, expose execution-recording ingest URLs from `resolveEndpointUrls`, and extend recorder stats with adaptive coordination counters.

## 0.10.2

## 0.10.1

## 0.10.0

### Minor Changes

- 71d9b07: Captured values are no longer redacted in the SDK. `redactKeys` is sent with ingest batches and applied by Rasputin with the default sensitive names. Exact environment-variable secret matching is removed; remaining secret-shaped strings are still classified at ingest. Raw bounded values now reach Rasputin before that pass.

### Patch Changes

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

- a9be97b: On Node startup, automatically redact likely `process.env` secret values inside captured strings — including error messages, return values, URL-encoded forms, and passwords extracted from connection URLs.
- a9be97b: Narrow default key redaction to names that are the secret itself (password, cookie, authorization, secret). Ambiguous names such as token and apiKey are left for ingest.
- a9be97b: Add a `scrubPII` init option, default true, so ingest can skip personal-data redaction while still stripping secrets.
- 032401f: Abort unreachable ingest connects in 2s without treating a live classify as timed out. Flush uses one abort timer (ref'd only when something is waiting) so shutdown cannot hang on Bun.

## 0.7.1

### Patch Changes

- c56e6df: Gzip browser-artifact and instrumentation-manifest uploads above 10KB. Drop source-map `sourcesContent` from uploaded browser artifacts so remapping still works without shipping original file text. The Rasputin API must accept `Content-Encoding: gzip` on `/browserArtifacts` and `/instrumentationManifest` before this SDK version is used in production builds.

## 0.7.0

### Minor Changes

- d1d6a88: Attach runtime evidence only from an opaque failure observation minted at a trusted boundary. Bare `captureException(error)` still reports the exception, but no longer attaches ambient ALS execution state. `scope.associateError` is replaced by `scope.observeError`. Successful executions discard evidence permanently, caught instrumented throws no longer consume the retained-error budget, and SvelteKit Request fallback stays unique-or-fail-closed.

### Patch Changes

- 6981aa9: Skip SvelteKit client recapture of serialized server failures, read nested object `.message` fields instead of `[object Object]`, and let `node()` turn capture on after an inert first start.

## 0.6.2

### Patch Changes

- ead04a3: Retry deploy announce and instrumentation-manifest upload after startup so a self-hosted API can reach itself once it is listening. Give each deploy, ingest, and manifest HTTP request 5 seconds before aborting.

## 0.6.1

### Patch Changes

- 7d8dc29: The Vite plugin no longer boots `RasputinInit` or infers a release SHA from git/env. Call `RasputinInit` yourself and pass the same git SHA as `release` to both the plugin and init. Core now validates that SHA with `parseReleaseSha` instead of `detectRelease`.

## 0.6.0

### Minor Changes

- bd732e5: Ship `@rasputin-ai/browser` with a Vite plugin that instruments frontend apps, uploads BrowserArtifacts on production builds (including a repository-relative source path), and reports errors with a public ingest DSN. `RasputinInit` now requires that DSN on Node and Elysia as well; a missing or invalid DSN leaves the SDK fully inert.

## 0.5.3

### Patch Changes

- 3a5c454: Keep a complete prefix of a value when the serialized-byte budget is hit, instead of replacing the whole snapshot with a stub. The existing `max_serialized_value_bytes` marker is reused; encode still falls back to today's stub if the prefix itself cannot fit. The default budget is now 16 KiB.

## 0.5.2

## 0.5.1

### Patch Changes

- b51fcf8: Brand tagged capture holes with a PostgreSQL-safe Private Use Area prefix instead of U+0000, which jsonb rejects with SQLSTATE 22P05.

## 0.5.0

### Minor Changes

- 265f52b: Restore in-place async instrumentation with hardened suspend/resume around supported `await` expressions so automatic capture keeps native async settlement semantics.
- c786bc7: Reduce recorder CPU on repeated and primitive calls without changing what Rasputin captures or how safely it captures it. Keep build-time `rasputin-instrument` as the production default and document `--import` / `--preload` as higher-RSS compatibility fallbacks.

### Patch Changes

- 265f52b: Skip deploy announcement when environment is missing, absorb announce failures so they cannot crash the host, and preserve the call receiver for `execution.trace()`.
- 265f52b: Treat missing or blank API keys as fully inert, observe process failures without taking over crash policy, redact URL userinfo on URL-like fields, and mark later executions when a plan was disabled after an attribution invariant.
- 265f52b: Make process initialization idempotent, treat a blank release as fully inert, skip already-instrumented modules, and replace `execution.run()` with caller-owned `createScope()`.
- 265f52b: Isolate generated `H.run` from AsyncLocalStorage failures, bump the automatic runtime contract to v3, fold only positively identified Rasputin/ALS frames, record skipped async functions honestly, and redact structured header pairs plus sensitive query keys on URL-like fields.
- 265f52b: Expose bounded transport attempt, retry, replay, timeout, and categorical failure counters through `client.getStats()` so production queue-drain failures can be diagnosed without logging payloads or sensitive error text.
- 265f52b: Ensure an empty transport flush cannot leave a stale completed flush promise that prevents later queued events from being sent.

## 0.4.1

## 0.4.0

### Minor Changes

- 0bf6131: Identify instrumented sources from the nearest `package.json` (`packageName` + package-relative path) instead of deploy filesystem paths. Manifest uploads are schema version 2, verified server-side against the exact Git release, and return a `verification` result with unresolved mappings and candidate paths.

  Add `sourceRoot` and `sourceRoots` for monorepos where the same relative path exists in more than one package. `repoRoot` and `moduleUrl` remain optional helpers for normalizing stack trace display only.

  Add `verifyConfiguration()` on Node and Elysia clients to check source mapping after startup. Print a one-time configuration report when the instrumentation manifest uploads; set `logSuccess: false` to silence successful reports while keeping failure warnings.

## 0.3.0

### Minor Changes

- 14e1def: Add bounded error runtime state, generic execution boundaries, automatic Elysia HTTP scoping, and SDK-owned Bun and Node source instrumentation for application function arguments, returns, throws, nesting, and duration. Repeated successful calls are sampled and represented by source-addressable aggregate events while throwing calls remain fully captured. Repo-relative file, directory, glob, and regular-expression exclusions can omit noisy source subtrees before values are serialized. Successful execution state is discarded and request bodies are never consumed.

### Patch Changes

- 9021126: Keep oversized JSON error messages valid JSON when truncating to the 8KB ingest cap. Dropped array items and object keys record the original count; truncated strings end with an ellipsis.
- 4ee636a: Require `release` on `RasputinOptions`, ingest events, summaries, and deploy announcements. Every captured error must be tied to a git commit SHA — pass `release: process.env.RASPUTIN_RELEASE!` at init. If no valid release can be resolved, the client stays inert and does not send events.
- d02cfb3: Send a deploy announcement when release detection fails so Rasputin can warn that error capture is disabled until a commit SHA is configured.

## 0.2.0

### Minor Changes

- 7a1c752: `RasputinInit` now requires `moduleUrl` or `repoRoot` so error file paths match your source. You'll get a warning if the folder looks like compiled output (`dist`, `build`, `out`, `.next`, `coverage`).

### Patch Changes

- 93ce0ca: Updated import for test file
- cd1e154: Burst grouping now follows the same identity axes as server fingerprints (type, code, and top frames as path:function). Summaries remap stacks at send so counts land on the exemplar group, ingest retries reuse an idempotency key, and SIGTERM waits for the last flush before the process can exit.
- 8927179: Release detection now prefers `RASPUTIN_RELEASE`, accepts only git SHAs (7–40 hex), falls back to `.git` HEAD when env vars are missing, and documents `release: process.env.RASPUTIN_RELEASE` in init examples.

## 0.1.4

### Patch Changes

- 7206511: Fix Bun module resolution by removing unpublished src export paths from published packages.

## 0.1.3

### Patch Changes

- 822bba3: Added README.md files for packages

## 0.1.2

### Patch Changes

- 44af7bb: Point default apiUrl at https://rasputin-api.fly.dev for ingest and deploy announcements.

## 0.1.1

### Patch Changes

- Add automated SDK releases and publish under the @rasputin-ai npm scope.
