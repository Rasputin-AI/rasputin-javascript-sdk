---
"@rasputin-ai/node": patch
"@rasputin-ai/elysia": patch
---

Restore captured arguments for arrow parameters that statically destructure already-bound names. Computed or effectful binding keys stay omitted so their expressions are not re-run.
