# Contributing

## Commits and PR titles

This repo uses [Changesets](https://github.com/changesets/changesets) for the public SDK changelog. PR titles do not need to follow Conventional Commits.

**Squash merges:** the PR title becomes the commit on `main`.

## Changelogs

Run `bun changeset` in PRs that touch `packages/core/**`, `packages/node/**`, or `packages/elysia/**`.

See `.changeset/README.md` for release details.

## Releases

Merge the Changesets version PR; CI tags `sdk-vX.Y.Z` and publishes to npm.
