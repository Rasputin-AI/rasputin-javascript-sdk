# Official Rasputin AI SDK for Node and Bun

Report application errors to Rasputin.

## Setup

Initialize once when your application starts:

```ts
import { RasputinInit } from '@rasputin-ai/node';

export const rasputin = RasputinInit({
  dsn: process.env.RASPUTIN_DSN!,
  projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
  release: process.env.RASPUTIN_RELEASE!,
  environment: process.env.NODE_ENV ?? 'development',
  enabled: ['staging', 'production'].includes(process.env.NODE_ENV ?? 'development'),
});
```

Uncaught exceptions and unhandled rejections are reported automatically.

## Capture handled errors

```ts
try {
  await processPayment();
} catch (error) {
  rasputin.captureException(error);
}
```

## Configuration

| Field | Required | Description |
| --- | --- | --- |
| `dsn` | yes | Public project DSN from Rasputin project settings. Safe for application runtime. |
| `projectApiKey` | yes | Secret project API key for deploy announcement and instrumentation manifest upload |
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
const verification = await rasputin.verifyConfiguration();
```

`verified` means every instrumented source file maps uniquely to the configured Git release. If a monorepo is ambiguous, set `sourceRoot` or `sourceRoots` using repository-relative folders, never Docker paths.

Rasputin also prints a configuration summary after the instrumentation manifest is uploaded. Set `logSuccess: false` if you do not want that banner in production logs. Mapping failures still warn.

## Shutdown

Events are sent in the background. Flush before a short-lived process exits:

```ts
await rasputin.flush();
```

Call `await rasputin.close()` during graceful shutdown when the process stays alive afterward.

---

# Runtime recorder

Optionally attach the runtime state that led to an error — arguments, return values, and call history from the failing execution.

## Automatic instrumentation

Rasputin wraps your functions so it can show what ran when an error happened.

**Compiled JavaScript (use this in production)**

Build as you already do, then run `rasputin-instrument` on the output. Start the process normally — no extra flags:

```json
{
  "scripts": {
    "build": "tsc && rasputin-instrument dist",
    "start:node": "node dist/app.js",
    "start:bun": "bun dist/app.js"
  }
}
```

Have TypeScript write `.js.map` files next to the output so recorded functions still point at your `.ts` sources. The instrumenter writes `.rasputin/instrumentation-manifest.json` beside `dist`, and `RasputinInit` loads it automatically.

**Running TypeScript directly**

`rasputin-instrument` rewrites compiled `.js` files on disk. It does not run when you start TypeScript with Bun (`bun src/app.ts`, `bun run src/app.ts`, and similar). Use `--preload` so Bun wraps files as they load:

```json
{
  "scripts": {
    "start:bun": "bun --preload @rasputin-ai/node/instrument/bun src/app.ts"
  }
}
```

On Node you can wrap compiled files as they load instead of instrumenting at build time:

```json
{
  "scripts": {
    "start:node": "node --import @rasputin-ai/node/instrument/node dist/app.js"
  }
}
```

Use `--preload` / `--import` while you run TypeScript locally. In production, instrument at build time instead — wrapping files at startup is slower and uses more memory.

Runtime state is kept only while a request or job is running, and is attached when that work throws.

## Manual capture

Wrap each meaningful unit of work — an HTTP request, background job, scheduled task, or worker iteration — in an execution:

```ts
const scope = rasputin.execution.createScope({
  kind: 'job',
  name: 'sync-invoices',
})

