---
"@rasputin-ai/core": major
"@rasputin-ai/node": major
"@rasputin-ai/elysia": major
"@rasputin-ai/sveltekit": major
---

Remove `@rasputin-ai/browser` and make `@rasputin-ai/sveltekit` server-only. `@rasputin-ai/sveltekit` no longer exports `./client` or `rasputinClientHooks`, and no longer depends on `@rasputin-ai/browser`. Publishing should run: `npm deprecate "@rasputin-ai/browser@*" "This package is no longer published. Use @rasputin-ai/node, @rasputin-ai/elysia, or @rasputin-ai/sveltekit."` as a release step. After that publish, pin Rasputin's web, API, and worker apps to the new lockstep version.
