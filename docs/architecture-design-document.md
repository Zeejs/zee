# Zee — Architecture Design Document (ADD)

- **Document Status:** Phase 1 Architecture Specification *(Implemented & extended through Release `v0.2.0`)*
- **Date:** 2026-11-25 *(Updated `2026-12-01` for `v0.2.0` alignment)*
- **Target Runtimes:** Bun (`>= 1.1`, verified on `1.4.4`), Node.js (`>= 20.x`, verified on `v22.23.5`), and Web Standard / Edge runtimes
- **Sole Framework Reference:** ElysiaJS (`elysia@1.4.32`, `@elysiajs/node@1.4.6`)

---

## 1. Identity & Positioning

- **Name:** **Zee** (`@zee-js/zee`)
- **Summary:** Type-safe, ESM-first TypeScript backend framework built for Bun, Node.js, and Edge runtimes.
- **Positioning:** Zee builds on ElysiaJS's compositional, lifecycle-driven API and end-to-end type inference while prioritizing co-equal Bun and Node.js performance, strict Content Security Policy (CSP) safety without `new Function()`, and clean modular internals.
- **Core Capabilities:**
  1. Predictable 9-stage request lifecycle.
  2. Encapsulated, deduplicated plugin composition (`local` / `scoped` / `global`).
  3. Bounded TypeScript generics (`6` parameters including `RouteContracts`) for fast type checking.
  4. Native `t` JSON Schema builder, `@sinclair/typebox`, and Standard Schema V1 support.
  5. Built-in Bun, Node.js, Web Standard, and Edge adapters inside `@zee-js/zee` with zero runtime dependencies.

---

## 2. Elysia Research Summary

Full evidence (`[Documented]`, `[Source-Verified]`, `[Experimentally Verified]`, `[Engineering Hypothesis]`) is recorded in `/docs/elysia-study-report.md`. Inspecting `elysia@1.4.32` (`e212071ad4197cadcb9d95027ba8b9d1dea9dd20`) and `@elysiajs/node@1.4.6` highlighted two takeaways:

- Elysia gets strong Bun speed by pairing an O(1) static map and `Memoirist` radix tree with dead-code elimination (`sucrose.ts`), route-specialized handlers (`compose.ts`), encapsulated plugins, and a clear context extension taxonomy (`decorate`, `state`, `derive`, `resolve`, `guard`, `macro`).
- Its primary maintenance costs come from an 8,372-line `src/index.ts`, two parallel execution engines (`compose.ts`'s 2,751-LOC `new Function()` string generator and `dynamic-handle.ts`'s 843-LOC fallback), `Function.toString()` scraping (`sucrose.ts`), 7 deeply nested generics, and treating Node.js as a separate wrapper package (`@elysiajs/node` over `srvx` and `crossws`).

---

## 3. Core Architectural Principles

1. **Composition Over Containers:** Build apps from `Zee` instances, plugins, guards, and macros—no IoC containers, no `reflect-metadata`, and no class decorators.
2. **Pay Only for What You Use:** Routes without body schemas or `onParse` skip body parsing; routes that never read `query`, `headers`, `cookie`, or `set` skip their parsers; synchronous routes return directly without wrapping in Promises.
3. **One Unified Execution Engine:** Every route compiles into a CSP-safe closure pipeline at startup. There is no `Function.toString()` scraping and no split `aot: true` / `aot: false` behavior.
4. **Encapsulation by Default:** Hooks, validators, and derived properties stay `local` unless explicitly promoted (`scoped` or `global`).
5. **Co-Equal Runtime Parity:** Identical application code runs on Bun, Node.js, and Edge adapters, backed by one shared contract and integration test suite.

---

## 4. Concepts Adopted from Elysia

| Concept | Rationale |
|---|---|
| Fluent `App` instance API | Ergonomic chaining and incremental type inference |
| Explicit multi-stage request lifecycle | Clean split across `request`, `parse`, `transform`, `validate`, `beforeHandle`, `handler`, `afterHandle`, `mapResponse`, `error`, `afterResponse`, and `trace` |
| `local` / `scoped` / `global` scopes | Prevents accidental hook leakage across plugin boundaries |
| `(name, seed)` plugin deduplication | Keeps shared singleton plugins idempotent |
| `decorate`, `state`, `derive`, `resolve` | Clear split between startup singletons, shared state, pre-validation, and post-validation per-request data |
| `guard()` and `macro()` composition | Reusable route policies with full type inference |
| Standard Schema V1 + TypeBox support | Zero lock-in (Zod, Valibot, ArkType) plus fast JSON Schema validation |
| Minimal runtime dependency graph | Fast installs, small attack surface, clean tree-shaking |

