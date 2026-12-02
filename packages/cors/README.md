# @zee-js/cors

Configurable CORS middleware and preflight handling plugin for **Zee**.

## Install

```bash
npm install @zee-js/cors
```

## Quick Start

```ts
import { Zee } from '@zee-js/zee';
import { cors } from '@zee-js/cors';

const app = new Zee()
  .use(cors({ origin: ['https://app.example'], credentials: true }))
  .get('/hello', () => ({ ok: true }));
```

## Highlights

- Handles `OPTIONS` preflight requests and caches them via `maxAge`.
- Supports static origin strings, allowlist arrays, RegExp matchers, and dynamic origin predicates.
- Rejects invalid `origin: '*'` + `credentials: true` configurations eagerly and sets `Vary: Origin` when matching dynamic origins.

## License

MIT
