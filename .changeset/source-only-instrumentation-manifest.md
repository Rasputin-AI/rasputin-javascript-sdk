---
"@rasputin-ai/core": minor
"@rasputin-ai/node": minor
"@rasputin-ai/elysia": minor
"@rasputin-ai/sveltekit": minor
---

Replace the server instrumentation manifest with a deduplicated source-file inventory. Uploads and prebuilt artifacts no longer include functions or call sites; skip reasons and instrumentation counts are computed locally, and source verification still comes from the server.
