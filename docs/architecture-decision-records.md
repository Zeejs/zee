# Zee — Architecture Decision Records (ADRs)

These records capture the core design decisions behind **Zee**, informed by studying `elysia@1.4.32` and `@elysiajs/node@1.4.6` alongside Zee's dual-runtime (Bun + Node.js) and Edge goals.

---

## ADR-001: Co-Equal Runtime Adapters (Bun, Node.js & Web)

- **Status:** Accepted
- **Decision:** Keep the core engine runtime-agnostic behind a small `RuntimeAdapter` contract with built-in adapters for **Bun** (`Bun.serve`), **Node.js** (`node:http` / `node:https` / `node:http2`), and **Web Standard** (`fetch`), plus platform wrappers in `@zee-js/zee/edge`. On Node.js, `tryHandleNodeDirect` and `NodeZeeContext` write directly to `ServerResponse` and materialize `ctx.request` lazily only when accessed.
- **Rationale:** Avoids wrapping every Node.js request in Web `Request`/`Headers`/`Response` objects and spares users from installing a separate Node adapter package.
- **Elysia Reference:** `ElysiaAdapter`, `WebStandardAdapter`, `BunAdapter`, `@elysiajs/node`.
- **Alternatives Considered:** (a) Bun-only core with a third-party Node wrapper; (b) routing all Node requests unconditionally through `fetch(Request) => Response` via `srvx`.
- **Consequences:** Unit tests run directly via `app.fetch(Request)` on both runtimes, while HTTP integration tests verify `Bun.serve` and `node:http` parity across headers, cookies, streaming, lazy `ctx.request`, and graceful shutdown.
- **Trade-Offs:** Node.js request streams and Bun's `server.requestIP` differ internally; `NodeZeeContext` bridges both with buffered byte replay (`_rawBodyBytes`), `ReadableStream` handoff, and a lazy `WeakMap` socket lookup.

---

## ADR-002: Hybrid Routing Engine (O(1) Static Map + Iterative Radix Tree)

- **Status:** Accepted
- **Decision:** Implement a two-tier router with zero external dependencies:
  1. **Tier 1 (Static Dispatch):** A flat `Map` keyed by normalized pathname resolves static routes in O(1) time without tree traversal or regular expressions.
  2. **Tier 2 (Dynamic & Wildcard Dispatch):** An iterative segment radix tree (`matchNodeIterative` using a lazy backtracking stack and undo log) handles parameters (`:id`), optional parameters (`:id?`), and catch-all wildcards (`*` / `*rest`) with deterministic `Static > Param > Wildcard` precedence.
  3. **Eager Conflict Detection:** Duplicate `METHOD + path` entries and conflicting parameter names at the same branch fail eagerly at registration time.
- **Rationale:** Static routes make up most real API endpoints and should pay zero tree-traversal cost, while an iterative radix tree avoids regex backtracking and recursion depth limits.
- **Elysia Reference:** `router.static` switch map + `Memoirist` radix tree.
- **Alternatives Considered:** (a) Single radix tree for all routes; (b) `new Function` `switch(p)` string codegen; (c) RegExp list matching.
- **Consequences:** Zee owns its routing, conflict detection, and route metadata table directly with zero external dependencies.
- **Trade-Offs:** Path normalization (`strictPath` trailing slashes and percent-decoding) must remain identical between Tier 1 and Tier 2.

---

## ADR-003: Precompiled Closure Pipelines + Lazy Context (Replacing `Function.toString()` + `new Function()`)

