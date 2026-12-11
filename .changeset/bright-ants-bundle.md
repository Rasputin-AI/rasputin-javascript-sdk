---
"@rasputin-ai/node": minor
"@rasputin-ai/sveltekit": patch
---

Add support for bundled and minified server apps with `rasputin()` from `@rasputin-ai/node/bundler`, for Rolldown, tsdown, Vite (SSR builds) and Rollup. Stack traces keep their function and package names, and source maps are turned on when the build has not set them.

Apps instrumented while they are built, including SvelteKit, now record argument names.
