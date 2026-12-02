# @zee-js/zee

Core runtime engine, router, schema validator (`t`), and server adapters for **Zee**. Runs the same typed TypeScript code on **Bun**, **Node.js**, and Web Standard / Edge runtimes with zero runtime dependencies.

## Install

```bash
npm install @zee-js/zee
```

## Quick Start

```ts
import { Zee, t } from '@zee-js/zee';

const app = new Zee()
  .get('/health', () => ({ ok: true }))
  .get('/users/:id', ({ params }) => ({ id: params.id }), {
    params: t.Object({ id: t.String({ minLength: 1 }) }),
  });

await app.listen(3000);
```

## Highlights

- **Hybrid routing**: Exact static paths resolve via an O(1) lookup map; dynamic and wildcard routes use an iterative segment radix tree (`Static > Param > Wildcard`).
- **Dual-runtime fast paths**: Safe static, param, and mutation routes offload to `Bun.serve({ routes })` on Bun, while Node.js runs directly on `IncomingMessage` and `ServerResponse` with lazy `ctx.request` materialization.
- **Lazy context & helpers**: `query`, `headers`, `cookie`, and `set` stay unallocated until read. Includes `createResponse()` for custom MIME builders and extra `.fetch(request, ...args)` forwarding (`ctx.args`, `ctx.env`, `ctx.executionCtx`).
- **CSP-safe validation**: Supports the built-in `t` builder, Standard Schema V1 (`zod`, Valibot, ArkType), and `@sinclair/typebox`, compiling response serializers into plain closures without `eval` or `new Function()`.

## Subpath Exports

- `@zee-js/zee` — Core `Zee` class, `t`, `createResponse`, `compileJsonSerializer`, `compileResponseValidateSerializer`, `definePlugin`, error classes, and SSE helpers
- `@zee-js/zee/bun` — Bun HTTP server adapter
- `@zee-js/zee/node` — Node.js HTTP/HTTPS/HTTP2 adapter
- `@zee-js/zee/web` — Web Standard `fetch(request, ...args)` adapter
- `@zee-js/zee/edge` — Presets for Cloudflare Workers (including Durable Objects WebSocket Hibernation), Deno, AWS Lambda, and Vercel Edge
- `@zee-js/zee/schema` — Standalone `t` JSON Schema builder and validator
- `@zee-js/zee/testing` — `testClient()` and `testServer()` utilities

## License

MIT
