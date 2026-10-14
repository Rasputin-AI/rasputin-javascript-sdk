---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/browser": patch
"@rasputin-ai/elysia": patch
"@rasputin-ai/sveltekit": patch
---

`scrubPII` now defaults to `false`. Set `scrubPII: true` to redact personal data such as names, emails, and phone numbers during ingest. Authentication secrets are still always redacted.
