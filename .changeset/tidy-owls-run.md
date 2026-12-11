---
"@rasputin-ai/node": patch
---

Fix the `rasputin-instrument` command, which did not run when installed from npm: it failed on Linux and macOS, and did nothing on Windows.
