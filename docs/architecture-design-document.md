# Zee — Architecture Design Document (ADD)

- **Document Status:** Phase 1 Deliverable (Architecture Validation Gate Pending)
- **Date:** 2026-11-25
- **Target Runtimes:** Bun (`>= 1.2`, verified on `1.4.4`) and Node.js (`>= 20.x`, verified on `v22.23.5`)
- **Sole Framework Reference:** ElysiaJS (`elysia@1.4.32`, `@elysiajs/node@1.4.6`)

---

## 1. Framework Identity and Positioning

- **Name:** **Zee** (`@zee-js/zee`)
- **Tagline:** *Ergonomic, high-performance, type-safe TypeScript backend framework for Bun and Node.js.*
- **Positioning:** Zee is an original, ESM-first TypeScript backend framework whose architecture is informed exclusively by ElysiaJS's compositional, lifecycle-driven, end-to-end type-safe philosophy—engineered from the ground up for **co-equal Bun and Node.js runtime parity**, **deterministic CSP-safe execution**, and **maintainable modular internals**.
- **Core Value Propositions:**
  1. Predictable, zero-magic 9-stage request lifecycle.
  2. Encapsulated, deduplicated plugin composition (`local` / `scoped` / `global`).
  3. Bounded, fast-compiling TypeScript inference without type-checker lag.
  4. Native TypeBox + Standard Schema V1 validation.
  5. Single-package dual-runtime support (`@zee-js/zee/bun`, `@zee-js/zee/node`, `@zee-js/zee/web`) with zero external HTTP framework dependencies.

---

## 2. Elysia Research Findings

See `/docs/elysia-study-report.md` for full evidence (`[Documented]`, `[Source-Verified]`, `[Experimentally Verified]`, `[Engineering Hypothesis]`). Key takeaways from studying `elysia@1.4.32` (`e212071ad4197cadcb9d95027ba8b9d1dea9dd20`) and `@elysiajs/node@1.4.6`:
- Elysia achieves exceptional Bun performance by pairing **O(1) static dispatch + `Memoirist` radix routing** with **lazy/omitted request parsing** (`sucrose.ts`) and **route-specialized compiled handlers** (`compose.ts`).
- Its **plugin encapsulation model** (`local` / `scoped` / `global` + `(name, seed)` deduplication) and **context extension model** (`decorate`, `state`, `derive`, `resolve`, `guard`, `macro`) provide best-in-class modularity.
- Its main engineering trade-offs stem from a **monolithic 8,372-line `src/index.ts`**, a **dual execution engine** (`compose.ts` 2,751-LOC `new Function` string generator vs `dynamic-handle.ts` 843-LOC fallback), **fragile `Function.toString()` heuristics** (`sucrose.ts`), **7 deeply nested generics**, and treating **Node.js as a separate wrapper package** (`@elysiajs/node` over `srvx` + `crossws`).

---

## 3. Core Architectural Philosophy

1. **Composition over Inheritance or Containers:** Applications are composed of `Zee` instances, pure plugins, guards, and macros—no IoC containers, no `reflect-metadata`, no mandatory class decorators.
2. **Pay Only for What You Declare:** Routes without body schemas or `parse` hooks do not parse bodies; routes without `query`/`headers`/`cookie` access do not allocate parsed query/header/cookie objects; sync routes do not allocate Promises.
3. **One Unified, Deterministic Execution Engine:** Startup compiles every route into an optimized, CSP-safe closure pipeline. No hidden `Function.toString()` scraping, no dual `aot: true`/`false` semantic drift.
4. **Encapsulation by Default:** Hooks, validators, and derived properties stay `local` unless explicitly promoted (`scoped` or `global`).
5. **Co-Equal Runtime Parity:** Identical application code runs on Bun and Node.js with first-party adapters and shared contract tests.

---

## 4. Concepts Adopted from Elysia

| Concept | Rationale |
|---|---|
| Fluent, compositional `App` instance API | Maximizes DX and incremental type inference |
| Explicit multi-stage request lifecycle | Cleanly separates `request`, `parse`, `transform`, `validate`, `beforeHandle`, `handler`, `afterHandle`, `mapResponse`, `error`, `afterResponse`, `trace` |
| `local` / `scoped` / `global` plugin scopes | Prevents accidental hook leakage across modular boundaries |
| `(name, seed)` plugin deduplication | Guarantees idempotent singleton plugin registration |
| `decorate`, `state`, `derive`, `resolve` taxonomy | Clear distinction between startup singletons, shared state, pre-validation, and post-validation per-request data |
| `guard()` and `macro()` route composition | Reusable declarative route policies with full type inference |
| Standard Schema V1 + TypeBox support | Ecosystem freedom (Zod, Valibot, ArkType) + high-speed JSON Schema validation |
| Tiny runtime dependency graph | Fast installs, low attack surface, tree-shakeable bundles |

