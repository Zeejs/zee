# Zee Developer Guide

> A fast, type-safe TypeScript backend framework for **Bun**, **Node.js**, and Edge runtimes, modeled on ElysiaJS with zero runtime dependencies in core.

---

## Table of Contents

1. [Overview & Design Goals](#1-overview--design-goals)
2. [Getting Started & Installation](#2-getting-started--installation)
3. [Application Instance & Configuration](#3-application-instance--configuration)
4. [Routing & Match Precedence](#4-routing--match-precedence)
5. [The 9-Stage Request Lifecycle](#5-the-9-stage-request-lifecycle)
6. [Context & Lazy Properties](#6-context--lazy-properties)
7. [Validation & Standard Schema V1](#7-validation--standard-schema-v1)
8. [Type Inference & RPC Client (`@zee-js/client`)](#8-type-inference--rpc-client-zee-jsclient)
9. [Plugins & Scope Propagation](#9-plugins--scope-propagation)
10. [Declarative Route Macros](#10-declarative-route-macros)
11. [Error Handling & Production Redaction](#11-error-handling--production-redaction)
12. [Responses, Streaming & SSE](#12-responses-streaming--sse)
13. [Bun, Node.js & Edge Adapters (`@zee-js/zee/edge`)](#13-bun-nodejs--edge-adapters-zee-jszeeedge)
14. [Security Headers, Rate Limiting & CSRF (`@zee-js/security`)](#14-security-headers-rate-limiting--csrf-zee-jssecurity)
15. [CORS (`@zee-js/cors`)](#15-cors-zee-jscors)
16. [Authentication, Sessions & RBAC (`@zee-js/auth`)](#16-authentication-sessions--rbac-zee-jsauth)
17. [Databases, Migrations & Caching (`@zee-js/db`)](#17-databases-migrations--caching-zee-jsdb)
18. [WebSockets (`@zee-js/ws`)](#18-websockets-zee-jsws)
19. [OpenAPI 3.1 & Docs UI (`@zee-js/openapi`)](#19-openapi-31--docs-ui-zee-jsopenapi)
20. [Static Files, Uploads & Compression (`@zee-js/static`, `@zee-js/upload`, `@zee-js/compression`)](#20-static-files-uploads--compression)
21. [Observability & Health Probes (`@zee-js/observability`)](#21-observability--health-probes-zee-jsobservability)
22. [Cron & Background Jobs (`@zee-js/cron`)](#22-cron--background-jobs-zee-jscron)
23. [Testing (`@zee-js/zee/testing`)](#23-testing-zee-jszeetesting)
24. [CLI Tooling (`@zee-js/cli`)](#24-cli-tooling-zee-jscli)
25. [Production Deployment & Graceful Shutdown](#25-production-deployment--graceful-shutdown)
26. [Troubleshooting & API Summary](#26-troubleshooting--api-summary)

---

## 1. Overview & Design Goals

**Zee** follows ElysiaJS's compositional API and lifecycle model while staying small, predictable, and easy to deploy across runtimes:

- **Zero Runtime Dependencies in Core**: `@zee-js/zee` bundles routing, lazy context, schema validation (`t`), cookie parsing, SSE helpers, and runtime adapters without pulling in third-party npm dependencies.
- **Closure-Compiled Execution**: At startup, Zee compiles each route into a direct JavaScript closure containing only the hooks and validators that route actually uses. There is no `new Function()` string generation and no runtime hook-array scanning, so stack traces stay readable and strict CSP flags (`--disallow-code-generation-from-strings`) work out of the box.
- **Co-Equal Bun, Node.js & Edge Parity**: The same application code runs on `Bun.serve`, Node.js `node:http`, and Web Standard `fetch()` runtimes. All `117` tests across `25` files pass identically on both Bun and Node.js.

---

## 2. Getting Started & Installation

### Requirements

- **Bun**: `>= 1.1.0` (verified on `1.4.4`)
- **Node.js**: `>= 20.0.0` (verified on `v22.23.5` LTS)
- **TypeScript**: `>= 5.7.0` with `"moduleResolution": "bundler"` or `"nodenext"`

### Installation

```bash
bun add @zee-js/zee
# or
npm install @zee-js/zee
```

### Minimal Example

```ts
// src/index.ts
import { Zee, t } from '@zee-js/zee';

const app = new Zee()
  .get('/health', () => ({
    status: 'healthy',
    timestamp: new Date().toISOString(),
  }))
  .get(
    '/greet/:name',
    ({ params }) => ({ message: `Hello, ${params.name}!` }),
    {
      params: t.Object({
        name: t.String({ minLength: 1 }),
      }),
    }
  );

await app.listen(3000);
console.log('Zee server running at http://localhost:3000');
```

---

## 3. Application Instance & Configuration

A `Zee` instance holds routes, hooks, shared state, and plugin registries. Pass options to `new Zee(...)` when creating a root app or modular sub-instance:

```ts
import { Zee } from '@zee-js/zee';

const app = new Zee({
  // Prefix prepended to all routes registered on this instance
  prefix: '/api/v1',

  // Enforce strict trailing slash matching (default: false)
  strictPath: false,

  // Maximum request body size in bytes (default: 1 MiB)
  maxBodySize: 1024 * 1024,

  // Redact internal errors and stack traces on 500 responses
  production: process.env.NODE_ENV === 'production',

  // Optional plugin name and deduplication seed
  name: 'my-service',
  seed: { env: 'prod' },
});
```

---

## 4. Routing & Match Precedence

Zee uses a two-tier router:

1. **Static lookup map (`Map`)**: Exact paths such as `/health` or `/api/v1/users` resolve in O(1) time without walking a tree.
2. **Iterative segment radix tree**: Dynamic parameters (`:id`), optional parameters (`:id?`), and catch-all wildcards (`*path`) are matched iteratively with a lazy backtracking stack, avoiding recursion depth limits.

### Precedence Order

Regardless of registration order, matches follow strict precedence:

```text
Static segment  >  Parameter segment (:id)  >  Wildcard segment (*path)
```

```ts
const app = new Zee()
  // 1. Static: highest priority
  .get('/users/me', () => ({ user: 'current_user' }))

  // 2. Parameterized: matches one path segment
  .get('/users/:id', ({ params }) => ({ user: params.id }))

  // 3. Optional parameter: registers both /items and /items/:id
  .get('/items/:id?', ({ params }) => ({ item: params.id ?? 'all' }))

  // 4. Wildcard: catches the remaining path
  .get('/files/*path', ({ params }) => ({ filePath: params.path }));
```

### Route Conflicts

Registering conflicting parameter names at the same tree depth (such as `/users/:userId` and `/users/:id`) throws `RouteConflictError` immediately during route registration rather than failing silently at runtime.

---

## 5. The 9-Stage Request Lifecycle

Requests pass through up to nine stages. Stages with no hooks or schemas for a given route are skipped at compile time.

```text
Incoming Request
      │
      ▼
1. onRequest ─────────────► Early response? ──► Return Response
      │
      ▼
2. onParse ───────────────► Parse error? ─────► 400 Bad Request
      │
      ▼
3. onTransform / derive ──► Normalize & add unvalidated properties
      │
      ▼
4. Validation ────────────► Invalid schema? ──► 422 Unprocessable Entity
      │
      ▼
5. onBeforeHandle / resolve ► Guard failed? ──► Early response (401 / 403)
      │
      ▼
6. Main Handler ──────────► Return value, stream, or Response
      │
      ▼
7. onAfterHandle ─────────► Transform return value
      │
      ▼
8. onMapResponse ─────────► Serialize & optionally compress Response
      │
      ▼ (Non-blocking)
9. onAfterResponse ───────► Emit logs, metrics, and Server-Timing
```

### Example

```ts
import { Zee, status } from '@zee-js/zee';

const app = new Zee()
  .onRequest(({ request }) => {
    request.headers.set('x-req-start', String(performance.now()));
  })
  .derive(({ headers }) => ({
    apiKey: headers['x-api-key'] ?? null,
  }))
  .onBeforeHandle(({ apiKey }) => {
    if (!apiKey) {
      return status(401, { error: 'API key required' });
    }
  })
  .get('/secure-data', () => ({ secret: 'top_secret_data' }))
  .onAfterResponse(({ request, response }) => {
    const start = Number(request.headers.get('x-req-start'));
    const elapsed = (performance.now() - start).toFixed(2);
    console.log(`[HTTP] ${request.method} -> ${response.status} (${elapsed}ms)`);
  });
```

---

## 6. Context & Lazy Properties

Handlers receive a single context object (`ctx`). Expensive fields stay unevaluated until you read them:

| Property | Purpose | Evaluation Timing |
|---|---|---|
| `ctx.request` | Web Standard `Request` | Lazy on Node.js direct path (`IncomingMessage`); immediate on Bun/Web |
| `ctx.params` | Matched route parameters | Immediate upon route match |
| `ctx.query` | Parsed query parameters | Lazy getter on first access |
| `ctx.headers` | Lowercased request headers | Lazy getter on first access |
| `ctx.cookie` | Parsed request cookies | Lazy getter on first access |
| `ctx.body` | Parsed request body | Parsed only when body schema or `onParse` applies |
| `ctx.set` | Output `status`, `headers`, and `cookie` | Lazy (`CLEAN_SET` sentinel until read or mutated) |
| `ctx.server` | Active server handle (`requestIP`) | Socket IP resolved lazily on call |
| `ctx.args` | Extra arguments passed to `app.fetch(request, ...args)` | Optional (`undefined` for 1-arg calls) |
| `ctx.env` / `ctx.executionCtx` | Edge bindings (`args[0]`, `args[1]`) | Lazy getters over `args` |

---

## 7. Validation & Standard Schema V1

Zee supports two schema styles with zero dependencies in core:

1. The built-in `t` builder (emits JSON Schema 2020-12 objects).
2. Any Standard Schema V1 library (`~standard`), including `zod` v4, `@sinclair/typebox`, and Valibot.

### Built-in Schema Builder (`t`)

```ts
import { Zee, t } from '@zee-js/zee';

const app = new Zee().post(
  '/orders/:region',
  ({ params, query, body }) => ({
    region: params.region,
    page: query.page,
    items: body.items,
  }),
  {
    params: t.Object({
      region: t.Union([t.Literal('us-east'), t.Literal('eu-west'), t.Literal('ap-south')]),
    }),
    query: t.Object({
      page: t.Numeric({ default: 1 }),
      verbose: t.Optional(t.BooleanString()),
    }),
    body: t.Object({
      items: t.Array(
        t.Object({
          sku: t.String({ minLength: 3 }),
          quantity: t.Integer({ minimum: 1, maximum: 50 }),
        }),
        { minItems: 1 }
      ),
    }),
    response: {
      200: t.Object({
        region: t.String(),
        page: t.Number(),
        items: t.Array(t.Object({ sku: t.String(), quantity: t.Number() })),
      }),
    },
  }
);
```

When a `response` schema is written with `t`, Zee compiles a single-pass closure (`compileResponseValidateSerializer`) at startup to validate fields, strip unknown keys, and serialize JSON without `eval` or `new Function()`.

### Validation Error Shape (`422`)

```json
{
  "error": "Validation failed for request body",
  "code": "VALIDATION_ERROR",
  "issues": [
    {
      "path": ["body", "items", "0", "quantity"],
      "message": "Number must be greater than or equal to 1",
      "expected": "number (>= 1)",
      "received": 0
    }
  ]
}
```

---

## 8. Type Inference & RPC Client (`@zee-js/client`)

Route parameters, query schemas, bodies, derived fields, and status-mapped responses are inferred directly from your route chains:

```ts
import { t, type InferSchema } from '@zee-js/zee';

export const AccountSchema = t.Object({
  id: t.Number(),
  email: t.String({ format: 'email' }),
  active: t.Boolean(),
});

export type Account = InferSchema<typeof AccountSchema>;
```

Export `typeof app` from your server and consume it from frontend code, workers, or tests with `@zee-js/client`—no code generation step required:

```bash
npm install @zee-js/client
```

```ts
import { createClient } from '@zee-js/client';
import type { App } from './server';

const api = createClient<App>('http://localhost:3000');

const { data, error } = await api.orders({ region: 'us-east' }).post({
  query: { page: 2, verbose: true },
  body: { items: [{ sku: 'ABC-1', quantity: 2 }] },
});

if (error) {
  console.error(error.status, error.value);
} else {
  console.log(data.region, data.items);
}
```

You can also pass a `Zee` instance directly (`createClient(app)`) for zero-socket in-process calls, use `$fetch()` / `$url()`, enable the built-in `cookieJar`, or iterate typed `text/event-stream` generators.

---

## 9. Plugins & Scope Propagation

Create reusable plugins with `definePlugin()` or by mounting another `Zee` instance via `.use()`. Identical `(name, seed)` combinations deduplicate automatically so shared plugins only register once.

```ts
import { definePlugin, Zee } from '@zee-js/zee';

export const tenantPlugin = definePlugin<{ headerName?: string }>({
  name: 'tenant-plugin',
  setup(app, options) {
    const header = options?.headerName ?? 'x-tenant-id';

    return app.derive(
      ({ headers }) => ({
        tenantId: headers[header] ?? 'default',
      }),
      { scope: 'scoped' }
    );
  },
});

const app = new Zee().use(tenantPlugin({ headerName: 'x-org-id' }));
```

### Hook Scopes

- `local` (default): Applies only inside the current plugin or instance.
- `scoped`: Promotes one level up to the direct parent instance.
- `global`: Propagates upward through all ancestor instances.

---

## 10. Declarative Route Macros

Macros turn custom route options into ordered lifecycle hooks while keeping full TypeScript inference on handler arguments:

```ts
const app = new Zee()
  .macro({
    requireRole: (role: string) => ({
      order: 10,
      resolve({ headers, status }) {
        const userRole = headers['x-user-role'];
        if (userRole !== role) {
          return status(403, { error: `Forbidden: requires ${role} privileges` });
        }
        return { authorizedRole: userRole };
      },
    }),
  })
  .get('/admin/audit', ({ authorizedRole }) => ({ auditLogs: [], role: authorizedRole }), {
    requireRole: 'superadmin',
  });
```

---

## 11. Error Handling & Production Redaction

Built-in error classes map directly to HTTP status codes:

- `ParseError` (`400`)
- `NotFoundError` (`404`)
- `PayloadTooLargeError` (`413`)
- `ValidationError` (`422`)
- `RouteConflictError` (`500`)

```ts
import { Zee, ZeeError } from '@zee-js/zee';

const app = new Zee({
  production: process.env.NODE_ENV === 'production',
}).onError(({ error, set }) => {
  if (error instanceof ZeeError) {
    set.status = error.status;
    return { error: error.message, code: error.code };
  }

  console.error('Unhandled server error:', error);
  set.status = 500;
  return { error: 'Internal Server Error', code: 'INTERNAL_SERVER_ERROR' };
});
```

When `production: true`, uncaught exceptions and response validation failures return redacted `500` responses without leaking internal details.

---

## 12. Responses, Streaming & SSE

Return plain values directly or construct typed helpers with `createResponse()` and `sse()`:

- **Objects / Arrays**: Serialized as `application/json; charset=utf-8` (using `compileResponseValidateSerializer` when a `t` `response` schema is set).
- **Strings**: Sent as `text/plain; charset=utf-8`.
- **Standard `Response` & `createResponse()`**: `Response` instances pass straight through; `createResponse(contentType, formatter?)` builds reusable helpers for HTML, XML, or NDJSON.
- **`ReadableStream` & `sse()`**: Streamed incrementally with chunked transfer encoding or `text/event-stream` formatting.

```ts
import { Zee, sse, createResponse } from '@zee-js/zee';

const html = createResponse('text/html; charset=utf-8');
const ndjson = createResponse<object[]>('application/x-ndjson', (items) =>
  items.map((item) => JSON.stringify(item)).join('\n')
);

const app = new Zee()
  .get('/', () => html('<h1>Hello Zee</h1>'))
  .get('/export', () => ndjson([{ id: 1 }, { id: 2 }]))
  .get('/events', () => {
    async function* eventStream() {
      for (let i = 1; i <= 10; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        yield {
          event: 'tick',
          data: JSON.stringify({ index: i, timestamp: Date.now() }),
          id: String(i),
        };
      }
    }

    return sse(eventStream());
  });
```

---

## 13. Bun, Node.js & Edge Adapters (`@zee-js/zee/edge`)

Calling `app.listen()` detects the active server runtime automatically:

- **Bun**: Starts `Bun.serve()`, offloading safe static, dynamic parameter, and JSON mutation routes directly to Bun's native C++ `routes` table.
- **Node.js**: Starts `node:http` (or `node:https` / `node:http2`) and routes traffic through Zee's direct `IncomingMessage` / `ServerResponse` fast path (`tryHandleNodeDirect`).

For serverless and edge platforms, import `@zee-js/zee/web` or `@zee-js/zee/edge`:

```ts
// Cloudflare Workers + Durable Objects WebSocket Hibernation
import { Zee } from '@zee-js/zee';
import {
  cloudflareWorkers,
  createCloudflareDurableObject,
} from '@zee-js/zee/edge';

const app = new Zee().get('/hello', ({ env }) => ({
  runtime: 'workers',
  hasKv: Boolean(env),
}));

export default cloudflareWorkers(app);
export const ChatRoom = createCloudflareDurableObject(app, {
  message(ws, message) {
    ws.send(`echo: ${message}`);
  },
});
```

`@zee-js/zee/edge` also exports `cloudflarePages`, `denoHandler` / `serveDeno`, `lambdaHandler` / `awsLambda` (API Gateway v1/v2, ALB, and Function URLs), and `vercelEdge`.

---

## 14. Security Headers, Rate Limiting & CSRF (`@zee-js/security`)

```bash
npm install @zee-js/security
```

```ts
import { Zee } from '@zee-js/zee';
import { securityHeaders, rateLimit, csrf } from '@zee-js/security';

const app = new Zee()
  .use(
    securityHeaders({
      contentSecurityPolicy: {
        'default-src': ["'self'"],
        'img-src': ["'self'", 'data:', 'https:'],
      },
      strictTransportSecurity: { maxAge: 31536000, includeSubDomains: true },
      xFrameOptions: 'DENY',
      xContentTypeOptions: true,
    })
  )
  .use(
    rateLimit({
      windowMs: 60 * 1000,
      max: 100,
      trustProxy: true,
    })
  )
  .use(
    csrf({
      secret: process.env.CSRF_SECRET!,
      sameSite: 'lax',
    })
  );
```

---

## 15. CORS (`@zee-js/cors`)

```bash
npm install @zee-js/cors
```

```ts
import { Zee } from '@zee-js/zee';
import { cors } from '@zee-js/cors';

const app = new Zee().use(
  cors({
    origin: ['https://example.com', /\.example\.com$/],
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    credentials: true,
    maxAge: 86400,
  })
);
```

---

## 16. Authentication, Sessions & RBAC (`@zee-js/auth`)

```bash
npm install @zee-js/auth
```

```ts
import { Zee } from '@zee-js/zee';
import { jwt, rbac } from '@zee-js/auth';

const app = new Zee()
  .use(
    jwt({
      secret: process.env.JWT_SECRET!,
      algorithm: 'HS256',
      expiresInSec: 7200,
    })
  )
  .use(rbac())
  .post('/login', async ({ jwt }) => {
    const token = await jwt.sign({ sub: 'usr_42', roles: ['admin'] });
    return { token };
  })
  .get('/dashboard', ({ user }) => ({ sub: user.sub }), {
    requireAuth: true,
    roles: ['admin'],
  });
```

`@zee-js/auth` also includes signed cookie sessions (`session` with optional rolling expiry) and SHA-256 hashed API keys (`apiKey`).

---

## 17. Databases, Migrations & Caching (`@zee-js/db`)

```bash
npm install @zee-js/db
```

`sqlitePlugin` wraps `bun:sqlite` on Bun and `node:sqlite` on Node.js behind one synchronous API with nested `SAVEPOINT` transactions, ordered migrations (`migrations` / `migrationsDir`), and idempotent seeds (`seeds`):

```ts
import { Zee } from '@zee-js/zee';
import { sqlitePlugin } from '@zee-js/db';

const app = new Zee()
  .use(
    sqlitePlugin({
      filename: 'app.db',
      wal: true,
      migrationsDir: './migrations',
      seeds: './seeds',
    })
  )
  .post('/transfer', ({ db, body }) => {
    return db.transaction((tx) => {
      tx.run('UPDATE accounts SET balance = balance - 50 WHERE id = ?', body.fromId);
      tx.run('UPDATE accounts SET balance = balance + 50 WHERE id = ?', body.toId);
      return { success: true };
    });
  });
```

For Postgres, Drizzle, Prisma, Kysely, or Redis, use `databasePlugin` and `MemoryCacheStore` / `createRedisCacheAdapter`.

---

## 18. WebSockets (`@zee-js/ws`)

```bash
npm install @zee-js/ws
```

```ts
import { Zee, t } from '@zee-js/zee';
import { ws } from '@zee-js/ws';

const app = new Zee().use(
  ws('/ws/rooms/:roomId', {
    params: t.Object({ roomId: t.String() }),
    open(socket) {
      const room = socket.data.params.roomId;
      socket.subscribe(room);
      socket.sendJson({ type: 'connected', room });
    },
    message(socket, msg) {
      socket.publish(socket.data.params.roomId, msg);
    },
    close(socket) {
      socket.unsubscribe(socket.data.params.roomId);
    },
  })
);

await app.listen(3000);
```

---

## 19. OpenAPI 3.1 & Docs UI (`@zee-js/openapi`)

```bash
npm install @zee-js/openapi
```

```ts
import { Zee, t } from '@zee-js/zee';
import { openapi } from '@zee-js/openapi';

const app = new Zee()
  .use(
    openapi({
      path: '/openapi.json',
      docsPath: '/docs',
      info: {
        title: 'Payments Gateway API',
        version: '1.0.0',
        description: 'OpenAPI 3.1 spec generated from route schemas.',
      },
    })
  )
  .get('/charge/:id', ({ params }) => ({ id: params.id, amount: 2500 }), {
    detail: { summary: 'Get charge status by ID' },
    params: t.Object({ id: t.String() }),
  });
```

---

## 20. Static Files, Uploads & Compression

### Static Assets (`@zee-js/static`)

```ts
import { Zee } from '@zee-js/zee';
import { staticPlugin } from '@zee-js/static';

const app = new Zee().use(
  staticPlugin({
    assets: './public',
    prefix: '/static',
    index: 'index.html',
    spaFallback: true,
    etag: true,
    cacheControl: 'public, max-age=86400',
    dotFiles: 'ignore',
  })
);
```

### Streaming Multipart Uploads (`@zee-js/upload`)

Parse `multipart/form-data` streams chunk-by-chunk in `'memory'`, confined `'disk'`, or custom `onFile(part)` streaming mode:

```ts
import { Zee } from '@zee-js/zee';
import { multipartUpload, type MultipartUploadResult } from '@zee-js/upload';

const app = new Zee()
  .use(
    multipartUpload({
      storage: 'disk',
      destDir: './uploads',
      maxFileSize: 10 * 1024 * 1024,
      allowedExtensions: ['.png', '.jpg', '.pdf'],
      autoCleanup: true,
    })
  )
  .post('/upload', ({ body }) => {
    const upload = body as MultipartUploadResult;
    return {
      files: upload.fileList.map((f) => ({ name: f.filename, bytes: f.size })),
    };
  });
```

### HTTP Compression (`@zee-js/compression`)

Negotiate `br`, `gzip`, and `deflate` automatically for both buffered and `ReadableStream` responses:

```ts
import { Zee } from '@zee-js/zee';
import { compression } from '@zee-js/compression';

const app = new Zee()
  .use(compression({ threshold: 1024, encodings: ['br', 'gzip', 'deflate'] }))
  .get('/report', () => ({ rows: Array.from({ length: 200 }, (_, i) => i) }));
```

---

## 21. Observability & Health Probes (`@zee-js/observability`)

```bash
npm install @zee-js/observability
```

```ts
import { Zee } from '@zee-js/zee';
import {
  requestId,
  logger,
  serverTiming,
  otel,
  prometheusMetrics,
  healthChecks,
} from '@zee-js/observability';

const app = new Zee()
  .use(requestId())
  .use(logger({ level: 'info' }))
  .use(serverTiming())
  .use(otel({ serviceName: 'orders-api', endpoint: 'http://localhost:4318' }))
  .use(prometheusMetrics())
  .use(healthChecks({ drainDelayMs: 250 }))
  .get('/orders', ({ requestId, traceContext }) => ({
    ok: true,
    requestId,
    traceId: traceContext.traceId,
  }));
```

`otel()` propagates W3C `traceparent` headers and exports `app.trace()` lifecycle stages alongside request metrics, while `healthChecks()` switches `/readyz` to `503` as soon as `app.stop()` begins draining connections.

---

## 22. Cron & Background Jobs (`@zee-js/cron`)

```bash
npm install @zee-js/cron
```

```ts
import { Zee } from '@zee-js/zee';
import { cron, backgroundJobs } from '@zee-js/cron';

const app = new Zee()
  .use(
    cron({
      name: 'cleanup-sessions',
      pattern: '*/15 * * * *',
      timezone: 'Asia/Jakarta',
      preventOverlap: true,
      async run({ signal }) {
        // Respect signal.aborted during shutdown or timeout
      },
    })
  )
  .use(
    backgroundJobs({
      concurrency: 4,
      workers: {
        sendEmail: async ({ payload }) => {
          console.log('Sending email to', payload);
        },
      },
    })
  )
  .post('/invite', ({ jobs }) => {
    const jobId = jobs.enqueue('sendEmail', { email: 'user@example.com' });
    return { queued: true, jobId };
  });
```

Both `cron()` and `backgroundJobs()` start on `app.listen()` and drain running tasks when `app.stop()` runs.

---

## 23. Testing (`@zee-js/zee/testing`)

```ts
import { test, expect } from 'bun:test';
import { Zee, t } from '@zee-js/zee';
import { testClient, testServer } from '@zee-js/zee/testing';

const app = new Zee()
  .get('/health', () => ({ ok: true }))
  .post('/echo', ({ body }) => body, {
    body: t.Object({ msg: t.String() }),
  });

test('in-memory client testing', async () => {
  const client = testClient(app);
  const res = await client.post('/echo', { body: { msg: 'hello' } });

  expect(res.status).toBe(200);
  expect(res.data).toEqual({ msg: 'hello' });
});

test('live TCP server testing', async () => {
  await using srv = await testServer(app);
  const res = await srv.fetch('/health');
  expect(res.status).toBe(200);
});
```

---

## 24. CLI Tooling (`@zee-js/cli`)

```bash
# Scaffold a project (basic, modular, or api)
npx @zee-js/cli create my-service --template api

# Watch for changes with automatic route diffs on reload
npx zee dev src/index.ts

# Print all registered routes and attached schemas
npx zee routes src/index.ts

# Generate and run SQLite migrations & seeds
npx zee db migrate:create add_users --dir ./migrations
npx zee db migrate:up --db ./app.db --dir ./migrations
npx zee db seed:run --db ./app.db --dir ./seeds

# Verify Bun standalone binary compatibility (bun build --compile)
npx zee check-compile src/index.ts
```

---

## 25. Production Deployment & Graceful Shutdown

### Dockerfile

```dockerfile
FROM node:22-alpine AS runner
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY dist/ ./dist/

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000
CMD ["node", "dist/index.js"]
```

### Graceful Shutdown

```ts
const server = await app.listen(process.env.PORT ?? 3000);

const shutdown = async (signal: string) => {
  console.log(`Received ${signal}, shutting down...`);
  await app.stop();
  process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
```

---

## 26. Troubleshooting & API Summary

### Common Issues

1. **`Cannot find module '@zee-js/zee' or its corresponding type declarations`**:
   Set `"module": "ESNext"` and `"moduleResolution": "bundler"` (or `"nodenext"`) in `tsconfig.json`.
2. **`CORS error: cannot combine credentials: true with wildcard origin '*'`**:
   Browsers reject `Access-Control-Allow-Origin: *` alongside `Access-Control-Allow-Credentials: true`. Pass explicit origins or a RegExp list to `@zee-js/cors`.
3. **`node:sqlite availability`**:
   `node:sqlite` requires Node.js `>= 22.5` unflagged, or `--experimental-sqlite` on Node.js `22.0–22.4`.

### Core API Summary

```ts
class Zee<Prefix, StoreState, ScopedState, LocalState, Routes, RouteContracts> {
  // Routes
  get(path, handler, options?): this;
  post(path, handler, options?): this;
  put(path, handler, options?): this;
  delete(path, handler, options?): this;
  patch(path, handler, options?): this;
  options(path, handler, options?): this;
  head(path, handler, options?): this;
  all(path, handler, options?): this;

  // Composition
  use(plugin): this;
  group(prefix, callback): this;
  guard(options, callback): this;

  // Context & Extension
  state(keyOrMap, value?): this;
  derive(fn, options?): this;
  resolve(fn, options?): this;
  decorate(key, service): this;
  macro(definitions): this;

  // Lifecycle Hooks
  onRequest(fn, options?): this;
  onParse(fn, options?): this;
  onTransform(fn, options?): this;
  onBeforeHandle(fn, options?): this;
  onAfterHandle(fn, options?): this;
  onMapResponse(fn, options?): this;
  onError(fn, options?): this;
  onAfterResponse(fn, options?): this;
  trace(fn, options?): this;

  // Compilation & Server
  readonly lifecyclePhase: 'created' | 'starting' | 'running' | 'stopping' | 'stopped';
  compile(): this;
  ready(): Promise<this>;
  listen(portOrOptions): Promise<ZeeServer>;
  stop(): Promise<void>;
  fetch(request: Request, ...args: unknown[]): Promise<Response> | Response;
}

function createResponse<T = unknown>(
  contentType: string,
  formatter?: (body: T) => BodyInit | null | undefined
): (body?: T | Response, init?: ResponseInit) => Response;
```
