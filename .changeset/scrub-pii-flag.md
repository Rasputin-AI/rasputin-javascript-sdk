---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/browser": patch
"@rasputin-ai/elysia": patch
"@rasputin-ai/sveltekit": patch
---

Add a `scrubPII` init option, default true, so ingest can skip personal-data redaction while still stripping secrets.
