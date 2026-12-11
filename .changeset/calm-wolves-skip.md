---
"@rasputin-ai/node": patch
---

The runtime loader and `rasputin-instrument` now leave a bundle alone when it is already instrumented or has the SDK bundled into it. Loading such a bundle used to record every call twice, or crash with a stack overflow when the SDK was inside it.
