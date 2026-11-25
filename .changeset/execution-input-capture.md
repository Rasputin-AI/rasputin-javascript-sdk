---
"@rasputin-ai/core": minor
"@rasputin-ai/node": minor
"@rasputin-ai/elysia": minor
"@rasputin-ai/sveltekit": minor
---

Add `scope.captureInput()` so an execution can keep one input snapshot even in light adaptive mode. Elysia captures the parsed request body automatically; jobs and custom scopes call it directly.
