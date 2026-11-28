import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee, t } from '@zee-js/zee';
import { testClient, testServer } from '@zee-js/zee/testing';
import {
  MemoryCacheStore,
  cachePlugin,
  createRedisCacheAdapter,
  databasePlugin,
  sqlitePlugin,
} from '@zee-js/db';

describe('@zee-js/db', () => {
  it('runs dual-runtime sqlitePlugin queries, transactions, parameterized bindings, and closes on stop', async () => {
    const app = new Zee()
      .use(
        sqlitePlugin({
          filename: ':memory:',
          migrate(db) {
            db.exec(
              'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE)'
            );
          },
        })
      )
      .post(
        '/users',
        ({ body, db }) => {
          return db.transaction((tx) => {
            const res = tx.run('INSERT INTO users (name) VALUES (?)', body.name);
            return tx.get<{ id: number; name: string }>(
              'SELECT id, name FROM users WHERE id = ?',
              Number(res.lastInsertRowid)
            );
          });
        },
        { body: t.Object({ name: t.String({ minLength: 1 }) }) }
      )
      .get('/users', ({ db }) =>
        db.query<{ id: number; name: string }>('SELECT id, name FROM users ORDER BY id ASC')
      );

    const srv = await testServer(app);
    try {
      // Malicious SQL payload is safely treated as literal parameter data
      const malicious = "alice'); DROP TABLE users; --";
      const rCreate = await srv.fetch('/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: malicious }),
      });
      assert.equal(rCreate.status, 200);
      const created = (await rCreate.json()) as { id: number; name: string };
      assert.equal(created.name, malicious);

      const rList = await srv.fetch('/users');
      assert.equal(rList.status, 200);
      const rows = (await rList.json()) as Array<{ id: number; name: string }>;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.name, malicious);
    } finally {
      await srv.stop(true);
    }
  });

  it('supports generic databasePlugin with ping, request-scoped session, and close hooks', async () => {
    const events: string[] = [];
    const fakePool = {
      async ping() {
        events.push('ping');
      },
      async query(sql: string) {
        return { sql };
      },
      async end() {
        events.push('close');
      },
    };

    const app = new Zee()
      .use(
        databasePlugin({
          name: 'pg-pool',
          client: fakePool,
          ping: (pool) => pool.ping(),
          close: (pool) => pool.end(),
          beginRequest: async (_pool, ctx) => {
            events.push(`begin:${ctx.path}`);
            return { txId: 'tx-1' };
          },
          endRequest: async (tx) => {
            events.push(`end:${tx.txId}`);
          },
        })
      )
      .get('/check', async ({ db, dbSession }) => ({
        query: await db.query('SELECT 1'),
        txId: dbSession.txId,
      }));

    const srv = await testServer(app);
    try {
      const res = await srv.fetch('/check');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        query: { sql: 'SELECT 1' },
        txId: 'tx-1',
      });
      await new Promise((r) => setTimeout(r, 15));
    } finally {
      await srv.stop(true);
    }

    assert.ok(events.includes('ping'));
    assert.ok(events.includes('begin:/check'));
    assert.ok(events.includes('end:tx-1'));
    assert.ok(events.includes('close'));
  });

  it('caches values with TTL in MemoryCacheStore and Redis adapter', async () => {
    let loaderCalls = 0;
    const memStore = new MemoryCacheStore({ maxEntries: 50, sweepIntervalMs: 0 });
    const app = new Zee()
      .use(cachePlugin({ store: memStore }))
      .get('/compute', async ({ cache }) => {
        const data = await cache.remember('answer', 5000, () => {
          loaderCalls += 1;
          return { value: 42 };
        });
        return { ...data, loaderCalls };
      });

    const client = testClient(app);
    assert.deepEqual((await client.get('/compute')).data, { value: 42, loaderCalls: 1 });
    assert.deepEqual((await client.get('/compute')).data, { value: 42, loaderCalls: 1 });

    // Redis adapter test with mock client
    const kv = new Map<string, string>();
    let lastPxArg: unknown[] = [];
    const redisAdapter = createRedisCacheAdapter(
      {
        async get(k) {
          return kv.get(k) ?? null;
        },
        async set(k, v, ...args) {
          kv.set(k, v);
          lastPxArg = args;
        },
        async del(k) {
          kv.delete(k);
        },
      },
      { keyPrefix: 'app:' }
    );
    await redisAdapter.set('session', '{"ok":true}', 1500);
    assert.deepEqual(lastPxArg, ['PX', 1500]);
    assert.equal(await redisAdapter.get('session'), '{"ok":true}');
    await redisAdapter.delete('session');
    assert.equal(await redisAdapter.get('session'), null);
  });

  it('supports nested sqlite transactions via savepoints (commit, inner rollback, outer rollback)', async () => {
    const app = new Zee()
      .use(
        sqlitePlugin({
          filename: ':memory:',
          migrate(db) {
            db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL)');
          },
        })
      )
      .post('/tx-test', ({ db }) => {
        // Outer transaction inserts 'outer-1', inner rolls back 'inner-abort', second inner commits 'inner-ok'
        db.transaction((outer) => {
          outer.run('INSERT INTO items (label) VALUES (?)', 'outer-1');
          try {
            outer.transaction((inner) => {
              inner.run('INSERT INTO items (label) VALUES (?)', 'inner-abort');
              throw new Error('rollback inner only');
            });
          } catch {
            // caught inner savepoint rollback; outer continues
          }
          outer.transaction((innerOk) => {
            innerOk.run('INSERT INTO items (label) VALUES (?)', 'inner-ok');
          });
        });

        // Outer rollback also rolls back committed inner savepoints
        try {
          db.transaction((outerFail) => {
            outerFail.transaction((innerChild) => {
              innerChild.run('INSERT INTO items (label) VALUES (?)', 'never-persisted');
            });
            throw new Error('abort entire outer tx');
          });
        } catch {
          // expected outer rollback
        }

        return db.query<{ label: string }>('SELECT label FROM items ORDER BY id ASC');
      });

    const srv = await testServer(app);
    try {
      const res = await srv.fetch('/tx-test', { method: 'POST' });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), [
        { label: 'outer-1' },
        { label: 'inner-ok' },
      ]);
    } finally {
      await srv.stop(true);
    }
  });
});

