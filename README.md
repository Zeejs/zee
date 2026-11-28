# Zee

An original, **ElysiaJS-inspired**, high-performance TypeScript backend framework built for **Bun** and **Node.js**.

- **Zero Runtime Dependencies (`@zee-js/zee`)**: Core router, lazy context, cookie serialization, schema validator (`t`), Standard Schema V1 integration, SSE streaming, and runtime adapters in one clean ESM package.
- **Dual-Runtime Parity**: Runs the same application code natively on **Bun** (`Bun.serve`) and **Node.js** (`node:http` / `node:https`), plus edge/serverless runtimes via `@zee-js/zee/web` (`app.fetch(Request)`).
- **Strong Type Inference**: End-to-end inference across route params, query, headers, cookies, body, response status maps, `.derive()`, `.resolve()`, `.state()`, `.decorate()`, `.guard()`, `.group()`, and `.macro()`.
- **Validation First**: Built-in `t` JSON Schema builder + runtime validator, first-class `@sinclair/typebox`, and Standard Schema V1 (`~standard`) support for `zod` and compatible libraries.
- **CSP-Safe High Performance**: O(1) static route map + zero-allocation radix tree + precompiled sync-first closure pipeline (`new Function`-free, safe under `--disallow-code-generation-from-strings`).

---

## Packages

| Package | Description |
|---|---|
| `@zee-js/zee` | Core engine, `t` schema builder, adapters (`@zee-js/zee/bun`, `@zee-js/zee/node`, `@zee-js/zee/web`), testing (`@zee-js/zee/testing`) |
| `@zee-js/cors` | Configurable CORS middleware & preflight handling |
| `@zee-js/security` | Security headers (CSP, HSTS, COOP/CORP), rate limiting, HMAC CSRF protection |
| `@zee-js/auth` | Web Crypto HMAC JWT, signed sessions (`rolling` TTL support), SHA-256 API keys, RBAC macros |
| `@zee-js/openapi` | OpenAPI 3.1.0 spec generator & built-in HTML docs viewer |
| `@zee-js/ws` | Unified WebSocket plugin (`Bun.serve` native pub-sub + RFC 6455 Node.js upgrade bridge) |
| `@zee-js/observability` | Request ID propagation, structured JSON logger with redaction, `Server-Timing` trace integration |
| `@zee-js/static` | Confined static asset server with ETag `304`, Byte Ranges `206`, MIME detection, and symlink guards |
| `@zee-js/db` | Dual-runtime SQLite (`bun:sqlite` / `node:sqlite` + nested savepoints), DB/ORM lifecycle wrapper, Memory/Redis cache |
| `@zee-js/cli` | `@zee-js/zee` & `create-zee` CLI scaffolding (`basic`, `modular`, `api`) and route inspection |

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

// Starts Bun.serve() on Bun or node:http on Node.js automatically
await app.listen(3000);
```

Run identically on either runtime:

```bash
bun run src/index.ts
node --import tsx src/index.ts
```

Or scaffold a new project:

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
