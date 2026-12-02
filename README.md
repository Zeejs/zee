# Zee

Zee is a fast, type-safe TypeScript backend framework for **Bun**, **Node.js**, and Edge runtimes, built with ElysiaJS as its primary API reference and zero runtime dependencies in core.

🌐 **Website & Documentation**: [https://zeejs.pages.dev](https://zeejs.pages.dev)

Write your routes, validation schemas, and plugins once. Zee runs them natively on `Bun.serve`, Node.js `node:http`, or Web Fetch without requiring a separate server adapter package or `new Function()` code generation.

- **Zero Runtime Dependencies (`@zee-js/zee`)**: Routing, lazy request context, cookie handling, schema validation (`t`), SSE streaming, and runtime adapters ship in one ESM package.
- **Co-Equal Bun, Node.js & Edge Support**: Offloads safe static and dynamic routes to `Bun.serve({ routes })`, runs a direct `IncomingMessage` / `ServerResponse` fast path on Node.js, and exposes presets for Cloudflare Workers, Deno, AWS Lambda, and Vercel Edge.
- **End-to-End Type Safety**: Infers params, query, headers, cookies, bodies, status-mapped responses, and scoped plugins from route definitions—and shares those contracts directly with `@zee-js/client` without codegen.
- **Standard Schema & CSP-Safe Validation**: Ships with the built-in `t` JSON Schema builder plus first-class `@sinclair/typebox` and Standard Schema V1 (`zod`, Valibot, ArkType) support, compiling response validators into plain closures safe under `--disallow-code-generation-from-strings`.

---

## Packages

| Package | Description |
|---|---|
| `@zee-js/zee` | Core engine, `t` schema builder, adapters (`/bun`, `/node`, `/web`, `/edge`), and testing helpers (`/testing`) |
| `@zee-js/client` | Zero-codegen typed RPC client (`createClient` / `treaty`) with status narrowing, SSE streams, and cookie jar |
| `@zee-js/cors` | Configurable CORS middleware and preflight handling |
| `@zee-js/security` | Security headers (CSP, HSTS, COOP/CORP), rate limiting, and HMAC CSRF protection |
| `@zee-js/auth` | Web Crypto HMAC JWTs, signed rolling sessions, SHA-256 API keys, and RBAC macros |
| `@zee-js/openapi` | OpenAPI 3.1.0 spec generator and built-in HTML docs viewer |
| `@zee-js/ws` | Unified WebSocket plugin backed by `Bun.serve` pub-sub on Bun and RFC 6455 upgrades on Node.js |
| `@zee-js/observability` | OpenTelemetry OTLP exporter (`app.trace()`), Prometheus `/metrics`, `/healthz` & `/readyz` probes, structured logger, and `Server-Timing` |
| `@zee-js/static` | Confined static file server with ETag `304`, Byte Ranges `206`, MIME detection, and symlink guards |
| `@zee-js/upload` | Streaming `multipart/form-data` parser with memory, confined disk, and custom `onFile` modes |
| `@zee-js/compression` | Zero-dependency HTTP compression (`br`, `gzip`, `deflate`) with `Accept-Encoding` negotiation and streaming |
| `@zee-js/cron` | Lifecycle-bound cron scheduler (`onStart`/`onStop`), overlap prevention, and bounded background job queue |
| `@zee-js/db` | Dual-runtime SQLite (`bun:sqlite` / `node:sqlite`), migration and seed runner, DB/ORM wrapper, and Memory/Redis cache |
| `@zee-js/cli` | Project scaffolding (`create`), watch server with route diffs (`dev`), DB CLI (`db`), route inspector (`routes`), and `check-compile` |

---

## Quick Start

```bash
npm install @zee-js/zee
```

```ts
import { Zee, t } from '@zee-js/zee';

const app = new Zee()
  .get('/health', () => ({ ok: true }))
  .post(
    '/users/:id',
    ({ params, query, body, set }) => {
      set.status = 201;
      return {
        id: params.id,
        verbose: query.verbose ?? false,
        name: body.name,
      };
    },
    {
      params: t.Object({ id: t.Numeric() }),
      query: t.Object({ verbose: t.Optional(t.BooleanString()) }),
      body: t.Object({ name: t.String({ minLength: 1 }) }),
      response: {
        201: t.Object({
          id: t.Number(),
          verbose: t.Boolean(),
          name: t.String(),
        }),
      },
    }
  );

// Automatically uses Bun.serve() on Bun or node:http on Node.js
await app.listen(3000);
```

Run the exact same file on either runtime:

```bash
bun run src/index.ts
node --import tsx src/index.ts
```

Or scaffold a new project from a template:

```bash
npx @zee-js/cli create my-api --template api
```

---

## Documentation

- [Developer Guides](/docs/guides.md)
- [Compatibility & SemVer Policy](/docs/compatibility-and-semver.md)
- [Architecture Design Document](/docs/architecture-design-document.md)
- [Architecture Decision Records](/docs/architecture-decision-records.md)
- [Elysia Study Report](/docs/elysia-study-report.md)
- [Benchmark Results](/docs/benchmark-results.md)
- [Security Policy](/SECURITY.md)
- [Contributing Guide](/CONTRIBUTING.md)
- [Changelog](/CHANGELOG.md)

---

## License

MIT © Zee Contributors
