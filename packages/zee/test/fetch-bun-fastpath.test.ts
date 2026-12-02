import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  Zee,
  createResponse,
  extractUrlParts,
  status,
  t,
} from '../src/index.ts';
import {
  NodeZeeContext,
  ZeeRequestContext,
  createContextFast,
  createNodeContextFast,
} from '../src/core/context.ts';
import { CLEAN_SET } from '../src/core/response.ts';

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

describe('Lazy ctx.set Allocation', () => {
  it('keeps _set unallocated until accessed when defaultHeaders is omitted', () => {
    const req = new Request('http://localhost:3000/items?a=1');
    const webCtx = createContextFast(
      req,
      '/items',
      '/items',
      24,
      {},
      {},
      {},
      [],
      undefined,
      null
    ) as unknown as ZeeRequestContext;

    const readInternalSet = (c: ZeeRequestContext | NodeZeeContext) => c._set;

    assert.equal(readInternalSet(webCtx), undefined);
    // Reading set triggers lazy initialization
    assert.equal(webCtx.set.status, 200);
    const initializedWebSet = readInternalSet(webCtx);
    assert.ok(initializedWebSet);
    webCtx.set.headers['x-test'] = 'ok';
    assert.equal(initializedWebSet.headers['x-test'], 'ok');

    const fakeIncoming = {
      url: '/items?a=1',
      method: 'GET',
      headers: { host: 'localhost:3000' },
      destroyed: false,
    } as any;
    const nodeCtx = createNodeContextFast(
      fakeIncoming,
      '/items?a=1',
      '/items',
      '/items',
      6,
      {},
      {},
      {},
      [],
      undefined,
      null,
      false,
      false,
      undefined
    ) as unknown as NodeZeeContext;

    assert.equal(readInternalSet(nodeCtx), undefined);
    nodeCtx.set.status = 201;
    const initializedNodeSet = readInternalSet(nodeCtx);
    assert.ok(initializedNodeSet);
    assert.equal(initializedNodeSet.status, 201);
  });

  it('keeps CLEAN_SET immutable even when handlers return status() helpers', async () => {
    const app = new Zee()
      .get('/created', ({ status: s }) => s(201, { ok: true }))
      .get('/plain', ({ query }) => ({ q: query.q ?? null }));

    const r1 = await app.fetch(new Request('http://localhost/created'));
    assert.equal(r1.status, 201);
    assert.deepEqual(await r1.json(), { ok: true });
    assert.equal(CLEAN_SET.status, 200);

    const r2 = await app.fetch(new Request('http://localhost/plain?q=zee'));
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { q: 'zee' });
  });

  it('preserves defaultHeaders and cookie mutations with lazy set across Node and Fetch', async () => {
    const app = new Zee({
      defaultHeaders: { 'x-powered-by': 'zee-fast' },
    })
      .get('/hello', () => ({ ok: true }))
      .get('/cookie', ({ cookie, set }) => {
        cookie.sid!.set({ value: 'abc', httpOnly: true, path: '/' });
        set.status = 202;
        return 'set';
      });

    const r1 = await app.fetch(new Request('http://localhost/hello'));
    assert.equal(r1.headers.get('x-powered-by'), 'zee-fast');
    assert.deepEqual(await r1.json(), { ok: true });

    const r2 = await app.fetch(new Request('http://localhost/cookie'));
    assert.equal(r2.status, 202);
    assert.equal(r2.headers.get('x-powered-by'), 'zee-fast');
    assert.match(r2.headers.get('set-cookie') ?? '', /sid=abc/);

    if (!isBun) {
      const server = await app.listen(0);
      try {
        const res1 = await fetch(`${server.url}hello`);
        assert.equal(res1.headers.get('x-powered-by'), 'zee-fast');
        assert.deepEqual(await res1.json(), { ok: true });

        const res2 = await fetch(`${server.url}cookie`);
        assert.equal(res2.status, 202);
        assert.equal(res2.headers.get('x-powered-by'), 'zee-fast');
        assert.match(res2.headers.get('set-cookie') ?? '', /sid=abc/);
      } finally {
        await app.stop();
      }
    }
  });
});

