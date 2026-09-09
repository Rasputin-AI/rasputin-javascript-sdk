---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/elysia": patch
---

Isolate generated `H.run` from AsyncLocalStorage failures, bump the automatic runtime contract to v3, fold only positively identified Rasputin/ALS frames, record skipped async functions honestly, and redact structured header pairs plus sensitive query keys on URL-like fields.
