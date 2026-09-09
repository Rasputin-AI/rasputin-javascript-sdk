---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/elysia": patch
---

Expose bounded transport attempt, retry, replay, timeout, and categorical failure counters through `client.getStats()` so production queue-drain failures can be diagnosed without logging payloads or sensitive error text.