---

## 5. Concepts Adapted from Elysia

1. **`Sucrose` (`Function.toString()`) -> Lazy Context Getters + Explicit Capability Flags:**
   - *Adaptation:* Instead of regex-scraping `handler.toString()` to guess whether `query`, `headers`, or `cookie` are accessed, Zee defines lazy getter properties backed by per-request cache slots on `Context` (and skips unused lifecycle stages/validators using exact metadata known at route registration).
   - *Why:* 100% immune to minification, helper delegation, bound functions, and transpilers, while achieving the same "zero work if unread" optimization.
2. **`compose.ts` (`new Function` string codegen) -> Precompiled Closure Pipeline:**
   - *Adaptation:* Precompile a specialized closure per route at `compile()` time that invokes only the active stages for that route and omits unused async wrappers.
   - *Why:* Eliminates dual-engine maintenance (`compose.ts` vs `dynamic-handle.ts`), works under strict CSP / `--disallow-code-generation-from-strings`, and produces clean stack traces. (Optional opt-in JIT will only be considered in Phase 6 if benchmarks show a compelling gap.)
3. **7-Generic `Elysia` Type -> 5-Generic `Zee` Type:**
   - *Adaptation:* Consolidate `Singleton`, `Definitions`, `Metadata`, `Ephemeral`, `Volatile` into bounded `Store`, `Scoped`, `Local`, `Routes`, `Prefix` generics.
   - *Why:* Faster `tsc` checking (especially on TypeScript 7) and cleaner compiler diagnostics.
4. **`@elysiajs/node` (`srvx` external package) -> Built-in `@zee-js/zee/node` & `@zee-js/zee/bun` Subpath Adapters:**
   - *Adaptation:* First-party lightweight adapters using native `Bun.serve` and `node:http` / `node:http2`.

---

## 6. Concepts Intentionally Not Adopted

1. **`Function.prototype.toString()` Static Scraping (`sucrose.ts`):** Fragile under bundlers/helpers; unnecessary with lazy context getters and explicit schema metadata.
2. **String-Concatenated `new Function()` as the Default Execution Model:** High maintenance cost, opaque stack traces, CSP-incompatible, and forces maintaining a separate fallback engine.
3. **Monolithic 8,372-Line Core File (`src/index.ts`):** Replaced by cohesive, single-responsibility internal modules.
4. **Global Shared Mutable State Across Instances:** Each `Zee` root app maintains isolated registries and stores.

---

## 7. Proposed Improvements and Their Justification

1. **Plugin Resource Lifecycle (`onStart` / `onStop`) + Graceful Shutdown:**
   - *Justification:* Real production services (DB pools, Redis clients, queues) require deterministic startup verification and graceful drain on `SIGTERM`/`SIGINT`.
2. **Eager Route Conflict Detection:**
   - *Justification:* Detecting duplicate `METHOD + path` or ambiguous parameter names (`/users/:id` vs `/users/:slug`) at registration time prevents silent shadowing bugs.
3. **Direct Node.js `ServerResponse` Fast Path:**
   - *Justification:* For Node.js static/JSON routes that don't stream a Web `Response`, writing status/headers/body directly to `http.ServerResponse` avoids unnecessary Web `Response` + `Headers` allocations while keeping `app.fetch(Request)` identical semantically.
4. **Built-in Request Size Limits & Production Error Redaction:**
   - *Justification:* Secure-by-default posture out of the box without needing external middleware just to cap JSON body sizes.

---

## 8. Layered Modular Architecture

```
+-------------------------------------------------------------------+
|                     E. Developer Tooling                          |
|   CLI scaffolding, route inspector, testClient (zee/testing)      |
+-------------------------------------------------------------------+
|         C. Optional Feature Modules        |  D. External         |
|  @zee-js/cors, @zee-js/security, @zee-js/openapi,   |     Integrations     |
|  @zee-js/ws, @zee-js/auth, @zee-js/observability    |  DB / ORM / Cache    |
+-------------------------------------------------------------------+
|                    B. Runtime Adapters                            |
|   zee/bun (Bun.serve)  |  zee/node (node:http/2)  |  zee/web      |
+-------------------------------------------------------------------+
|                      A. Core Engine (`@zee-js/zee`)                       |
|  App Instance | Hybrid Router | Lifecycle Compiler | Context      |
|  Plugin Registry & Scope | Error Engine | Validator Bridge        |
+-------------------------------------------------------------------+
```

