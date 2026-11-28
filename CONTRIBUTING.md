# Contributing to Zee

Thank you for contributing to **Zee**!

## Architectural Reference Policy

**ElysiaJS** is the sole backend framework architectural reference for Zee. Please do not introduce abstractions or API patterns copied from unrelated frameworks; design proposals should stay aligned with Zee's compositional instance model and documented ADRs (`/docs/architecture-decision-records.md`).

## Local Development Setup

Prerequisites:
- **Bun** `>= 1.1` (verified with `1.4.4`)
- **Node.js** `>= 20.0.0` (verified with `v22.23.5`)

### Useful Commands

```bash
# Build ESM (.js) + declarations (.d.ts) for all 10 packages
npm run build:packages

# Strict TypeScript check across all packages, tests, and examples
npm run typecheck:packages

# Run full test suite on both runtimes
npm run test:bun
npm run test:node

# Verify built dist/ exports in plain ESM without TypeScript loaders
npm run verify:dist
```

### Benchmarking Changes

Before changing router, context, response, or lifecycle hot paths, run the reproducible comparison benchmarks on both runtimes:

```bash
bun run benchmarks/bench-fetch.ts
bun run benchmarks/bench-http.ts
node --import tsx benchmarks/bench-fetch.ts
node --import tsx benchmarks/bench-http.ts
```

## Pull Request Checklist

1. Keep `zee` runtime-dependency-free.
2. Ensure new tests run cleanly on **both** Bun and Node.js.
3. Preserve TypeScript type inference under `strict: true` and `noUncheckedIndexedAccess: true`.
4. Run `npm run build:packages && npm run verify:dist` before submitting.
