# Official Rasputin AI SDK for browsers

Report application errors to Rasputin from frontend apps.

## Setup

Initialize once when the application starts:

```ts
import { RasputinInit } from '@rasputin-ai/browser';

export const rasputin = RasputinInit({
  dsn: import.meta.env.VITE_RASPUTIN_DSN,
  environment: 'production',
  release: import.meta.env.VITE_RASPUTIN_RELEASE,
});
```

The DSN is public and ingest-only. Do not put a project API key in frontend code.

`release` and `environment` are required on `RasputinInit` and on the Vite plugin. Blank or whitespace values leave the SDK fully inert. The plugin injects the values you pass into `RasputinInit`. It does not invent a release.

## Vite plugin

Use the plugin to instrument the app and inject the DSN at build time:

```ts
import { rasputin } from '@rasputin-ai/browser/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    rasputin({
      dsn: process.env.VITE_RASPUTIN_DSN,
      environment: 'production',
      release: process.env.RASPUTIN_RELEASE!,
      projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY,
    }),
  ],
});
```

`projectApiKey` is used by the plugin to upload the BrowserArtifact after `vite build`. It is never written into the browser bundle and is not used during `vite dev`.

## Release and build identity

These are different values. You normally do not configure `buildId`.

**Release** is required. It is the source/deployment revision, usually a Git SHA. Pass it to the Vite plugin (and to `RasputinInit` if you boot the SDK yourself). It is used for deployment grouping and repository source lookup.

**Build ID** is generated automatically for each browser compilation (`b_<uuid>`). It namespaces compact runtime ids (`moduleIndex.planIndex`) and the uploaded BrowserArtifact. Two production builds of the same commit get two build IDs. Open tabs from an older build keep resolving against their own artifact.

`vite dev` instruments modules in memory for local debugging and HMR. It does not write `.rasputin/`, register a production build, or POST `/browserArtifacts`. A new `buildId` is minted for that dev-server process and stays stable across route navigation and HMR. Production artifact upload happens only on `vite build`.

`verifyConfiguration()` and the success log report both:

```text
Release:
a39498e31207580763ebac2c752a82fdb30b133b

Browser build:
b_f37c9a1e-...
```

Leave `buildId` unset. An explicit `buildId` is only for tests or advanced tooling; the caller then owns uniqueness. Do not pass a Git SHA as `buildId`.

## Diagnostics

`verifyConfiguration()` reports whether the SDK is active and why. `getStats()` returns recorder, transport, and compile counters for support and local debugging. Neither is required to send errors.

## Configuration

| Field | Required | Description |
| --- | --- | --- |
| `dsn` | yes | Public project DSN from Rasputin project settings |
| `environment` | yes | Environment such as `production` or `staging`. Required on the Vite plugin; injected into `RasputinInit`. |
| `release` | yes | Source/deployment revision. Required on the Vite plugin; injected into `RasputinInit`. |
| `enabled` | no | Enables or disables the SDK; defaults to `true` |
| `logSuccess` | no | Prints a configuration summary when setup succeeds; defaults to `true` |
| `apiUrl` | no | Override the API origin from the DSN. Leave unset unless you self-host. |
| `installGlobalHandlers` | no | Observe `window` `error` and `unhandledrejection`. Defaults to `true`. |

A missing, blank, or invalid DSN, release, or environment leaves the SDK fully inert.

## Privacy

Browser capture is name-based and bounded. It is not a generic secret scanner.

Automatically omitted or redacted:

- Function parameters whose names match known sensitive keys, including `password`, `token`, `authorization`, `cookie`, `apiKey`, `secret`, and `databaseUrl`. Redaction happens at compile time. The recorder never reads that binding.
- Static property paths with those same names, such as `user.password` or `headers.authorization`.
- DOM and form surfaces: `input.value`, `textarea.value`, `textContent`, `innerText`, `innerHTML`. Any terminal `.value` read is left unobserved, including non-DOM objects such as `error.value`. Nested reads like `error.value.message` are still observed.
- Query-bearing URL surfaces: `location.href`, `location.search`, `document.URL`.

Still captured under normal rules:

- Ordinary primitives and safe parameter names, including a parameter named `value`.
- Safe property reads such as `user.email`.
- Ordinary strings. `const note = "my password is hunter2"` is stored as that string.
- Current own data properties of verified JSON and compiler-known ordinary objects. Accessors are not invoked. Names, emails, addresses, wallet addresses, and similar strings may appear unless the property name matches the sensitive-name policy.

Not scanned or intercepted:

- Unknown, Proxy, and reactive objects. Those stay opaque.
- String contents for embedded secrets.
- Network request or response bodies.
- The DOM tree or keystrokes.
- Extra getter, Proxy, or coercion reads beyond the application's own expression.

Custom browser `redactKeys` are not supported. Use a non-sensitive parameter name if a value must stay out of recordings, or keep it off a captured primitive argument. A full URL passed as a string argument named `url` is still captured.
