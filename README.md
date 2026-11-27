# Rasputin SDK

Published packages: `@rasputin-ai/core`, `@rasputin-ai/node`, `@rasputin-ai/elysia`, `@rasputin-ai/express`, `@rasputin-ai/fastify`, `@rasputin-ai/hono`, `@rasputin-ai/sveltekit`.

Most apps install **`@rasputin-ai/node`**, **`@rasputin-ai/elysia`**, **`@rasputin-ai/express`**, **`@rasputin-ai/fastify`**, **`@rasputin-ai/hono`**, or **`@rasputin-ai/sveltekit`**. Start at **`0.x`** — the API is not frozen until `1.0.0`.

**Lockstep versioning:** published SDK packages always share the **same version** (e.g. all `0.1.0`). Framework packages pin exact matching versions of their SDK dependencies — never `^` ranges. One release number across the board.

**Changelog:** `CHANGELOG.md` (copied from `@rasputin-ai/core` on each release).

---

## Semver

| Bump | When |
|------|------|
| **Patch** | Bug fix, no behavior change for existing integrations |
| **Minor** | Backward-compatible additions (new optional options, new exports). While on **`0.x`**, breaking changes can still ship here — tell beta users. |
| **Major** | Anything that breaks code on the previous version: renamed/removed APIs, changed defaults that alter capture, wire payload changes, fingerprint input changes, tighter types |

**SDK breaking is broader than “renamed a function.”** If the same app behaves differently after upgrading, it’s at least a minor on `0.x` and a major once you’re on `1.x`.

**Ingest compatibility:** old SDKs keep sending payloads for months. The API must accept older batch shapes. The SDK sends `sdk_version` / `sdk_name` on every batch so you can tell which client produced a payload.

---

## Release a new version

Releases use [Changesets](https://github.com/changesets/changesets). You do not bump versions or edit the changelog by hand.

### 1. Add a changeset in your PR

```bash
bun changeset
```

Select `@rasputin-ai/core` (or any SDK package — they version together). Write a short summary for consumers.

See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

### 2. Merge to `main`

When changesets accumulate, GitHub Actions opens a **Version packages** PR. Merge it to bump versions and update changelogs.

### 3. SDK publish (automatic)

If the version PR includes SDK changes, CI creates a GitHub Release `sdk-vX.Y.Z` and publishes to npm (**core → node → elysia → express → fastify → hono → sveltekit**).

Set the `NPM_TOKEN` repository secret (npm access token with publish rights for `@rasputin-ai/*`).

### Local checks (optional)

```bash
bun run validate
bun test
bun run pack-smoke
bun run pack-check
```

### Manual fallback

Emergency version bump (bypasses Changesets):

```bash
bun run version:patch
git tag sdk-v0.1.1 && git push origin sdk-v0.1.1
```

Pushing the tag runs **SDK Publish**, which publishes to npm and creates the GitHub Release if it does not already exist.

---

## CI

**On every PR / push to `main`:** `bun run validate` and `bun test` (fixture harness excluded from the root suite).

**When published packages change:** include a changeset, run `pack-smoke`, and the **SDK fixtures** workflow (Node 20/22/24 × Bun 1.2/1.3).

**Local fixture matrix:** `bun run fixtures` (builds `fixtures/dist/` then runs the harness).

**On `sdk-v*` tags:** npm publish pipeline, then a GitHub Release if one does not already exist.