describe('Zero-Context 0-Arg Handler Fast Path', () => {
  it('activates directNoCtx only for pure 0-arg handlers and skips dynamic arguments/defaults/hooks', () => {
    const app = new Zee()
      .get('/arrow', () => ({ ok: true }))
      .get('/async-arrow', async () => 'async-ok')
      .get('/with-ctx', (ctx) => ctx.path)
      .get('/with-default', (ctx: any = { x: 1 }) => ctx.x)
      .get('/with-arguments', function () {
        // eslint-disable-next-line prefer-rest-params
        return arguments[0]?.path ?? 'none';
      })
      .get('/with-schema', () => ({ ok: true }), {
        response: t.Object({ ok: t.Boolean() }),
      });

    app.compile();
    const router = app.getInternalRouter();
    const lookup = router.getStaticLookup('GET')!;

    assert.equal(typeof lookup.get('/arrow')?.store.directNoCtx, 'function');
    assert.equal(typeof lookup.get('/async-arrow')?.store.directNoCtx, 'function');
    assert.equal(lookup.get('/with-ctx')?.store.directNoCtx, undefined);
    assert.equal(lookup.get('/with-default')?.store.directNoCtx, undefined);
    assert.equal(lookup.get('/with-arguments')?.store.directNoCtx, undefined);
    assert.equal(lookup.get('/with-schema')?.store.directNoCtx, undefined);
  });

  it('serves 0-arg sync/async handlers, HEAD requests, and onError fallbacks cleanly on Web & HTTP', async () => {
    const app = new Zee()
      .onError(({ code, error, set }) => {
        set.status = 502;
        return { caught: code, msg: error.message };
      })
      .get('/sync', () => ({ n: 1 }))
      .get('/async', async () => 'done')
      .get('/boom', () => {
        throw new Error('sync-boom');
      })
      .get('/async-boom', async () => {
        throw new Error('async-boom');
      })
      .get('/arg-fn', function () {
        // eslint-disable-next-line prefer-rest-params
        return { path: arguments[0].path };
      });

    const rSync = await app.fetch(new Request('http://localhost/sync'));
    assert.equal(rSync.status, 200);
    assert.deepEqual(await rSync.json(), { n: 1 });

    const rHead = await app.fetch(
      new Request('http://localhost/sync', { method: 'HEAD' })
    );
    assert.equal(rHead.status, 200);
    assert.equal(await rHead.text(), '');

    const rAsync = await app.fetch(new Request('http://localhost/async'));
    assert.equal(await rAsync.text(), 'done');

    const rBoom = await app.fetch(new Request('http://localhost/boom'));
    assert.equal(rBoom.status, 502);
    assert.deepEqual(await rBoom.json(), { caught: 'UNKNOWN', msg: 'sync-boom' });

    const rAsyncBoom = await app.fetch(new Request('http://localhost/async-boom'));
    assert.equal(rAsyncBoom.status, 502);
    assert.deepEqual(await rAsyncBoom.json(), {
      caught: 'UNKNOWN',
      msg: 'async-boom',
    });

    const rArg = await app.fetch(new Request('http://localhost/arg-fn'));
    assert.deepEqual(await rArg.json(), { path: '/arg-fn' });

    const server = await app.listen(0);
    try {
      const hSync = await fetch(`${server.url}sync`);
      assert.deepEqual(await hSync.json(), { n: 1 });

      const hHead = await fetch(`${server.url}sync`, { method: 'HEAD' });
      assert.equal(hHead.status, 200);
      assert.equal(await hHead.text(), '');

      const hBoom = await fetch(`${server.url}boom`);
      assert.equal(hBoom.status, 502);
      assert.deepEqual(await hBoom.json(), { caught: 'UNKNOWN', msg: 'sync-boom' });
    } finally {
      await app.stop();
    }
  });

  it('disables directNoCtx when global hooks or defaultHeaders are present', async () => {
    const withHook = new Zee()
      .onBeforeHandle(() => undefined)
      .get('/ping', () => 'ok');
    withHook.compile();
    assert.equal(
      withHook.getInternalRouter().getStaticLookup('GET')?.get('/ping')?.store.directNoCtx,
      undefined
    );

    const withDefaultHdr = new Zee({ defaultHeaders: { 'x-a': '1' } }).get(
      '/ping',
      () => 'ok'
    );
    withDefaultHdr.compile();
    assert.equal(
      withDefaultHdr.getInternalRouter().getStaticLookup('GET')?.get('/ping')?.store.directNoCtx,
      undefined
    );
    const res = await withDefaultHdr.fetch(new Request('http://localhost/ping'));
    assert.equal(res.headers.get('x-a'), '1');
  });
});

