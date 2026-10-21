---
"@rasputin-ai/core": patch
---

Release the socket, response body, and abort signal when an execution-recording sync finishes, so a long-running process no longer retains every successful sync.
