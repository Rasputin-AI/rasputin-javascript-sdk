# Runtime recorder hot-path optimization

## Status

Accepted for the current SDK. There are no production users, so the generated helper and internal recorder APIs were replaced rather than dual-maintained.

## Context

The Node 22 bare-metal recorder benchmark showed:

- Fast requests add about 79µs/request, of which 43µs is inline recorder time.
- Function-heavy requests add about 1.1–1.2ms/request. Most of that is inline work on a suppressed-call path that ran ~774 times per request.
- RSS grows 61–83 MB even though live recorder state is tiny. The load-time transformer imports TypeScript into the application process.

Transport, error retention, and the 1% error workload were not the first problem.

## Decision

1. Transform compiled unbundled JavaScript at build time. Keep `--import` / `--preload` as a compatibility fallback that still loads TypeScript.
2. Emit one compact function-plan table per module. Instrumented calls pass a numeric index, arguments, and a callback. The module caches the registry binding, not a forever-no-runtime answer.
3. Key repeated-call groups by a process-local numeric plan id with an array slot plus an undefined-parent fast path. Keep a compact internal suppression group, insert a lightweight ordering placeholder, and materialize `function_calls_suppressed` only when producing error state.
4. Compile serializer limits and redaction keys once per recorder. Fast-path primitives (`null`, booleans, finite numbers, short JSON-safe strings, `undefined`, BigInt, symbols, and functions) so captured values skip recursive traversal and `JSON.stringify` when the encoded size is exact. Redact during the first traversal of objects. Keep descriptor reads so getters never run.
5. Bind each instrumented module to a dispatch cell when a runtime becomes active, so generated wrappers do not look up `runtimes.at(-1)` or a prepared-plan `WeakMap` on every call. The cell rebinds when clients are installed, replaced, or closed.
6. Do not start pooled binary journals until the paired bare-metal benchmark is rerun against an immutable prerelease. Compact JavaScript event records are the next step only if captured-call allocation remains dominant after the suppression, serializer, and dispatch work.

## Consequences

- Production `import '@rasputin-ai/node'` no longer loads TypeScript.
- Public `execution.run()`, `execution.trace()`, `captureException()`, and `getStats()` are unchanged. `RuntimeExecutionState` remains version 2 JSON.
- `runFunction(string | definition)` stays as the manual path. Automatic instrumentation binds each module to prepared plans through a dispatch cell.
- Timing still uses `process.hrtime.bigint()`. A diagnostic read costs about 32ns on the development machine, so inline-time counters remain measured, not estimated.
- Instrumented modules bind to prepared plans through a process-local dispatch cell. Closing a client restores the previous runtime or the original callback.
- Compact pooled journals (Phase 5) are not justified yet. Revisit only if the paired function-heavy checkpoint still misses its CPU target after suppression, primitive serialization, and dispatch binding.

## Diagnostic microbenchmarks (development machine, not authoritative)

These isolate helper/recorder work. They do not replace the bare-metal paired benchmark.

Before this optimization:

| Path | Cost |
| --- | ---: |
| `process.hrtime.bigint()` | 0.032 µs |
| Helper, no active execution | 0.145 µs |
| Execution create/finish, no calls | 1.326 µs |
| Helper inside an execution | 0.610 µs |
| First captured sync primitive call | 3.082 µs |
| Successful suppressed sync call | 0.545 µs |
| Suppressed invocation that throws | 12.692 µs |
| Small object serialize | 0.696 µs |
| Large nested/cyclic/redacted serialize | 14.406 µs |

After compact suppression, primitive serialize fast paths, and bound module dispatch:

| Path | Cost |
| --- | ---: |
| `process.hrtime.bigint()` | 0.027 µs |
| Helper, no active execution | 0.108 µs |
| Execution create/finish, no calls | 1.088 µs |
| Helper inside an execution | 0.288 µs |
| First captured sync primitive call | 2.425 µs |
| Successful suppressed sync call | 0.332 µs |
| Suppressed invocation that throws | 9.872 µs |
| Primitive number serialize | 0.021 µs |
| Small object serialize | 0.579 µs |
| Large nested/cyclic/redacted serialize | 12.833 µs |

20k successful suppressed calls produced a 0.00 MB heap delta after GC. Captured-call allocation was not dominant on this path, so a compact event journal was not added.

Startup RSS on the same machine: uninstrumented runtime ~172 MB, load-time transformer preload ~229 MB. Build-time mode is how the TypeScript RSS tax is removed from production.

## Benchmark configurations

Report A/B/C against the same Git SHA and lockfile:

- A: uninstrumented application, SDK initialized, recorder disabled
- B: build-time instrumented application, recorder disabled
- C: build-time instrumented application, recorder enabled
