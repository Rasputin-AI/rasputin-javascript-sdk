# @rasputin-ai/node

## 1.2.0

### Patch Changes

- @rasputin-ai/core@1.2.0

## 1.1.0

### Minor Changes

- 63bf7d1: Add support for bundled and minified server apps with `rasputin()` from `@rasputin-ai/node/bundler`, for Rolldown, tsdown, Vite (SSR builds) and Rollup. Stack traces keep their function and package names, and source maps are turned on when the build has not set them.

  Apps instrumented while they are built, including SvelteKit, now record argument names.

- a96c798: Add an esbuild plugin, `@rasputin-ai/node/esbuild`, which also works with tsup through its `esbuildPlugins` option.

  ```ts
  import { rasputin } from "@rasputin-ai/node/esbuild";

  // esbuild: plugins: [...]. tsup: esbuildPlugins: [...].
  rasputin({
    release: process.env.GIT_SHA!,
    projectApiKey: process.env.RASPUTIN_API_KEY,
  });
  ```

  List it after any other plugin that loads source files. With tsup, set `sourcemap: true`.

- 180aa16: `dynamicDurationSampling` is now on by default to keep overhead low: every call and failure is still counted, but only a sample of calls is timed. Set it to `false` to time every call.

### Patch Changes

- 180aa16: Check for recording sessions every 5 seconds instead of every 30, so a session you start in Rasputin is picked up sooner.
- 5cb7080: Fix a startup crash (`Cannot access '__rasputinRun__' before initialization`) when a circular import calls an instrumented function before its module has finished loading.
- 602dd79: The runtime loader and `rasputin-instrument` now leave a bundle alone when it is already instrumented or has the SDK bundled into it. Loading such a bundle used to record every call twice, or crash with a stack overflow when the SDK was inside it.
- 63bf7d1: Fix error stack traces from `rasputin-instrument` pointing at compiled files or the wrong line. Errors now point at your original TypeScript, so existing error groups from compiled apps regroup once.
- 82050a3: Add the `@rasputin-ai/node/analyze` entry point, which counts the functions Rasputin can instrument in a source file without running it.
- 180aa16: Fix the `rasputin-instrument` command, which did not run when installed from npm: it failed on Linux and macOS, and did nothing on Windows.
  - @rasputin-ai/core@1.1.0

## 1.0.2

### Patch Changes

- Updated dependencies [2699c9b]
  - @rasputin-ai/core@1.0.2

## 1.0.1

### Patch Changes

- Updated dependencies [b9d8402]
  - @rasputin-ai/core@1.0.1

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

### Patch Changes

- Updated dependencies [de29285]
- Updated dependencies [81b8549]
- Updated dependencies [8fbd641]
- Updated dependencies [95dabb7]
- Updated dependencies [f61b9bc]
- Updated dependencies [11fd031]
- Updated dependencies [11fd031]
  - @rasputin-ai/core@1.0.0

## 0.16.0

### Minor Changes

- 3da6450: Remove the `scrubPII` init option. Ingest no longer classifies personal data with an LLM. Default sensitive property names and `redactKeys` still mask captured values.

### Patch Changes

- Updated dependencies [3da6450]
  - @rasputin-ai/core@0.16.0

## 0.15.1

### Patch Changes

- 7a69cd8: Skip uploading an instrumentation manifest the API already stored. Runtime and build-time uploads fingerprint the snapshot and ask the server before sending the JSON. Waiting builds wait long enough to take over an abandoned reservation.
- Updated dependencies [7a69cd8]
  - @rasputin-ai/core@0.15.1

## 0.15.0

### Minor Changes

- 375c58c: Function and execution metrics are always on for a valid SDK client. The `functionMetrics` and `executionMetrics` init options are removed. Execution recording `/sync` no longer registers execution types; metrics ingestion does. Periodic `/sync` polling is 30 seconds.

### Patch Changes

- Updated dependencies [375c58c]
  - @rasputin-ai/core@0.15.0

## 0.14.0

### Minor Changes

