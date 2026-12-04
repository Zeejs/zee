---
name: zee
description: >-
  Build, test, debug, and deploy TypeScript backends, REST APIs, RPC clients,
  databases, caches, auth, WebSockets, cron jobs, and Edge workers using the Zee
  framework (@zee-js/*). Use whenever working in a project using @zee-js/* or
  implementing Zee routes, t/Standard Schema validation, plugins, macros, hooks,
  PostgreSQL/D1/SQLite/Redis/KV cache, JWT/RBAC, OpenAPI, uploads, observability,
  or Cloudflare/Deno/AWS Lambda/Vercel handlers.
---

# Zee Framework Implementation Skill

Author accurate, type-safe, dual-runtime (Bun + Node.js + Edge) TypeScript applications using `@zee-js/*`. All symbols and import paths below are verified against Zee `v0.2.0` sources.

---

## 1. Anti-Hallucination & Grounding Rules (Read First)

1. **Exact Package Identity**: Import core APIs from `@zee-js/zee` — **NEVER** from `elysia`, `@elysiajs/*`, `hono`, `express`, or bare `zee`.
2. **Strict Subpath Allowlist** (do **not** invent undocumented subpaths like `@zee-js/zee/postgres`, `@zee-js/zee/db`, or `@zee-js/auth/jwt`):
   - `@zee-js/zee`: `Zee`, `t`, `status`, `redirect`, `definePlugin`, `createResponse`, `mapResponseValue`, `sse`, `compileJsonSerializer`, `compileResponseValidateSerializer`, `ZeeError`, `NotFoundError`, `ValidationError`, `ParseError`, `PayloadTooLargeError`
   - `@zee-js/zee/bun`: `bunAdapter`, `BunAdapter`
   - `@zee-js/zee/node`: `nodeAdapter`, `NodeAdapter`
   - `@zee-js/zee/web` & `@zee-js/zee/edge`: `cloudflareWorkers`, `cloudflarePages`, `createCloudflareDurableObject`, `createCloudflareHibernationHandler`, `denoHandler`, `serveDeno`, `lambdaHandler`, `awsLambda`, `vercelEdge`, `webStandardAdapter`
   - `@zee-js/zee/schema`: `t`, `compileJsonSchema`
   - `@zee-js/zee/testing`: `testClient`, `createTestClient`, `testServer`
   - `@zee-js/client`: `createClient`, `treaty`, `zeeClient`, `ClientHttpError`
   - `@zee-js/db`: `sqlitePlugin`, `openSqliteClient`, `databasePlugin` (also re-exports `./postgres`, `./cache`, `./edge-orm`, `./migrations`)
   - `@zee-js/db/postgres`: `postgresPlugin`, `createPostgresClient`, `createReadReplicaClient`, `createPostgresMigrationRunner`, `loadPostgresMigrationsFromDir`, `isTransientPostgresError`
   - `@zee-js/db/cache`: `MemoryCacheStore`, `createRedisCacheAdapter`, `createKvCacheAdapter`, `createTieredCacheStore`, `createCacheService`, `cachePlugin`, `cacheResponsePlugin`
   - `@zee-js/db/edge-orm`: `createD1Client`, `d1Plugin`, `drizzlePlugin`, `kyselyPlugin`
   - `@zee-js/db/migrations`: `createMigrationRunner`, `loadMigrationsFromDir`, `loadSeedsFromDir`, `runSeeds`, `generateMigrationFile`, `generateSeedFile`
   - `@zee-js/auth`: `jwt`, `createJwtService`, `extractBearerToken`, `session`, `MemorySessionStore`, `apiKey`, `rbac`, `requireRoles`, `requirePermissions`, `UnauthorizedError`, `ForbiddenError`
   - `@zee-js/cors`: `cors`
   - `@zee-js/security`: `securityHeaders`, `rateLimit`, `MemoryRateLimitStore`, `RateLimitError`, `csrf`, `CsrfError`
   - `@zee-js/ws`: `ws`, `publishToTopic`
   - `@zee-js/openapi`: `openapi`, `generateOpenAPISpec`
   - `@zee-js/static`: `staticPlugin`, `serveFile`, `getMimeType`
   - `@zee-js/upload`: `multipartUpload`, `upload`, `createMultipartParser`, `parseMultipartStream`, `parseMultipartRequest`, `sanitizeFilename`, `UploadError`
   - `@zee-js/compression`: `compression`, `compress`, `negotiateEncoding`, `isCompressibleContentType`
   - `@zee-js/observability`: `requestId`, `logger`, `redactHeaders`, `serverTiming`, `otel`, `opentelemetry`, `createOtlpExporter`, `prometheusMetrics`, `metrics`, `createMetricsRegistry`, `healthChecks`, `health`
   - `@zee-js/cron`: `cron`, `createCronJob`, `backgroundJobs`, `jobs`, `parseCronExpression`, `matchesCronDate`, `getNextCronDate`
   - `@zee-js/cli`: `runCli`, `scaffoldProject`, `startDevServer`, `inspectRoutes`, `diffRoutes`, `checkBunCompileCompatibility`
3. **Trap Corrections**:
   - **Response Hook**: In `.onMapResponse(...)`, read `ctx.responseValue` (NOT `ctx.response`) and wrap via `mapResponseValue(ctx.responseValue, ctx.set)` or return a `Response`.
   - **URL Coercion**: Route `:params` and `?query` arrive as strings — use `t.Numeric()` and `t.BooleanString()` (not bare `t.Number()` / `t.Boolean()`).
   - **Middleware**: Never write Express `(req, res, next)` middleware — use Zee lifecycle hooks or `definePlugin()`.
   - **Auth & CSRF Names**: `@zee-js/auth` exports `jwt`, `session`, `apiKey`, `rbac` (NO `authPlugin`); `@zee-js/security` exports `csrf` (NO `csrfProtection`).
   - **CSP & SQL Safety**: Never use `eval()`, `new Function()`, or template-literal SQL interpolation; use `$1/$2` (Postgres) or `?` (SQLite/D1).

---

## 2. Core App, Validation, Lifecycle & Plugins

### Canonical App Pattern

```ts
import { Zee, t, status, redirect, sse, createResponse } from '@zee-js/zee';

const app = new Zee({
  prefix: '/api/v1',
  production: process.env.NODE_ENV === 'production',
  maxBodySize: 1024 * 1024, // 1 MiB
})
  .get('/health', () => ({ ok: true }))
  .get(
    '/users/:id',
    ({ params, query }) => ({
      id: params.id,
      verbose: query.verbose ?? false,
    }),
    {
      params: t.Object({ id: t.Numeric() }),
      query: t.Object({ verbose: t.Optional(t.BooleanString()) }),
    }
  )
  .post(
    '/orders',
    ({ body }) => status(201, { id: 'ord_1', item: body.item }),
    {
      body: t.Object({
        item: t.String({ minLength: 1 }),
        qty: t.Integer({ minimum: 1 }),
      }),
      response: {
        201: t.Object({ id: t.String(), item: t.String() }),
      },
    }
  )
  .get('/legacy', () => redirect('/api/v1/health', 301))
  .get('/events', () =>
    sse(async function* () {
      yield { event: 'ping', data: { ts: Date.now() } };
    })
  );
```

- **Custom MIME helper**: `const xml = createResponse('application/xml; charset=utf-8');`
- **Standard Schema V1**: `body`, `query`, `params`, `headers`, `cookie`, and `response` accept built-in `t.*` schemas OR Zod / Valibot / TypeBox directly without wrappers.
- **Response Setting**: Either return `status(201, data)` OR mutate `({ set }) => { set.status = 201; set.headers['x-id'] = '1'; return data; }`.

### 9-Stage Lifecycle & Plugins

Chronological execution order:
`onRequest` → `onParse` → `onTransform` / `derive` → schema validation → `onBeforeHandle` / `resolve` → route handler → `onAfterHandle` → `onMapResponse` → `onAfterResponse` (with `onError` intercepting exceptions).

```ts
import { Zee, definePlugin } from '@zee-js/zee';

const requestContext = definePlugin({ name: 'request-context' }, (app) =>
  app.derive(({ headers }) => ({
    tenantId: headers['x-tenant-id'] ?? 'public',
  }))
);

const root = new Zee()
  .use(requestContext)
  .macro({
    requireApiKey: {
      resolve({ headers, status }) {
        if (headers['x-api-key'] !== process.env.API_KEY) {
          return status(401, { error: 'Unauthorized' });
        }
        return { authenticated: true };
      },
    },
  })
  .get('/me', ({ tenantId, authenticated }) => ({ tenantId, authenticated }), {
    requireApiKey: true,
  });
```

- Plugin `scope`: `'local'` (default), `'scoped'` (parent + siblings), `'global'` (entire app). Deduplicated automatically by `name` + `seed`.

---

## 3. End-to-End Type-Safe RPC Client

```ts
import { createClient } from '@zee-js/client';
import type { app } from './server';

const client = createClient<typeof app>('http://localhost:3000');

const { data, error } = await client.api.v1.orders.post({
  body: { item: 'Keyboard', qty: 2 },
});
if (error) {
  console.error(error.status, error.value);
} else {
  console.log(data.id);
}
```

- Also supports `treaty` / `zeeClient` aliases, `{ headers, query, fetch }` overrides, `$url()`, `$fetch()`, `FormData`, `cookieJar`, and typed SSE streams.

---

## 4. Database, Edge ORM & Multi-Tier Cache (`@zee-js/db`)

### PostgreSQL, Read Replicas & Advisory Migrations

```ts
import { Zee } from '@zee-js/zee';
import {
  postgresPlugin,
  createReadReplicaClient,
  createPostgresMigrationRunner,
} from '@zee-js/db/postgres';

// Option A: Standard pool plugin
const app = new Zee()
  .use(postgresPlugin({ connectionString: process.env.DATABASE_URL!, retries: 2 }))
  .get('/users', ({ db }) => db.query('SELECT id, name FROM users WHERE active = $1', true));

// Option B: Primary + Read Replicas + Advisory-Locked Migrations (pg_advisory_xact_lock)
const replicaDb = createReadReplicaClient({
  primary: { connectionString: process.env.PRIMARY_DB_URL! },
  replicas: [{ connectionString: process.env.REPLICA_DB_URL! }],
});
const runner = createPostgresMigrationRunner(replicaDb);
```

### Cloudflare D1, Drizzle, Kysely & Dual-Runtime SQLite

```ts
import { Zee } from '@zee-js/zee';
import { sqlitePlugin } from '@zee-js/db';
import { d1Plugin, drizzlePlugin, kyselyPlugin } from '@zee-js/db/edge-orm';

// Dual-runtime SQLite (automatically selects bun:sqlite or node:sqlite)
const sqliteApp = new Zee().use(sqlitePlugin({ filename: './app.db', wal: true }));

// Edge D1 (per-request binding from ctx.env.DB)
const d1App = new Zee()
  .use(d1Plugin({ binding: 'DB' }))
  .get('/items', ({ db }) => db.query('SELECT * FROM items LIMIT 50'));
```

### Production Multi-Tier Cache & HTTP Response Cache

```ts
import { Zee } from '@zee-js/zee';
import {
  MemoryCacheStore,
  createRedisCacheAdapter,
  createKvCacheAdapter,
  createTieredCacheStore,
  cachePlugin,
  cacheResponsePlugin,
} from '@zee-js/db/cache';

const store = createTieredCacheStore({
  l1: new MemoryCacheStore({ maxEntries: 5000 }),
  l2: createRedisCacheAdapter(redisClient, { prefix: 'zee:', failOpen: true }),
});

const app = new Zee()
  .use(cachePlugin({ store, defaultTtlMs: 30_000, staleTtlMs: 120_000 }))
  .use(cacheResponsePlugin({ store, ttlMs: 15_000 }))
  .get('/feed', ({ cache }) =>
    cache.getOrSet('feed:home', () => ({ items: [] }), { tags: ['feed'] })
  );
```

---

## 5. Auth, Security, Edge Adapters & Companion Plugins

- **Auth (`@zee-js/auth`)**: Compose `jwt({ secret })`, `session({ store, secret })`, `apiKey({ verify })`, and `rbac()` + `requireRoles(...)` / `requirePermissions(...)`.
- **Security & CORS (`@zee-js/security`, `@zee-js/cors`)**: Combine `cors({ origin, credentials })`, `securityHeaders()`, `rateLimit({ windowMs, max })`, and `csrf()` (never pair `credentials: true` with `origin: '*'`).
- **Observability (`@zee-js/observability`)**: Chain `requestId()`, `logger({ redact })`, `serverTiming()`, `otel()`, `prometheusMetrics()`, and `healthChecks()` (`/healthz`, `/readyz` auto-503 during `app.stop()`).
- **Files, Docs, Realtime & Cron**:
  - `staticPlugin({ assets, prefix })` (`@zee-js/static`)
  - `multipartUpload({ mode: 'disk', uploadDir, maxFileSize })` (`@zee-js/upload`)
  - `compression()` (`@zee-js/compression`)
  - `openapi({ path: '/openapi.json', docsPath: '/docs' })` (`@zee-js/openapi`)
  - `ws('/ws', { open, message, close })` (`@zee-js/ws`)
  - `cron(...)` & `backgroundJobs(...)` (`@zee-js/cron`)
- **Edge Deployment (`@zee-js/zee/edge`)**:
  - Cloudflare Workers: `export default cloudflareWorkers(app);`
  - Cloudflare Durable Object WebSocket Hibernation: `export const ChatRoom = createCloudflareDurableObject(...);`
  - Deno / AWS Lambda / Vercel Edge: `denoHandler(app)`, `lambdaHandler(app)`, `vercelEdge(app)`
  - Containers (Node/Bun): `const server = await app.listen({ port: 3000, hostname: '0.0.0.0' });` with `SIGTERM`/`SIGINT` calling `await app.stop()`.

---

## 6. Testing & Verification Checklist

```ts
import assert from 'node:assert/strict';
import { testClient, testServer } from '@zee-js/zee/testing';
import { app } from './app';

// Zero-socket in-process test
const client = testClient(app);
const res = await client.get('/api/v1/health');
assert.equal(res.status, 200);

// Ephemeral TCP test server with AsyncDisposable
await using srv = await testServer(app);
const live = await fetch(`${srv.url}/api/v1/health`);
assert.equal(live.status, 200);
```

Before concluding any Zee implementation:
1. Confirm zero `eval()`/`new Function()` and zero unvalidated/unparameterized SQL.
2. Run strict TypeScript check (`tsc --noEmit` / `npm run typecheck:packages`).
3. Run tests on both Bun and Node.js (`bun test` / `node --import tsx --test`) when targeting dual-runtime parity.
4. Consult `/api-manifest.json` or `/docs/<topic>.md` (indexed in `/llms.txt`) for any option type not shown above.
