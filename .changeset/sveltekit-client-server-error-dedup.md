---
'@rasputin-ai/core': patch
'@rasputin-ai/browser': patch
'@rasputin-ai/sveltekit': patch
---

Skip SvelteKit client recapture of serialized server failures, read nested object `.message` fields instead of `[object Object]`, and let `node()` turn capture on after an inert first start.