---

## 5. Concepts Adapted from Elysia

1. **`Sucrose` (`Function.toString()`) -> Lazy Context Getters & Explicit Capability Flags:**
   Instead of regex-scanning `handler.toString()` to guess whether `query`, `headers`, or `cookie` are used, Zee attaches lazy cached getters on `Context` and drives lifecycle compilation from metadata known at route registration. This works identically across minifiers, bundlers, bound helpers, and strict CSP environments.
2. **`compose.ts` (`new Function()` codegen) -> Precompiled Closure Pipelines:**
   At `compile()` time, each route builds a closure invoking only its active stages and skipping Promise wrappers when synchronous. This removes dual-engine maintenance and preserves readable stack traces.
3. **7-Generic `Elysia` Type -> Bounded 6-Generic `Zee` Type:**
   Consolidating `Singleton`, `Definitions`, `Metadata`, `Ephemeral`, and `Volatile` into bounded `Store`, `Scoped`, and `Local` slots (plus `RouteContracts` added in `v0.2.0` for the RPC client) keeps `tsc` fast on both TypeScript 5.x and TypeScript 7.0.2.
4. **`@elysiajs/node` (`srvx` external wrapper) -> Built-In Subpath Adapters:**
   First-party Bun, Node.js, Web Standard, and Edge adapters live inside `@zee-js/zee`.

---

## 6. Concepts Intentionally Omitted

1. **`Function.prototype.toString()` Scraping (`sucrose.ts`):** Brittle under bundlers and helper delegation.
2. **String-Concatenated `new Function()` Codegen:** High maintenance cost, obscured stack traces, CSP restrictions, and dual-engine divergence.
3. **Monolithic 8,372-Line Core File:** Replaced by single-responsibility internal modules.
4. **Global Mutable Registries:** Each `Zee` root instance owns isolated registries and stores.

---

## 7. Key Architectural Additions

1. **Plugin Resource Lifecycle (`onStart` / `onStop`) + Graceful Shutdown:**
   Database pools, cron schedulers, background workers, and telemetry exporters run deterministic startup checks in `onStart` and drain cleanly in `onStop` on `SIGTERM`/`SIGINT` or `app.stop()`.
2. **Eager Route Conflict Detection:**
   Duplicate `METHOD + path` registrations and conflicting parameter names (`/users/:id` vs `/users/:slug`) fail eagerly at compile time.
3. **Direct Node.js `IncomingMessage` / `ServerResponse` Fast Path:**
   `NodeZeeContext` and `tryHandleNodeDirect` execute static, dynamic, wildcard, hook, validation, and JSON/form/text routes directly on Node's HTTP primitives without allocating Web `Request`/`Response` objects unless `ctx.request` is explicitly read.
4. **Built-In Body Size Limits & Production Error Redaction:**
   Enforces streaming `maxBodySize` caps and redacts internal errors by default when `production: true`.

---

## 8. Layered Modular Architecture

```text
+-------------------------------------------------------------------+
|                     E. Developer Tooling                          |
|  @zee-js/cli (create, dev, db, routes, check-compile)             |
|  @zee-js/zee/testing (testClient, testServer)                     |
+-------------------------------------------------------------------+
|         C. Optional Feature Modules        |  D. Data & Jobs      |
|  @zee-js/client, cors, security, auth,     |  @zee-js/db          |
|  openapi, ws, observability, static,       |  @zee-js/cron        |
|  upload, compression                       |                      |
+-------------------------------------------------------------------+
|                    B. Runtime Adapters                            |
|  @zee-js/zee/bun | @zee-js/zee/node | /web | /edge                |
+-------------------------------------------------------------------+
|                    A. Core Engine (@zee-js/zee)                   |
|  App Instance | Hybrid Router | Lifecycle Compiler | Context      |
|  Plugin Registry & Scope | Error Engine | Validator Bridge        |
+-------------------------------------------------------------------+
```

**Dependency Rule:** Core (`A`) imports nothing from `C`, `D`, or `E`, has no circular imports, and talks to runtime servers strictly through the `RuntimeAdapter` contract (`B`).

---

## 9. Runtime Abstraction (`Bun`, `Node.js`, `Web` & `Edge`)

