# Zee Developer Documentation & Guides

> An original, **ElysiaJS-inspired**, high-performance TypeScript backend framework for **Bun** and **Node.js** with zero runtime dependencies.

---

## Table of Contents

1. [Overview & Philosophy](#1-overview--philosophy)
2. [Getting Started & Installation](#2-getting-started--installation)
3. [Core Concepts & Application Instance](#3-core-concepts--application-instance)
4. [Routing & Deterministic Matching](#4-routing--deterministic-matching)
5. [The 9-Stage Request Lifecycle](#5-the-9-stage-request-lifecycle)
6. [Context & Lazy Property Evaluation](#6-context--lazy-property-evaluation)
7. [Validation & Standard Schema V1](#7-validation--standard-schema-v1)
8. [TypeScript Inference & Autocomplete](#8-typescript-inference--autocomplete)
9. [Plugin Architecture & Scopes](#9-plugin-architecture--scopes)
10. [Declarative Route Macros](#10-declarative-route-macros)
11. [Error Handling & Production Redaction](#11-error-handling--production-redaction)
12. [Response Handling, Streaming & SSE](#12-response-handling-streaming--sse)
13. [Dual-Runtime Support: Bun & Node.js](#13-dual-runtime-support-bun--nodejs)
14. [Security Headers, Rate Limiting & CSRF (@zee-js/security)](#14-security-headers-rate-limiting--csrf-zeesecurity)
15. [CORS Configuration (@zee-js/cors)](#15-cors-configuration-zeecors)
16. [Authentication, JWT & RBAC (@zee-js/auth)](#16-authentication-jwt--rbac-zeeauth)
17. [Database & Caching (@zee-js/db)](#17-database--caching-zeedb)
18. [WebSockets & Topic Pub-Sub (@zee-js/ws)](#18-websockets--topic-pub-sub-zeews)
19. [OpenAPI 3.1 & Interactive Docs (@zee-js/openapi)](#19-openapi-31--interactive-docs-zeeopenapi)
20. [Static Asset Serving (@zee-js/static)](#20-static-asset-serving-zeestatic)
21. [Testing Utilities (zee/testing)](#21-testing-utilities-zeetesting)
22. [CLI Scaffolding & Route Inspection (@zee-js/cli)](#22-cli-scaffolding--route-inspection-zeecli)
23. [Production Deployment & Process Lifecycle](#23-production-deployment--process-lifecycle)
24. [Troubleshooting & FAQ](#24-troubleshooting--faq)
25. [API Reference Summary](#25-api-reference-summary)

---

## 1. Overview & Philosophy

**Zee** is built from first principles for developers who demand uncompromising performance, absolute type safety, and zero deployment friction. ElysiaJS serves as the sole framework reference for its architectural principles:

- **Zero-Dependency Core**: The core `@zee-js/zee` engine provides routing, context synthesis, schema validation (`t`), cookie handling, and HTTP lifecycle hooks without importing a single third-party npm runtime dependency.
- **Closure-Compiled Pipeline**: Zee compiles handler execution into direct JavaScript closures. Unused lifecycle hooks are completely eliminated at startup time, avoiding runtime looping while eliminating `new Function()` JIT string vulnerabilities and Content Security Policy (CSP) blockers.
- **100% Dual-Runtime Parity**: Write once, run identically on Bun (`Bun.serve`) and Node.js 20+ (`node:http`). All 71 framework tests pass identically on both engines.

---

## 2. Getting Started & Installation

### Requirements

- **Bun**: `>= 1.1.0` (verified on `1.4.4`)
- **Node.js**: `>= 20.0.0` (verified on `v22.23.5` LTS)
- **TypeScript**: `>= 5.7.0` (recommended with `"moduleResolution": "bundler"` or `"nodenext"`)

### Installation

```bash
# Bun
bun add @zee-js/zee

# npm
npm install @zee-js/zee

# pnpm
pnpm add @zee-js/zee

# yarn
yarn add @zee-js/zee
```

### Minimal Application

```ts
// src/index.ts
import { Zee, t } from '@zee-js/zee';

const app = new Zee()
  .get('/health', () => ({
    status: 'healthy',
    timestamp: new Date().toISOString(),
  }))
  .get('/greet/:name', ({ params }) => ({
    message: `Hello, ${params.name}!`,
  }), {
    params: t.Object({
      name: t.String({ minLength: 1 }),
    }),
  });

await app.listen(3000);
console.log('Zee server running at http://localhost:3000');
```

---

## 3. Core Concepts & Application Instance

The `Zee` class is the central orchestrator. It manages routes, plugins, lifecycle hooks, and server lifecycle.

### Constructor Options

```ts
import { Zee } from '@zee-js/zee';

const app = new Zee({
  // Global path prefix prepended to all routes registered on this instance
  prefix: '/api/v1',

  // Enforces strict trailing slash matching (false by default for flexible matching)
  strictPath: false,

  // Maximum allowed body size in bytes (defaults to 1 MiB)
  maxBodySize: 1024 * 1024,

  // Redacts stack traces and internal validation details on 500 responses
  production: process.env.NODE_ENV === 'production',

  // Optional plugin naming and deduplication seed
  name: 'my-service',
  seed: { env: 'prod' },
});
```

---

## 4. Routing & Deterministic Matching

Zee implements a hybrid routing engine:

1. **Tier 1 (Static O(1) Map)**: Exact path matches (e.g. `/health`, `/api/v1/users`) resolve instantaneously via a hash lookup without tree traversal.
2. **Tier 2 (Zero-Allocation Segment Radix Tree)**: Handles dynamic route parameters (`:id`), optional parameters (`:id?`), and wildcard catch-alls (`*path`).

### Precedence Hierarchy

Routes are evaluated strictly in deterministic order regardless of the order they were registered:

$$\text{Static Route} > \text{Parameterized Segment} > \text{Wildcard Segment}$$

```ts
const app = new Zee()
  // 1. Static: Highest priority
  .get('/users/me', () => ({ user: 'current_user' }))

  // 2. Parameterized: Matches any single segment
  .get('/users/:id', ({ params }) => ({ user: params.id }))

  // 3. Optional Parameter: Expands to /items and /items/:id
  .get('/items/:id?', ({ params }) => ({ item: params.id ?? 'all' }))

  // 4. Wildcard Catch-All: Lowest priority
  .get('/files/*path', ({ params }) => ({ filePath: params.path }));
```

### Route Conflicts

If two routes introduce conflicting parameter names at the exact same tree branch (e.g., `/users/:userId` and `/users/:id`), Zee throws a `RouteConflictError` eagerly at compile time to prevent non-deterministic routing bugs.

---

## 5. The 9-Stage Request Lifecycle

Every request flows through up to nine discrete stages. If a stage is unused by a route, Zee compiles it out of the closure execution path.

```
Incoming Request
      │
      ▼
1. onRequest ────────────► Early Response? ──► Return Response
      │
      ▼
2. onParse ──────────────► Parse Error? ────► 400 Bad Request
      │
      ▼
3. onTransform / derive ──► Injects computed context
      │
      ▼
4. Validation ───────────► Invalid? ────────► 422 Unprocessable Entity
      │
      ▼
5. onBeforeHandle / resolve ► Guard Failure? ─► Early Status / 401 / 403
      │
      ▼
6. Main Handler ─────────► Returns data, stream, or Response
      │
      ▼
7. onAfterHandle ────────► Mutates return value
      │
      ▼
8. mapResponse ──────────► Serializes to Web Response (JSON, SSE, Text)
      │
      ▼ (Background / Async)
9. onAfterResponse ──────► Dispatches metrics, structured logs, and Server-Timing
```

### Lifecycle Hooks Example

```ts
import { Zee, status } from '@zee-js/zee';

const app = new Zee()
  .onRequest(({ request }) => {
    // Record arrival timestamp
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

## 6. Context & Lazy Property Evaluation

Route handlers receive a single `ZeeContext` object. To maintain high throughput, expensive properties are evaluated lazily via getters:

| Property | Description | Evaluation |
|---|---|---|
| `ctx.request` | Standard Web Fetch `Request` instance | Immediate |
| `ctx.params` | Parsed path parameters dictionary | Immediate upon match |
| `ctx.query` | Parsed and coerced URL query parameters | Lazy (evaluated on access) |
| `ctx.headers` | Lowercased dictionary of request headers | Lazy (evaluated on access) |
| `ctx.cookie` | Incoming parsed cookie jar | Lazy (evaluated on access) |
| `ctx.body` | Parsed request body payload | Awaited during body stage |
| `ctx.set` | Container for `status`, `headers`, and `cookie` | Monomorphic object |
| `ctx.server` | Active server instance (provides `requestIP`) | Reference |

---

## 7. Validation & Standard Schema V1

Zee offers two validation approaches with zero runtime dependencies in core:

1. Built-in `t` schema builder (produces valid JSON Schema 2020-12 structures).
2. Native Standard Schema V1 specification support (automatically recognizes Zod v4, TypeBox, and Valibot).

### Built-in Schema Types (`t`)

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
      page: t.Numeric({ default: 1 }), // Coerces string "2" to number 2
      verbose: t.Optional(t.BooleanString()), // Coerces "true" | "1" to true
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

### Validation Failure (422)

When validation fails, Zee returns HTTP 422:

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

## 8. TypeScript Inference & Autocomplete

Zee infers types from route path patterns and schema definitions:

```ts
import { t, type InferSchema } from '@zee-js/zee';

export const AccountSchema = t.Object({
  id: t.Number(),
  email: t.String({ format: 'email' }),
  active: t.Boolean(),
});

// Infer static TypeScript type directly from runtime schema:
export type Account = InferSchema<typeof AccountSchema>;
// Equivalent to: { id: number; email: string; active: boolean }
```

In route definitions, handler arguments are automatically typed:

```ts
app.get('/teams/:teamId/members/:memberId', ({ params }) => {
  // TypeScript accurately knows:
  // params: { teamId: string; memberId: string }
});
```

---

## 9. Plugin Architecture & Scopes

Plugins are defined using `definePlugin()`. Plugins can declare hooks, decorations, and macros with controlled scope propagation:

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
      { scope: 'scoped' } // Promotes context to immediate host instance
    );
  },
});

// Mount plugin
const app = new Zee().use(tenantPlugin({ headerName: 'x-org-id' }));
```

### Hook Scopes

- `local` (default): Applies strictly inside the registering plugin or instance.
- `scoped`: Promotes one level up to the immediate host application.
- `global`: Promotes upward across all nested hosts and sub-routers.

---

## 10. Declarative Route Macros

Macros eliminate repetitive route boilerplate by compiling declarative flags into lifecycle hooks:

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

Zee provides structured error classes that map directly to HTTP status codes:

- `NotFoundError` (404)
- `ValidationError` (422)
- `ParseError` (400)
- `PayloadTooLargeError` (413)
- `RouteConflictError` (500)

```ts
import { Zee, ZeeError } from '@zee-js/zee';

const app = new Zee({
  production: process.env.NODE_ENV === 'production',
})
  .onError(({ error, set }) => {
    if (error instanceof ZeeError) {
      set.status = error.status;
      return { error: error.message, code: error.code };
    }

    // In production, unhandled errors are automatically redacted
    console.error('Unhandled server error:', error);
    set.status = 500;
    return { error: 'Internal Server Error', code: 'INTERNAL_SERVER_ERROR' };
  });
```

---

## 12. Response Handling, Streaming & SSE

### Supported Response Formats

- **Plain JavaScript Object / Array**: Auto-serialized to JSON (`application/json; charset=utf-8`).
- **String**: Emitted as `text/plain; charset=utf-8`.
- **Standard `Response`**: Passed directly to the adapter.
- **`ReadableStream`**: Streamed with chunked transfer encoding.
- **Server-Sent Events (`sse`)**: Formatted event stream (`text/event-stream`).

```ts
import { Zee, sse } from '@zee-js/zee';

const app = new Zee().get('/events', () => {
  async function* eventStream() {
    for (let i = 1; i <= 10; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      yield {
        event: 'telemetry',
        data: JSON.stringify({ index: i, timestamp: Date.now() }),
        id: String(i),
      };
    }
  }

  return sse(eventStream());
});
```

---

## 13. Dual-Runtime Support: Bun & Node.js

Zee detects the runtime environment automatically when `app.listen()` is called:

- **Bun**: Uses `Bun.serve({ fetch: app.fetch, websocket: ... })`.
- **Node.js**: Creates an HTTP/HTTPS listener via `node:http.createServer()`.
- **Web Standard / Edge**: Serverless environments (Cloudflare Workers, Deno, AWS Lambda) call `app.fetch(request)` directly.

```ts
const server = await app.listen({
  port: Number(process.env.PORT ?? 3000),
  hostname: '0.0.0.0',
});

console.log(`Listening on http://${server.hostname}:${server.port}`);
```

---

## 14. Security Headers, Rate Limiting & CSRF (@zee-js/security)

```bash
npm install @zee-js/security
```

```ts
import { Zee } from '@zee-js/zee';
import { securityHeaders, rateLimit, csrf } from '@zee-js/security';

const app = new Zee()
  // 1. Security Headers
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
  // 2. Memory-Bucket Rate Limiter
  .use(
    rateLimit({
      windowMs: 60 * 1000,
      max: 100, // 100 requests per minute
      trustProxy: true,
    })
  )
  // 3. Double-Submit HMAC CSRF Protection
  .use(
    csrf({
      secret: process.env.CSRF_SECRET!,
      sameSite: 'lax',
    })
  );
```

---

## 15. CORS Configuration (@zee-js/cors)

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
    maxAge: 86400, // 24 hours preflight cache
  })
);
```

---

## 16. Authentication, JWT & RBAC (@zee-js/auth)

```bash
npm install @zee-js/auth
```

```ts
import { Zee } from '@zee-js/zee';
import { jwt, rbac, session } from '@zee-js/auth';

const app = new Zee()
  // Web Crypto HMAC JWT
  .use(
    jwt({
      secret: process.env.JWT_SECRET!,
      algorithm: 'HS256',
      expiresInSec: 7200,
    })
  )
  // RBAC Macro Provider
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

---

## 17. Database & Caching (@zee-js/db)

```bash
npm install @zee-js/db
```

### Dual-Runtime SQLite with Nested Transactions

```ts
import { Zee } from '@zee-js/zee';
import { sqlitePlugin } from '@zee-js/db';

const app = new Zee()
  .use(
    sqlitePlugin({
      filename: 'app.db',
      wal: true,
      migrate(db) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS accounts (
            id TEXT PRIMARY KEY,
            balance INTEGER NOT NULL
          );
        `);
      },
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

---

## 18. WebSockets & Topic Pub-Sub (@zee-js/ws)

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
      const room = socket.data.params.roomId;
      socket.publish(room, msg);
    },
    close(socket) {
      const room = socket.data.params.roomId;
      socket.unsubscribe(room);
    },
  })
);

await app.listen(3000);
```

---

## 19. OpenAPI 3.1 & Interactive Docs (@zee-js/openapi)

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
        description: 'Microservice documentation automatically generated by Zee.',
      },
    })
  )
  .get('/charge/:id', ({ params }) => ({ id: params.id, amount: 2500 }), {
    detail: { summary: 'Get charge status by ID' },
    params: t.Object({ id: t.String() }),
  });
```

---

## 20. Static Asset Serving (@zee-js/static)

```bash
npm install @zee-js/static
```

```ts
import { Zee } from '@zee-js/zee';
import { staticPlugin } from '@zee-js/static';

const app = new Zee().use(
  staticPlugin({
    rootDir: './public',
    prefix: '/static',
    indexFile: 'index.html',
    spaFallback: true,
    etag: true,
    cacheControl: 'public, max-age=86400',
    dotFiles: 'ignore', // Blocks hidden files
  })
);
```

---

## 21. Testing Utilities (zee/testing)

```ts
import { test, expect } from 'bun:test';
import { Zee, t } from '@zee-js/zee';
import { testClient, testServer } from '@zee-js/zee/testing';

const app = new Zee()
  .get('/health', () => ({ ok: true }))
  .post('/echo', ({ body }) => body, {
    body: t.Object({ msg: t.String() }),
  });

test('Zero-socket client testing', async () => {
  const client = testClient(app);
  const res = await client.post('/echo', { body: { msg: 'hello' } });

  expect(res.status).toBe(200);
  expect(res.data).toEqual({ msg: 'hello' });
});

test('Live TCP server test', async () => {
  await using srv = await testServer(app);
  const res = await srv.fetch('/health');
  expect(res.status).toBe(200);
});
```

---

## 22. CLI Scaffolding & Route Inspection (@zee-js/cli)

```bash
# Scaffold new application
npx @zee-js/cli create my-service --template api

# Inspect registered routes in the terminal
npx zee routes src/index.ts
```

---

## 23. Production Deployment & Process Lifecycle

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

### Clean Graceful Shutdown

```ts
const server = await app.listen(process.env.PORT ?? 3000);

const shutdown = async (signal: string) => {
  console.log(`Received ${signal}, terminating gracefully...`);
  await app.stop();
  process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
```

---

## 24. Troubleshooting & FAQ

### 1. `Cannot find module 'zee' or its corresponding type declarations`
Ensure `tsconfig.json` contains:
```json
{
  "compilerOptions": {
    "module": "ESNext",
    "moduleResolution": "bundler"
  }
}
```

### 2. `CORS error: cannot combine credentials: true with wildcard origin '*'`
Browsers forbid `Access-Control-Allow-Origin: *` when `Access-Control-Allow-Credentials: true`. Provide an explicit string or array of allowed domains in your `@zee-js/cors` options.

### 3. `node:sqlite availability`
`node:sqlite` is stable in Node.js 22.5+. For Node 22.0–22.4, run with `node --experimental-sqlite`.

---

## 25. API Reference Summary

```ts
class Zee<Prefix, Context, Scopes> {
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

  // Server
  listen(portOrOptions): Promise<ZeeServer>;
  stop(): Promise<void>;
  fetch(request): Promise<Response>;
}
```