- **Architectural Rules:** Core (`A`) has zero imports from `C`, `D`, or `E`. No circular dependencies between internal core files. Runtime adapters (`B`) implement a strict `RuntimeAdapter` contract and live behind subpath exports.

---

## 9. Runtime Abstraction for Bun and Node.js

- **Decision:** Define a minimal `RuntimeAdapter` interface:
  - `name: 'bun' | 'node' | 'web'`
  - `serve(app, options): Promise<ZeeServer>` (returns `{ port, hostname, url, stop(force?), reload? }`)
  - `handleNodeRequest?(req, res, app)` (optional Node fast path bypassing full Web `Request` construction for bodyless/simple routes while populating lazy `request` on demand)
- **Auto-Detection:** `app.listen(portOrOptions)` detects `typeof Bun !== 'undefined'` -> loads `@zee-js/zee/bun`; otherwise loads `@zee-js/zee/node` (or uses explicitly passed `{ adapter }`).
- **Consistency Guarantee:** Both adapters execute the exact same route matching, lifecycle, validation, and error semantics; `app.fetch(request: Request): Promise<Response> | Response` is always exposed for WinterCG/serverless and unit testing.
- **Documented Runtime Differences:**
  - `server.requestIP`: native in Bun (`server.requestIP(req)`), uses `req.socket.remoteAddress` (with `trustProxy` support) in Node.
  - HTTP/2 & TLS: configured via `Bun.serve({ tls })` vs Node `https`/`http2` options.
  - WebSockets: `Bun.serve({ websocket })` vs Node `http.Server` `'upgrade'` handler (via `@zee-js/ws`).
- **Validation:** Identical HTTP integration test suite executed under both `bun test` / `bun run` and `node --test` / `tsx`.

---

## 10. Application Composition Model

- **Instance Model:** `new Zee(config?)` creates an immutable-config, fluent-chainable application instance.
- **Composition Primitives:**
  - `.use(plugin)` — merges routes, scoped/global hooks, validators, decorators, state, macros, and `onStart`/`onStop` hooks.
  - `.group(prefix, guardOrFn, fn?)` — mounts routes under a normalized prefix with an isolated child scope.
  - `.guard(hooksAndSchemas, fn)` — applies shared local hooks/schemas to all routes declared inside `fn`.
  - `.compile()` — freezes routes, finalizes router trees, and precompiles all route closure pipelines (invoked automatically by `.listen()` or lazily on first `.fetch()`).

---

## 11. Router Architecture

- **Selected Approach:** Original zero-dependency **Two-Tier Hybrid Router**:
  1. **Static Hash Table (`Map<Method, Map<Path, CompiledRoute>>` or `Map<Path, MethodSlots>`):** O(1) lookup for static paths (`/`, `/health`, `/api/v1/users`). Handles optional trailing-slash normalization (`strictPath: false` default) during lookup without duplicating user definitions.
  2. **Segment Radix Tree:** Handles parameterized (`:id`), optional parameterized (`:id?`), and wildcard (`*`, `*path`) segments.
     - Node priority order at each segment level: `Static Segment > Parameter Segment > Wildcard Segment`.
     - Zero `RegExp` execution in the routing hot path; parameter extraction writes directly into a small plain object `{ [key]: decodedValue }`.
     - Fast URI decoding only when `%` appears in the segment (`segment.includes('%')`).
  3. **Conflict Detection:** Rejects duplicate `(method, normalizedPath)` registrations and conflicting parameter names at the same tree node (unless explicitly configured with `onConflict: 'warn' | 'ignore'`, default `'error'`).
- **Validation:** Unit tests for precedence, trailing slashes, URL decoding, `HEAD` fallback to `GET`, `ALL` fallback, conflict errors, and Phase 6 benchmarks vs `Memoirist`.

---

## 12. Request Lifecycle Architecture

Execution flows strictly in order for matched routes:

