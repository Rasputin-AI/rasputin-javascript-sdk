---
"@rasputin-ai/node": patch
---

Fix error stack traces from `rasputin-instrument` pointing at compiled files or the wrong line. Errors now point at your original TypeScript, so existing error groups from compiled apps regroup once.
