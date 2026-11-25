---
"@rasputin-ai/core": minor
"@rasputin-ai/node": minor
"@rasputin-ai/elysia": minor
"@rasputin-ai/browser": minor
"@rasputin-ai/sveltekit": minor
---

Make adaptive execution recording the default on Node, Elysia, and SvelteKit. Omit `alwaysCaptureValues` or set it to `false` for light capture until a qualifying error; set `alwaysCaptureValues: true` to keep capturing values on every execution. Replace `adaptive.enabled` / `adaptive.fullCaptureDurationMs` with `alwaysCaptureValues` and `dynamicFullCaptureDurationMs` (default one hour).
