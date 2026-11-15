---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/elysia": patch
"@rasputin-ai/sveltekit": patch
---

Skip uploading an instrumentation manifest the API already stored. Runtime and build-time uploads fingerprint the snapshot and ask the server before sending the JSON. Waiting builds wait long enough to take over an abandoned reservation.
