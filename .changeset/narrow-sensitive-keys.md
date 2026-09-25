---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/browser": patch
"@rasputin-ai/elysia": patch
"@rasputin-ai/sveltekit": patch
---

Narrow default key redaction to names that are the secret itself (password, cookie, authorization, secret). Ambiguous names such as token and apiKey are left for ingest.
