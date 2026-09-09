---
'@rasputin-ai/core': patch
'@rasputin-ai/node': patch
'@rasputin-ai/elysia': patch
---

Ensure an empty transport flush cannot leave a stale completed flush promise that prevents later queued events from being sent.
