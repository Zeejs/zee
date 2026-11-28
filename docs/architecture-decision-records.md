# Zee — Architecture Decision Records (ADRs)

All decisions below are grounded exclusively in our study of `elysia@1.4.32` & `@elysiajs/node@1.4.6` and Zee's multi-runtime (Bun + Node.js) requirements.

---

## ADR-001: Runtime Adapter Architecture (Co-Equal Bun & Node.js Adapters)
- **Status:** Accepted
- **Selected Approach:** Core engine operates on a compact `RuntimeAdapter` interface with built-in first-party adapters for **Bun** (`Bun.serve`) and **Node.js** (`node:http` with optional HTTP/2 and native `ServerResponse` fast paths), plus a pure **Web Standard** (`fetch`) adapter.
- **Why Selected:** Keeps Zee's core 100% runtime-agnostic while avoiding Node.js performance penalties from blind double-wrapping of `Request`/`Response` when native Node fast paths are beneficial, and avoids adding third-party multi-runtime wrapper dependencies to core.
- **Elysia Concept:** `ElysiaAdapter` (`src/adapter/types.ts`), `WebStandardAdapter`, `BunAdapter`, `@elysiajs/node`.
- **Alternatives Considered:** (a) Bun-only core + external Node package (rejected: Node is a mandatory co-equal runtime); (b) Pure `fetch(Request) => Response` only via `srvx` everywhere (rejected: allocates Web `Request`/`Headers`/`Response` on every Node static/JSON request even when unnecessary).
- **Implications:** Core tests run identically via `app.fetch(Request)` across both runtimes, while HTTP integration tests verify `Bun.serve` and `node:http` parity (headers, cookies, streaming, graceful shutdown).
- **Limitations:** Node.js `Request` body streaming and Bun's `server.requestIP` differ slightly; runtime differences must be explicitly normalized and documented.

## ADR-002: Hybrid Routing Engine (O(1) Static Map + Custom Radix Tree)
- **Status:** Accepted
- **Selected Approach:** An original two-tier router:
  1. **Tier 1 (Static Dispatch):** Flat `Map<string, StaticMethodTable>` (or null-prototype hash table) keyed by normalized pathname for O(1) static route resolution without tree traversal or regexes.
  2. **Tier 2 (Dynamic & Wildcard Dispatch):** Custom high-speed segment radix tree supporting static segments, typed/named parameters (`:id`), optional parameters (`:id?`), and catch-all wildcards (`*` / `*rest`), with deterministic precedence: `Static > Param > Wildcard`.
  3. **Conflict Detection:** Route registration validates conflicts (e.g., duplicate `METHOD + path`, or conflicting param names at the same tree depth like `/users/:id` vs `/users/:userId`) eagerly at registration time.
- **Why Selected:** Elysia's combination of static fast-path + `Memoirist` radix tree proves static routes dominate real-world APIs and should pay zero tree-traversal cost, while radix trees eliminate regex backtracking.
- **Elysia Concept:** `router.static` switch map + `Memoirist` radix tree (`src/compose.ts`, `src/index.ts`).
- **Alternatives Considered:** (a) Single radix tree for all routes; (b) `new Function` `switch(p)` string generation; (c) RegExp array matching.
- **Implications:** Zero external router dependency (we own the router, conflict detection, and route metadata table); easily benchmarked against `Memoirist`/Elysia in Phase 6.
- **Limitations:** Path normalization (`strictPath` trailing slash behavior, percent-decoding) must stay strictly identical between Tier 1 and Tier 2.

## ADR-003: Precompiled Closure Lifecycle Pipelines + Lazy Context (Replacing `Function.toString()` + `new Function()`)
- **Status:** Accepted (subject to Phase 6 benchmark re-evaluation of optional JIT)
- **Selected Approach:** Instead of Elysia's `sucrose.ts` (`Function.toString()` scraping) + `compose.ts` (`new Function()` codegen) + `dynamic-handle.ts` (dual engine), Zee compiles every route at `compile()` / startup into a **single specialized closure pipeline** driven by:
  1. **Explicit Route Capabilities:** Known at compile time (which lifecycle hooks exist for this route, whether schemas are attached for `params`/`query`/`headers`/`cookie`/`body`/`response`, whether `handler` is a static literal vs function, and whether any hook/handler is async).
  2. **Zero-Allocation Lazy Context Getters:** `query`, `headers`, and `cookie` use lightweight lazy property parsing backed by cached slots on the request context—so if a handler never reads `ctx.query`, `URLSearchParams` / query parsing never executes!
  3. **Single Unified Engine:** Sync routes run synchronously without creating intermediate Promises (`MaybePromise` fast path) and emit a `Response` directly.