1. **`request` (`onRequest`)** — Runs pre-routing; early return short-circuits routing and skips directly to `mapResponse` -> `afterResponse`.
2. **Route Match** — Resolves route or throws `NotFoundError` (404).
3. **`parse` (`onParse`)** — Runs custom parsers first; otherwise parses JSON / URL-encoded / text / multipart / ArrayBuffer **only if** a body schema exists or `ctx.body` is explicitly requested (or `parse` mode is configured). Enforces `maxBodySize` before buffering.
4. **`transform` (`onTransform` + `derive`)** — Mutates/normalizes context and runs `derive` factories prior to validation.
5. **Validation** — Validates `params`, `query`, `headers`, `cookie`, and `body` in deterministic order using precompiled validators. Throws `ValidationError` (422) on first failure (with detailed issue list).
6. **`beforeHandle` (`onBeforeHandle` + `resolve`)** — Guards, auth checks, and post-validation `resolve` enrichment. Any non-`undefined` return value short-circuits `handler` and proceeds directly to `afterHandle` -> `mapResponse`.
7. **`handler`** — Route handler function or static literal value.
8. **`afterHandle` (`onAfterHandle`)** — Transforms handler return value.
9. **Response Validation (Optional)** — If `response` schema is configured for the matched status code, validates/strips outgoing payload.
10. **`mapResponse` (`onMapResponse` + built-in mapper)** — Converts return value + `ctx.set` into a Web `Response` (or fast-path Node response).
11. **`error` (`onError`)** — Runs on any thrown error across stages 1–10; scoped `onError` handlers execute innermost-to-outermost until one returns a non-`undefined` value.
12. **`afterResponse` (`onAfterResponse`)** — Runs asynchronously via `queueMicrotask` / `setImmediate` after the response is handed to the server, never delaying response bytes.
13. **`trace` (`.trace()`)** — Opt-in stage timing hooks; zero overhead (`if (!hasTrace)`) when unregistered.

- **Precomputation:** At `compile()` time, each route generates a closure containing **only** the stages present in its merged (`global` + `scoped` + `local` + route) hook lists. If a route has zero hooks, no body, and a sync handler returning JSON/string, the compiled route executes `match -> handler -> serialize` with zero array iterations and zero extra closures.

---

## 13. Middleware and Context Strategy

- **Unified Middleware Model:** There is no separate Express-style `next()` chain. All middleware behavior is modeled cleanly through lifecycle hooks (`onRequest`, `onTransform`, `onBeforeHandle`, `onAfterHandle`, `onMapResponse`, `onError`, `onAfterResponse`), `derive`, `resolve`, and `guard`.
- **Context Allocation Strategy:**
  - **Per-App (Startup):** `decorators` (`decorate`), `store` (`state`), route metadata, compiled validators, default headers.
  - **Per-Request (Pooled/Minimal Plain Object):** `{ request, path, route, params, set, status, redirect, store }` + copied reference/prototype link to `decorators`.
  - **Lazy Properties on Context:** `query`, `headers`, `cookie`, and `url` search parsing are defined as prototype getters backed by private symbol/internal fields so unread properties allocate **nothing** (`0` `URLSearchParams`, `0` header maps, `0` cookie objects).
- **Name Collision Prevention:** Type-level `Reconcile` merges and runtime checks warn/error on duplicate `decorate`/`state` keys unless `{ override: true }` is explicitly passed.

---

## 14. Plugin Architecture

Two ergonomic ways to author plugins (fully interoperable):

1. **Instance Plugin:** `const usersPlugin = new Zee({ name: 'users', prefix: '/users' }).get('/', ...)`
2. **Structured Plugin Helper:**
   ```ts
   const dbPlugin = definePlugin({
     name: 'database',
     seed: config.url,
     setup(app) {
       return app
         .decorate('db', pool)
         .onStop(async () => { await pool.end(); });
     }
   });
   ```
- **Capabilities:** Register routes, lifecycle hooks, schemas/models, decorators, state, derived/resolved context, macros, and `onStart`/`onStop` hooks; compose nested plugins; support sync or async `setup`.
- **Lifecycle Hooks:** `onStart(fn)` executes during `app.listen()` / `app.start()` in registration order; `onStop(fn)` executes in reverse registration order during `app.stop()` or process shutdown signals.

---

## 15. Plugin Scope and Deduplication Strategy

- **Three Explicit Scopes (Matching Elysia):**
  - `'local'` (default): Applies only to routes defined directly on the current instance.
  - `'scoped'`: Applies to the current instance AND the immediate parent that `.use()`s it (does not cross into sibling or grandparent instances).
  - `'global'`: Applies to the current instance AND propagates to all ancestor/parent instances.
