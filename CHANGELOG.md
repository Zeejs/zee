# Changelog

Notable changes to **Zee** are recorded in this file following [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Production Database & Edge/ORM Layer (`@zee-js/db`)**:
  - Added `postgresPlugin`, `createPostgresClient`, `createReadReplicaClient` (round-robin read routing with automatic primary fallback), and `createPostgresMigrationRunner` (`pg_advisory_xact_lock`) supporting `pg.Pool`, `postgres.js`, and `Bun.sql` with transient-error retries and nested `SAVEPOINT` transactions.
  - Added Cloudflare `d1Plugin` / `createD1Client`, `drizzlePlugin`, and `kyselyPlugin` lifecycle integrations.
- **Production Multi-Tier Cache (`@zee-js/db`)**:
  - Upgraded `MemoryCacheStore` with true LRU eviction, hit/miss/eviction metrics, tag indexing, and glob deletion.
  - Added single-flight stampede protection, Stale-While-Revalidate (`staleTtlMs`), Redis circuit breaker/fail-open adapter (`createRedisCacheAdapter`), Cloudflare `createKvCacheAdapter`, L1+L2 `createTieredCacheStore`, and HTTP `cacheResponsePlugin` (`ETag` `304`, `X-Cache`, `Cache-Control`).
- **Open-Source Governance & Automated PR Quality/Security Review**:
  - Added `CODE_OF_CONDUCT.md`, `SUPPORT.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `.github/ISSUE_TEMPLATE/*`, and `.github/dependabot.yml`.
  - Added `scripts/pr-review.mjs` (`npm run review:pr`) and `.github/workflows/pr-review.yml` for automated PR code quality, security, and Zee invariant checks.
- **Changesets Release Management & Bidirectional 2-Way Sync**:
  - Configured `@changesets/cli` (`.changeset/config.json`) in fixed lockstep mode across all 14 `@zee-js/*` packages, integrated with `scripts/release.mjs --sync-peers` and `.github/workflows/release-changeset.yml`.
  - Added `scripts/sync-repos.mjs` (`to-public` / `to-private`), `.github/workflows/sync-to-private.yml`, and updated `.github/workflows/sync-public.yml` so approved/merged public PRs create protected Sync PRs in the private repository without overwriting private website files.
  - Added AI-agent native static Markdown endpoints (`/docs/*.md`, `/agent-rules.md`, `/api-manifest.json`, `/llms.txt`) verified against TypeScript AST exports (`npm run docs:check`).

## [0.2.0] - 2026-12-01

### Added

- **Edge Runtime Presets (`@zee-js/zee/edge`, `@zee-js/zee/web`)**:
  - Added `cloudflareWorkers`, `cloudflarePages`, `createCloudflareDurableObject`, and `createCloudflareHibernationHandler` for `fetch(request, env, ctx)` plus Cloudflare Durable Objects WebSocket Hibernation (`acceptWebSocket`, attachment serialization, tag broadcasting, and `HybridRouter` matching).
  - Added `denoHandler` / `serveDeno` bound to `onStart`/`onStop`, `lambdaHandler` / `awsLambda` (supporting API Gateway v1/v2, ALB, Function URLs, base64 binary payloads, and multi-value `Set-Cookie`), and `vercelEdge` (exposing geo, IP, and `waitUntil`).
- **SQLite Migrations & Seeds (`@zee-js/db`)**:
  - Added `createMigrationRunner`, `loadMigrationsFromDir`, `loadSeedsFromDir`, `runSeeds`, `generateMigrationFile`, and `generateSeedFile` with checksum-verified `_zee_migrations` tracking, atomic `up`/`down`/`status` execution, `.ts` & `.sql` loaders, idempotent seeding, and optional `sqlitePlugin` startup hooks.
- **Developer Experience CLI (`@zee-js/cli`)**:
  - Added `zee dev <entry>` (`startDevServer`, `diffRoutes`, `formatRouteDiff`) for file-watching auto-reload with visual `+`/`-`/`~` route diff summaries.
  - Added `zee db <action>` (`migrate:create`, `migrate:up`, `migrate:down`, `migrate:status`, `seed:create`, `seed:run`) and `zee check-compile <entry>` (`checkBunCompileCompatibility`) to verify `bun build --compile` compatibility.
- **Cron & Background Jobs (`@zee-js/cron`)**:
  - Added `@zee-js/cron` (`cron`, `createCronJob`, `backgroundJobs`, `jobs`) with a zero-dependency 5/6-field cron parser, `@hourly`/`@daily`/`@weekly`/`@monthly`/`@yearly` aliases, named months/weekdays, and `Intl.DateTimeFormat` timezone support.
  - Bound schedules and worker queues to `onStart`/`onStop` with overlap prevention (`preventOverlap`), exponential retries, `AbortSignal` timeouts (`timeoutMs`), bounded `maxQueueSize`, delayed jobs, `onDeadLetter` hooks, and graceful drain on `app.stop()`.
- **OpenTelemetry, Prometheus & Health Probes (`@zee-js/observability`, `lifecyclePhase`)**:
  - Added `Zee.lifecyclePhase` tracking (`'created' | 'starting' | 'running' | 'stopping' | 'stopped'`) across `listen()`, `runStartHooks()`, `runStopHooks()`, and `stop()`.
  - Added `otel` / `opentelemetry` (`createOtlpExporter`) for OTLP/HTTP JSON traces and metrics with W3C `traceparent` propagation, `app.trace()` child `zee.<stage>` spans, `zee.lifecycle.stage.duration` histograms, bounded queueing (`maxQueueSize`), and automatic flush on `app.stop()`.
  - Added `prometheusMetrics` (`/metrics` in Prometheus `0.0.4` text format) and `healthChecks` (`/healthz` and `/readyz` with `@zee-js/db` pings, custom async check timeouts, `drainDelayMs`, and `503` `shutting_down` status during `app.stop()`).
- **Streaming Multipart Uploads (`@zee-js/upload`)**:
  - Added `@zee-js/upload` (`multipartUpload`, `upload`, `parseMultipartStream`, `parseMultipartRequest`) with an incremental `onParse` parser that scans `ReadableStream<Uint8Array>` across chunk boundary splits without buffering full files.
  - Added bounded `'memory'` mode, confined `'disk'` streaming (`realpath` checks, `O_EXCL` `0o600` creation, and `autoCleanup`), custom `onFile(part)` backpressure streaming, `maxFileSize`/`maxTotalSize`/`maxFiles`/`maxFields`/`maxFieldSize`/`maxHeaderSize` limits, MIME/extension allowlists, RFC 5987 `filename*` sanitization, and prototype pollution guards.
- **HTTP Compression (`@zee-js/compression`)**:
  - Added `@zee-js/compression` (`compression`, `compress`, `negotiateEncoding`, `isCompressibleContentType`) supporting Brotli (`br`), `gzip`, and `deflate` via `node:zlib` and `CompressionStream`, with RFC 9110 `Accept-Encoding` negotiation, streaming compression, `Vary: Accept-Encoding` merging, weak `ETag` conversion, `Cache-Control: no-transform` handling, and automatic skips for `HEAD`, `204`, `304`, `206`, and SSE responses.
  - Updated `finalizeResponse` and `finalizeNodeResponse` in `@zee-js/zee` so multiple `onMapResponse` hooks chain cleanly and merge late `ctx.set.headers`.
- **Type-Safe RPC Client (`@zee-js/client` & `RouteContracts`)**:
  - Added `@zee-js/client` (`createClient`, `treaty`, `zeeClient`) as a zero-dependency Proxy RPC client supporting both HTTP URLs (`createClient<typeof app>('http://localhost:3000')`) and in-process `Zee` apps (`createClient(app)`).
  - Extended `@zee-js/zee` with a 6th `RouteContracts` generic (`InferZeeRouteContracts<App>`, `RouteContractEntry`) tracking `body`, `query`, `params`, `headers`, `cookie`, and status-keyed `response` maps across `.group()`, `.guard()`, `.use()`, and `definePlugin`.
  - Added discriminated `{ data, error }` status narrowing, `$fetch`/`$url()`, an in-memory `cookieJar`, `FormData`/binary payloads, SSE `AsyncGenerator` parsing, request/response hooks, and `throwHttpError` (`ClientHttpError`, `ZeeClientError`).
- **Bun Native Routes & `RouteBunContext` (`BunAdapter`)**:
  - Expanded `getBunServeRoutes()` and `collectBunServeRoutes()` to offload static, dynamic parameter (`/users/:id`), and mutation routes directly to Bun's native C++ `Bun.serve({ routes })` table.
  - Split `BunZeeContextBase` for ES6 inheritance and introduced per-route `RouteBunContext` constructors (`createBunRouteContextCtor`) keeping only 5 per-request fields (`request`, `params`, `body`, `_arg0`, `_set`).
  - Streamlined the Bun `POST JSON` path in `bunDirectRouteHandler` to skip redundant header lookups when `Bun.serve` enforces `maxRequestBodySize`, defer `RouteBunContext` allocation until `request.json().then()` resolves, and return `Response.json(r)` directly (`206,500 rps` in Web Fetch and up to `27,600 rps` under TCP keep-alive load).
  - Added `mapBunCleanResponse` for direct `Response.json()` emission when `[Symbol.asyncIterator] === undefined`.
- **Hot-Path Optimizations & Ergonomic Helpers**:
  - Replaced eager `ctx.set` allocation with lazy `_set` getters backed by frozen `CLEAN_SET`, and bypassed context allocation on 0-argument hook-free routes (`directNoCtx`, `directNodeNoCtx`).
  - Replaced `new URL()` on hot Web Fetch paths with `extractUrlParts` slicing, added `createResponse(contentType, formatter?)`, and forwarded extra `.fetch(request, ...args)` parameters to `ctx.args`, `ctx.env`, and `ctx.executionCtx`.
  - Expanded `tryHandleNodeDirect` and `NodeZeeContext` to execute static, dynamic, wildcard, hook, validation, and body-parsing routes directly on `IncomingMessage`/`ServerResponse` with lazy `ctx.request` materialization, `socket.setNoDelay(true)`, single-chunk body reads, prebuilt static headers, and `writeNodeCleanText`/`writeNodeCleanJson`/`writeNodePreSerializedJson` helpers.
- **CSP-Safe Schema JSON Serializer (`@zee-js/zee`)**:
  - Added `compileJsonSerializer` and `compileResponseValidateSerializer` to validate, strip extra fields, and serialize `t` response schemas in one pass without `eval` or `new Function()`.
- **Verification**:
  - Expanded the dual-runtime suite to **`117/117` tests passing across `25` files** on both Node.js `v22.23.5` and Bun `1.4.4`, with benchmarks verified against `elysia@1.4.32` (detailed in `/docs/benchmark-results.md`).

### Changed

- **Iterative Radix Tree (`HybridRouter`)**: Replaced recursive `matchNodeFromPath` with iterative `matchNodeIterative` using a lazy backtracking stack and undo log, removing recursion limits while allocating nothing on linear paths.
- **Release & CI Workflows**: Added retry/backoff pacing and tag-version checks for npmjs.org publishing (`@zee-js/*`), `--ignore-scripts` smoke-tested staging for GitHub Packages (`@zeejs/*`), and multi-package `sync-public.yml` updates covering all 14 packages.

## [0.1.0] - 2026-11-26

### Added

- **Core Engine (`zee`)**:
  - Fluent `Zee` application instance with type inference across `Prefix`, `Singleton`, `Scopes`, `Routes`, and `GuardSchema`.
  - `HybridRouter` pairing an O(1) static route map with a radix tree, optional parameters (`:id?`), wildcards (`*name`), and eager conflict detection.
  - Monomorphic `ZeeRequestContext` with lazy `query`, `headers`, and `cookie` getters (`createContextFast()`).
  - 9-stage sync-first request lifecycle (`request`, `parse`, `transform`, `derive`, `validate`, `beforeHandle`, `resolve`, `handle`, `afterHandle`, `mapResponse`, `error`, `afterResponse`, `trace`).
  - Dual-runtime adapters (`zee/bun`, `zee/node`, `zee/web`) with graceful shutdown, `onStart`/`onStop`, TLS, optional HTTP/2, `nodeDirect` fast path, and `requestIP()`.
  - Built-in `t` JSON Schema builder and validator alongside `@sinclair/typebox` and Standard Schema V1 (`zod`, etc.) with parameter coercion, response validation, and prototype pollution guards.
  - Plugin system (`Zee`, `definePlugin`) with `local`/`scoped`/`global` scopes, `(name, seed)` deduplication, `.group()`, `.guard()`, `.macro()`, and async `.ready()`.
  - Built-in testing helpers (`zee/testing`: `testClient`, `testServer` with cookie jar and `Symbol.asyncDispose`).
- **Ecosystem Packages**:
  - `@zee/cors`, `@zee/security`, `@zee/auth`, `@zee/openapi`, `@zee/ws`, `@zee/observability`, `@zee/static`, `@zee/db`, `@zee/cli` (later published under `@zee-js/*`).
- **Examples, Benchmarks & Build Pipeline**:
  - Six runnable examples (`/examples/*`), Bun & Node.js benchmarks vs `elysia@1.4.32`, ESM + `.d.ts` builds (`tsc -b`), and GitHub Actions CI workflows.