- **Why Selected:** Eliminates Elysia's biggest maintenance & reliability risks (2,751-line string concatenation, `Function.toString()` breakage under bundlers/minifiers, dual-engine drift, and CSP `unsafe-eval` errors) while preserving the two key wins: skipping unused lifecycle stages and skipping unused request parsing.
- **Elysia Concept:** `compose.ts` route specialization + `sucrose.ts` skip-unused-work principle.
- **Alternatives Considered:** (a) Porting `sucrose.ts` + `new Function` directly; (b) Unspecialized middleware array loop on every request.
- **Implications:** Clean stack traces, 100% CSP/Edge compatibility, single source of truth for lifecycle semantics. In Phase 6, we will benchmark closure pipelines vs Elysia's `new Function` JIT on Bun & Node to verify whether an opt-in JIT flag is ever warranted.
- **Limitations:** Slight v8/JSC indirect call overhead per active hook compared to an inlined `new Function` body (to be measured empirically in Phase 6).

## ADR-004: 9-Stage Deterministic Request Lifecycle
- **Status:** Accepted
- **Selected Approach:** Adopt Elysia's stage separation with tightened naming:
  `request` -> `parse` -> `transform` -> `validate` -> `beforeHandle` -> `handler` -> `afterHandle` -> `mapResponse` -> `afterResponse`, plus `onError` catch boundary and optional `trace` instrumentation.
- **Why Selected:** Clean separation of pre-routing (`request`), body decoding (`parse`), pre-validation normalization (`transform`/`derive`), schema checks (`validate`), auth/guards (`beforeHandle`/`resolve`), business logic (`handler`), return transformation (`afterHandle`), serialization (`mapResponse`), and post-send cleanup (`afterResponse`).
- **Elysia Concept:** `LifeCycleStore` (`src/types.ts`).
- **Alternatives Considered:** Generic Koa/Express `(req, res, next)` middleware chain (rejected: violates sole-reference rule and blurs parsing, validation, and response transformation).
- **Implications:** Unused stages are omitted from a route's compiled pipeline so simple routes pay zero hook-dispatch cost.
- **Limitations:** Developers must understand the ordering between `derive` (`transform` stage, unvalidated) and `resolve` (`beforeHandle` stage, validated).

## ADR-005: Plugin Encapsulation, Scoping (`local` | `scoped` | `global`), and `(name, seed)` Deduplication
- **Status:** Accepted
- **Selected Approach:** Plugins can be authored either as sub-`Zee` instances (`new Zee({ name, seed, prefix })`) or via `definePlugin({ name, seed, setup, onStart, onStop })` wrapping an encapsulated instance. Hooks, validators, and context extensions default to `local` scope, and can opt into `scoped` (parent) or `global` (all ancestors). Deduplication uses deterministic `(name, canonicalSeed)` checksums. Lifecycle hooks `onStart` and `onStop` provide explicit startup/shutdown resource cleanup.
- **Why Selected:** Directly solves plugin hook leakage while providing first-class resource lifecycle (`onStart`/`onStop` for DB pools, caches, etc.) without needing an enterprise DI container.
- **Elysia Concept:** `.use()`, `local`/`scoped`/`global` scope promotion, `(name, seed)` checksum deduplication.
- **Alternatives Considered:** Unscoped global plugins by default (rejected: causes spooky action at a distance).
- **Limitations:** Deeply nested `scoped` promotion requires careful compile-time type merging and clear runtime ordering rules.

## ADR-006: Bounded TypeScript Type Inference Architecture
- **Status:** Accepted
- **Selected Approach:** Track application types using **5 cohesive generic parameters** on `Zee<Prefix, StoreState, ScopedState, LocalState, Routes>` (combining `decorator`, `store`, `derive`, `resolve`, `schema` cleanly within `StoreState`/`ScopedState`/`LocalState`), plus `Prettify<T>` and template-literal `ExtractParams<Path>`. Validate compiler speed continuously on `tsc` (including TypeScript 7.0.2).
- **Why Selected:** Preserves full Elysia-grade inference (`params`, `query`, `headers`, `body`, `cookie`, `response`, `decorate`, `state`, `derive`, `resolve`, plugin scope isolation) while avoiding Elysia's 7-generic combinatorial explosion (`Reconcile` over 6+ nested maps) that slows down IDE autocomplete and `tsc`.
- **Elysia Concept:** `Elysia<BasePath, Singleton, Definitions, Metadata, Routes, Ephemeral, Volatile>` + `ResolvePath` + `Context`.
- **Alternatives Considered:** Copying all 7 Elysia generics verbatim; or dropping fluent type accumulation entirely.
- **Limitations:** Like Elysia, fluent type accumulation relies on chaining or reassigning (`const app = new Zee().use(...)`), which will be clearly documented alongside modular plugin patterns.

