---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/elysia": patch
---

Make process initialization idempotent, treat a blank release as fully inert, skip already-instrumented modules, and replace `execution.run()` with caller-owned `createScope()`.
