---
"@rasputin-ai/core": patch
"@rasputin-ai/browser": patch
"@rasputin-ai/sveltekit": patch
---

Gzip browser-artifact and instrumentation-manifest uploads above 10KB. Drop source-map `sourcesContent` from uploaded browser artifacts so remapping still works without shipping original file text. The Rasputin API must accept `Content-Encoding: gzip` on `/browserArtifacts` and `/instrumentationManifest` before this SDK version is used in production builds.