- b673fea: Collect execution-level volume, failure, and duration metrics independently of recordings.
- 5b8688c: Share one duration-sampling policy and one timing measurement between function metrics and lightweight execution recording.

  `dynamicDurationSampling` (default `false`) is an SDK-level option on Node, Elysia, and SvelteKit. It replaces `executionRecorder.adaptive.dynamicDurationSampling` and `functionMetrics.dynamicDurationSampling`. True counts every eligible call and failure, and measures durations on the existing progressive schedule per function, direct caller, and execution type. Counters reset hourly; the tail rate continues after 5,000 calls. Selected sessions, activations, and full capture still record every duration. Metric duration statistics follow the same schedule so incident traffic does not bias aggregates. Sampled uploads use `timing_sampled_v1`. Incomplete recordings include `durationSampling: { policy: "progressive" }`.

### Patch Changes

- Updated dependencies [b673fea]
- Updated dependencies [5b8688c]
  - @rasputin-ai/core@0.14.0

## 0.13.1

### Patch Changes

- 796dc2a: Require `environment` to be `local`, `staging`, or `production`. Missing or any other value leaves the SDK inert.
- 1a889d9: Function metrics start with a valid SDK client and export full-duration minute histograms. Set `functionMetrics.enabled: false` to turn them off. Collection uses the existing enter/fail/end instrumentation; the recorder can stay off.

  Auto-instrumented successful calls share their completion timestamp between the recorder and metrics, avoiding a duplicate clock read.

- 1a889d9: Give load-time function metrics a package-stable identity and share declarations across bundled SDK entry points.

  Use the release SHA for metrics versioning and remove metrics-specific build keys. Fallback declaration identities now merge across replicas of the same release without claiming continuity across releases. Producer and batch IDs remain solely for upload deduplication.

- 1a889d9: Include function metric identities and source metadata in server instrumentation manifests so the server can register functions before they execute. Preserve prebuilt inventory when runtime modules are loaded, and carry the same metadata through transform caches and SvelteKit server uploads.

  Require the declaration on every server manifest function so incomplete inventories fail explicitly.

- Updated dependencies [796dc2a]
- Updated dependencies [1a889d9]
- Updated dependencies [1a889d9]
- Updated dependencies [1a889d9]
  - @rasputin-ai/core@0.13.1

## 0.13.0

### Minor Changes

- f5a44c2: Uploaded instrumentation manifests and browser artifacts no longer include function `params`, call-site `argIdentifiers`, or `destructures`. Recordings attach parameter names on `runtime_state.functions` instead. Browser artifact uploads also omit local remapping and classification fields that stay in the Vite build cache.

### Patch Changes

- Updated dependencies [f5a44c2]
  - @rasputin-ai/core@0.13.0

## 0.12.1

### Patch Changes

- 1506267: Keep duration-sampling caller tracking on the current async store. Repeated calls no longer enter a new async context just to remember the caller, whether or not sampling is enabled.
  - @rasputin-ai/core@0.12.1

## 0.12.0

### Minor Changes

- fc1f1ee: Replace `executionRecorder.mode` with `adaptive.enabled`. Set `adaptive.enabled: true` to record calls and timings without values until a qualifying error activates full capture. The default stays full-value capture.

  Inactive adaptive can skip some call clocks with `adaptive.dynamicDurationSampling`. It defaults to `false`: enabling adaptive still times every eligible invocation. Set it to `true` to time each function more often at first, then less often as that function is called more from the same caller on the same execution type. Counters reset every hour. Invalid values are treated as `false`. Selected sessions and activations stay fully timed. Counts and call history are retained.

  Unsampled calls omit `timestampMs` and `durationMs`. Incomplete snapshots stay at version 4 and include `durationSampling: { policy: "progressive" }`. Fully timed recordings omit that field. The first unexpected error includes the recorded call history, including untimed calls.

  Node recorder defaults keep one detailed successful call per function under the same parent (`maxCapturedCallsPerFunction: 1`) and up to 1500 events per execution (`maxEventsPerExecution: 1500`). Further successful repeats are summarized. The browser recorder is unchanged.

### Patch Changes

- Updated dependencies [fc1f1ee]
  - @rasputin-ai/core@0.12.0

## 0.11.4

### Patch Changes

- 51aade0: Skip execution-recording session sync when `executionRecorder.sessions` is `false`.
  - @rasputin-ai/core@0.11.4

## 0.11.3

### Patch Changes

- e60668e: Drop an execution that expires without failing, so a request that outlives the hold window is not retained for the life of the process.
  - @rasputin-ai/core@0.11.3

## 0.11.2

### Patch Changes

- Updated dependencies [4ca55fc]
  - @rasputin-ai/core@0.11.2

## 0.11.1

### Patch Changes

