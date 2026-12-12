# Changesets

Add a changeset when your PR changes a published package (`core`, `node`, `elysia`, `express`, `fastify`, `hono`, `koa`, or `sveltekit`):

```bash
bun changeset
```

Select `@rasputin-ai/core` (any SDK package — they version together). Write a short summary for npm consumers.

**Changelog:** `CHANGELOG.md` — consumer-facing release notes (no private repo links).

## On merge to `main`

1. **Changesets** opens a **Version packages** PR when changesets accumulate.
2. Merge it to bump SDK versions and update the SDK changelog.
3. Publish from the private [rasputin-deploy](https://github.com/Rasputin-AI/rasputin-deploy) repo (Actions → **SDK Publish**, ref = the version SHA or `main` if that commit is still HEAD). That job publishes to npm and creates GitHub Release `sdk-vX.Y.Z` on this repo in the same run.