- **`RuntimeAdapter` Interface:**
  - `name: 'bun' | 'node' | 'web'`
  - `serve(app, options): Promise<ZeeServer>` returning `{ port, hostname, url, stop(force?), reload? }`
  - `handleNodeRequest?(req, res, app)` for the direct Node.js fast path
  - `getBunServeRoutes?()` / `getBunStaticRoutes?()` for offloading safe static, dynamic param, and mutation routes into `Bun.serve({ routes })`
- **Auto-Detection:** `app.listen(portOrOptions)` selects `@zee-js/zee/bun` when `typeof Bun !== 'undefined'`, otherwise `@zee-js/zee/node` (or an explicit custom `{ adapter }`).
- **Consistency Guarantee:** Both server adapters and `app.fetch(request, ...args)` share identical matching, lifecycle, validation, and error semantics (`ctx.args`, `ctx.env`, and `ctx.executionCtx` pass through for serverless/Edge hosts and `@zee-js/zee/edge` presets).
- **Runtime-Specific Details:**
  - `server.requestIP`: uses Bun's `server.requestIP(req)` or Node's `req.socket.remoteAddress` (with `trustProxy`).
  - HTTP/2 & TLS: configured via `Bun.serve({ tls })` or Node `https`/`http2` server options.
  - WebSockets: uses `Bun.serve({ websocket })` on Bun and an RFC 6455 `'upgrade'` bridge via `@zee-js/ws` on Node.js.

---

## 10. Application Composition Model

- **`new Zee(config?)`** creates a fluent, immutable-config application instance.
- **Composition Primitives:**
  - `.use(plugin)` merges routes, hooks, validators, decorators, state, macros, and `onStart`/`onStop` hooks.
  - `.group(prefix, guardOrFn, fn?)` mounts routes under a normalized prefix with a local scope.
  - `.guard(hooksAndSchemas, fn)` shares local hooks and schemas across a block of routes.
  - `.compile()` finalizes routes, builds the router trees, and precompiles all route closure pipelines (called automatically by `.listen()` or lazily on first `.fetch()`).

---

## 11. Router Architecture

Zee uses a zero-dependency two-tier hybrid router:

1. **Tier 1 — Static Map (`Map`):** Resolves exact paths (`/`, `/health`, `/api/v1/users`) in O(1) time and handles optional trailing-slash normalization (`strictPath: false` by default).
2. **Tier 2 — Iterative Segment Radix Tree:** Matches parameters (`:id`), optional parameters (`:id?`), and wildcards (`*`, `*path`) via `matchNodeIterative` using a lazy backtracking stack and undo log.
   - Priority order per segment: `Static > Parameter > Wildcard`.
   - Zero `RegExp` execution in the routing hot path; URI decoding only runs when `%` appears in a segment.
3. **Conflict Detection:** Rejects duplicate `(method, normalizedPath)` definitions and conflicting parameter names at the same branch unless `onConflict: 'warn' | 'ignore'` is set.

---

## 12. Request Lifecycle

Matched requests execute in strict stage order:

1. **`request` (`onRequest`)** — Runs before routing; any non-`undefined` return skips directly to `mapResponse` -> `afterResponse`.
2. **Route Match** — Resolves a route or throws `NotFoundError` (`404`).
3. **`parse` (`onParse`)** — Runs custom parsers first (such as `@zee-js/upload`); otherwise parses JSON, URL-encoded, text, multipart, or binary payloads only when a body schema or parser applies, enforcing `maxBodySize` while streaming.
4. **`transform` (`onTransform` + `derive`)** — Normalizes context and computes derived fields before validation.
5. **Validation** — Validates `params`, `query`, `headers`, `cookie`, and `body`, throwing `ValidationError` (`422`) on the first failure.
6. **`beforeHandle` (`onBeforeHandle` + `resolve`)** — Runs auth guards and post-validation `resolve` factories; any non-`undefined` return skips the handler and jumps to `afterHandle` -> `mapResponse`.
7. **`handler`** — Route handler or static literal value.
8. **`afterHandle` (`onAfterHandle`)** — Transforms the return value.
9. **Response Validation (Optional)** — Validates and strips outgoing fields when a `response` schema is declared for the status code.
10. **`mapResponse` (`onMapResponse` chain + built-in mapper)** — Serializes return values and `ctx.set` into a `Response` (or Node direct write), chaining hooks like `@zee-js/compression`.
11. **`error` (`onError`)** — Handles errors thrown in stages 1–10 from innermost to outermost scope.
12. **`afterResponse` (`onAfterResponse`)** — Runs asynchronously after handing off the response so logging and metrics never add response latency.
13. **`trace` (`.trace()`)** — Opt-in stage instrumentation with a zero-overhead `if (!hasTrace)` fast path when unregistered.

