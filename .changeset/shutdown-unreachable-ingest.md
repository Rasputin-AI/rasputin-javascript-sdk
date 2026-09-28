---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/browser": patch
"@rasputin-ai/elysia": patch
"@rasputin-ai/sveltekit": patch
---

Abort unreachable ingest connects in 2s without treating a live classify as timed out. Flush uses one abort timer (ref'd only when something is waiting) so shutdown cannot hang on Bun.
