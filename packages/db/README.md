# @zee-js/db

Dual-runtime SQLite (`bun:sqlite` / `node:sqlite` with nested `SAVEPOINT` transactions), generic database/ORM lifecycle adapter (`databasePlugin`), and cache plugin (`MemoryCacheStore`, `createRedisCacheAdapter`) for **Zee**.

```ts
import { Zee } from '@zee-js/zee';
import { sqlitePlugin } from '@zee-js/db';

const app = new Zee()
  .use(sqlitePlugin({ filename: ':memory:' }))
  .get('/ping', ({ db }) => db.get('SELECT 1 AS ok'));
```

## License

MIT
