---
"@rasputin-ai/core": minor
"@rasputin-ai/node": minor
"@rasputin-ai/elysia": minor
"@rasputin-ai/browser": minor
"@rasputin-ai/sveltekit": minor
---

Remove the `scrubPII` init option. Ingest no longer classifies personal data with an LLM. Default sensitive property names and `redactKeys` still mask captured values.