- 289ec5e: Capture-session recorder overrides can go above or below process defaults for the duration of the session.
  - @rasputin-ai/core@0.11.1

## 0.11.0

### Patch Changes

- Updated dependencies [6c7b2b4]
  - @rasputin-ai/core@0.11.0

## 0.10.2

### Patch Changes

- @rasputin-ai/core@0.10.2

## 0.10.1

### Patch Changes

- @rasputin-ai/core@0.10.1

## 0.10.0

### Minor Changes

- 71d9b07: Captured values are no longer redacted in the SDK. `redactKeys` is sent with ingest batches and applied by Rasputin with the default sensitive names. Exact environment-variable secret matching is removed; remaining secret-shaped strings are still classified at ingest. Raw bounded values now reach Rasputin before that pass.

### Patch Changes

- e3a61ec: `scrubPII` now defaults to `false`. Set `scrubPII: true` to redact personal data such as names, emails, and phone numbers during ingest. Authentication secrets are still always redacted.
- Updated dependencies [71d9b07]
- Updated dependencies [e3a61ec]
  - @rasputin-ai/core@0.10.0

## 0.9.1

### Patch Changes

- b0e9063: `logSuccess` now defaults to `false`. Set `logSuccess: true` to print the one-time configuration summary on successful setup. Failure warnings are unchanged.
- Updated dependencies [b0e9063]
  - @rasputin-ai/core@0.9.1

## 0.9.0

### Minor Changes

- 3c29b43: Remove the unused `runtimeStateTargetBytes` and `maxRuntimeStateBytes` recorder options. Error snapshots are capped at 256 KiB.

### Patch Changes

- Updated dependencies [3c29b43]
  - @rasputin-ai/core@0.9.0

## 0.8.0

### Minor Changes

- 5aa6ff1: Include throw-site line and column in the burst key so two positions in the same function do not share a grouping_ref.
- 5aa6ff1: Attach ingest grouping_ref on events and summaries, split burst buckets by route/method/message (without the generic id token), and raise the ingest request timeout to 20s so mixed Jev classify can finish.

### Patch Changes

- a9be97b: On Node startup, automatically redact likely `process.env` secret values inside captured strings — including error messages, return values, URL-encoded forms, and passwords extracted from connection URLs.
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

## 0.7.1

### Patch Changes

- Updated dependencies [c56e6df]
  - @rasputin-ai/core@0.7.1

## 0.7.0

### Minor Changes

- d1d6a88: Attach runtime evidence only from an opaque failure observation minted at a trusted boundary. Bare `captureException(error)` still reports the exception, but no longer attaches ambient ALS execution state. `scope.associateError` is replaced by `scope.observeError`. Successful executions discard evidence permanently, caught instrumented throws no longer consume the retained-error budget, and SvelteKit Request fallback stays unique-or-fail-closed.

### Patch Changes

- Updated dependencies [d1d6a88]
- Updated dependencies [6981aa9]
  - @rasputin-ai/core@0.7.0

## 0.6.2

### Patch Changes

- ead04a3: Retry deploy announce and instrumentation-manifest upload after startup so a self-hosted API can reach itself once it is listening. Give each deploy, ingest, and manifest HTTP request 5 seconds before aborting.
- Updated dependencies [ead04a3]
  - @rasputin-ai/core@0.6.2

## 0.6.1

### Patch Changes

- Updated dependencies [7d8dc29]
  - @rasputin-ai/core@0.6.1

## 0.6.0

### Patch Changes

- Updated dependencies [bd732e5]
  - @rasputin-ai/core@0.6.0

## 0.5.3

### Patch Changes

- Updated dependencies [3a5c454]
  - @rasputin-ai/core@0.5.3

## 0.5.2

### Patch Changes

- 9f9af26: Restore captured arguments for arrow parameters that statically destructure already-bound names. Computed or effectful binding keys stay omitted so their expressions are not re-run.
  - @rasputin-ai/core@0.5.2

## 0.5.1

### Patch Changes

- b51fcf8: Brand tagged capture holes with a PostgreSQL-safe Private Use Area prefix instead of U+0000, which jsonb rejects with SQLSTATE 22P05.
- Updated dependencies [b51fcf8]
  - @rasputin-ai/core@0.5.1

## 0.5.0

### Minor Changes