- **Status:** Accepted *(confirmed in Phase 6 and v0.2.0 benchmarks; optional `new Function()` JIT not adopted)*
- **Decision:** Compile each route at `compile()` time into a **single specialized closure pipeline** driven by explicit route metadata (active lifecycle hooks, declared schemas, static literal handlers, and sync vs async stages), paired with lazy getters on `ZeeRequestContext`, `BunZeeContext`, and `NodeZeeContext`. For `t` JSON response schemas, compile validation, field stripping, and serialization into CSP-safe closures (`compileResponseValidateSerializer`).
- **Rationale:** Avoids `Function.toString()` static scraping (`sucrose.ts`), a 2,751-line string-concatenated `new Function()` compiler (`compose.ts`), and dual-engine maintenance (`aot: true` vs `aot: false`), while keeping stack traces readable and remaining safe under `--disallow-code-generation-from-strings`.
- **Elysia Reference:** `compose.ts` route specialization + `sucrose.ts` skip-unused-work principle.
- **Alternatives Considered:** (a) Porting `sucrose.ts` + `new Function()` directly; (b) interpreting a generic middleware array on every request.
- **Consequences:** One unified execution engine powers Bun, Node.js, and Edge adapters, outperforming Elysia on Node.js Web Fetch, Node TCP HTTP, cold startup, and Bun schema validation.
- **Trade-Offs:** Microbenchmarks on raw `app.fetch()` in Bun show minor indirect-call overhead compared to inlined `switch` codegen, offset by `Bun.serve({ routes })` offloading under real TCP traffic and faster startup/validation.

---

## ADR-004: 9-Stage Deterministic Request Lifecycle

- **Status:** Accepted
- **Decision:** Run matched requests through fixed stages:
  `request` -> `parse` -> `transform` -> `validate` -> `beforeHandle` -> `handler` -> `afterHandle` -> `mapResponse` -> `afterResponse`, with `onError` catching errors across stages and optional `trace` instrumentation.
- **Rationale:** Separates pre-routing (`request`), body parsing (`parse`), pre-validation derivation (`transform`/`derive`), validation (`validate`), authorization (`beforeHandle`/`resolve`), handler execution (`handler`), output shaping (`afterHandle`), response serialization (`mapResponse`), and non-blocking cleanup (`afterResponse`).
- **Elysia Reference:** `LifeCycleStore`.
- **Alternatives Considered:** Express/Koa `(req, res, next)` middleware chains, which conflate parsing, validation, and response transformation.
- **Consequences:** Unused stages are omitted from each route's compiled closure so simple endpoints pay no dispatch cost.
- **Trade-Offs:** Authors need to distinguish `derive` (runs in `transform`, before validation) from `resolve` (runs in `beforeHandle`, after validation).

---

## ADR-005: Plugin Encapsulation, Scoping (`local` | `scoped` | `global`), and Deduplication

- **Status:** Accepted
- **Decision:** Author plugins either as sub-`Zee` instances or via `definePlugin({ name, seed, setup, onStart, onStop })`. Hooks, schemas, and context extensions default to `local` scope, opt into `scoped` (parent) or `global` (all ancestors), and deduplicate using deterministic `(name, canonicalSeed)` checksums.
- **Rationale:** Prevents accidental hook leakage across module boundaries while supporting clean startup/shutdown resource management (`onStart`/`onStop`).
- **Elysia Reference:** `.use()`, `local`/`scoped`/`global` scope promotion, `(name, seed)` checksum deduplication.
- **Alternatives Considered:** Flat global middleware registration by default.
- **Consequences:** Shared database or auth plugins register once per `(name, seed)` even across diamond plugin graphs.
- **Trade-Offs:** Deeply nested `scoped` promotions require explicit type merging and strict FIFO hook ordering.

---

## ADR-006: Bounded TypeScript Type Inference Architecture

