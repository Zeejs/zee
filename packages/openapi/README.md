# @zee-js/openapi

OpenAPI `3.1.0` specification generator (`generateOpenAPISpec`) and built-in XSS-safe docs UI (`openapi`) for **Zee**, supporting Zee `t`, `@sinclair/typebox`, and Standard Schema V1 JSON Schema (`zod` v4).

```ts
import { Zee, t } from '@zee-js/zee';
import { openapi } from '@zee-js/openapi';

const app = new Zee()
  .use(openapi({ info: { title: 'My API', version: '1.0.0' } }))
  .get('/users/:id', ({ params }) => ({ id: params.id }), {
    params: t.Object({ id: t.String() }),
  });
```

## License

MIT
