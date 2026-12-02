# @zee-js/client

End-to-end typed RPC client (`createClient` / `treaty`) for **Zee**. Consumes `typeof app` directly with zero code generation and zero runtime dependencies.

## Install

```bash
npm install @zee-js/client
```

## Quick Start

```ts
// server.ts
import { Zee, t } from '@zee-js/zee';

export const app = new Zee({ prefix: '/api' })
  .get('/health', () => ({ ok: true }))
  .get(
    '/users/:id',
    ({ params, query, status }) => {
      if (params.id === 0) return status(404, { message: 'User not found' });
      return { id: params.id, verbose: query.verbose ?? false };
    },
    {
      params: t.Object({ id: t.Numeric() }),
      query: t.Object({ verbose: t.Optional(t.BooleanString()) }),
      response: {
        200: t.Object({ id: t.Number(), verbose: t.Boolean() }),
        404: t.Object({ message: t.String() }),
      },
    }
  )
  .post(
    '/users',
    ({ body, status }) => status(201, { id: 1, name: body.name }),
    {
      body: t.Object({ name: t.String() }),
      response: {
        201: t.Object({ id: t.Number(), name: t.String() }),
      },
    }
  );

export type App = typeof app;
```

```ts
// client.ts
import { createClient } from '@zee-js/client';
import type { App } from './server';

const api = createClient<App>('http://localhost:3000');

const { data, error } = await api.api.users({ id: 42 }).get({
  query: { verbose: true },
});

if (error) {
  if (error.status === 404) {
    console.error(error.value.message);
  }
} else {
  console.log(data.id, data.verbose);
}

const created = await api.api.users.post({ name: 'Alice' });
```

## Highlights

- **HTTP or in-process**: Connect to a running URL (`createClient<App>('http://localhost:3000')`) or wrap a `Zee` instance directly (`createClient(app)`) for tests and SSR.
- **Status-narrowed unions**: Responses return `{ data, error, status, headers, response }`, narrowing `data` and `error.value` per HTTP status code.
- **Full protocol support**: Handles path parameters, optional params, wildcards, `FormData`/`Blob`, `text/event-stream` async iterators, an optional `cookieJar`, `$fetch`/`$url()`, and `onRequest`/`onResponse` hooks.

## License

MIT
