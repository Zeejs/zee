<div align="center">

# ⚡ Zee

**Zero-dependency, end-to-end type-safe TypeScript backend framework for Bun, Node.js, and Edge runtimes.**

Built with **ElysiaJS** as its primary API reference — without external server adapter packages or `new Function()` JIT codegen.

<p>
  <a href="https://github.com/Zeejs/zee/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Zeejs/zee/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <a href="https://www.npmjs.com/org/zee-js"><img src="https://img.shields.io/badge/npm-%40zee--js%2Fzee-cb3837?style=flat-square&logo=npm" alt="npm packages" /></a>
  <a href="/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/core_dependencies-0-10b981?style=flat-square" alt="Zero Runtime Dependencies" />
  <img src="https://img.shields.io/badge/runtimes-Bun%20%7C%20Node.js%20%7C%20Edge-6366f1?style=flat-square" alt="Bun Node Edge" />
</p>

**[🌐 Website & Interactive Playground](https://zeejs.pages.dev)** · **[📖 Developer Guides](/docs/guides.md)** · **[🤖 AI Agent SKILL.md](/SKILL.md)** · **[📦 Packages](#ecosystem-packages)** · **[🤝 Contributing](/CONTRIBUTING.md)**

</div>

---

## Why Zee?

Write your routes, validation schemas, middleware, and plugins **once**. Zee runs the exact same TypeScript codebase natively across runtimes:

- **Zero Runtime Dependencies (`@zee-js/zee`)**: Hybrid radix router, lazy request context, cookie handling, built-in `t` JSON Schema builder, SSE streaming, and runtime adapters ship in one clean ESM package.
- **Co-Equal Bun, Node.js & Edge Execution**: Offloads eligible routes directly to C++ `Bun.serve({ routes })` on Bun, uses a zero-overhead `IncomingMessage` / `ServerResponse` fast path on Node.js (`20+`), and exposes presets for **Cloudflare Workers**, **Durable Objects**, **Deno**, **AWS Lambda**, and **Vercel Edge**.
- **End-to-End Type Safety Without Codegen**: Infers `params`, `query`, `headers`, `cookie`, `body`, status-mapped responses, and scoped plugins directly into `@zee-js/client` (`createClient` / `treaty`).
- **Standard Schema V1 & CSP-Safe Validation**: Use the built-in `t` builder, `@sinclair/typebox`, or Standard Schema (`zod`, Valibot, ArkType). Response serializers compile into plain closures—safe under `--disallow-code-generation-from-strings`.
- **Production-Ready Ecosystem**: Ships official packages for PostgreSQL (read replicas & advisory migrations), Cloudflare D1, multi-tier LRU/Redis/KV caching, JWT/session auth, WebSockets, OpenTelemetry, streaming uploads, compression, cron jobs, and CLI tooling.

---

## Quick Start

Install the core package:

```bash
npm install @zee-js/zee
# or
bun add @zee-js/zee
```

Or scaffold a complete project in seconds:

```bash
npx @zee-js/cli create my-api --template api
```

Create `src/index.ts`:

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

// Automatically selects Bun.serve() on Bun or node:http on Node.js
await app.listen(3000);
```

Run the exact same file on **Bun** or **Node.js**, or deploy to the **Edge**:

```bash
bun run src/index.ts
node --import tsx src/index.ts
```

```ts
// Cloudflare Workers / Pages / Vercel Edge / Deno / AWS Lambda
import { cloudflareWorkers } from '@zee-js/zee/edge';
export default cloudflareWorkers(app);
```

---

## Ecosystem Packages

All 14 workspace packages share consistent TypeScript inference, dual-runtime tests, and zero-bloat ESM + `.d.ts` builds:

| Package | Purpose | Highlights |
|---|---|---|
| [`@zee-js/zee`](/packages/zee) | **Core Engine** | `Zee`, `HybridRouter`, `t` schemas, `/bun`, `/node`, `/web`, `/edge`, `/testing` |
| [`@zee-js/client`](/packages/client) | **Typed RPC Client** | Zero-codegen `createClient` / `treaty`, status narrowing, SSE streams, cookie jar |
| [`@zee-js/db`](/packages/db) | **Database & Cache** | PostgreSQL (replicas, advisory migrations), D1, Drizzle/Kysely, SQLite, LRU/Redis/KV SWR cache |
| [`@zee-js/auth`](/packages/auth) | **Authentication** | Web Crypto HMAC JWTs, signed rolling sessions, SHA-256 API keys, RBAC macros |
| [`@zee-js/security`](/packages/security) | **Security** | CSP, HSTS, COOP/CORP headers, rate limiting, HMAC CSRF protection |
| [`@zee-js/cors`](/packages/cors) | **CORS** | Origin matching, credentials, and preflight handling |
| [`@zee-js/openapi`](/packages/openapi) | **API Docs** | OpenAPI 3.1.0 spec generator + built-in interactive HTML viewer |
| [`@zee-js/ws`](/packages/ws) | **WebSockets** | Unified `Bun.serve` pub-sub and RFC 6455 Node.js upgrades |
| [`@zee-js/observability`](/packages/observability) | **Telemetry** | OpenTelemetry OTLP (`app.trace()`), Prometheus `/metrics`, `/healthz` & `/readyz`, logger |
| [`@zee-js/static`](/packages/static) | **Static Assets** | Path-confined file serving with ETag `304`, Byte Ranges `206`, MIME types |
| [`@zee-js/upload`](/packages/upload) | **File Uploads** | Streaming `multipart/form-data` with memory, confined disk, and `onFile` backpressure |
| [`@zee-js/compression`](/packages/compression) | **Compression** | Zero-dep `br`, `gzip`, and `deflate` negotiation and streaming |
| [`@zee-js/cron`](/packages/cron) | **Scheduler & Jobs** | Lifecycle-bound cron jobs (`onStart`/`onStop`), overlap guards, background worker queue |
| [`@zee-js/cli`](/packages/cli) | **CLI Tooling** | `create`, `dev` watch server with route diffs, `db` migrations, `routes`, `check-compile` |

---

## Development & Verification

```bash
# Typecheck all packages, tests, and examples
npm run typecheck:packages

# Build ESM (.js) and declaration (.d.ts) outputs
npm run build:packages -- --clean

# Run the full test suite on both Node.js and Bun
npm run test:node
npm run test:bun

# Verify plain-ESM dist/ imports across all 14 packages
npm run verify:dist

# Run automated PR code quality & security review checks
npm run review:pr -- --strict
```

---

## Documentation

| Document | Description |
|---|---|
| [Website & Playground](https://zeejs.pages.dev) | Interactive playground, guides, lifecycle explorer, and package docs |
| [Developer Guides](/docs/guides.md) | Routing, validation, plugins, adapters, testing, and deployment |
| [Architecture Design Document](/docs/architecture-design-document.md) | Internal engine, router, and context memory design |
| [Architecture Decision Records](/docs/architecture-decision-records.md) | Key technical trade-offs and design rationales |
| [Compatibility & SemVer Policy](/docs/compatibility-and-semver.md) | Runtime guarantees and versioning commitments |
| [Benchmark Results](/docs/benchmark-results.md) | Reproducible Bun and Node.js benchmarks vs `elysia@1.4.32` |
| [Elysia Study Report](/docs/elysia-study-report.md) | Architectural study behind Zee's Elysia-aligned API |
| [Implementation Roadmap](/docs/roadmap.md) | Milestone history from research through `v0.2.0`+ |

---

## Open Source & Governance

- [Contributing Guide](/CONTRIBUTING.md) — Local setup, Elysia reference policy, and PR checklist
- [Code of Conduct](/CODE_OF_CONDUCT.md) — Contributor Covenant v2.1 community standards
- [Security Policy](/SECURITY.md) — Private vulnerability reporting and built-in security controls
- [Support Guide](/SUPPORT.md) — Where to ask questions, report bugs, and get help
- [Changelog](/CHANGELOG.md) — Release history following Semantic Versioning

## License

[MIT](/LICENSE) © Zee Contributors
