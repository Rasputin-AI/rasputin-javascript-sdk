---
"@rasputin-ai/browser": patch
"@rasputin-ai/sveltekit": patch
---

Pin the TypeScript compiler used by `@rasputin-ai/browser` and `@rasputin-ai/sveltekit` to 5.x. TypeScript 7 no longer ships the compiler API the Vite plugins need, so `>=5` could resolve to 7 and crash `vite build`.
