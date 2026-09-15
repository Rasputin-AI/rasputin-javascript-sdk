---
"@rasputin-ai/core": patch
"@rasputin-ai/browser": patch
---

The Vite plugin no longer boots `RasputinInit` or infers a release SHA from git/env. Call `RasputinInit` yourself and pass the same git SHA as `release` to both the plugin and init. Core now validates that SHA with `parseReleaseSha` instead of `detectRelease`.
