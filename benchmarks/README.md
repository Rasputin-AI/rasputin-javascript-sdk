# SDK benchmarks

`benchmarks/tier0` is the in-repository mechanism benchmark suite. It answers one question per
mechanism — what does this piece of the SDK cost, and how does that cost scale — and it compares
the working tree against a git ref so a pull request cannot change a mechanism's cost class or
magnitude unnoticed. Customer-visible overhead (CPU per request, latency, memory, capacity) is the
job of the controlled lab in `rasputin-sdk-canary`, which measures whole processes under load; the
two are complementary and Tier-0 must not be read as production overhead.

## Mechanisms

| Id | Mechanism | Cases | Sweep (scaling exponent) |
| --- | --- | --- | --- |
| M1 | Safe serializer | 17 value shapes plus two sweeps | `serialize.nodes` expected 1 (linear in visited nodes); `serialize.truncated-array` expected 0 (a truncated array must not scale with its true length) |
| M2 | Instrumentation wrapper | no runtime, recorder disabled, captured calls, object args, suppressed repeats | — |
| M3 | `createScope` fixed cost | sync, sync with HTTP metadata, async, async with awaits | — |
| M4 | Error snapshot | prebuilt manifest sweep, delta manifest, depth 20 | `error.snapshot.manifest` expected 0 (an error should not cost O(application size)) |
| M5 | Source transform | generated module sweep with output-size and inline-source-map metrics | `transform.functions` expected 1 |
| M6 | Manifest hash | synthetic manifest sweep | `manifest.hash.functions` expected 1 |
| M7 | Transport flush | events per flush sweep | `transport.flush.events` expected 0 per event |
| M8 | Promise handling | native async, thenable, sync function returning a promise | — |

Semantic tripwires (currently `unhandled-rejection`) run in the same processes. They exist only for
behaviour that needs a real process to show; language and transformation correctness stays in the
SDK test suite.

## Protocol

- Two arms: `comparison` is the working tree, `baseline` is a detached git worktree of the ref
  passed with `--baseline` (default `HEAD`). Both arms are bundled with esbuild from source; the
  baseline's `@rasputin-ai/core` dist is rebuilt when stale so the measured code is the ref's code.
- Every case runs in its own fresh process per arm, and the two arms of a case run back to back.
  Leftover JIT and heap state from an earlier case was observed to change a later case's steady state
  several-fold, so cases never share a process. Back-to-back pairing puts host drift on both arms.
- Each process warms up until at least 250 ms and two chunks have run, re-estimating the steady per
  op cost from the last chunk, then sizes batches from that steady cost. The first call of an op can
  be an order of magnitude slower than steady state on JavaScriptCore.
- `--rounds` (default 4) repeats the whole schedule with the arm order alternating, so each case has
  rounds × batches samples per arm. Slow ops are budget-limited to `--case-budget-ms` (default
  3000): they get fewer, single-iteration batches and the report says so.
- Every op result is folded into a sink that is written to the raw output, so the JIT cannot discard
  an op whose return value would otherwise be unused.

## Gates

`gates.json` is the only place thresholds live.

- Case ratio gates compare the median per-unit time of `comparison` over `baseline` with a 99%
  bootstrap percentile interval. `fail` means the whole interval is above `maxRatio`; `warn` means
  the estimate is above but the interval reaches below it; `improved` means the whole interval is
  below `improvementRatio`.
- Sweep gates fit a log–log slope across the sweep's points with a bootstrap interval. `fail` when
  the interval's lower bound exceeds `maxSlope`, or when the slope rose by more than
  `maxSlopeIncrease` over the baseline's slope while sitting above `expectedSlope`. The absolute
  slope limit describes the working tree; the slope-increase gate is what detects a complexity
  change introduced by the change under test.
- `unavailable` means the case could not run on one arm (module missing, or the code path was not
  exercised). It is not a pass; the report states the reason.
- Waivers carry a gate id, a reason, and an expiry date. Expired waivers are ignored.

## Controls

`--controls` runs the harness against itself before the verdict is trusted:

- Negative control: the working tree against itself for half the rounds. Any ratio failure or
  slope-increase detection is a harness false positive and marks the run untrustworthy.
- Positive controls: the working tree against itself with a known regression injected —
  `serialize-cost` doubles serializer work, `call-cost` adds a fixed per-call spin,
  `transform-superlinear` adds one extra power of file size to the transform, `error-linear` adds
  half a power of manifest size to the error snapshot. Each must be detected by the corresponding
  gate.

If any control fails the exit code is 2 and the report header says the verdict must not be trusted.

## Output

`artifacts/tier0/<timestamp>/` holds `raw/<tag>/round-<n>/<arm>/<case>.json` (one file per
process: batches in ns per unit, warmup time, iteration counts, budget flag, case metrics, runtime
version, sink), `result.json` (arguments, gates, host, git SHAs and dirty flags for both arms,
command line, analysis), `report.md`, control files, and `checksums.sha256` over everything but the
worker bundles. The raw files are the record; the report is derived from them.

## Running

```bash
bun run tier0 -- --baseline origin/main --runtime node --rounds 4 --controls
bun run tier0 -- --baseline HEAD --runtime bun --cases M4,M6 --no-build
```

`--cases` accepts mechanism ids, case ids, or id prefixes such as a sweep group. A full run with
controls takes about 11 minutes on Node and longer on Bun, mostly in the slow error-snapshot and
manifest-hash cases. CI (`.github/workflows/sdk-tier0-benchmarks.yml`) runs both runtimes on every
pull request that touches `core`, `node`, or `benchmarks`, against the merge base.

## Limits

Absolute numbers depend on the host and are only comparable between the two arms of the same run.
CI runners are shared virtual machines: the paired design cancels slow drift but not a noisy
neighbour landing on one arm's batches; the controls exist to catch the resulting false positives
rather than to prevent them. The suite measures mechanisms in isolation, so it cannot see costs that
only appear under GC pressure, concurrency, or sustained load — those belong to the lab.