- **Status:** Accepted *(expanded to 6 generics in `v0.2.0` to carry `RouteContracts` for `@zee-js/client`)*
- **Decision:** Track application types with **6 bounded generic parameters** on `Zee<Prefix, StoreState, ScopedState, LocalState, Routes, RouteContracts>`, paired with `Prettify<T>` and template-literal `ExtractParams<Path>`.
- **Rationale:** Preserves end-to-end type inference across params, query, headers, cookies, body, response maps, plugins, and the zero-codegen RPC client without Elysia's 7-generic combinatorial type expansion (`Reconcile` over deeply nested maps) that slows down `tsc` and IDE hovers.
- **Elysia Reference:** `Elysia<BasePath, Singleton, Definitions, Metadata, Routes, Ephemeral, Volatile>`.
- **Alternatives Considered:** Copying all 7 Elysia generics verbatim, or dropping fluent type accumulation.
- **Consequences:** Fast type checking under both TypeScript 5.x and TypeScript `7.0.2`.
- **Trade-Offs:** Fluent type accumulation still requires chaining or reassigning (`const app = new Zee().use(...)`) rather than mutating an un-reassigned variable.

---

## ADR-007: Dual Validation Architecture (`t` + TypeBox + Standard Schema V1)

- **Status:** Accepted
- **Decision:** Provide the zero-dependency built-in `t` JSON Schema builder alongside first-class `@sinclair/typebox` support and native **Standard Schema V1** (`'~standard' in schema`) interoperability for Zod, Valibot, ArkType, and Effect Schema across `params`, `query`, `headers`, `cookie`, `body`, and `response`.
- **Rationale:** Gives teams freedom to bring existing validation libraries without vendor lock-in while offering compiled `t` / TypeBox performance and OpenAPI JSON Schema generation when needed.
- **Elysia Reference:** `getSchemaValidator()`, `StandardSchemaV1Like`.
- **Alternatives Considered:** Building a custom DSL only, or requiring Zod in core.
- **Consequences:** Zero external validator dependencies in `@zee-js/zee`.
- **Trade-Offs:** Standard Schema V1 does not require JSON Schema emission, so OpenAPI generation works only with `t`, TypeBox, or libraries exposing Standard JSON Schema metadata (such as Zod v4).

---

## ADR-008: Composition Over Reflection-Based Dependency Injection

- **Status:** Accepted
- **Decision:** Avoid reflection-based IoC containers, `reflect-metadata`, and class decorators. Compose services through `decorate()` (immutable singletons), `state()` (mutable store), `derive()`/`resolve()` (per-request values), and `definePlugin()` (`onStart`/`onStop`).
- **Rationale:** Eliminates runtime container lookups and reflection metadata overhead while keeping startup fast and types explicit.
- **Elysia Reference:** Zero-DI compositional context model.
- **Alternatives Considered:** Nest-style IoC containers.
- **Consequences:** Dependencies are checked statically by TypeScript at every `.use()` boundary.

---

## ADR-009: Security-by-Default Core Guardrails

- **Status:** Accepted
- **Decision:** Ship core with a `1 MiB` default `maxBodySize` limit enforced while streaming, path traversal and null-byte checks, production error redaction (`production: true`), prototype pollution key filtering, secure cookie defaults, and strict `Content-Type` checks before body parsing. Layer CORS, CSP/HSTS, rate limiting, CSRF, auth, and confined uploads/static serving via official `@zee-js/*` plugins.
- **Rationale:** Establishes safe defaults out of the box without burdening every route with heavyweight middleware.

---

## ADR-010: Modular Workspace & Subpath Runtime Exports

- **Status:** Accepted
- **Decision:** Separate optional features (`@zee-js/client`, `@zee-js/cors`, `@zee-js/security`, `@zee-js/auth`, `@zee-js/openapi`, `@zee-js/ws`, `@zee-js/observability`, `@zee-js/static`, `@zee-js/upload`, `@zee-js/compression`, `@zee-js/cron`, `@zee-js/db`, `@zee-js/cli`) into independent workspace packages while bundling Bun, Node.js, Web Standard, and Edge adapters inside `@zee-js/zee` (`@zee-js/zee/bun`, `/node`, `/web`, `/edge`, `/schema`, `/testing`).
- **Rationale:** A single `npm install @zee-js/zee` works immediately across Bun, Node.js, and Edge platforms without forcing separate core adapter packages, while keeping optional features tree-shakeable and independently versioned.
