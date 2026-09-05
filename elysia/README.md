# Official Rasputin AI SDK for Elysia

Report application errors to Rasputin.

## Setup

Initialize once and register the plugin early in your app:

```ts
import { Elysia } from 'elysia';
import { RasputinInit } from '@rasputin-ai/elysia';

const { client, plugin } = RasputinInit({
  projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
  release: process.env.RASPUTIN_RELEASE!,
  environment: process.env.NODE_ENV ?? 'development',
  enabled: ['staging', 'production'].includes(process.env.NODE_ENV ?? 'development'),
});

const app = new Elysia()
  .use(plugin) // Register Rasputin before other plugins when possible.
  .use(otherPlugins)
  .listen(3000);
```

Route errors, uncaught exceptions, and unhandled rejections are reported automatically.

## Capture handled errors

```ts
try {
  await processPayment();
} catch (error) {
  client.captureException(error);
}
```

## Configuration

| Field | Required | Description |
| --- | --- | --- |
| `projectApiKey` | yes | Project API key from the Rasputin dashboard |
| `environment` | yes | Environment such as `production`, `staging`, or `preview` |
| `release` | yes | Git commit SHA for the deployed version |
| `enabled` | no | Enables or disables the SDK; defaults to `true` |
| `logSuccess` | no | Prints a configuration summary when setup succeeds; defaults to `true`. Failures always log. |
| `moduleUrl` | no | `import.meta.url` from the initialization file; helps normalize local stack paths |
| `sourceRoot` | no | Git repository folder for a single-package service, such as `apps/api` |
| `sourceRoots` | no | Package-name to Git-folder mappings for ambiguous monorepos |
| `repoRoot` | no | Local filesystem display root; it does not control instrumentation or Git identity |

Rasputin normally identifies source from the nearest `package.json` and verifies it against the exact release on the server. Filesystem paths such as `/container` are never used as source identity.

For deployment checks, call:

```ts
const verification = await client.verifyConfiguration();
```

`verified` means every instrumented source file maps uniquely to the configured Git release. If a monorepo is ambiguous, set `sourceRoot` or `sourceRoots` using repository-relative folders, never Docker paths.

Rasputin also prints a configuration summary after the instrumentation manifest is uploaded. Set `logSuccess: false` if you do not want that banner in production logs. Mapping failures still warn.

## Shutdown

Events are sent in the background. Flush before a short-lived process exits:

```ts
await client.flush();
```

Call `await client.close()` during graceful shutdown when the process stays alive afterward.

---

# Runtime recorder

Optionally attach the runtime state that led to an error — arguments, return values, and call history from the failing execution.

The Elysia plugin scopes each HTTP request as an execution automatically. For background jobs and other non-HTTP work, wrap them manually (see below).

## Automatic instrumentation

Build-time instrumentation is the production default. Transform compiled unbundled JavaScript after `tsc` so the running process never loads the TypeScript compiler:

```json
{
  "scripts": {
    "build": "tsc && rasputin-instrument dist",
    "start:node": "node dist/app.js",
    "start:bun": "bun dist/app.js"
  }
}
```

Node `--import` and Bun `--preload` remain compatibility and development fallbacks. They transform application source as it loads, which pulls compiler infrastructure into the process and has materially higher RSS. Do not use those loader measurements in low-overhead comparisons. In `NODE_ENV=production` the loaders print a one-time warning recommending `rasputin-instrument`. Set `RASPUTIN_SUPPRESS_RUNTIME_TRANSFORM_WARNING=1` to hide it.

```json
{
  "scripts": {
    "start:node": "node --import @rasputin-ai/elysia/instrument/node dist/app.js",
    "start:bun": "bun --preload @rasputin-ai/elysia/instrument/bun src/app.ts"
  }
}
```

Runtime state is retained only inside an active execution and attached when that execution throws.

## Manual capture

For background jobs, scheduled tasks, or worker iterations, define an execution:

```ts
await client.execution.run({ kind: 'job', name: 'sync-invoices' }, async () => {
  await syncInvoices();
});
```

When automatic instrumentation is unavailable, mark individual functions explicitly:

```ts
const syncInvoices = client.execution.trace(
  'src/jobs/sync-invoices.ts:syncInvoices',
  async () => {
    // ...
  },
);
```

## Runtime support

| Environment | Support |
| --- | --- |
| TypeScript compiled to multiple JavaScript files | Preferred: `rasputin-instrument dist` after `tsc`, with adjacent source maps |
| Elysia 1.4 or newer within 1.x on Bun 1.3.x | Supported for directly loaded JavaScript and TypeScript using `instrument/bun` as a compatibility fallback |
| Elysia 1.4 or newer within 1.x on Node.js 22.15 or newer | Supported for unbundled ESM/CJS JavaScript using `instrument/node` as a compatibility fallback; Node 22 and 24 are the supported LTS lines |
| Single-file bundles (esbuild, tsup, webpack, Vite SSR, Next.js) | Automatic instrumentation not supported |
| `tsx`, custom Node loader stacks, and Node's native TypeScript execution | Automatic instrumentation not supported |
| Deno and edge runtimes | Not supported |

Tested on Bun 1.3.13, Node.js 24.19.0, and Elysia 1.4.28. Node.js 22.15.0 is the minimum for automatic instrumentation (synchronous module hooks). Use `execution.run()` and `execution.trace()` when automatic instrumentation is not available.

## Recorder configuration

Defaults work for most apps. Customize to exclude noisy sources, redact fields, or retain less state:

| Field | Default | Description |
| --- | ---: | --- |
| `enabled` | `true` | Enables runtime-state capture |
| `maxEventsPerExecution` | `500` | Maximum events retained for one execution |
| `maxCapturedCallsPerFunction` | `3` | Detailed successful calls retained before similar calls are summarized |
| `maxActiveMemoryBytes` | `64 MiB` | Maximum recorder memory shared across active executions |
| `maxDepth` | `3` | Maximum captured value depth |
| `maxObjectKeys` | `30` | Maximum properties retained from one object |
| `maxArrayElements` | `20` | Maximum items retained from one array, map, or set |
| `maxStringLength` | `500` | Maximum characters retained from one string |
| `maxSerializedValueBytes` | `8 KiB` | Maximum retained size of one captured value |
| `redactKeys` | `[]` | Additional case-insensitive property names to redact |
| `excludeSources` | `[]` | Source globs or function-name patterns to exclude |

```ts
const { client, plugin } = RasputinInit({
  // ...required options
  executionRecorder: {
    excludeSources: ['src/logger/**', 'packages/shared-logger/**'],
    redactKeys: ['customerEmail'],
    maxEventsPerExecution: 200,
  },
});
```

Runtime state can include application data. Use `redactKeys` for sensitive fields.

## Diagnostics

```ts
const { recorder, transport } = client.getStats();
```

Counters are local to the current process and reset on restart.
