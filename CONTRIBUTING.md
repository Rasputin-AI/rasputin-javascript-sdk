# Contributing

Thanks for considering a contribution to the Rasputin JavaScript SDKs!

We are a small team, and review time is limited. The source is open so you can run it and read it. We welcome small, focused pull requests — bug fixes, performance improvements, docs, and tests — that we can stand behind and keep maintaining.

A good contribution improves Rasputin without introducing unnecessary complexity or maintenance burden.

The Rasputin product (API, dashboard, worker) lives in [rasputin](https://github.com/Rasputin-AI/rasputin).

## What we welcome

- Bug fixes
- Performance improvements with evidence
- Documentation corrections
- Tests and fixtures that catch a real failure

Bug reports help too. Search existing issues and PRs first. A reproduction on a thread that already exists is more useful than a duplicate.

## Features and larger changes

The SDK's public API and which frameworks we support are managed by the core team. We do not accept unsolicited pull requests introducing new packages, adapters, or significant architectural changes.

We would love to hear your feature requests, ideas, and feedback. Opening a GitHub Discussion is just as valuable as contributing code.

## AI-assisted contributions

Use whatever tools you want. You are the author: read, run, and understand what you've contributed before you open the PR. If the diff looks unreviewed or like AI slop, we will close it.

## Pull requests

- One problem per PR. Unrelated cleanup goes in a separate PR.
- Describe how you verified the change. "CI is green" is not evidence that the bug is gone.
- Run `bun run validate` and `bun test` before you open the PR. If you touched a published package, run `bun run pack-smoke` and include a changeset (`bun changeset`).

We squash-merge, so the PR title becomes the commit on `main`. Titles do not need Conventional Commits.

## Local development

How to install and test: [DEVELOPMENT.md](DEVELOPMENT.md).
