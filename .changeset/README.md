# Changesets

Add a changeset when your PR changes a published package (`core`, `node`, `elysia`, `express`, `fastify`, `hono`, or `sveltekit`):

```bash
bun changeset
```

Select `@rasputin-ai/core` (any SDK package — they version together). Write a short summary for npm consumers.

**Changelog:** `CHANGELOG.md` — consumer-facing release notes (no private repo links).

## On merge to `main`

1. **Changesets** opens a **Version packages** PR when changesets accumulate.
2. Merge it to bump SDK versions and update the SDK changelog.
3. **Changesets** publishes to npm and creates a GitHub Release `sdk-vX.Y.Z` (same workflow — the release does not re-trigger publish).
