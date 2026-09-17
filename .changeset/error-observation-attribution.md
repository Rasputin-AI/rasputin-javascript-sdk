---
'@rasputin-ai/core': minor
'@rasputin-ai/node': minor
'@rasputin-ai/elysia': minor
'@rasputin-ai/sveltekit': minor
---

Attach runtime evidence only from an opaque failure observation minted at a trusted boundary. Bare `captureException(error)` still reports the exception, but no longer attaches ambient ALS execution state. `scope.associateError` is replaced by `scope.observeError`. Successful executions discard evidence permanently, caught instrumented throws no longer consume the retained-error budget, and SvelteKit Request fallback stays unique-or-fail-closed.
