---
"@rasputin-ai/node": patch
---

Give load-time function metrics a package-stable identity and share declarations across bundled SDK entry points.

Use the release SHA for metrics versioning and remove metrics-specific build keys. Fallback declaration identities now merge across replicas of the same release without claiming continuity across releases. Producer and batch IDs remain solely for upload deduplication.
