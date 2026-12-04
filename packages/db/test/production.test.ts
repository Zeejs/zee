import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee } from '@zee-js/zee';
import { cloudflareWorkers } from '@zee-js/zee/edge';
import { testClient, testServer } from '@zee-js/zee/testing';
import {
  MemoryCacheStore,
  cachePlugin,
  cacheResponsePlugin,
  createD1Client,
  createKvCacheAdapter,
  createPostgresClient,
  createPostgresMigrationRunner,
  createReadReplicaClient,
  createRedisCacheAdapter,
  createTieredCacheStore,
  d1Plugin,
  drizzlePlugin,
  kyselyPlugin,
  postgresPlugin,
  type D1DatabaseLike,
  type D1PreparedStatement,
  type PgPoolLike,
  type RedisLikeClient,
} from '@zee-js/db';

function createMockPgPool() {
  const executedSql: string[] = [];
  const appliedMigrations = new Map<string, { id: string; name: string; checksum: string | null; applied_at: string }>();
  const rows = new Map<number, string>();
  let nextId = 1;
  let transientFailuresRemaining = 0;
  let forceDown = false;

  const runSql = async <T>(
    sql: string,
    params: unknown[] = [],
    txBuffer?: Map<number, string>,
    savepoints?: Map<string, Map<number, string>>
  ): Promise<{ rows: T[]; rowCount: number }> => {
    executedSql.push(sql.trim());
    if (forceDown) {
      throw Object.assign(new Error('connection failure'), { code: '08006' });
    }
    if (transientFailuresRemaining > 0) {
      transientFailuresRemaining -= 1;
      throw Object.assign(new Error('serialization failure'), { code: '40001' });
    }

    const trimmed = sql.trim();
    if (trimmed === 'SELECT 1 AS ok') {
      return { rows: [{ ok: 1 } as T], rowCount: 1 };
    }
    if (trimmed.startsWith('SELECT pg_advisory_xact_lock')) {
      return { rows: [{ pg_advisory_xact_lock: '' } as T], rowCount: 1 };
    }
    if (trimmed.startsWith('CREATE TABLE IF NOT EXISTS _zee_migrations')) {
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('SELECT id, name, checksum')) {
      return {
        rows: [...appliedMigrations.values()] as T[],
        rowCount: appliedMigrations.size,
      };
    }
    if (trimmed.startsWith('INSERT INTO _zee_migrations')) {
      const [id, name, checksum, applied_at] = params as [string, string, string | null, string];
      appliedMigrations.set(id, { id, name, checksum, applied_at });
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith('DELETE FROM _zee_migrations')) {
      const [id] = params as [string];
      const deleted = appliedMigrations.delete(id) ? 1 : 0;
      return { rows: [], rowCount: deleted };
    }

    const targetMap = txBuffer ?? rows;
    if (trimmed.startsWith('SAVEPOINT ')) {
      const spName = trimmed.slice('SAVEPOINT '.length);
      savepoints?.set(spName, new Map(targetMap));
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('ROLLBACK TO SAVEPOINT ')) {
      const spName = trimmed.slice('ROLLBACK TO SAVEPOINT '.length);
      const snapshot = savepoints?.get(spName);
      if (snapshot && txBuffer) {
        txBuffer.clear();
        for (const [k, v] of snapshot.entries()) txBuffer.set(k, v);
      }
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('RELEASE SAVEPOINT ')) {
      const spName = trimmed.slice('RELEASE SAVEPOINT '.length);
      savepoints?.delete(spName);
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('INSERT INTO items')) {
      const id = nextId++;
      targetMap.set(id, String(params[0] ?? ''));
      return {
        rows: [{ id, name: String(params[0] ?? '') } as T],
        rowCount: 1,
      };
    }
    if (trimmed.startsWith('SELECT * FROM items')) {
      const out = [...targetMap.entries()].map(([id, name]) => ({ id, name }));
      return { rows: out as T[], rowCount: out.length };
    }
    return { rows: [], rowCount: 0 };
  };

  let closed = false;
  const pool: PgPoolLike = {
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      return runSql<T>(sql, params);
    },
    async connect() {
      const txBuffer = new Map(rows);
      const savepoints = new Map<string, Map<number, string>>();
      return {
        async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
          const trimmed = sql.trim();
          if (trimmed === 'BEGIN' || trimmed.startsWith('SET LOCAL')) {
            executedSql.push(trimmed);
            return { rows: [], rowCount: 0 };
          }
          if (trimmed === 'COMMIT') {
            executedSql.push(trimmed);
            rows.clear();
            for (const [k, v] of txBuffer.entries()) rows.set(k, v);
            return { rows: [], rowCount: 0 };
          }
          if (trimmed === 'ROLLBACK') {
            executedSql.push(trimmed);
            txBuffer.clear();
            return { rows: [], rowCount: 0 };
          }
          return runSql<T>(sql, params, txBuffer, savepoints);
        },
        release() {},
      };
    },
    async end() {
      closed = true;
    },
  };

  return {
    pool,
    executedSql,
    rows,
    setTransientFailures(n: number) {
      transientFailuresRemaining = n;
    },
    setDown(down: boolean) {
      forceDown = down;
    },
    isClosed() {
      return closed;
    },
  };
}

