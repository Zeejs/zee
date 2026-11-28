# zee

An original, **ElysiaJS-inspired**, high-performance TypeScript backend framework for **Bun** and **Node.js** with zero runtime dependencies.

## Installation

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

## Exports

- `@zee-js/zee` — Core `Zee` class, `t` schema builder, `definePlugin`, error classes, SSE helpers
- `@zee-js/zee/bun` — Bun HTTP server adapter
- `@zee-js/zee/node` — Node.js HTTP/HTTPS adapter
- `@zee-js/zee/web` — Web Standard `fetch()` adapter
- `@zee-js/zee/schema` — Standalone `t` JSON Schema builder & validator
- `@zee-js/zee/testing` — `testClient()` and `testServer()` testing utilities

## License

MIT
