# @zee-js/cors

CORS middleware and preflight handling plugin for **Zee**.

```ts
import { Zee } from '@zee-js/zee';
import { cors } from '@zee-js/cors';

const app = new Zee()
  .use(cors({ origin: ['https://app.example'], credentials: true }))
  .get('/hello', () => ({ ok: true }));
```

## License

MIT