At `compile()` time, each route builds a closure containing **only** the active stages for that route. Hook-free sync routes run `match -> handler -> serialize` with no hook array iteration or extra closures.

---

## 13. Middleware & Context Strategy

- **No Express `next()` Chain:** Middleware behavior composes cleanly through lifecycle hooks, `derive`, `resolve`, and `guard`.
- **Context Allocation:**
  - *Per-App (Startup):* `decorators`, `store`, route metadata, compiled validators, and default headers.
  - *Per-Request:* `ZeeRequestContext` (Web/Bun), `RouteBunContext` (5-field per-route Bun subclass), and `NodeZeeContext` (Node direct dispatch). Zero-argument routes without hooks or input schemas bypass context creation completely via `directNoCtx` / `directNodeNoCtx`.
  - *Lazy Getters:* `query`, `headers`, `cookie`, `set` (backed by frozen `CLEAN_SET`), `url`, and (on Node) `request` allocate nothing unless accessed. `extractUrlParts()` slices path and query indices with `indexOf` instead of calling `new URL()`.

---

## 14. Plugin Architecture

Plugins can be written as child `Zee` instances or via `definePlugin()`:

```ts
const dbPlugin = definePlugin({
  name: 'database',
  seed: config.url,
  setup(app) {
    return app
      .decorate('db', createPool())
      .onStop(async ({ db }) => {
        await db.close();
      });
  },
});
```

- `onStart(fn)` runs in registration order during `app.listen()` / `app.start()`.
- `onStop(fn)` runs in reverse registration order during `app.stop()` or shutdown signals.

---

## 15. Plugin Scope & Deduplication

- **Scopes:**
  - `'local'` (default): applies only to the current instance.
  - `'scoped'`: promotes one level up to the immediate parent host.
  - `'global'`: propagates upward to all ancestor hosts.
- **Deduplication:** Named plugins compute a deterministic checksum over `name + canonicalJson(seed)`. Duplicate `(name, checksum)` registrations skip re-running hooks and macros while keeping static type information intact.
- **Ordering:** `global` hooks -> `scoped` hooks -> `local` hooks -> route hooks, preserved in FIFO order within each layer.

---

## 16. TypeScript Inference Strategy

- **Bounded Generics (`6` Parameters):**
  `Zee<Prefix, StoreState, ScopedState, LocalState, Routes, RouteContracts>`
  tracks `decorator`, `store`, `derive`, `resolve`, `schema`, `response`, and typed client contracts (`RouteContracts`) without deep combinatorial nesting.
- **Inferred Capabilities:** Path params via `ExtractParams<Prefix & Path>`, schema outputs via `InferSchema<T>` / `StandardSchemaV1.InferOutput<T>`, `status(code, payload)` checking against `response` maps, and full RPC inference in `@zee-js/client`.
- **Compiler Discipline:** Empty layers collapse to `{}` rather than empty intersections, `Prettify<T>` is applied selectively at context boundaries, and compile-time tests run against TypeScript `7.0.2`.

---

## 17. Validation & Schema Architecture

- **Standard Schema V1 (`'~standard' in schema`):** Native support for Zod, Valibot, ArkType, and Effect Schema (sync and async).
- **`t` Builder & TypeBox (`@sinclair/typebox`):** Built-in JSON Schema 2020-12 builder (`t.Numeric`, `t.BooleanString`, etc.) plus optional TypeBox `TypeCompiler` speed and OpenAPI emission.
- **Coercion & Errors:** Predictable numeric/boolean coercion on string inputs (`query`, `params`, `headers`) without mutating raw headers/URLs, returning standardized `422 ValidationError` payloads.

---

## 18. JIT / AOT Decision

Phase 1 planned an empirical Phase 6 gate before deciding whether to add an optional `compile: 'jit'` (`new Function()`) mode. Phase 6 and `v0.2.0` benchmarks proved Zee's unified closure pipeline already outperforms Elysia across Node.js Web Fetch, Node TCP HTTP, cold startup, and Bun schema validation while matching Bun TCP HTTP parity via `Bun.serve({ routes })`. Opt-in `new Function()` codegen remains omitted (ADR-003).

