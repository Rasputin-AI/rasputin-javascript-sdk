# Local development

This is how to work on the Rasputin JavaScript SDKs. How we take pull requests is in [CONTRIBUTING.md](CONTRIBUTING.md).

## Setup

```bash
git clone https://github.com/Rasputin-AI/rasputin-javascript-sdk.git
cd rasputin-javascript-sdk
bun install
```

This repo pins Bun in `packageManager` in the root `package.json`.

## Checks

```bash
bun run validate
bun test
bun run pack-smoke
bun run pack-check
```

**On every PR / push to `main`:** `bun run validate` and `bun test` (the fixture harness is excluded from the root suite).

**When published packages change:** include a changeset, run `pack-smoke`, and the **SDK fixtures** workflow (Node 20/22/24 × Bun 1.2/1.4).

**Local fixture matrix:** `bun run fixtures` (builds `fixtures/dist/` then runs the harness).

## Versioning

Published SDK packages always share the **same version**. Framework packages pin exact matching versions of their SDK dependencies — never `^` ranges.

If you touch a published package, add a changeset in your PR:

```bash
bun changeset
```

Select `@rasputin-ai/core` (or any SDK package — they version together). Write a short summary for consumers. See `.changeset/README.md` for details.

| Bump | When |
|------|------|
| **Patch** | Bug fix, no behavior change for existing integrations |
| **Minor** | Backward-compatible additions (new optional options, new exports). While on **`0.x`**, breaking changes can still ship here. |
| **Major** | Anything that breaks code on the previous version |

SDK breaking is broader than renaming a function. If the same app behaves differently after upgrading, it is at least a minor on `0.x` and a major once you are on `1.x`.

## Publishing

npm publish and the GitHub Release `sdk-vX.Y.Z` run together from [rasputin-deploy](https://github.com/Rasputin-AI/rasputin-deploy). Do not publish from this repo's Actions.

After the Version packages PR is on `main` and CI is green:

1. Open rasputin-deploy → Actions → **SDK Publish**.
2. Set **ref** to the version commit SHA (or `main` if that commit is still HEAD).
3. The job publishes every `@rasputin-ai/*` package, then creates the GitHub Release on this repo for the same SHA. If npm already has that version, it skips those packages and still creates the release.
