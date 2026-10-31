---
'@rasputin-ai/core': minor
'@rasputin-ai/node': minor
'@rasputin-ai/browser': minor
'@rasputin-ai/sveltekit': minor
---

Uploaded instrumentation manifests and browser artifacts no longer include function `params`, call-site `argIdentifiers`, or `destructures`. Recordings attach parameter names on `runtime_state.functions` instead. Browser artifact uploads also omit local remapping and classification fields that stay in the Vite build cache.
