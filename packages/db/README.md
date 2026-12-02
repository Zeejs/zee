# @zee-js/db

Database and cache plugins for **Zee**, featuring dual-runtime SQLite (`bun:sqlite` and `node:sqlite`), nested `SAVEPOINT` transactions, SQL/TS migrations and seeds, a generic DB/ORM lifecycle wrapper (`databasePlugin`), and cache adapters (`MemoryCacheStore`, `createRedisCacheAdapter`).

## Install

```bash
npm install @zee-js/db
```

## Quick Start

```ts
import { Zee } from '@zee-js/zee';
import { sqlitePlugin } from '@zee-js/db';

const app = new Zee()
  .use(
    sqlitePlugin({
      filename: 'app.db',
      wal: true,
      migrationsDir: './migrations',
      seeds: './seeds',
    })
  )
  .get('/ping', ({ db }) => db.get('SELECT 1 AS ok'));
```

## Highlights

- **Single SQLite API across Bun and Node.js**: Uses `bun:sqlite` on Bun and `node:sqlite` on Node.js with identical query, parameter binding, and nested transaction methods.
- **Built-in migrations and seeds**: Tracks checksums in `_zee_migrations`, supports atomic `up`/`down`/`status` runs over `.sql` and `.ts` files, and pairs with `zee db` CLI generators.
- **ORM and cache lifecycle hooks**: `databasePlugin` manages connection health checks (`ping`) and clean pool shutdown on `app.stop()`.

## License

MIT
