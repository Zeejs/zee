# Contributing to Zee

Thanks for contributing to **Zee**.

## Architectural Reference Policy

**ElysiaJS** is the sole backend framework reference for Zee. Keep new APIs and abstractions aligned with Zee's compositional plugin model and documented architecture decisions in [the ADR log](/docs/architecture-decision-records.md), rather than introducing conventions from unrelated frameworks.

## Local Development Setup

Prerequisites:

- **Bun** `>= 1.1` (verified on `1.4.4`)
- **Node.js** `>= 20.0.0` (verified on `v22.23.5`)

### Useful Commands

```bash
# Build ESM (.js) and declaration (.d.ts) outputs for all 14 packages
npm run build:packages

# Run strict TypeScript checks across packages, tests, and examples
npm run typecheck:packages

# Run the full test suite on both runtimes
npm run test:bun
npm run test:node

# Smoke-test built dist/ exports in plain ESM without TypeScript loaders
npm run verify:dist

# Run automated PR code quality & security review checks
npm run review:pr -- --strict
```

### Benchmarking Hot-Path Changes

Before modifying routing, context, response serialization, or lifecycle code, run the benchmark suite on both runtimes to confirm there are no regressions:

```bash
bun run benchmarks/bench-fetch.ts
bun run benchmarks/bench-http.ts
node --import tsx benchmarks/bench-fetch.ts
node --import tsx benchmarks/bench-http.ts
```

## Pull Request Checklist

Follow [the Pull Request Template](/.github/PULL_REQUEST_TEMPLATE.md) and ensure:

1. Keep `@zee-js/zee` free of runtime dependencies.
2. Verify that new and existing tests pass on **both** Bun and Node.js.
3. Preserve type inference under `strict: true` and `noUncheckedIndexedAccess: true`.
4. Pass `npm run review:pr -- --strict`, `npm run typecheck:packages`, and `npm run build:packages && npm run verify:dist` before submitting.
5. For user-facing changes in `packages/*`, run `npm run changeset` and commit the generated `.changeset/*.md` entry (see [Release & 2-Way Sync Guide](/docs/RELEASE_AND_2WAY_SYNC.md)).

## Community Standards

All contributors are expected to abide by our [Code of Conduct](/CODE_OF_CONDUCT.md) and [Security Policy](/SECURITY.md).