describe('@zee-js/db production features', () => {
  it('supports PostgreSQL transient retries, nested savepoints, read replicas, and advisory-locked migrations', async () => {
    const primaryMock = createMockPgPool();
    const replicaMock = createMockPgPool();

    primaryMock.setTransientFailures(2);
    const primary = await createPostgresClient({
      client: primaryMock.pool,
      retry: { maxRetries: 3, baseDelayMs: 5, maxDelayMs: 20 },
      statementTimeoutMs: 2500,
    });

    // Retries 2 serialization failures before succeeding
    const pingOk = await primary.query<{ ok: number }>('SELECT 1 AS ok');
    assert.deepEqual(pingOk, [{ ok: 1 }]);

    // Nested savepoint transaction
    await primary.transaction(async (outer) => {
      await outer.run('INSERT INTO items (name) VALUES ($1)', ['kept']);
      try {
        await outer.transaction(async (inner) => {
          await inner.run('INSERT INTO items (name) VALUES ($1)', ['reverted']);
          throw new Error('abort inner savepoint');
        });
      } catch {
        // expected inner rollback
      }
    });
    const stored = await primary.query<{ id: number; name: string }>('SELECT * FROM items');
    assert.deepEqual(stored, [{ id: 1, name: 'kept' }]);

    // Read replica routing + automatic fallback to primary when replica is down
    const replicaClient = await createPostgresClient({
      client: replicaMock.pool,
      retry: false,
    });
    const routed = createReadReplicaClient({
      primary,
      replicas: [replicaClient],
      fallbackToPrimary: true,
    });

    await routed.query('SELECT * FROM items');
    assert.ok(replicaMock.executedSql.includes('SELECT * FROM items'));

    replicaMock.setDown(true);
    const fallbackRows = await routed.query<{ id: number; name: string }>('SELECT * FROM items');
    assert.equal(fallbackRows.length, 1);

    const health = await routed.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.replicaCount, 1);
    assert.equal(health.healthyReplicas, 0);

    // Advisory-locked migrations
    const runner = createPostgresMigrationRunner(primary, {
      migrations: [
        {
          id: '001_init',
          name: 'init',
          async up(db) {
            await db.exec('CREATE TABLE IF NOT EXISTS items (id SERIAL, name TEXT)');
          },
          async down(db) {
            await db.exec('DROP TABLE IF EXISTS items');
          },
        },
      ],
    });
    const up = await runner.up();
    assert.deepEqual(up.applied, ['001_init']);
    assert.ok(primaryMock.executedSql.some((s) => s.includes('pg_advisory_xact_lock')));
    const down = await runner.down();
    assert.deepEqual(down.reverted, ['001_init']);

    await routed.close();
  });

  it('supports postgresPlugin with autoTransaction commit/rollback across HTTP requests', async () => {
    const primaryMock = createMockPgPool();
    const app = new Zee()
      .use(
        postgresPlugin({
          client: primaryMock.pool,
          autoTransaction: true,
        })
      )
      .post('/items/:name', async ({ params, dbTx }) => {
        if (params.name === 'boom') {
          await dbTx.run('INSERT INTO items (name) VALUES ($1)', ['rolled-back']);
          throw new Error('fail request');
        }
        return dbTx.get('INSERT INTO items (name) VALUES ($1)', [params.name]);
      })
      .get('/items', ({ db }) => db.query('SELECT * FROM items'));

    const srv = await testServer(app);
    try {
      const okRes = await srv.fetch('/items/alpha', { method: 'POST' });
      assert.equal(okRes.status, 200);

      const errRes = await srv.fetch('/items/boom', { method: 'POST' });
      assert.equal(errRes.status, 500);

      const listRes = await srv.fetch('/items');
      assert.equal(listRes.status, 200);
      assert.deepEqual(await listRes.json(), [{ id: 1, name: 'alpha' }]);
    } finally {
      await srv.stop(true);
    }
  });

  it('supports Cloudflare D1 plugin, Drizzle ORM, and Kysely lifecycle plugins', async () => {
    const d1Rows = [{ id: 1, title: 'edge-row' }];
    const mockD1: D1DatabaseLike = {
      prepare(sql) {
        let bound: unknown[] = [];
        const stmt = {
          bind(...vals: unknown[]) {
            bound = vals;
            return stmt;
          },
          async first<T>() {
            return (sql.includes('SELECT 1') ? { ok: 1 } : d1Rows[0] ?? null) as T;
          },
          async all<T>() {
            return { results: d1Rows as T[], success: true };
          },
          async run<T>() {
            return {
              results: [] as T[],
              success: true,
              meta: { changes: bound.length || 1, last_row_id: 2 },
            };
          },
        };
        return stmt;
      },
      async batch<T>(stmts: D1PreparedStatement[]) {
        return Promise.all(stmts.map((s) => s.all<T>()));
      },
      async exec() {
        return { count: 1, duration: 1 };
      },
    };

    const workerApp = new Zee()
      .use(d1Plugin({ binding: 'DB' }))
      .get('/d1', async ({ d1 }) => {
        const list = await d1.query<{ id: number; title: string }>('SELECT * FROM notes');
        const health = await d1.healthCheck();
        return { list, ok: health.ok };
      });

    const worker = cloudflareWorkers(workerApp);
    const workerRes = await worker.fetch(new Request('http://localhost/d1'), {
      DB: mockD1,
    });
    assert.equal(workerRes.status, 200);
    assert.deepEqual(await workerRes.json(), { list: d1Rows, ok: true });

    const directD1 = createD1Client(mockD1);
    const batchRes = await directD1.batch([{ sql: 'SELECT * FROM notes' }]);
    assert.equal(batchRes.length, 1);

    // Drizzle + Kysely plugins
    const events: string[] = [];
    const fakeDrizzle = {
      query: { users: { findMany: async () => [{ id: 1 }] } },
      $client: {
        async query() {
          events.push('drizzle:ping');
        },
        async end() {
          events.push('drizzle:end');
        },
      },
    };
    const fakeKysely = {
      async selectFrom() {
        return [];
      },
      async destroy() {
        events.push('kysely:destroy');
      },
    };

    const ormApp = new Zee()
      .use(drizzlePlugin({ db: fakeDrizzle, decoratorName: 'drizzle' }))
      .use(
        kyselyPlugin({
          db: fakeKysely,
          decoratorName: 'kysely',
          ping: () => {
            events.push('kysely:ping');
          },
        })
      )
      .get('/orm', async ({ drizzle }) => ({
        users: await drizzle.query.users.findMany(),
      }));

    const ormSrv = await testServer(ormApp);
    try {
      const res = await ormSrv.fetch('/orm');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { users: [{ id: 1 }] });
    } finally {
      await ormSrv.stop(true);
    }

    assert.deepEqual(events, [
      'drizzle:ping',
      'kysely:ping',
      'kysely:destroy',
      'drizzle:end',
    ]);
  });

  it('provides LRU eviction, stampede coalescing, SWR, tags, Redis circuit breaker, KV, tiered L1+L2, and HTTP cacheResponsePlugin', async () => {
    // 1. True LRU eviction
    const lru = new MemoryCacheStore({ maxEntries: 2, sweepIntervalMs: 0 });
    lru.set('a', '1');
    lru.set('b', '2');
    assert.equal(lru.get('a'), '1'); // touches 'a', so 'b' becomes LRU
    lru.set('c', '3'); // evicts 'b'
    assert.equal(lru.get('a'), '1');
    assert.equal(lru.get('b'), null);
    assert.equal(lru.get('c'), '3');
    assert.equal(lru.stats().evictions, 1);

    // 2. Single-flight stampede protection + SWR + tag invalidation
    let loaderRuns = 0;
    const app = new Zee()
      .use(cachePlugin({ store: lru }))
      .get('/stampede', async ({ cache }) => {
        const val = await cache.remember(
          'hot-key',
          { ttlMs: 5000, staleTtlMs: 5000, tags: ['catalog', 'featured'] },
          async () => {
            loaderRuns += 1;
            await new Promise((r) => setTimeout(r, 20));
            return { version: loaderRuns };
          }
        );
        return val;
      });

    const rpc = testClient(app);
    const concurrent = await Promise.all(
      Array.from({ length: 8 }, () => rpc.get('/stampede'))
    );
    assert.equal(loaderRuns, 1);
    for (const r of concurrent) {
      assert.deepEqual(r.data, { version: 1 });
    }

    // Tag invalidation removes 'hot-key'
    assert.equal(lru.invalidateTag('catalog'), 1);
    assert.equal(lru.get('hot-key'), null);

    // Stale-While-Revalidate returns stale value immediately and refreshes asynchronously
    const swrStore = new MemoryCacheStore({ sweepIntervalMs: 0 });
    const swrApp = new Zee()
      .use(cachePlugin({ store: swrStore }))
      .get('/swr', ({ cache }) =>
        cache.remember('swr-key', { ttlMs: 30, staleTtlMs: 2000 }, () => ({
          tick: ++loaderRuns,
        }))
      );
    const swrRpc = testClient(swrApp);
    const first = await swrRpc.get('/swr');
    assert.deepEqual(first.data, { tick: 2 });
    await new Promise((r) => setTimeout(r, 45)); // fresh TTL expired, inside staleTtlMs
    const staleServe = await swrRpc.get('/swr');
    assert.deepEqual(staleServe.data, { tick: 2 }); // served stale immediately
    await new Promise((r) => setTimeout(r, 20)); // background refresh completes
    const refreshed = await swrRpc.get('/swr');
    assert.deepEqual(refreshed.data, { tick: 3 });

    // 3. Redis adapter with tag invalidation + fail-open circuit breaker + Tiered L1/L2
    const redisKv = new Map<string, string>();
    const redisSets = new Map<string, Set<string>>();
    let redisFail = false;

    const fakeRedis: RedisLikeClient = {
      async get(k) {
        if (redisFail) throw new Error('ECONNREFUSED');
        return redisKv.get(k) ?? null;
      },
      async set(k, v) {
        if (redisFail) throw new Error('ECONNREFUSED');
        redisKv.set(k, v);
      },
      async del(k) {
        if (redisFail) throw new Error('ECONNREFUSED');
        if (Array.isArray(k)) {
          k.forEach((key) => {
            redisKv.delete(key);
            redisSets.delete(key);
          });
          return k.length;
        }
        redisKv.delete(k);
        redisSets.delete(k);
        return 1;
      },
      async sadd(k, ...members) {
        let set = redisSets.get(k);
        if (!set) {
          set = new Set();
          redisSets.set(k, set);
        }
        members.forEach((m) => set!.add(m));
      },
      async smembers(k) {
        return [...(redisSets.get(k) ?? [])];
      },
      async pexpire() {
        return 1;
      },
    };

    const l2Redis = createRedisCacheAdapter(fakeRedis, {
      keyPrefix: 'prod:',
      failOpen: true,
      failureThreshold: 2,
      cooldownMs: 5000,
    });
    const l1 = new MemoryCacheStore({ sweepIntervalMs: 0 });
    const tiered = createTieredCacheStore({ l1, l2: l2Redis, l1MaxTtlMs: 5000 });

    await tiered.set('user:1', '{"name":"Ada"}', { ttlMs: 10000, tags: ['users'] });
    // Clear L1 only -> read from L2 backfills L1
    l1.clear();
    assert.equal(await tiered.get('user:1'), '{"name":"Ada"}');
    assert.equal(l1.get('user:1'), '{"name":"Ada"}');
    // Tag invalidation purges both L1 and L2
    await tiered.invalidateTag?.('users');
    assert.equal(await tiered.get('user:1'), null);

    // Circuit breaker trips cleanly without throwing
    redisFail = true;
    assert.equal(await l2Redis.get('missing-1'), null);
    assert.equal(await l2Redis.get('missing-2'), null);
    assert.equal(l2Redis.stats().errors, 2);
    // Subsequent call short-circuits cleanly while open
    assert.equal(await l2Redis.get('missing-3'), null);
    assert.equal(l2Redis.stats().errors, 2);

    // 4. Cloudflare KV adapter clamps TTL >= 60s
    let kvLastTtl: number | undefined;
    const kvStore = createKvCacheAdapter({
      async get() {
        return null;
      },
      async put(_k, _v, opts) {
        kvLastTtl = opts?.expirationTtl;
      },
      async delete() {},
    });
    await kvStore.set('short', 'val', 5000);
    assert.equal(kvLastTtl, 60);

    // 5. HTTP cacheResponsePlugin (MISS -> HIT -> 304 ETag -> BYPASS)
    let routeHits = 0;
    const httpApp = new Zee()
      .use(
        cacheResponsePlugin({
          ttlMs: 30_000,
          skip: (req) => req.headers.has('authorization'),
        })
      )
      .get('/feed', () => ({ count: ++routeHits }));

    const httpClient = testClient(httpApp);
    const missRes = await httpClient.get('/feed');
    assert.equal(missRes.status, 200);
    assert.equal(missRes.headers.get('x-cache'), 'MISS');
    const etag = missRes.headers.get('etag');
    if (!etag) throw new Error('Expected ETag header on MISS response');

    const hitRes = await httpClient.get('/feed');
    assert.equal(hitRes.status, 200);
    assert.equal(hitRes.headers.get('x-cache'), 'HIT');
    assert.deepEqual(hitRes.data, { count: 1 });

    const notModRes = await httpClient.get('/feed', {
      headers: { 'if-none-match': etag },
    });
    assert.equal(notModRes.status, 304);

    const bypassRes = await httpClient.get('/feed', {
      headers: { authorization: 'Bearer tok' },
    });
    assert.equal(bypassRes.status, 200);
    assert.equal(bypassRes.headers.get('x-cache'), 'BYPASS');
    assert.deepEqual(bypassRes.data, { count: 2 });
  });
});
