---
"@rasputin-ai/core": minor
"@rasputin-ai/browser": minor
---

Ship `@rasputin-ai/browser` with a Vite plugin that instruments frontend apps, uploads BrowserArtifacts on production builds (including a repository-relative source path), and reports errors with a public ingest DSN. `RasputinInit` now requires that DSN on Node and Elysia as well; a missing or invalid DSN leaves the SDK fully inert.
