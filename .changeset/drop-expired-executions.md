---
"@rasputin-ai/node": patch
---

Drop an execution that expires without failing, so a request that outlives the hold window is not retained for the life of the process.
