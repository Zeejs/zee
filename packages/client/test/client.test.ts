import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Type } from '@sinclair/typebox';
import { z } from 'zod';
import { definePlugin, sse, status, t, Zee } from '@zee-js/zee';
import {
  ClientHttpError,
  createClient,
  treaty,
  zeeClient,
  ZeeClientError,
  type SSEClientEvent,
} from '../src/index.ts';

function expectType<T>(_value: T): void {}

describe('@zee-js/client', () => {
  it('infers end-to-end types across static, dynamic, grouped, plugin, guard, Zod, and TypeBox routes', async () => {
    const authPlugin = definePlugin({
      name: 'auth-plugin',
      prefix: '/auth',
      setup: (sub) =>
        sub.post(
          '/login',
          ({ body }) => {
            if (body.username === 'locked') {
              return status(403, { reason: 'account_locked' as const });
            }
            return { token: `tok-${body.username}` };
          },
          {
            body: t.Object({
              username: t.String({ minLength: 1 }),
            }),
          }
        ),
    });

    const app = new Zee()
      .get('/', () => ({ service: 'zee', ok: true as const }))
      .get('/health', () => 'ok')
      .get(
        '/users/:id',
        ({ params, query }) => {
          if (params.id === 404) {
            return status(404, { error: 'User not found', id: params.id });
          }
          return {
            id: params.id,
            name: 'Alice',
            verbose: query.verbose ?? false,
          };
        },
        {
          params: t.Object({ id: t.Numeric() }),
          query: t.Object({ verbose: t.Optional(t.Boolean()) }),
        }
      )
      .post(
        '/zod-items',
        ({ body }) => status(201, { created: body.title, count: body.count }),
        {
          body: z.object({
            title: z.string(),
            count: z.number(),
          }),
          response: {
            201: z.object({
              created: z.string(),
              count: z.number(),
            }),
            409: z.object({
              conflict: z.literal(true),
            }),
          },
        }
      )
      .put(
        '/typebox/:slug',
        ({ params, body }) => ({ slug: params.slug, tags: body.tags }),
        {
          body: Type.Object({ tags: Type.Array(Type.String()) }),
        }
      )
      .get('/items/:itemId?', ({ params }) => ({ itemId: params.itemId ?? 'all' }))
      .get('/files/*', ({ params }) => ({ path: params['*'] }))
      .group('/v2', (v2) =>
        v2.guard(
          {
            query: t.Object({ apiKey: t.String() }),
          },
          (guarded) =>
            guarded.get('/metrics', ({ query }) => ({
              apiKey: query.apiKey,
              rpm: 120,
            }))
        )
      )
      .use(authPlugin);

    const api = createClient(app);

    // Aliases work with the exact same type
    const api2 = treaty<typeof app>('http://localhost:3000');
    const api3 = zeeClient<typeof app>('http://localhost:3000');
    expectType<typeof api>(api2);
    expectType<typeof api>(api3);

    // $url URL builder
    assert.equal(api.users({ id: 42 }).$url({ query: { verbose: true } }), 'http://localhost/users/42?verbose=true');
    assert.equal(api2.v2.metrics.$url({ query: { apiKey: 'abc' } }), 'http://localhost:3000/v2/metrics?apiKey=abc');

    // Root route
    const rootRes = await api.get();
    if (!rootRes.error) {
      expectType<{ service: string; ok: true }>(rootRes.data);
      assert.deepEqual(rootRes.data, { service: 'zee', ok: true });
    }

    // Health text route
    const healthRes = await api.health.get();
    if (healthRes.ok) {
      expectType<string>(healthRes.data);
      assert.equal(healthRes.data, 'ok');
    }

    // Dynamic numeric param accepts number or numeric string
    const userOk = await api.users({ id: 7 }).get({ query: { verbose: true } });
    if (userOk.error) {
      expectType<404>(userOk.error.status);
      expectType<{ error: string; id: number }>(userOk.error.value);
      assert.fail('Expected 200 user response');
    } else {
      expectType<{ id: number; name: string; verbose: boolean }>(userOk.data);
      assert.deepEqual(userOk.data, { id: 7, name: 'Alice', verbose: true });
    }

    // Error status narrowing
    const userMiss = await api.users({ id: '404' }).get();
    assert.equal(userMiss.ok, false);
    assert.equal(userMiss.status, 404);
    if (userMiss.error) {
      if (userMiss.error.status === 404) {
        expectType<{ error: string; id: number }>(userMiss.error.value);
        assert.deepEqual(userMiss.error.value, { error: 'User not found', id: 404 });
      }
    }

    // Zod schema + multi-status response map
    const zodRes = await api['zod-items'].post({ title: 'Book', count: 3 });
    if (!zodRes.error) {
      expectType<201>(zodRes.status);
      expectType<{ created: string; count: number }>(zodRes.data);
      assert.deepEqual(zodRes.data, { created: 'Book', count: 3 });
    } else if (zodRes.error.status === 409) {
      expectType<{ conflict: true }>(zodRes.error.value);
    }

    // TypeBox body
    const tbRes = await api.typebox({ slug: 'zee-rpc' }).put({ tags: ['fast', 'ts'] });
    if (!tbRes.error) {
      expectType<{ slug: string; tags: string[] }>(tbRes.data);
      assert.deepEqual(tbRes.data, { slug: 'zee-rpc', tags: ['fast', 'ts'] });
    }

    // Optional trailing param omitted vs supplied
    const allItems = await api.items().get();
    assert.deepEqual(allItems.data, { itemId: 'all' });
    const oneItem = await api.items({ itemId: 'sku-9' }).get();
    assert.deepEqual(oneItem.data, { itemId: 'sku-9' });

    // Wildcard segment
    const fileRes = await api.files({ '*': 'docs/getting-started.md' }).get();
    assert.deepEqual(fileRes.data, { path: 'docs/getting-started.md' });

    // Grouped + Guarded route
    const metricsRes = await api.v2.metrics.get({ query: { apiKey: 'secret-key' } });
    if (!metricsRes.error) {
      expectType<{ apiKey: string; rpm: number }>(metricsRes.data);
      assert.deepEqual(metricsRes.data, { apiKey: 'secret-key', rpm: 120 });
    }

    // Plugin route with union error return
    const authRes = await api.auth.login.post({ username: 'locked' });
    assert.equal(authRes.ok, false);
    if (authRes.error && authRes.error.status === 403) {
      expectType<{ reason: 'account_locked' }>(authRes.error.value);
      assert.deepEqual(authRes.error.value, { reason: 'account_locked' });
    }

    // Direct $fetch RPC helper
    const directRes = await api.$fetch('GET /users/:id', {
      params: { id: 12 },
      query: { verbose: false },
    });
    if (!directRes.error) {
      expectType<{ id: number; name: string; verbose: boolean }>(directRes.data);
      assert.deepEqual(directRes.data, { id: 12, name: 'Alice', verbose: false });
    }

    // Compile-time negative checks
    if (false) {
      // @ts-expect-error required body must be provided
      void api['zod-items'].post();
      // @ts-expect-error required guarded query.apiKey must be provided
      void api.v2.metrics.get();
      // @ts-expect-error wrong param type
      void api.users({ id: true }).get();
      // @ts-expect-error unknown route path
      void api.doesNotExist.get();
    }
  });

  it('supports in-process cookieJar, query arrays/dates, headers, FormData, HEAD, PATCH, DELETE, and validation errors', async () => {
    const app = new Zee({ prefix: '/api' })
      .get('/ping', ({ headers }) => ({
        pong: true,
        auth: headers['authorization'] ?? null,
      }))
      .post('/session', ({ cookie }) => {
        cookie.sid!.set({ value: 'sess_123', path: '/', httpOnly: true });
        return { signedIn: true };
      })
      .get('/me', ({ cookie }) => ({
        sid: cookie.sid?.value ?? null,
      }))
      .delete('/session', ({ cookie }) => {
        cookie.sid!.remove({ path: '/' });
        return { signedOut: true };
      })
      .get(
        '/search',
        ({ query }) => ({
          tags: query.tags,
          since: query.since,
        }),
        {
          query: t.Object({
            tags: t.Array(t.String()),
            since: t.Optional(t.String()),
          }),
        }
      )
      .patch('/items/:id', ({ params, body }) => ({ id: params.id, patched: body }), {
        body: t.Object({ name: t.String({ minLength: 2 }) }),
      })
      .post('/upload', ({ body }) => ({
        field: String((body as Record<string, unknown>).label ?? ''),
      }))
      .head('/ping', () => new Response(null, { status: 204 }))
      .get('/binary', () => new Response(new Uint8Array([1, 2, 3, 4]), {
        headers: { 'content-type': 'application/octet-stream' },
      }));

    let reqHookCalled = 0;
    let resHookCalled = 0;
    const client = createClient(app, {
      headers: async () => ({ authorization: 'Bearer test-token' }),
      onRequest(_url, init) {
        reqHookCalled += 1;
        return init;
      },
      onResponse(res) {
        resHookCalled += 1;
        return res;
      },
    });

    const ping = await client.api.ping.get();
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.data, { pong: true, auth: 'Bearer test-token' });
    assert.equal(reqHookCalled, 1);
    assert.equal(resHookCalled, 1);

    // Cookie jar flow
    const login = await client.api.session.post();
    assert.equal(login.status, 200);
    assert.equal(client.$cookies.get('sid'), 'sess_123');

    const me = await client.api.me.get();
    assert.deepEqual(me.data, { sid: 'sess_123' });

    const logout = await client.api.session.delete();
    assert.deepEqual(logout.data, { signedOut: true });
    assert.equal(client.$cookies.has('sid'), false);

    // Explicit cookies + clearCookies
    const customCookie = await client.api.me.get({ cookies: { sid: 'override_val' } });
    assert.deepEqual(customCookie.data, { sid: 'override_val' });
    client.$clearCookies();
    assert.equal(client.$cookies.size, 0);

    // Query arrays & Date
    const d = new Date('2026-06-01T00:00:00.000Z');
    const search = await client.api.search.get({
      query: { tags: ['bun', 'node'], since: d.toISOString() },
    });
    assert.deepEqual(search.data, {
      tags: ['bun', 'node'],
      since: '2026-06-01T00:00:00.000Z',
    });

    // PATCH validation failure -> returns error object cleanly
    const badPatch = await client.api.items({ id: 'a1' }).patch({ name: 'x' });
    assert.equal(badPatch.ok, false);
    assert.equal(badPatch.status, 422);
    assert.ok(badPatch.error instanceof ClientHttpError);
    assert.ok(badPatch.error instanceof ZeeClientError);

    // FormData body
    const fd = new FormData();
    fd.set('label', 'hello-form');
    const upload = await client.api.upload.post(fd);
    assert.equal(upload.ok, true);
    assert.deepEqual(upload.data, { field: 'hello-form' });

    // HEAD returns null body
    const head = await client.api.ping.head();
    assert.equal(head.ok, true);
    assert.equal(head.data, null);

    // Binary response returns ArrayBuffer
    const bin = await client.api.binary.get();
    assert.equal(bin.ok, true);
    assert.ok(bin.data instanceof ArrayBuffer);
    assert.deepEqual(Array.from(new Uint8Array(bin.data as ArrayBuffer)), [1, 2, 3, 4]);
  });

  it('works over real HTTP (Node & Bun), parses SSE streams, and supports throwHttpError', async () => {
    const app = new Zee()
      .get('/hello/:name', ({ params }) => ({ hello: params.name }))
      .post(
        '/echo',
        ({ body }) => ({ echoed: body.msg }),
        { body: t.Object({ msg: t.String() }) }
      )
      .get('/events', () =>
        sse(async function* () {
          yield { event: 'tick', id: '1', data: { seq: 1 } };
          yield { event: 'tick', id: '2', data: { seq: 2 } };
          yield 'plain-text-event';
        })
      )
      .get('/boom', () => status(418, { error: 'teapot' }));

    const server = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const origin = server.url.origin;
      const client = createClient<typeof app>(origin);

      const hello = await client.hello({ name: 'zee rpc' }).get();
      assert.equal(hello.ok, true);
      assert.deepEqual(hello.data, { hello: 'zee rpc' });

      const echoed = await client.echo.post({ msg: 'real-http' });
      assert.equal(echoed.ok, true);
      assert.deepEqual(echoed.data, { echoed: 'real-http' });

      const eventsRes = await client.events.get();
      assert.equal(eventsRes.ok, true);
      const collected: SSEClientEvent[] = [];
      for await (const ev of eventsRes.data!) {
        collected.push(ev);
      }
      assert.deepEqual(collected, [
        { event: 'tick', id: '1', data: { seq: 1 } },
        { event: 'tick', id: '2', data: { seq: 2 } },
        { data: 'plain-text-event' },
      ]);

      // throwHttpError: true throws ClientHttpError
      const strictClient = createClient<typeof app>(origin, { throwHttpError: true });
      await assert.rejects(
        () => strictClient.boom.get(),
        (err: unknown) =>
          err instanceof ClientHttpError &&
          err.status === 418 &&
          (err.value as { error: string }).error === 'teapot' &&
          err.message === 'teapot'
      );
    } finally {
      await app.stop(true);
    }
  });
});
