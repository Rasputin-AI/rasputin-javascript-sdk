---
"@rasputin-ai/core": minor
"@rasputin-ai/node": minor
"@rasputin-ai/elysia": minor
"@rasputin-ai/sveltekit": minor
---

Share one duration-sampling policy and one timing measurement between function metrics and lightweight execution recording.

`dynamicDurationSampling` (default `false`) is an SDK-level option on Node, Elysia, and SvelteKit. It replaces `executionRecorder.adaptive.dynamicDurationSampling` and `functionMetrics.dynamicDurationSampling`. True counts every eligible call and failure, and measures durations on the existing progressive schedule per function, direct caller, and execution type. Counters reset hourly; the tail rate continues after 5,000 calls. Selected sessions, activations, and full capture still record every duration. Metric duration statistics follow the same schedule so incident traffic does not bias aggregates. Sampled uploads use `timing_sampled_v1`. Incomplete recordings include `durationSampling: { policy: "progressive" }`.
