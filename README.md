<p align="center">
  <img src=".github/rasputin-banner.png" alt="Rasputin" width="100%" />
</p>

# Rasputin

JavaScript SDKs for the [Rasputin](https://github.com/Rasputin-AI/rasputin) runtime intelligence platform. Install a package, point it at your project, and Rasputin can capture errors, function-level metrics, and recorded executions from long-running Node.js and Bun servers.

[Website](https://rasputinai.dev) · [Docs](https://rasputinai.dev/docs) · [Platform](https://github.com/Rasputin-AI/rasputin)

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE.md)

## Packages

Most apps install one framework package. `@rasputin-ai/core` is the shared implementation; you usually do not depend on it directly.

| Package | Docs |
| --- | --- |
| [`@rasputin-ai/node`](https://www.npmjs.com/package/@rasputin-ai/node) | [Node.js](https://rasputinai.dev/docs/sdks/node/installation) · [Bun](https://rasputinai.dev/docs/sdks/bun/installation) |
| [`@rasputin-ai/elysia`](https://www.npmjs.com/package/@rasputin-ai/elysia) | [Elysia](https://rasputinai.dev/docs/sdks/elysia/installation) |
| [`@rasputin-ai/express`](https://www.npmjs.com/package/@rasputin-ai/express) | [Express](https://rasputinai.dev/docs/sdks/express/installation) |
| [`@rasputin-ai/fastify`](https://www.npmjs.com/package/@rasputin-ai/fastify) | [Fastify](https://rasputinai.dev/docs/sdks/fastify/installation) |
| [`@rasputin-ai/hono`](https://www.npmjs.com/package/@rasputin-ai/hono) | [Hono](https://rasputinai.dev/docs/sdks/hono/installation) |
| [`@rasputin-ai/sveltekit`](https://www.npmjs.com/package/@rasputin-ai/sveltekit) | [SvelteKit](https://rasputinai.dev/docs/sdks/sveltekit/installation) |
| [`@rasputin-ai/core`](https://www.npmjs.com/package/@rasputin-ai/core) | Shared capture, stack parsing, and ingest |

Rasputin is not supported on serverless or edge runtimes (AWS Lambda, Vercel and Netlify functions, Cloudflare Workers, Deno, and similar).

Published packages share a **lockstep version** (they always ship the same number).

## Getting started

Create a project at [rasputinai.dev](https://rasputinai.dev), then install an SDK:

```bash
npm install @rasputin-ai/node
```

```ts
import { RasputinInit } from '@rasputin-ai/node';

const rasputin = RasputinInit({
  dsn: process.env.RASPUTIN_DSN!,
  projectApiKey: process.env.RASPUTIN_PROJECT_API_KEY!,
  release: process.env.RASPUTIN_RELEASE!,
  environment: 'production',
});
```

Framework-specific setup, the runtime recorder, and redaction are in the [documentation](https://rasputinai.dev/docs).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for how we take pull requests, and [DEVELOPMENT.md](DEVELOPMENT.md) to install, test, and publish.

## License

[Apache License 2.0](LICENSE.md)

## Contributors

Thanks to everyone who has contributed to the Rasputin JavaScript SDKs! :)

<a href="https://github.com/Rasputin-AI/rasputin-javascript-sdk/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=Rasputin-AI/rasputin-javascript-sdk" alt="Contributors" />
</a>

Made with [contrib.rocks](https://contrib.rocks).
