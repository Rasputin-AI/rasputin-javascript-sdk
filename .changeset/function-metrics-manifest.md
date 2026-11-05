---
"@rasputin-ai/core": patch
"@rasputin-ai/node": patch
"@rasputin-ai/sveltekit": patch
---

Include function metric identities and source metadata in server instrumentation manifests so the server can register functions before they execute. Preserve prebuilt inventory when runtime modules are loaded, and carry the same metadata through transform caches and SvelteKit server uploads.

Require the declaration on every server manifest function so incomplete inventories fail explicitly.