- **Deduplication:**
  - Plugins without `name` execute/merge every time `.use()` is called.
  - Plugins with `name` compute a deterministic FNV-1a/SHA checksum over `name + canonicalJson(seed)`. If the host app already registered `(name, checksum)`, hooks, macros, and validators are skipped while **type information** is preserved cleanly.
- **Ordering:** Deterministic FIFO registration order; `global` hooks precede `scoped` hooks, which precede `local` hooks, which precede route-level hooks.

---

## 16. TypeScript Inference Strategy

- **Instance Generics (5 Parameters):**
  `Zee<Prefix, Store, Scoped, Local, Routes>`
  where `Store` / `Scoped` / `Local` each hold `{ decorator, store, derive, resolve, schema, response }` cleanly.
- **Capabilities Inferred Automatically:**
  - Path params via `ExtractParams<Prefix & Path>` (`"/users/:id/posts/:postId?"` -> `{ id: string; postId?: string }`).
  - `body`, `query`, `headers`, `cookie`, `response` from TypeBox (`Static<T>`) or Standard Schema V1 (`StandardSchemaV1.InferOutput<T>`).
  - `store`, `decorators`, `derive`, `resolve` across `.use()`, `.group()`, `.guard()`, and `.macro()`.
  - Route return type checking against `response` schema map (`{ 200: ..., 404: ... }`) and typed `status(code, payload)` helper.
- **Compiler Performance Discipline:**
  - Avoid deep recursive intersections when `Scoped`/`Local` are empty (`{}`).
  - Flatten merged types with `Prettify<T>` only at context boundaries.
  - Maintain dedicated compile-time regression tests verified with `tsc --noEmit` on TypeScript `7.0.2` (and `5.x`).

---

## 17. Validation and Schema Architecture

- **Universal Validator Interface (`ZeeValidator<T>`):**
  - **Path A — Standard Schema V1 (`'~standard' in schema`):** Zero-dependency runtime interoperability with **Zod, Valibot, ArkType, Effect Schema**. Supports both sync and async `.validate()` methods.
  - **Path B — TypeBox (`@sinclair/typebox`, optional peer / `@zee-js/schema`):** Uses `TypeCompiler.Compile(schema)` for maximum validation throughput, supports `Query`/`Params`/`Headers` coercion (`t.Numeric`, `t.BooleanString`, or built-in safe primitive coercion for `query`/`params`/`headers`), and provides JSON Schema definitions directly for OpenAPI.
- **Built-in Safe Coercion:** For `query`, `params`, and `headers` (which arrive as HTTP strings), Zee provides predictable opt-in/schema-driven numeric & boolean coercion before validation without mutating raw `request` headers/URL.
- **Validation Error Format:** Standardized `ValidationError` (`422 Unprocessable Entity`) containing `{ code: 'VALIDATION_ERROR', target: 'body' | 'query' | 'params' | 'headers' | 'cookie' | 'response', message, issues: [{ path, message }] }`, safely redactable in production.
- **Response Validation:** Optional per-route or per-app (`response` schema map) to catch contract violations and strip sensitive fields when enabled.

---

## 18. JIT / AOT Strategy

- **Phase 1–5 Baseline:** Precompiled route closure pipelines + O(1) static map + lazy context getters + compiled TypeBox validators.
- **Why No Default `new Function()` or `Function.toString()`:**
  - As documented in ADR-003, `Function.toString()` is brittle and `new Function()` violates CSP and doubles engine maintenance.
- **Phase 6 Benchmark Gate for Optional JIT:**
  - Once Phase 6 benchmarks compare Zee's closure compiler directly against Elysia `1.4.32` on Bun `1.4.4` and Node.js `v22.23.5`, if static-route or multi-hook dispatch shows >10% overhead attributable to closure indirection, we will evaluate an **opt-in, strictly bounded** `compile: 'jit'` mode that compiles *only* the static switch router and hook call sequence (never scraping user handler bodies with `Function.toString()`).

---

## 19. Error Handling

- **Built-in Error Hierarchy:**
  - `ZeeError` (base class with `status`, `code`, `expose`)
  - `NotFoundError` (404, `NOT_FOUND`)
  - `ValidationError` (422, `VALIDATION_ERROR`, `issues`)
  - `ParseError` (400, `PARSE_ERROR`)
  - `PayloadTooLargeError` (413, `PAYLOAD_TOO_LARGE`)
  - `InternalServerError` (500, `INTERNAL_SERVER_ERROR`)
