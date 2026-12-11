---
"@rasputin-ai/node": minor
---

Add an esbuild plugin, `@rasputin-ai/node/esbuild`, which also works with tsup through its `esbuildPlugins` option.

```ts
import { rasputin } from '@rasputin-ai/node/esbuild';

// esbuild: plugins: [...]. tsup: esbuildPlugins: [...].
rasputin({ release: process.env.GIT_SHA!, projectApiKey: process.env.RASPUTIN_API_KEY });
```

List it after any other plugin that loads source files. With tsup, set `sourcemap: true`.
