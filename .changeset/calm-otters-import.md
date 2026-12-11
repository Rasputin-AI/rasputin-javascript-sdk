---
"@rasputin-ai/node": patch
"@rasputin-ai/sveltekit": patch
---

Fix a startup crash (`Cannot access '__rasputinRun__' before initialization`) when a circular import calls an instrumented function before its module has finished loading.