- **Custom Errors:** `app.error({ DOMAIN_ERROR: CustomErrorClass })` registers typed error codes into `onError(({ code, error, set }) => ...)`.
- **Execution Order:** Route-local `error` hook -> scoped `onError` -> global `onError` -> Zee's safe default formatter. If an `onError` handler returns a value, it is routed through `mapResponse` and `afterResponse` (avoiding infinite loops if `onError` itself throws).
- **Safe Production Defaults:** Unknown errors return `{ error: 'Internal Server Error', code: 'INTERNAL_SERVER_ERROR' }` with status `500` in production (stack traces never leaked to clients).

---

## 20. Response Handling and Serialization

Supported return values from handlers (mapped cleanly with minimal allocations):
1. **`Response` instance:** Returned directly (merging any `ctx.set.headers` / `ctx.set.cookie` if set).
2. **`ZeeStatusResponse` (`status(code, data)`):** Sets status and serializes `data`.
3. **`string`:** `text/plain; charset=utf-8` (unless `Content-Type` already set, e.g., `text/html`).
4. **Plain `object` / `array` / `number` / `boolean`:** `application/json; charset=utf-8` via `JSON.stringify` (with optional fast-json-stringify schema serializer in Phase 6).
5. **`null` / `undefined`:** `204 No Content` (or `200` empty if status explicitly set).
6. **`Uint8Array` / `ArrayBuffer` / `Blob` / `File`:** Binary response with inferred `Content-Type` and `Content-Length`.
7. **`ReadableStream` / `AsyncGenerator`:** Streaming response & Server-Sent Events (`sse()` helper formatting `data: ...\n\n`).
8. **`redirect(url, status = 302)`:** Clean redirect response.
9. **WebSocket:** Handled cleanly via `@zee-js/ws` (`app.ws(path, hooks)`).

---

## 21. Database and ORM Integration Strategy

- **Zero Core Coupling:** Zee core has zero database/ORM code.
- **Integration Pattern:** Provide thin, typed `definePlugin()` recipes and optional `@zee-js/db` adapters for Drizzle ORM, Prisma, Kysely, `pg`, `mysql2`, `bun:sqlite` / `better-sqlite3`, and Redis:
  - Startup connection check in `onStart`.
  - Typed singleton injection via `decorate('db', client)`.
  - Optional request-scoped transaction/session wrapper via `resolve` + `onAfterResponse` cleanup.
  - Graceful pool drain in `onStop`.

---

## 22. Dependency Management Strategy

- **No IoC Container:** Services are plain TypeScript objects/factories registered via `decorate()`, `state()`, `resolve()`, and `definePlugin()`.
- **Why Preferable:** Zero reflection overhead, zero runtime token lookup tables, 100% static TypeScript verification at every `.use()` boundary, and instant startup.
- **Circular Dependency Prevention:** Explicit plugin DAG via `.use()` naturally prevents cyclic injection; plugin `name` deduplication prevents diamond-dependency double initialization.

---

## 23. Security Architecture

Built-in core protections (clearly documented as baseline hygiene, not silver bullets):
1. **Request Body Size Limits:** Default `1 MiB` limit (`maxBodySize`) enforced incrementally while reading stream chunks—prevents memory exhaustion DoS.
2. **Safe Path & File Handling:** Canonical path resolution rejecting `..` traversal and null-byte injection in file/static helpers.
3. **Header & Content-Type Hygiene:** Strict `Content-Type` matching before attempting JSON/form parsing; CRLF header injection guards on `set.headers` and `redirect`.
4. **Secure Cookie Defaults:** `httpOnly: true`, `sameSite: 'lax'`, `path: '/'`, and `secure: true` when serving over HTTPS or `NODE_ENV === 'production'` (configurable). Optional HMAC cookie signing (`secrets`).
5. **Safe Error Responses:** Redacts stack traces and internal error details in production by default.
6. **Trusted Proxy Support:** Opt-in `trustProxy` list/boolean so `X-Forwarded-*` headers are never blindly trusted for IP or protocol detection.
7. **Optional Security Modules:** `@zee-js/cors`, `@zee-js/security` (CSP, HSTS, X-Content-Type-Options, rate limiting, CSRF tokens), and `@zee-js/auth` (using `jose` / Web Crypto—never rolling custom crypto).

---

## 24. Package Structure

Monorepo workspace layout supporting clean npm publishing & tree-shaking:

