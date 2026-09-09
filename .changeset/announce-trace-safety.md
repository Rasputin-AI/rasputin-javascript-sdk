---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/elysia": patch
---

Skip deploy announcement when environment is missing, absorb announce failures so they cannot crash the host, and preserve the call receiver for `execution.trace()`.
