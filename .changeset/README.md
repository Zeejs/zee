# Changesets

This monorepo uses [Changesets](https://github.com/changesets/changesets) for SemVer versioning and changelog management across all 14 `@zee-js/*` packages.

## Quick Commands

- `npm run changeset` — Create a new `.changeset/<id>.md` entry for a PR
- `npm run changeset:status` — Inspect pending changesets and next release bump
- `npm run changeset:version` — Consume pending changesets, bump package versions & changelogs, sync `peerDependencies`, and verify release alignment
- `npm run release:check` — Verify all 14 package versions, peer dependency ranges, `CHANGELOG.md`, and publish workflows are consistent