```
packages/
  zee/                    # Core framework + runtime subpath exports
    src/
      core/               # app.ts, router.ts, lifecycle.ts, context.ts, error.ts, plugin.ts, types.ts
      validation/         # standard-schema.ts, typebox.ts, coerce.ts
      adapters/           # bun.ts, node.ts, web.ts, types.ts
      testing/            # test-client.ts
      index.ts            # Main ESM entry
  openapi/                # @zee-js/openapi (OpenAPI 3.1 spec + UI)
  ws/                     # @zee-js/ws (Bun + Node WebSocket adapter)
  cors/                   # @zee-js/cors
  security/               # @zee-js/security (headers, rate-limit, csrf)
  auth/                   # @zee-js/auth (JWT, sessions, RBAC)
  observability/          # @zee-js/observability (logger, request-id, otel)
  cli/                    # create-zee / zee CLI
examples/
  basic-api/
  modular-api/
  validation/
  plugins/
  database/
  authentication/
benchmarks/               # Zee vs Elysia reproducible suite (Bun & Node)
docs/                     # Study report, ADD, ADRs, roadmap, user guides
```

- **Why Subpath Exports in `@zee-js/zee` for `bun`, `node`, `web`, `testing`:** Installing a single `@zee-js/zee` package works immediately on both Bun and Node.js without forcing users to wire `@zee-js/node` separately, while keeping optional features (`@zee-js/openapi`, `@zee-js/ws`, `@zee-js/auth`) cleanly decoupled.

---

## 25. Public API Proposal

```typescript
import { Zee, definePlugin, t, status } from '@zee-js/zee';
import { z } from 'zod';

// 1. Modular encapsulated plugin with lifecycle cleanup
const dbPlugin = definePlugin({
  name: 'db',
  setup(app) {
    return app
      .decorate('db', createPool())
      .onStop(async ({ db }) => {
        await db.close();
      });
  }
});

// 2. Scoped auth plugin using resolve + macro
const authPlugin = new Zee({ name: 'auth' })
  .macro({
    requireAuth: {
      resolve({ headers }) {
        const token = headers.authorization?.replace('Bearer ', '');
        if (!token) return status(401, { error: 'Unauthorized' });
        return { user: verifyToken(token) };
      }
    }
  });

// 3. Main application
const app = new Zee({ prefix: '/api', maxBodySize: 1024 * 1024 })
  .use(dbPlugin)
  .use(authPlugin)
  .get('/health', () => ({ ok: true }))
  .get(
    '/users/:id',
    ({ params, query, db, user }) => ({
      id: params.id,
      verbose: query.verbose,
      viewer: user.id
    }),
    {
      requireAuth: true,
      params: z.object({ id: z.string().uuid() }),
      query: t.Object({ verbose: t.Optional(t.Boolean()) }),
      response: {
        200: t.Object({ id: t.String(), verbose: t.Optional(t.Boolean()), viewer: t.String() }),
        401: t.Object({ error: t.String() })
      }
    }
  )
  .onError(({ code, error, set }) => {
    if (code === 'NOT_FOUND') {
      set.status = 404;
      return { error: 'Route not found' };
    }
  });

// Runs seamlessly on Bun or Node.js
await app.listen(3000);
```

---

## 26. Testing Strategy

1. **Core Unit & Fetch Tests:** Run directly via `app.fetch(new Request(...))` (zero port binding, deterministic, fast).
2. **Lifecycle & Plugin Tests:** Hook execution order, short-circuiting, error propagation, `local`/`scoped`/`global` isolation, `(name, seed)` deduplication, async plugin loading, `onStart`/`onStop`.
3. **TypeScript Compile-Time Tests:** Dedicated `.test-d.ts` suite using `expectTypeOf` / strict `tsc --noEmit` assertions verifying params, query, body, headers, cookie, response, plugins, guards, and macros.
4. **Dual-Runtime HTTP Integration Tests:** Real HTTP server tests executed on **both Bun (`1.4.4`) and Node.js (`v22.23.5`)** covering streaming, cookies, body size limits, malformed HTTP payloads, and graceful shutdown.
5. **Security & Performance Regression Tests:** Path traversal rejection, oversized body rejection (413), production error redaction, and routing/allocation micro-regressions.

---

## 27. Benchmarking Strategy

