# Changelog

All notable changes to **Zee** are documented in this file following [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-11-26

### Added
- **Core Engine (`zee`)**:
  - Fluent, type-safe `Zee` instance with method-chaining inference (`Prefix`, `Singleton`, `Scopes`, `Routes`, `GuardSchema`).
  - `HybridRouter` combining Tier-1 O(1) static route lookup with a Tier-2 zero-split radix tree, optional parameters (`:id?`), wildcards (`*name`), and configurable conflict handling.
  - Monomorphic `ZeeRequestContext` with lazy `query`, `headers`, and `cookie` getters and `createContextFast()`.
  - 9-stage sync-first request lifecycle (`request`, `parse`, `transform`, `derive`, `validate`, `beforeHandle`, `resolve`, `handle`, `afterHandle`, `mapResponse`, `error`, `afterResponse`, `trace`).
  - Dual-runtime adapters (`zee/bun`, `zee/node`, `zee/web`) with graceful shutdown, `onStart`/`onStop`, TLS, HTTP/2 option, `nodeDirect` fast path, and `requestIP()` support.
  - Built-in `t` JSON Schema builder & validator, `@sinclair/typebox`, and Standard Schema V1 (`zod`, etc.) support with parameter coercion, response validation/stripping, and prototype pollution protection.
  - Plugin system (`Zee`, `definePlugin`) supporting `local`/`scoped`/`global` hook scopes, deterministic `(name, seed)` deduplication, `.group()`, `.guard()`, `.macro()` with priority ordering, and async `.ready()`.
  - Built-in testing helpers (`zee/testing`: `testClient`, `testServer` with cookie jar and `Symbol.asyncDispose`).
- **Official Ecosystem Packages**:
  - `@zee/cors`, `@zee/security`, `@zee/auth`, `@zee/openapi`, `@zee/ws`, `@zee/observability`, `@zee/static`, `@zee/db`, `@zee/cli`.
- **Examples, Benchmarks & Release Pipeline**:
  - 6 complete runnable examples (`/examples/*`), reproducible Bun & Node.js benchmarks vs `elysia@1.4.32`, full ESM + `.d.ts` build pipeline (`tsc -b`), and GitHub Actions CI/Release workflows.
