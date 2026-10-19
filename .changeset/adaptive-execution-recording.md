---
"@rasputin-ai/core": minor
---

Add adaptive execution recording for Node, Elysia, and SvelteKit. Set `executionRecorder.mode` to `"adaptive"` to register execution types with Rasputin, refresh server-directed capture windows, and upload bounded session recordings when errors qualify. Full-value capture remains the default. Export `resolveClientActivation` from `@rasputin-ai/core`, expose execution-recording ingest URLs from `resolveEndpointUrls`, and extend recorder stats with adaptive coordination counters.
