---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/elysia": patch
---

Retry deploy announce and instrumentation-manifest upload after startup so a self-hosted API can reach itself once it is listening. Give each deploy, ingest, and manifest HTTP request 5 seconds before aborting.
