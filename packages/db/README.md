# @zee-js/db

Production-grade database and caching plugins for **Zee**, supporting **PostgreSQL** (with read replicas, retries, nested savepoints, and advisory-locked migrations), **Cloudflare D1**, **Drizzle ORM / Kysely**, dual-runtime **SQLite**, and **multi-tier LRU / Redis / Cloudflare KV caching** with stampede protection, Stale-While-Revalidate (SWR), and tag invalidation.

## Install

```bash
npm install @zee-js/db
```

## Quick Start

### PostgreSQL with Read Replicas & Advisory-Locked Migrations

```ts
import { Zee } from '@zee-js/zee';
import { postgresPlugin } from '@zee-js/db';

const app = new Zee()
  .use(
    postgresPlugin({
      url: process.env.DATABASE_URL,
      maxConnections: 20,
      statementTimeoutMs: 5000,
      migrationsDir: './migrations',
      readReplicas: [{ url: process.env.READ_REPLICA_URL }],
    })
  )
  .get('/users', ({ db }) => db.query('SELECT id, name FROM users'))
  .post('/users', ({ db, body }) =>
    db.transaction(async (tx) => {
      return tx.get('INSERT INTO users (name) VALUES ($1) RETURNING *', [body.name]);
    })
  );
```

### Multi-Tier Cache (L1 LRU + L2 Redis) with SWR & Tag Invalidation

```ts
import {
  cachePlugin,
  cacheResponsePlugin,
  createRedisCacheAdapter,
  createTieredCacheStore,
  MemoryCacheStore,
} from '@zee-js/db';

const store = createTieredCacheStore({
  l1: new MemoryCacheStore({ maxEntries: 5000 }),
  l2: createRedisCacheAdapter(redisClient, {
    keyPrefix: 'myapp:',
    failOpen: true,
  }),
  l1MaxTtlMs: 15_000,
});

const app = new Zee()
  .use(cachePlugin({ store }))
  .use(cacheResponsePlugin({ store, ttlMs: 30_000, staleTtlMs: 60_000 }))
  .get('/catalog', ({ cache }) =>
    cache.remember(
      'catalog:featured',
      { ttlMs: 60_000, staleTtlMs: 120_000, tags: ['catalog'] },
      () => loadFeaturedCatalog()
    )
  )
  .post('/catalog/purge', async ({ cache }) => {
    const removed = await cache.invalidateTag('catalog');
    return { purged: removed };
  });
```

### Cloudflare Workers D1 & KV

```ts
import { Zee } from '@zee-js/zee';
import { cloudflareWorkers } from '@zee-js/zee/edge';
import { d1Plugin } from '@zee-js/db';

const app = new Zee()
  .use(d1Plugin({ binding: 'DB' }))
  .get('/items', ({ d1 }) => d1.query('SELECT * FROM items'));

export default cloudflareWorkers(app);
```

### Drizzle ORM & Kysely

```ts
import { drizzlePlugin, kyselyPlugin } from '@zee-js/db';

app.use(drizzlePlugin({ db: drizzleInstance }));
// or
app.use(kyselyPlugin({ db: kyselyInstance }));
```

## License

MIT
