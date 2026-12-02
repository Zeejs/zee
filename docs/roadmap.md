# Zee — Implementation Roadmap

This roadmap tracks Zee from its initial architecture research through the `v0.2.0` multi-package release across 14 workspace packages.

## Phase 1 — Elysia Research & Architecture (Completed)

- **Deliverables:**
  - [x] Workspace setup and local runtime verification (Node.js `v22.23.5`, Bun `1.4.4`, TypeScript `7.0.2`).
  - [x] Source-backed study of `elysia@1.4.32` and `@elysiajs/node@1.4.6` (`/docs/elysia-study-report.md`).
  - [x] Architecture Design Document (`/docs/architecture-design-document.md`) and Architecture Decision Records (`/docs/architecture-decision-records.md`).
  - [x] Nine-phase delivery roadmap (`/docs/roadmap.md`).
- **Exit Gate:** Architecture Validation Gate passed before core engine implementation began.

## Phase 2 — Core Engine (Completed)

- **Scope:** Core `Zee` class, two-tier hybrid router (O(1) static map + segment radix tree + conflict detection), lazy request context, 9-stage closure-compiled lifecycle, structured errors (`ZeeError`, `NotFoundError`, `ValidationError`, `onError`), and response mappers (`json`, `text`, `redirect`, `status`, `stream`, `file`).
- **Acceptance Criteria:**
  - [x] Core HTTP behavior verified through unit tests over `app.fetch(Request)`.
  - [x] Static, parameter (`:id`, `:id?`), and wildcard (`*`) precedence verified with deterministic matching.
  - [x] Hook ordering, early returns, error propagation, and `afterResponse` hooks verified.

## Phase 3 — Runtime Compatibility: Bun & Node.js (Completed)

- **Scope:** First-party `@zee-js/zee/bun` (`Bun.serve`), `@zee-js/zee/node` (`node:http` and `node:http2`), and `@zee-js/zee/web` adapters, runtime auto-detection in `.listen()`, graceful shutdown (`app.stop()`), and `onStart`/`onStop` hooks.
- **Acceptance Criteria:**
  - [x] Identical test suite passes on **both Bun `1.4.4` and Node.js `v22.23.5`**.
  - [x] Live HTTP integration tests verify startup, headers, multi-value `Set-Cookie`, streaming, body size limits, and graceful shutdown on both runtimes.

## Phase 4 — Type System & Validation (Completed)

- **Scope:** Bounded `Zee` generics, template-literal parameter extraction, `decorate`/`state`/`derive`/`resolve` inference, Standard Schema V1 (`~standard`), built-in `t` JSON Schema builder, `@sinclair/typebox` and `zod` integration, parameter coercion, structured `422` errors, and response validation with production redaction.
- **Acceptance Criteria:**
  - [x] Compile-time type tests pass under strict TypeScript (`tsc --noEmit`).
  - [x] Runtime validation tests cover `t`, `@sinclair/typebox`, and `zod` across `params`, `query`, `headers`, `cookie`, `body`, and `response`.

## Phase 5 — Plugin Architecture (Completed)

- **Scope:** Sub-instance plugins and `definePlugin()`, `local` / `scoped` / `global` promotion, `(name, seed)` deduplication, `.group()`, `.guard()`, `.macro()`, async initialization (`app.ready()`), and `onStart`/`onStop` cleanup.
- **Acceptance Criteria:**
  - [x] Scoping tests confirm `local` hooks stay isolated, `scoped` promotes one level, and `global` propagates upward.
  - [x] Deduplication tests confirm identical `(name, seed)` registers once while distinct seeds register independently.
  - [x] Type inference holds across nested `.use()`, `.group()`, `.guard()`, and `.macro()` calls.

## Phase 6 — Performance Optimization & Elysia Benchmarks (Completed)

- **Scope:** Reproducible benchmark harness comparing Zee exclusively against `elysia@1.4.32` (`@elysiajs/node@1.4.5`) on Bun `1.4.4` and Node.js `v22.23.5`, covering static dispatch, lazy context getters, zero-allocation Node direct paths, Bun native `routes` offloading, fast JSON serialization, and JIT vs closure evaluation.
- **Acceptance Criteria:**
  - [x] Reproducible scripts committed under `/benchmarks/`.
  - [x] Measured metrics (RPS, p50/p95/p99, RSS/heap delta, startup time) recorded in `/docs/benchmark-results.md`.
  - [x] Performance invariant tests added in `/packages/zee/test/perf.test.ts`.

## Phase 7 — Essential Optional Modules (Completed)

- **Scope:** `@zee-js/cors`, `@zee-js/security` (security headers, rate limiting, CSRF), `@zee-js/auth` (JWT, signed sessions, API keys, RBAC), `@zee-js/openapi`, `@zee-js/ws` (Bun + Node WebSockets), `@zee-js/observability` (logger, request ID, `Server-Timing`, OTLP, Prometheus, `/healthz`/`/readyz`), and `@zee-js/static`.
- **Acceptance Criteria:**
  - [x] Each module builds independently with unit and live HTTP tests on Bun and Node.js.
  - [x] Security suite verifies streaming body limits, path confinement, cookie flags, and error redaction.

## Phase 8 — External Integrations & Developer Tooling (Completed)

- **Scope:** `@zee-js/db` (dual-runtime SQLite, migrations/seeds, generic ORM adapter, Memory/Redis cache), `@zee-js/zee/testing` (`testClient`, `testServer`), and `@zee-js/cli` (`create`, `dev`, `db`, `routes`, `check-compile`).
- **Acceptance Criteria:**
  - [x] Six runnable example applications verified under `/examples/*`.

## Phase 9 — Production Readiness, v0.2.0 Ecosystem & Release (Completed)

- **Scope:** Full `v0.2.0` ecosystem expansion (`@zee-js/client` RPC client, `@zee-js/upload` streaming multipart parser, `@zee-js/compression`, `@zee-js/cron`, `@zee-js/zee/edge` presets), ESM + `.d.ts` build pipeline, documentation, SemVer policy, CI/release workflows, and `117/117` dual-runtime test verification.
- **Acceptance Criteria:**
  - [x] Composite ESM + `.d.ts` build (`scripts/build-packages.mjs`) and plain-ESM smoke check (`scripts/verify-dist.mjs`) pass across all 14 packages.
  - [x] `npm pack --dry-run`, `release:check`, and `117/117` tests across `25` files verified on Bun `1.4.4` and Node.js `v22.23.5`.
  - [x] Documentation (`README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `/docs/*`) and GitHub Actions CI/publish workflows updated for `v0.2.0`.