---

## 19. Error Handling

- **Hierarchy:** `ZeeError` base class (`status`, `code`, `expose`), `NotFoundError` (`404`), `ValidationError` (`422`), `ParseError` (`400`), `PayloadTooLargeError` (`413`), `RouteConflictError` (`500`), and `InternalServerError` (`500`).
- **Scoped Recovery:** `onError` runs from route scope outward to global scope until a non-`undefined` response is returned, avoiding recursive loops if `onError` itself throws.
- **Production Safety:** `production: true` returns generic `{ error: 'Internal Server Error', code: 'INTERNAL_SERVER_ERROR' }` payloads without leaking stack traces.

---

## 20. Response Handling & Serialization

Supported return values:
1. `Response` instances (passed through with merged `ctx.set` headers/cookies).
2. `status(code, data)` responses (`ZeeStatusResponse`).
3. `string` (`text/plain; charset=utf-8` unless `Content-Type` is set).
4. Objects, arrays, numbers, and booleans (`application/json`, or single-pass `compileResponseValidateSerializer` when a `t` response schema exists).
5. `null` / `undefined` (`204 No Content`).
6. `Uint8Array` / `ArrayBuffer` / `Blob` / `File`.
7. `ReadableStream` and `AsyncGenerator` via `sse()`.
8. `redirect(url, status = 302)`.
9. `createResponse(contentType, formatter?)` helpers for custom formats (HTML, XML, NDJSON).
10. WebSockets via `@zee-js/ws`.

---

## 21. Database & ORM Integration

Zee core contains no database coupling. `@zee-js/db` provides dual-runtime SQLite (`bun:sqlite` / `node:sqlite`) with nested savepoints and SQL/TS migrations & seeds, `databasePlugin` for Drizzle/Prisma/Kysely/Postgres/MySQL pools (`onStart` verification, `decorate`, `onStop` drain), and Memory/Redis caches.

---

## 22. Dependency Management

Services compose through `decorate()`, `state()`, `resolve()`, and `definePlugin()` rather than runtime IoC containers, keeping TypeScript verification static and startup costs near zero while preventing cyclic imports through the `.use()` graph and `(name, seed)` deduplication.

---

## 23. Security Architecture

Core guardrails ship enabled by default:
1. Incremental streaming `maxBodySize` limits (`1 MiB` default).
2. Canonical path and null-byte checks in static/file helpers.
3. Strict `Content-Type` matching and CRLF header/redirect guards.
4. Cookie security flags (`HttpOnly`, `SameSite`, `Secure`, `Partitioned`, optional HMAC cookie signing).
5. Automatic error redaction when `production: true`.
6. Explicit `trustProxy` opt-in for `X-Forwarded-*` headers.
7. Dedicated security plugins (`@zee-js/cors`, `@zee-js/security`, `@zee-js/auth`, `@zee-js/static`, `@zee-js/upload`).

---

## 24. Workspace Package Layout (`14` Packages)

- **Core (`@zee-js/zee`)**: Main entry, `/bun`, `/node`, `/web`, `/edge`, `/schema`, and `/testing`.
- **Ecosystem (`13` packages)**: `@zee-js/client`, `@zee-js/cors`, `@zee-js/security`, `@zee-js/auth`, `@zee-js/openapi`, `@zee-js/ws`, `@zee-js/observability`, `@zee-js/static`, `@zee-js/upload`, `@zee-js/compression`, `@zee-js/cron`, `@zee-js/db`, and `@zee-js/cli`.
- **Supporting Folders:** `examples/` (6 runnable apps), `benchmarks/` (Bun & Node suites), `scripts/` (ESM + `.d.ts` builder, `verify:dist`, release helpers), and `docs/`.

---

## 25. End-to-End Composition Example

