---
"@rasputin-ai/core": minor
"@rasputin-ai/node": minor
"@rasputin-ai/browser": patch
"@rasputin-ai/elysia": minor
"@rasputin-ai/sveltekit": minor
---

Captured values are no longer redacted in the SDK. `redactKeys` is sent with ingest batches and applied by Rasputin with the default sensitive names. Exact environment-variable secret matching is removed; remaining secret-shaped strings are still classified at ingest. Raw bounded values now reach Rasputin before that pass.