- 265f52b: Restore in-place async instrumentation with hardened suspend/resume around supported `await` expressions so automatic capture keeps native async settlement semantics.
- 265f52b: Speed up build and load-time instrumentation with sparse inline source maps, a bounded transform cache, and a 500ms manifest-upload debounce. On Node.js 22, recommend `--experimental-async-context-frame` so AsyncLocalStorage matches Node 24.
- c786bc7: Reduce recorder CPU on repeated and primitive calls without changing what Rasputin captures or how safely it captures it. Keep build-time `rasputin-instrument` as the production default and document `--import` / `--preload` as higher-RSS compatibility fallbacks.

### Patch Changes

- 265f52b: Skip deploy announcement when environment is missing, absorb announce failures so they cannot crash the host, and preserve the call receiver for `execution.trace()`.
- 265f52b: Serialize Date values at maxDepth so wrapped return payloads keep timestamps instead of empty truncation stubs.
- 265f52b: Treat missing or blank API keys as fully inert, observe process failures without taking over crash policy, redact URL userinfo on URL-like fields, and mark later executions when a plan was disabled after an attribution invariant.
- 265f52b: Make process initialization idempotent, treat a blank release as fully inert, skip already-instrumented modules, and replace `execution.run()` with caller-owned `createScope()`.
- 265f52b: Isolate generated `H.run` from AsyncLocalStorage failures, bump the automatic runtime contract to v3, fold only positively identified Rasputin/ALS frames, record skipped async functions honestly, and redact structured header pairs plus sensitive query keys on URL-like fields.
- 265f52b: Expose bounded transport attempt, retry, replay, timeout, and categorical failure counters through `client.getStats()` so production queue-drain failures can be diagnosed without logging payloads or sensitive error text.
- 265f52b: Ensure an empty transport flush cannot leave a stale completed flush promise that prevents later queued events from being sent.
- Updated dependencies [265f52b]
- Updated dependencies [265f52b]
- Updated dependencies [265f52b]
- Updated dependencies [265f52b]
- Updated dependencies [c786bc7]
- Updated dependencies [265f52b]
- Updated dependencies [265f52b]
- Updated dependencies [265f52b]
  - @rasputin-ai/core@0.5.0

## 0.4.1

### Patch Changes

- 68b0b45: Add cumulative inline timing stats to `getStats().recorder`: `measuredExecutions`, `totalInlineWallTimeMs`, and `maxInlineWallTimeMs`.
  - @rasputin-ai/core@0.4.1

## 0.4.0

### Patch Changes

- Updated dependencies [0bf6131]
  - @rasputin-ai/core@0.4.0

## 0.3.0

### Minor Changes

- 14e1def: Add bounded error runtime state, generic execution boundaries, automatic Elysia HTTP scoping, and SDK-owned Bun and Node source instrumentation for application function arguments, returns, throws, nesting, and duration. Repeated successful calls are sampled and represented by source-addressable aggregate events while throwing calls remain fully captured. Repo-relative file, directory, glob, and regular-expression exclusions can omit noisy source subtrees before values are serialized. Successful execution state is discarded and request bodies are never consumed.

### Patch Changes

- Updated dependencies [9021126]
- Updated dependencies [4ee636a]
- Updated dependencies [14e1def]
- Updated dependencies [d02cfb3]
  - @rasputin-ai/core@0.3.0

## 0.2.0

### Minor Changes

- 7a1c752: `RasputinInit` now requires `moduleUrl` or `repoRoot` so error file paths match your source. You'll get a warning if the folder looks like compiled output (`dist`, `build`, `out`, `.next`, `coverage`).

### Patch Changes

- Updated dependencies [93ce0ca]
- Updated dependencies [cd1e154]
- Updated dependencies [8927179]
- Updated dependencies [7a1c752]
  - @rasputin-ai/core@0.2.0

## 0.1.4

### Patch Changes

- 7206511: Fix Bun module resolution by removing unpublished src export paths from published packages.
- Updated dependencies [7206511]
  - @rasputin-ai/core@0.1.4

## 0.1.3

### Patch Changes

- 822bba3: Added README.md files for packages
- Updated dependencies [822bba3]
  - @rasputin-ai/core@0.1.3

## 0.1.2

### Patch Changes

- Updated dependencies [44af7bb]
  - @rasputin-ai/core@0.1.2

## 0.1.1

### Patch Changes

- Add automated SDK releases and publish under the @rasputin-ai npm scope.

- Updated dependencies:
  - @rasputin-ai/core@0.1.1