```typescript
import { Zee, definePlugin, t, status } from '@zee-js/zee';
import { z } from 'zod';

const dbPlugin = definePlugin({
  name: 'db',
  setup(app) {
    return app
      .decorate('db', createPool())
      .onStop(async ({ db }) => {
        await db.close();
      });
  },
});

const authPlugin = new Zee({ name: 'auth' }).macro({
  requireAuth: {
    resolve({ headers }) {
      const token = headers.authorization?.replace('Bearer ', '');
      if (!token) return status(401, { error: 'Unauthorized' });
      return { user: verifyToken(token) };
    },
  },
});

const app = new Zee({ prefix: '/api', maxBodySize: 1024 * 1024 })
  .use(dbPlugin)
  .use(authPlugin)
  .get('/health', () => ({ ok: true }))
  .get(
    '/users/:id',
    ({ params, query, user }) => ({
      id: params.id,
      verbose: query.verbose,
      viewer: user.id,
    }),
    {
      requireAuth: true,
      params: z.object({ id: z.string().uuid() }),
      query: t.Object({ verbose: t.Optional(t.Boolean()) }),
      response: {
        200: t.Object({
          id: t.String(),
          verbose: t.Optional(t.Boolean()),
          viewer: t.String(),
        }),
        401: t.Object({ error: t.String() }),
      },
    }
  );

await app.listen(3000);
```

---

## 26. Testing Strategy

1. **Core Unit & Fetch Tests** via `app.fetch(Request)`.
2. **Lifecycle & Plugin Tests** verifying hook order, `local`/`scoped`/`global` encapsulation, `(name, seed)` deduplication, `onStart`/`onStop`, and `lifecyclePhase`.
3. **Compile-Time Type Tests** (`tsc --noEmit`) covering routes, plugins, guards, macros, and `@zee-js/client` RPC inference.
4. **Dual-Runtime HTTP Integration Tests** executed identically on Bun `1.4.4` and Node.js `v22.23.5` (`117/117` tests across `25` files).
5. **Security & Performance Regression Tests** verifying path traversal confinement, chunked `maxBodySize`, redaction, and zero-allocation fast paths.

---

## 27. Benchmarking Strategy

- **Comparison Baseline:** `elysia@1.4.32` + `@elysiajs/node@1.4.5`.
- **12 Scenarios:** Static, parameterized, wildcard, JSON response, JSON body, multi-hook lifecycle, schema validation, plugin route, large JSON payload, concurrent TCP HTTP, cold startup (50 routes), and memory delta (20k requests).
- **Execution Discipline:** Identical payloads, explicit warm-up passes, p50/p95/p99 and RPS reporting on both Bun `1.4.4` and Node.js `v22.23.5` in `/docs/benchmark-results.md`.

---

## 28. Optimization Progression

1. **Core Baseline:** O(1) static lookup, iterative segment radix tree, lazy context getters, and sync Promise avoidance.
2. **Validation & Serialization:** Precompiled `t` / TypeBox validators and CSP-safe single-pass response serialization.
3. **Runtime Hot Paths:** Direct Node `IncomingMessage`/`ServerResponse` pipeline (`NodeZeeContext`), `Bun.serve({ routes })` offloading with 5-field `RouteBunContext`, and zero-context 0-argument fast paths.

---

## 29. Delivery Roadmap

All 9 implementation phases (Elysia research through `v0.2.0` ecosystem expansion and release tooling) are tracked as completed in `/docs/roadmap.md`.

---

## 30. Technical Risks & Mitigations

| Risk | Severity | Mitigation |
|---|---|---|
| TypeScript inference slowdown on TypeScript 7.0.2 / 5.x | High | Bound generics cleanly and run `typecheck:packages` in CI |
| Bun vs Node.js subtle HTTP drift (header casing, `Set-Cookie`, streams) | High | Run identical unit and HTTP test suites on both runtimes |
| Closure pipeline vs `new Function()` throughput gap | Medium | Verified empirically against Elysia; `Bun.serve({ routes })` and `NodeZeeContext` close hot-path gaps |
| Plugin scope / async initialization edge cases | Medium | Enforce deterministic FIFO ordering and `(name, seed)` checksums |
| Memory exhaustion via chunked uploads/bodies | High | Enforce incremental streaming byte counters (`maxBodySize`, `maxFileSize`) |

---

## Architecture Validation Gate (Verified)

- [x] Core, adapters, router, lifecycle, plugins, and validation form one consistent model.
- [x] `@zee-js/zee/bun`, `@zee-js/zee/node`, `@zee-js/zee/web`, and `@zee-js/zee/edge` share identical lifecycle and routing semantics.
- [x] Bounded 6-generic `Zee` signature preserves type inference across plugins, macros, and `@zee-js/client`.
- [x] Closure pipelines omit unused stages and lazy getters skip unread request parsing.
- [x] `117/117` parity tests and dual-runtime benchmarks verified cleanly for `v0.2.0`.