- **Sole Reference:** ElysiaJS (`elysia@1.4.32` + `@elysiajs/node@1.4.6`). No other framework will be benchmarked or referenced.
- **12 Scenarios:** (1) Static route, (2) Parameterized route, (3) Wildcard route, (4) JSON response, (5) JSON request body, (6) Multiple lifecycle hooks, (7) Validation enabled (TypeBox & Zod), (8) Plugin-enabled app, (9) Large JSON response, (10) Concurrent requests, (11) Startup time, (12) Memory RSS/heap consumption.
- **Methodology:** Identical payloads and semantics, dedicated warm-up phase before measurement, multiple iterations reporting median, mean, p50/p95/p99, RPS, variance, and RSS/heap delta, run on both Bun `1.4.4` and Node.js `v22.23.5` with exact hardware/OS/runtime metadata recorded.

---

## 28. Performance Optimization Roadmap

1. **Phase 2:** O(1) static route map + zero-regex segment radix tree + lazy context getters + sync-path avoidance of Promises.
2. **Phase 4:** Precompiled TypeBox validators & preallocated validation error builders.
3. **Phase 6:** Benchmark-driven optimization: string/ASCII fast-path query parser (`fast-decode-uri-component`-style check avoiding `decodeURIComponent` when no `%` exists), Node `ServerResponse` direct write fast path, optional compiled JSON serializer for typed responses, and empirical evaluation of optional opt-in JIT vs closure pipeline.

---

## 29. Development Roadmap

9-phase incremental roadmap documented in `/docs/roadmap.md`:
1. Elysia Research & Architecture (Phase 1 — current)
2. Core Engine
3. Runtime Compatibility (Bun & Node.js)
4. Type System & Validation
5. Plugin Architecture
6. Performance Optimization & Elysia Benchmarks
7. Essential Optional Modules (`cors`, `security`, `auth`, `openapi`, `ws`, `observability`)
8. External Integrations & Developer Tooling (DB/ORM recipes, CLI, examples)
9. Production Readiness & npm Release

---

## 30. Technical Risks and Mitigation

| Risk | Severity | Mitigation |
|---|---|---|
| TypeScript inference slowness or breakage under TypeScript 7.0.2 / 5.x | High | Limit instance generics to 5 bounded params; run `tsc --noEmit` compile-time type tests on every phase |
| Bun vs Node.js subtle behavior drift (headers casing, `Set-Cookie` arrays, `HEAD` requests, stream backpressure) | High | Run identical HTTP integration suite on both Bun `1.4.4` and Node `v22.23.5` at every phase |
| Closure pipeline overhead vs Elysia's `new Function` JIT | Medium | Benchmark early in Phase 6 against Elysia; retain option for strictly scoped, CSP-safe optional JIT if justified by data |
| Plugin scope / deduplication edge cases with async plugins | Medium | Define strict deterministic ordering & checksum rules; test diamond dependencies and async `.use()` extensively in Phase 5 |
| Body parsing memory exhaustion / slowloris | High | Enforce streaming byte counter (`maxBodySize`) before buffering full request body |

---

## Architecture Validation Gate (Pre-Phase 2 Checklist)

- [x] **Consistency:** Core, adapters, router, lifecycle, plugins, and validation form a single coherent Elysia-derived compositional model with zero conflicting framework philosophies.
- [x] **Runtime Strategy:** Built-in `@zee-js/zee/bun` (`Bun.serve`) and `@zee-js/zee/node` (`node:http`) adapters plus `@zee-js/zee/web` (`fetch`) share identical lifecycle and routing semantics; both Bun `1.4.4` and Node `v22.23.5` are verified available locally.
- [x] **Plugin Type Preservation:** 5-generic `Zee` type model (`Prefix, Store, Scoped, Local, Routes`) preserves `decorate`, `state`, `derive`, `resolve`, `schema`, and `response` across `local`/`scoped`/`global` plugin boundaries.
- [x] **Zero Unnecessary Lifecycle Overhead:** Precompiled per-route closure pipelines omit unused stages and sync routes avoid Promise wrapping; lazy context getters prevent unused `query`/`headers`/`cookie` parsing.
- [x] **Practical Public API:** Clean, idiomatic TypeScript fluent API (`new Zee()`, `.get()`, `.post()`, `.use()`, `.guard()`, `.group()`, `.macro()`, `.listen()`).
- [x] **Open Technical Questions Identified:**
  1. Exact closure-pipeline vs Elysia `new Function` RPS delta on Bun `1.4.4` and Node `v22.23.5` (to be measured empirically in Phase 6).
  2. TypeScript `7.0.2` compatibility with `@sinclair/typebox` and Standard Schema V1 inference depth (to be verified in Phase 4).
- [x] **Measurable Phase 2 Acceptance Criteria Defined:** See `/docs/roadmap.md`.
