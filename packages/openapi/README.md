# @zee-js/openapi

OpenAPI `3.1.0` schema generator (`generateOpenAPISpec`) and interactive docs viewer (`openapi`) for **Zee**. Works with Zee `t`, `@sinclair/typebox`, and Standard Schema V1 libraries that emit JSON Schema (such as `zod` v4).

## Install

```bash
npm install @zee-js/openapi
```

## Quick Start

```ts
import { Zee, t } from '@zee-js/zee';
import { openapi } from '@zee-js/openapi';

const app = new Zee()
  .use(openapi({ info: { title: 'My API', version: '1.0.0' } }))
  .get('/users/:id', ({ params }) => ({ id: params.id }), {
    params: t.Object({ id: t.String() }),
  });
```

## Highlights

- **Zero separate schema maintenance**: Generates paths, parameter definitions, request bodies, and status-keyed response schemas directly from route definitions.
- **Built-in docs endpoint**: Serves an XSS-escaped Scalar/OpenAPI viewer alongside the JSON specification endpoint.

## License

MIT
