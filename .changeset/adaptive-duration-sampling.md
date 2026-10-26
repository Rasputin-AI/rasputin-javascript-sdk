---
'@rasputin-ai/core': minor
'@rasputin-ai/node': minor
'@rasputin-ai/elysia': minor
'@rasputin-ai/sveltekit': minor
---

Replace `executionRecorder.mode` with `adaptive.enabled`. Set `adaptive.enabled: true` to record calls and timings without values until a qualifying error activates full capture. The default stays full-value capture.

Inactive adaptive can skip some call clocks with `adaptive.dynamicDurationSampling`. It defaults to `false`: enabling adaptive still times every eligible invocation. Set it to `true` to time each function more often at first, then less often as that function is called more from the same caller on the same execution type. Counters reset every hour. Invalid values are treated as `false`. Selected sessions and activations stay fully timed. Counts and call history are retained.

Unsampled calls omit `timestampMs` and `durationMs`. Incomplete snapshots stay at version 4 and include `durationSampling: { policy: "progressive" }`. Fully timed recordings omit that field. The first unexpected error includes the recorded call history, including untimed calls.

Node recorder defaults keep one detailed successful call per function under the same parent (`maxCapturedCallsPerFunction: 1`) and up to 1500 events per execution (`maxEventsPerExecution: 1500`). Further successful repeats are summarized. The browser recorder is unchanged.
