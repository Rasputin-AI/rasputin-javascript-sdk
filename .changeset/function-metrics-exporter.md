---
"@rasputin-ai/node": patch
"@rasputin-ai/elysia": patch
"@rasputin-ai/sveltekit": patch
---

Function metrics start with a valid SDK client and export full-duration minute histograms. Set `functionMetrics.enabled: false` to turn them off. Collection uses the existing enter/fail/end instrumentation; the recorder can stay off.

Auto-instrumented successful calls share their completion timestamp between the recorder and metrics, avoiding a duplicate clock read.
