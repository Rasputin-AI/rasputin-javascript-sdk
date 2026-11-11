---
"@rasputin-ai/core": minor
"@rasputin-ai/node": minor
"@rasputin-ai/elysia": minor
"@rasputin-ai/sveltekit": minor
---

Function and execution metrics are always on for a valid SDK client. The `functionMetrics` and `executionMetrics` init options are removed. Execution recording `/sync` no longer registers execution types; metrics ingestion does. Periodic `/sync` polling is 30 seconds.