try {
  return await scope.run(() => syncInvoices())
} catch (error) {
  scope.associateError(error)
  throw error
} finally {
  scope.finish()
}
```

`scope.run()` executes the callback under this recording's async context and returns exactly what the callback returned. It does not wrap, replace, or observe Promises. The caller owns `await`, error association, and `finish()`.

When automatic instrumentation is unavailable, mark individual functions explicitly:

```ts
const syncInvoices = rasputin.execution.trace(
  'src/jobs/sync-invoices.ts:syncInvoices',
  async () => {
    // ...
  },
);
```

`trace()` preserves the call receiver (`this`) for methods and `.call` / `.apply` / `.bind`. It is not a constructor — do not use `new` on the wrapped function.

Framework packages such as `@rasputin-ai/elysia` create HTTP executions automatically.

## Runtime support

| Environment | Support |
| --- | --- |
| TypeScript compiled to multiple JavaScript files | Use `rasputin-instrument dist` after `tsc`, with adjacent source maps |
| Bun 1.3.x running `.ts` or `.js` files directly | Use `--preload @rasputin-ai/node/instrument/bun` |
| Node.js 22.15 or newer, unbundled ESM/CJS | Use `rasputin-instrument`, or `--import @rasputin-ai/node/instrument/node`; Node 22 and 24 are the supported LTS lines |

On Node.js 22, start the process with `--experimental-async-context-frame` (or set `NODE_OPTIONS`) so `AsyncLocalStorage` uses the faster implementation that Node.js 24 enables by default. Rasputin logs this once when the flag is missing; set `RASPUTIN_SUPPRESS_ASYNC_CONTEXT_FRAME_WARNING=1` to hide it.
| Single-file bundles (esbuild, tsup, webpack, Vite SSR, Next.js) | Automatic instrumentation is not supported |
| `tsx`, custom Node loader stacks, and Node's native TypeScript execution | Automatic instrumentation is not supported |
| Deno and edge runtimes | Not supported |

Tested on Bun 1.3.13 and Node.js 24.19.0. Node.js 22.15.0 is the minimum for automatic instrumentation. Use `execution.createScope()` and `execution.trace()` when automatic instrumentation is not available.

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
| `maxSerializedValueBytes` | `16 KiB` | Maximum retained size of one captured value |
| `runtimeStateTargetBytes` | `256 KiB` | Soft size goal for the snapshot sent with an error; extra reconstruction data is dropped first |
| `maxRuntimeStateBytes` | `512 KiB` | Hard size limit for that snapshot; values are dropped before call history |
| `redactKeys` | `[]` | Additional property names to redact (case- and separator-insensitive, trailing digits ignored) |
| `excludeSources` | `[]` | Source globs or function-name patterns to exclude |
| `maxExecutionHoldMs` | `60s` | How long one recording may hold process-wide memory, including finished work with in-flight calls |
| `maxRetainedErrorRecordings` | `32` | Finished error snapshots kept for later `getErrorState`. Older ones report `unavailable` / `retained_state_evicted` |

```ts
const rasputin = RasputinInit({
  // ...required options
  executionRecorder: {
    excludeSources: ['src/logger/**', 'packages/shared-logger/**'],
    redactKeys: ['customerEmail'],
    maxEventsPerExecution: 200,
  },
});
```

Runtime state can include application data. Rasputin redacts **property names** that look like secrets (`password`, `token`, `DATABASE_URL`, `jwt`, `sessionId`, and similar, including digit suffixes like `password2`). It does **not** scan ordinary string values for embedded secrets. Use `redactKeys` for additional field names.

`captureProfile.functionBoundaries: "full"` means every retained function boundary is complete. Repeated successful calls may still be summarized into `function_calls_suppressed` events.

Short-lived processes flush telemetry for at most about two seconds on exit. If ingest is unreachable, Rasputin drops the leftover events and prints one stderr line rather than holding a CLI or cron job open.

The on-disk transform cache includes the verification mode in its key, so an unverified rewrite cannot be reused by a verifying process. On POSIX the cache directory must be owned by the process user and not world-writable. Windows cannot enforce those ownership bits, so a project-local cache is trusted when the directory can be created.

## Diagnostics

```ts
const { recorder, transport } = rasputin.getStats();
```

These counters describe what this process has recorded and sent since it started. They reset on restart. Compare two snapshots if you want activity over a window, rather than dividing lifetime totals by one request.