describe('Fast URL Path Slicing', () => {
  it('slices http://, https://, relative, custom scheme, and root URLs identically', () => {
    assert.deepEqual(extractUrlParts('http://localhost:3000/users/42?a=1&b=2'), {
      path: '/users/42',
      queryIndex: 30,
    });
    assert.deepEqual(extractUrlParts('https://api.example.com/v1/health'), {
      path: '/v1/health',
      queryIndex: -1,
    });
    assert.deepEqual(extractUrlParts('http://localhost:3000'), {
      path: '/',
      queryIndex: -1,
    });
    assert.deepEqual(extractUrlParts('/relative/path?x=9'), {
      path: '/relative/path',
      queryIndex: 14,
    });
    assert.deepEqual(extractUrlParts('ws://localhost:8080/chat?room=general'), {
      path: '/chat',
      queryIndex: 24,
    });
  });
});

describe('createResponse & Multi-Argument .fetch(request, ...args)', () => {
  it('creates reusable custom media-type formatters with header preservation', async () => {
    const html = createResponse<string>('text/html; charset=utf-8');
    const customJson = createResponse<{ ok: boolean; count: number }>(
      'application/json; charset=utf-8',
      (data) => JSON.stringify(data)
    );

    const app = new Zee()
      .get('/page', () => html('<h1>Hello</h1>'))
      .get('/page-custom', () =>
        html('<h1>Created</h1>', {
          status: 201,
          headers: { 'x-render': 'ssr' },
        })
      )
      .get('/data', () => customJson({ ok: true, count: 7 }))
      .get('/passthrough', () =>
        html(new Response('raw-pass', { status: 202, headers: { 'x-p': '1' } }))
      );

    const r1 = await app.fetch(new Request('http://localhost/page'));
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(await r1.text(), '<h1>Hello</h1>');

    const r2 = await app.fetch(new Request('http://localhost/page-custom'));
    assert.equal(r2.status, 201);
    assert.equal(r2.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(r2.headers.get('x-render'), 'ssr');
    assert.equal(await r2.text(), '<h1>Created</h1>');

    const r3 = await app.fetch(new Request('http://localhost/data'));
    assert.equal(r3.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await r3.json(), { ok: true, count: 7 });

    const r4 = await app.fetch(new Request('http://localhost/passthrough'));
    assert.equal(r4.status, 202);
    assert.equal(r4.headers.get('x-p'), '1');
    assert.equal(await r4.text(), 'raw-pass');
  });

  it('forwards optional edge/runtime arguments into ctx.args, ctx.env, and ctx.executionCtx', async () => {
    const app = new Zee()
      .get('/env', ({ args, env, executionCtx }) => ({
        argCount: args?.length ?? 0,
        secret: (env as { SECRET?: string } | undefined)?.SECRET ?? null,
        hasWaitUntil:
          typeof (executionCtx as { waitUntil?: unknown } | undefined)?.waitUntil ===
          'function',
      }))
      .get('/none', ({ args, env, executionCtx }) => ({
        hasArgs: args !== undefined,
        hasEnv: env !== undefined,
        hasCtx: executionCtx !== undefined,
      }));

    const rNoArgs = await app.fetch(new Request('http://localhost/none'));
    assert.deepEqual(await rNoArgs.json(), {
      hasArgs: false,
      hasEnv: false,
      hasCtx: false,
    });

    const mockEnv = { SECRET: 'edge-42' };
    const mockCtx = { waitUntil: () => {} };
    const rWithArgs = await app.fetch(
      new Request('http://localhost/env'),
      mockEnv,
      mockCtx,
      'extra'
    );
    assert.deepEqual(await rWithArgs.json(), {
      argCount: 3,
      secret: 'edge-42',
      hasWaitUntil: true,
    });
  });
});

describe('Bun Native Static Routes Offloading', () => {
  it('collects safe static GET/HEAD literals on Bun and disables when global hooks exist', async () => {
    if (!isBun) return;

    const app = new Zee()
      .get('/ping', 'pong')
      .get('/json', { ok: true })
      .get('/dynamic/:id', ({ params }) => ({ id: params.id }))
      .get('/custom-head', 'body')
      .head('/custom-head', () => status(204, null))
      .post('/ping', () => 'posted');

    const bunRoutes = app.getBunStaticRoutes();
    assert.ok(bunRoutes);
    assert.ok(bunRoutes['/ping']);
    assert.ok(bunRoutes['/ping/']);
    assert.ok(bunRoutes['/json']);
    assert.ok(bunRoutes['/json/']);
    assert.equal(bunRoutes['/dynamic/:id'], undefined);
    // Custom dynamic HEAD handler prevents static GET offloading on /custom-head
    assert.equal(bunRoutes['/custom-head'], undefined);

    const server = await app.listen(0);
    try {
      const rGet = await fetch(`${server.url}ping`);
      assert.equal(rGet.status, 200);
      assert.equal(await rGet.text(), 'pong');

      const rTrailing = await fetch(`${server.url}ping/`);
      assert.equal(rTrailing.status, 200);
      assert.equal(await rTrailing.text(), 'pong');

      const rHead = await fetch(`${server.url}json`, { method: 'HEAD' });
      assert.equal(rHead.status, 200);
      assert.equal(await rHead.text(), '');

      const rPost = await fetch(`${server.url}ping`, { method: 'POST' });
      assert.equal(rPost.status, 200);
      assert.equal(await rPost.text(), 'posted');

      const rCustomHead = await fetch(`${server.url}custom-head`, {
        method: 'HEAD',
      });
      assert.equal(rCustomHead.status, 204);

      const rMissing = await fetch(`${server.url}unknown`);
      assert.equal(rMissing.status, 404);
    } finally {
      await app.stop();
    }

    const hooked = new Zee()
      .onRequest(() => undefined)
      .get('/ping', 'pong');
    assert.equal(hooked.getBunStaticRoutes(), undefined);

    const strictApp = new Zee({ strictPath: true }).get('/ping', 'pong');
    const strictRoutes = strictApp.getBunStaticRoutes();
    assert.ok(strictRoutes?.['/ping']);
    assert.equal(strictRoutes?.['/ping/'], undefined);
  });

  it('offloads dynamic param and POST routes onto Bun.serve native routes cleanly', async () => {
    if (!isBun) return;

    const app = new Zee()
      .get('/ping', 'pong')
      .get('/json', () => ({ ok: true, id: 1 }))
      .get('/users/:id', ({ params, env }) => ({
        id: params.id,
        hasServerEnv: Boolean(env),
      }))
      .post('/echo', ({ body }) => body);

    const serveRoutes = app.getBunServeRoutes();
    assert.ok(serveRoutes);
    assert.ok(serveRoutes['/ping']);
    assert.ok(serveRoutes['/json']);
    assert.ok(serveRoutes['/users/:id']);
    assert.ok(serveRoutes['/echo']);

    const server = await app.listen(0);
    try {
      const rJson = await fetch(`${server.url}json`);
      assert.equal(rJson.status, 200);
      assert.deepStrictEqual(await rJson.json(), { ok: true, id: 1 });

      const rParam = await fetch(`${server.url}users/hello%20world`);
      assert.equal(rParam.status, 200);
      assert.deepStrictEqual(await rParam.json(), {
        id: 'hello world',
        hasServerEnv: true,
      });

      const rEcho = await fetch(`${server.url}echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true, n: 7 }),
      });
      assert.equal(rEcho.status, 200);
      assert.deepStrictEqual(await rEcho.json(), { ok: true, n: 7 });

      const rHead = await fetch(`${server.url}users/42`, { method: 'HEAD' });
      assert.equal(rHead.status, 200);
      assert.equal(await rHead.text(), '');
    } finally {
      await app.stop();
    }
  });

  it('preserves POST JSON edge cases, fallbacks, maxBodySize, and lazy RouteBunContext properties on Bun', async () => {
    if (!isBun) return;

    const app = new Zee()
      .decorate('tag', 'bun-fast')
      .state('hits', 0)
      .onError(({ code, set }) => {
        if (code === 'PARSE_ERROR') {
          set.status = 400;
          return { err: 'bad-json' };
        }
        return undefined;
      })
      .post('/echo', ({ body }) => body)
      .post(
        '/inspect/:id',
        ({
          params,
          body,
          query,
          headers,
          cookie,
          path,
          url,
          route,
          store,
          tag,
          server,
          env,
          args,
          set,
        }) => {
          store.hits = (store.hits as number) + 1;
          set.headers['x-tag'] = tag as string;
          cookie.sid!.set({ value: 'v1', path: '/' });
          return {
            id: params.id,
            body,
            q: query.q,
            hdr: headers['x-custom'],
            path,
            hasUrl: url.includes('/inspect/'),
            route,
            hits: store.hits,
            hasServer: Boolean(server),
            hasEnv: Boolean(env),
            argLen: args?.length ?? 0,
          };
        }
      )
      .post('/limited', ({ body }) => body, { maxBodySize: 10 });

    const server = await app.listen(0);
    try {
      // Parameterized content-type: application/json; charset=utf-8
      const rCharset = await fetch(`${server.url}echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ charset: true }),
      });
      assert.equal(rCharset.status, 200);
      assert.deepStrictEqual(await rCharset.json(), { charset: true });

      // Invalid JSON triggers ParseError -> onError (400)
      const rBad = await fetch(`${server.url}echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid',
      });
      assert.equal(rBad.status, 400);
      assert.deepStrictEqual(await rBad.json(), { err: 'bad-json' });

      // Empty body with application/json -> undefined -> 204
      const rEmptyJson = await fetch(`${server.url}echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '',
      });
      assert.equal(rEmptyJson.status, 204);

      // Empty body with text/plain -> '' (200)
      const rEmptyText = await fetch(`${server.url}echo`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '',
      });
      assert.equal(rEmptyText.status, 200);
      assert.equal(await rEmptyText.text(), '');

      // Form urlencoded fallback
      const rForm = await fetch(`${server.url}echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'a=1&b=hello',
      });
      assert.equal(rForm.status, 200);
      assert.deepStrictEqual(await rForm.json(), { a: '1', b: 'hello' });

      // Route-level maxBodySize override enforced
      const rLimited = await fetch(`${server.url}limited`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msg: 'too-long-payload' }),
      });
      assert.equal(rLimited.status, 413);

      // Full lazy RouteBunContext property inspection
      const rInspect = await fetch(`${server.url}inspect/42?q=ok`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-custom': 'yes',
        },
        body: JSON.stringify({ n: 9 }),
      });
      assert.equal(rInspect.status, 200);
      assert.equal(rInspect.headers.get('x-tag'), 'bun-fast');
      assert.match(rInspect.headers.get('set-cookie') ?? '', /sid=v1/);
      assert.deepStrictEqual(await rInspect.json(), {
        id: '42',
        body: { n: 9 },
        q: 'ok',
        hdr: 'yes',
        path: '/inspect/42',
        hasUrl: true,
        route: '/inspect/:id',
        hits: 1,
        hasServer: true,
        hasEnv: true,
        argLen: 1,
      });
    } finally {
      await app.stop();
    }
  });
});
