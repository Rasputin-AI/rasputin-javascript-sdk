---
"@rasputin-ai/sveltekit": patch
---

Pin `@rasputin-ai/sveltekit`'s `typescript` dependency to 5.x. TypeScript 7 no longer ships the compiler API the Vite plugin needs, so `>=5` could resolve to 7 and crash `vite build`.