## ADR-007: Dual Validation Architecture (TypeBox + Standard Schema V1)
- **Status:** Accepted
- **Selected Approach:** Make TypeBox (`@sinclair/typebox`) an optional/peer first-class schema engine (via `@zee-js/validation` or peer integration + built-in lightweight schema helpers) AND support **Standard Schema V1** (`'~standard' in schema`) natively in core with zero extra dependencies—allowing Zod, Valibot, ArkType, and Effect Schema to work seamlessly for `params`, `query`, `headers`, `cookie`, `body`, and `response`.
- **Why Selected:** Matches Elysia 1.4's strongest validation innovation: zero vendor lock-in via Standard Schema V1 while offering precompiled TypeBox schemas when maximum throughput and OpenAPI JSON Schema emission are desired.
- **Elysia Concept:** `getSchemaValidator()` (`src/schema.ts`), `StandardSchemaV1Like`.
- **Alternatives Considered:** Custom proprietary validator DSL only (rejected: poor ecosystem fit); Zod-only (rejected: slower, heavier bundle).
- **Limitations:** Standard Schema V1 does not mandate JSON Schema emission (OpenAPI requires TypeBox or schemas providing a JSON Schema conversion hook, e.g., Standard JSON Schema / Zod v4 / Valibot JSON Schema adapter).

## ADR-008: Minimal Composition Over Heavy Dependency Injection
- **Status:** Accepted
- **Selected Approach:** No reflection-based DI container, no `reflect-metadata`, no mandatory class decorators. Dependencies and services are composed via `decorate()` (immutable singletons), `state()` (shared mutable store), `derive()`/`resolve()` (per-request factories), and `definePlugin()` with `onStart`/`onStop` lifecycle hooks. If request-scoped resource cleanup is needed, `onAfterResponse` or `resolve` + `onStop` handles it explicitly.
- **Why Selected:** Aligned with Elysia's zero-DI philosophy and keeps startup instant and hot-path overhead zero.
- **Alternatives Considered:** Building a Nest-like IoC container (explicitly prohibited by sole-reference & anti-over-engineering rules).

## ADR-009: Security-by-Default Core Guardrails
- **Status:** Accepted
- **Selected Approach:** Built-in core safeguards: bounded default body size limit (e.g., 1 MiB configurable per app/route), safe URL/path normalization preventing `..` traversal in static/file helpers, strict error redaction in production (`NODE_ENV === 'production'` hides stack traces and internal messages), secure cookie defaults (`HttpOnly`, `SameSite=Lax`, `Secure` in production/HTTPS), and content-type validation before body parsing. Optional security modules provide CORS, security headers, rate limiting, and CSRF protection.
- **Why Selected:** Prevents unsafe defaults without imposing heavy middleware overhead on every route.

## ADR-010: Package & Workspace Architecture
- **Status:** Accepted
- **Selected Approach:** Monorepo-friendly modular structure separating core (`@zee-js/zee`), optional feature modules (`@zee-js/openapi`, `@zee-js/ws`, `@zee-js/cors`, `@zee-js/security`), and runtime/external adapters, while shipping built-in Bun, Node.js, and Web Standard adapters inside the primary `@zee-js/zee` package via clean subpath exports (`@zee-js/zee`, `@zee-js/zee/bun`, `@zee-js/zee/node`, `@zee-js/zee/web`, `@zee-js/zee/testing`, `@zee-js/zee/schema`) so a single install works on both Bun and Node.js out of the box!
- **Why Selected:** Unlike Elysia where Node users must install `@elysiajs/node` separately, shipping tree-shakeable `@zee-js/zee/bun` and `@zee-js/zee/node` subpath exports (with auto-detection on `app.listen()`) delivers true dual-runtime ergonomics while keeping optional heavy modules (OpenAPI, WebSockets, DB adapters) separate.
