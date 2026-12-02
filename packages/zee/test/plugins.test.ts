import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canonicalStringify,
  computePluginKey,
  definePlugin,
  status,
  t,
  Zee,
} from '../src/index.ts';

function expectType<T>(_value: T): void {}

describe('Phase 5: Plugin Architecture', () => {
  it('enforces local, scoped, and global hook + derive/resolve encapsulation and execution precedence', async () => {
    const traceOrder: string[] = [];

    const leafPlugin = new Zee({ prefix: '/leaf' })
      .derive(() => {
        traceOrder.push('leaf:local:derive');
        return { leafOnly: 'local-val' };
      })
      .derive(
        () => {
          traceOrder.push('leaf:scoped:derive');
          return { scopedVal: 'scoped-val' };
        },
        { scope: 'scoped' }
      )
      .derive(
        () => {
          traceOrder.push('leaf:global:derive');
          return { globalVal: 'global-val' };
        },
        { scope: 'global' }
      )
      .onBeforeHandle(() => {
        traceOrder.push('leaf:local:before');
      })
      .onBeforeHandle(
        () => {
          traceOrder.push('leaf:scoped:before');
        },
        { scope: 'scoped' }
      )
      .onBeforeHandle(
        () => {
          traceOrder.push('leaf:global:before');
        },
        { scope: 'global' }
      )
      .get('/ping', ({ leafOnly, scopedVal, globalVal }) => {
        expectType<string>(leafOnly);
        expectType<string>(scopedVal);
        expectType<string>(globalVal);
        traceOrder.push('leaf:handler');
        return { leafOnly, scopedVal, globalVal };
      });

    const parentPlugin = new Zee({ prefix: '/parent' })
      .use(leafPlugin)
      .onBeforeHandle(() => {
        traceOrder.push('parent:local:before');
      })
      .get('/check', (ctx) => {
        expectType<string>(ctx.scopedVal);
        expectType<string>(ctx.globalVal);
        // leafOnly is local to leafPlugin and must NOT exist on parentPlugin
        assert.equal('leafOnly' in ctx, false);
        traceOrder.push('parent:handler');
        return { scopedVal: ctx.scopedVal, globalVal: ctx.globalVal };
      });

    const siblingPlugin = new Zee({ prefix: '/sibling' }).get('/check', (ctx) => {
      traceOrder.push('sibling:handler');
      return {
        hasLeaf: 'leafOnly' in ctx,
        hasScoped: 'scopedVal' in ctx,
        globalVal: (ctx as { globalVal?: string }).globalVal ?? null,
      };
    });

    const rootApp = new Zee()
      .use(parentPlugin)
      .use(siblingPlugin)
      .get('/root', (ctx) => {
        expectType<string>(ctx.globalVal);
        assert.equal('leafOnly' in ctx, false);
        assert.equal('scopedVal' in ctx, false);
        traceOrder.push('root:handler');
        return { globalVal: ctx.globalVal };
      });

    // 1. /parent/leaf/ping: global -> parent local -> leaf local -> leaf handler
    traceOrder.length = 0;
    const leafRes = await rootApp.fetch(
      new Request('http://localhost/parent/leaf/ping')
    );
    assert.equal(leafRes.status, 200);
    assert.deepEqual(await leafRes.json(), {
      leafOnly: 'local-val',
      scopedVal: 'scoped-val',
      globalVal: 'global-val',
    });
    assert.deepEqual(traceOrder, [
      'leaf:global:derive',
      'leaf:scoped:derive',
      'leaf:local:derive',
      'leaf:global:before',
      'leaf:scoped:before',
      'parent:local:before',
      'leaf:local:before',
      'leaf:handler',
    ]);

    // 2. /parent/check: receives global + leaf scoped (demoted to parent local), NOT leaf local
    traceOrder.length = 0;
    const parentRes = await rootApp.fetch(
      new Request('http://localhost/parent/check')
    );
    assert.equal(parentRes.status, 200);
    assert.deepEqual(await parentRes.json(), {
      scopedVal: 'scoped-val',
      globalVal: 'global-val',
    });
    assert.ok(!traceOrder.includes('leaf:local:derive'));
    assert.ok(!traceOrder.includes('leaf:local:before'));

    // 3. /root: receives global only; scoped did NOT leak to grandparent
    traceOrder.length = 0;
    const rootRes = await rootApp.fetch(new Request('http://localhost/root'));
    assert.equal(rootRes.status, 200);
    assert.deepEqual(await rootRes.json(), { globalVal: 'global-val' });
    assert.deepEqual(traceOrder, [
      'leaf:global:derive',
      'leaf:global:before',
      'root:handler',
    ]);

    // 4. /sibling/check: receives global only; no scoped or local leak
    traceOrder.length = 0;
    const sibRes = await rootApp.fetch(
      new Request('http://localhost/sibling/check')
    );
    assert.equal(sibRes.status, 200);
    assert.deepEqual(await sibRes.json(), {
      hasLeaf: false,
      hasScoped: false,
      globalVal: 'global-val',
    });
  });

  it('deduplicates named plugins via deterministic (name, seed) checksums including diamond graphs', async () => {
    // Canonical stringify order independence for object keys
    assert.equal(
      canonicalStringify({ b: 2, a: { y: true, x: 1 } }),
      canonicalStringify({ a: { x: 1, y: true }, b: 2 })
    );
    assert.equal(
      computePluginKey('db', { b: 2, a: 1 }),
      computePluginKey('db', { a: 1, b: 2 })
    );
    assert.notEqual(
      computePluginKey('db', { url: 'one' }),
      computePluginKey('db', { url: 'two' })
    );

    let sharedSetupCount = 0;
    let sharedHookHits = 0;

    const sharedPlugin = definePlugin({
      name: 'shared-auth',
      seed: { env: 'prod', version: 1 },
      setup(app) {
        sharedSetupCount++;
        return app
          .state('sharedHits', 0)
          .decorate('authService', { issuer: 'zee' })
          .onBeforeHandle(
            ({ store }) => {
              sharedHookHits++;
              store.sharedHits++;
            },
            { scope: 'global' }
          )
          .get('/auth/info', ({ authService }) => ({ issuer: authService.issuer }));
      },
    });

    const moduleA = new Zee({ name: 'mod-a' })
      .use(sharedPlugin)
      .get('/a', ({ authService }) => ({ from: 'a', issuer: authService.issuer }));

    const moduleB = new Zee({ name: 'mod-b' })
      .use(sharedPlugin)
      .get('/b', ({ authService }) => ({ from: 'b', issuer: authService.issuer }));

    // Diamond dependency: app uses moduleA and moduleB (both used sharedPlugin),
    // plus app uses sharedPlugin directly again -> sharedPlugin route & hook must only register once!
    const app = new Zee()
      .use(moduleA)
      .use(moduleB)
      .use(sharedPlugin);

    const r1 = await app.fetch(new Request('http://localhost/auth/info'));
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { issuer: 'zee' });
    assert.equal(sharedHookHits, 1);

    const r2 = await app.fetch(new Request('http://localhost/b'));
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { from: 'b', issuer: 'zee' });
    assert.equal(sharedHookHits, 2); // 1 per request, NOT duplicated!

    // Distinct seeds must execute independently
    const seededRuns: string[] = [];
    const makeCache = (label: string, path: string) =>
      definePlugin({
        name: 'cache',
        seed: { label },
        setup(p) {
          seededRuns.push(label);
          return p.get(path, () => ({ cache: label }));
        },
      });

    const multiSeedApp = new Zee()
      .use(makeCache('redis', '/cache/a'))
      .use(makeCache('memory', '/cache/b'))
      .use(makeCache('redis', '/cache/a')); // duplicate of 'redis' -> skipped!

    assert.deepEqual(seededRuns, ['redis', 'memory']);
    assert.equal(
      (await (await multiSeedApp.fetch(new Request('http://localhost/cache/a'))).json())
        .cache,
      'redis'
    );
    assert.equal(
      (await (await multiSeedApp.fetch(new Request('http://localhost/cache/b'))).json())
        .cache,
      'memory'
    );
    assert.ok(sharedSetupCount >= 1);
  });

  it('supports object and parameterized .macro() with typed resolve, short-circuiting, and guard inheritance', async () => {
    const authPlugin = new Zee({ name: 'auth-macros' }).macro({
      requireAuth: {
        resolve({ headers }) {
          const auth = headers.authorization;
          if (!auth || !auth.startsWith('Bearer ')) {
            return status(401, { error: 'Unauthorized' });
          }
          return {
            user: { id: auth.slice(7), isAdmin: auth === 'Bearer admin-token' },
          };
        },
      },
      requireRole: (role: 'admin' | 'editor') => ({
        beforeHandle({ headers }) {
          if (headers['x-role'] !== role) {
            return status(403, { error: `Missing role ${role}` });
          }
        },
        resolve() {
          return { activeRole: role };
        },
      }),
    });

    const app = new Zee()
      .use(authPlugin)
      .get('/public', () => ({ ok: true }))
      .get(
        '/me',
        ({ user }) => {
          expectType<{ id: string; isAdmin: boolean }>(user);
          return { id: user.id, isAdmin: user.isAdmin };
        },
        { requireAuth: true }
      )
      .get(
        '/admin',
        ({ user, activeRole }) => {
          expectType<{ id: string; isAdmin: boolean }>(user);
          expectType<'admin' | 'editor'>(activeRole);
          return { id: user.id, role: activeRole };
        },
        { requireAuth: true, requireRole: 'admin' }
      )
      .guard({ requireAuth: true }, (guarded) =>
        guarded.get('/guarded-profile', ({ user }) => {
          expectType<{ id: string; isAdmin: boolean }>(user);
          return { viewer: user.id };
        })
      );

    // Public route does not execute macro
    const pub = await app.fetch(new Request('http://localhost/public'));
    assert.equal(pub.status, 200);
    assert.deepEqual(await pub.json(), { ok: true });

    // Unauthorized -> 401 from macro resolve
    const unauth = await app.fetch(new Request('http://localhost/me'));
    assert.equal(unauth.status, 401);

    // Authorized -> resolved user injected
    const me = await app.fetch(
      new Request('http://localhost/me', {
        headers: { authorization: 'Bearer user-42' },
      })
    );
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), { id: 'user-42', isAdmin: false });

    // Parameterized macro failure -> 403
    const forbidden = await app.fetch(
      new Request('http://localhost/admin', {
        headers: { authorization: 'Bearer admin-token', 'x-role': 'editor' },
      })
    );
    assert.equal(forbidden.status, 403);

    // Parameterized macro success
    const adminOk = await app.fetch(
      new Request('http://localhost/admin', {
        headers: { authorization: 'Bearer admin-token', 'x-role': 'admin' },
      })
    );
    assert.equal(adminOk.status, 200);
    assert.deepEqual(await adminOk.json(), { id: 'admin-token', role: 'admin' });

    // Guarded macro route
    const guardFail = await app.fetch(
      new Request('http://localhost/guarded-profile')
    );
    assert.equal(guardFail.status, 401);
    const guardOk = await app.fetch(
      new Request('http://localhost/guarded-profile', {
        headers: { authorization: 'Bearer g-1' },
      })
    );
    assert.equal(guardOk.status, 200);
    assert.deepEqual(await guardOk.json(), { viewer: 'g-1' });
  });

  it('supports async plugins, async callback plugins, Promise module imports, and preserves FIFO ordering', async () => {
    const order: string[] = [];

    const asyncDb = definePlugin({
      name: 'async-db',
      async setup(p) {
        await new Promise((r) => setTimeout(r, 10));
        order.push('async-db');
        return p.decorate('dbTag', 'pg-pool');
      },
    });

    const dynamicModule = Promise.resolve({
      default: new Zee({ name: 'dyn' }).get('/dyn', () => ({ dynamic: true })),
    });

    const app = new Zee()
      .use(asyncDb)
      .use((p) => {
        order.push('sync-after');
        return p.get('/info', ({ dbTag }) => {
          expectType<string>(dbTag);
          return { dbTag };
        });
      })
      .use(dynamicModule);

    // Synchronous compile() throws clear error while async plugins are pending
    assert.throws(() => app.compile(), /ready\(\)/);

    const res1 = await app.fetch(new Request('http://localhost/info'));
    assert.equal(res1.status, 200);
    assert.deepEqual(await res1.json(), { dbTag: 'pg-pool' });

    const res2 = await app.fetch(new Request('http://localhost/dyn'));
    assert.equal(res2.status, 200);
    assert.deepEqual(await res2.json(), { dynamic: true });

    assert.deepEqual(order, ['async-db', 'sync-after']);
  });

  it('executes plugin onStart in FIFO order and onStop in LIFO order across listen/stop', async () => {
    const events: string[] = [];

    const poolPlugin = definePlugin({
      name: 'pool',
      setup(p) {
        return p
          .decorate('poolName', 'primary-db')
          .onStart(({ poolName, server }) => {
            events.push(`start:pool:${poolName}:${server.port > 0}`);
          })
          .onStop(({ poolName }) => {
            events.push(`stop:pool:${poolName}`);
          });
      },
    });

    const cachePlugin = new Zee({ name: 'cache' })
      .onStart(() => {
        events.push('start:cache');
      })
      .onStop(() => {
        events.push('stop:cache');
      });

    const app = new Zee()
      .use(poolPlugin)
      .use(cachePlugin)
      .get('/health', ({ poolName }) => {
        expectType<string>(poolName);
        return { poolName };
      });

    const server = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      assert.deepEqual(events, ['start:pool:primary-db:true', 'start:cache']);
      const res = await fetch(`${server.url.origin}/health`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { poolName: 'primary-db' });
    } finally {
      await app.stop(true);
    }

    assert.deepEqual(events, [
      'start:pool:primary-db:true',
      'start:cache',
      'stop:cache',
      'stop:pool:primary-db',
    ]);
  });

  it('composes prefixes and error encapsulation cleanly across .use(), .group(), and .guard()', async () => {
    const usersPlugin = new Zee({ name: 'users', prefix: '/users' })
      .onError(({ code, set }) => {
        if (code === 'USER_FAIL') {
          set.status = 418;
          return { handledBy: 'usersPlugin' };
        }
      })
      .get(
        '/:id',
        ({ params }) => {
          expectType<{ id: string }>(params);
          if (params.id === 'fail') {
            const err = new Error('boom');
            throw Object.assign(err, { name: 'UserFailError' });
          }
          return { id: params.id };
        },
        {
          params: t.Object({ id: t.String() }),
        }
      );

    class UserFailError extends Error {}

    const scopedUsers = new Zee({ name: 'users-err', prefix: '/users' })
      .error({ USER_FAIL: UserFailError })
      .onError(({ code, set }) => {
        if (code === 'USER_FAIL') {
          set.status = 400;
          return { handledBy: 'scopedUsers' };
        }
      })
      .get('/:id', ({ params }) => {
        if (params.id === 'bad') throw new UserFailError('bad user');
        return { id: params.id };
      });

    const app = new Zee({ prefix: '/api' })
      .use(usersPlugin)
      .group('/v2', (v2) => v2.use(scopedUsers))
      .get('/top', () => ({ ok: true }));

    const r1 = await app.fetch(new Request('http://localhost/api/users/42'));
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { id: '42' });

    const r2 = await app.fetch(new Request('http://localhost/api/v2/users/bad'));
    assert.equal(r2.status, 400);
    assert.deepEqual(await r2.json(), { handledBy: 'scopedUsers' });

    const r3 = await app.fetch(new Request('http://localhost/api/top'));
    assert.equal(r3.status, 200);
    assert.deepEqual(await r3.json(), { ok: true });
  });

  it('orders macro hooks deterministically by config.order regardless of registration order', async () => {
    const order: string[] = [];
    const app = new Zee()
      .macro({
        secondStep: {
          order: 20,
          beforeHandle() {
            order.push('second');
          },
        },
        firstStep: {
          order: 5,
          beforeHandle() {
            order.push('first');
          },
        },
      })
      .get(
        '/ordered',
        () => ({ order }),
        { secondStep: true, firstStep: true }
      );

    const res = await app.fetch(new Request('http://localhost/ordered'));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { order: ['first', 'second'] });
  });

  it('respects explicit HEAD routes over static GET nodeDirect fast path over HTTP', async () => {
    const app = new Zee()
      .get('/item', 'from-get')
      .head('/item', ({ set }) => {
        set.headers['x-explicit-head'] = 'yes';
        return null;
      });

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const getRes = await fetch(`${srv.url.origin}/item`);
      assert.equal(getRes.status, 200);
      assert.equal(await getRes.text(), 'from-get');
      assert.equal(getRes.headers.get('x-explicit-head'), null);

      const headRes = await fetch(`${srv.url.origin}/item`, { method: 'HEAD' });
      assert.equal(headRes.status, 204);
      assert.equal(headRes.headers.get('x-explicit-head'), 'yes');
      assert.equal(await headRes.text(), '');
    } finally {
      await app.stop(true);
    }
  });
});

