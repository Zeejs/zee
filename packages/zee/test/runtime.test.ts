import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Zee, sse } from '../src/index.ts';
import { webStandardAdapter } from '../src/adapters/web.ts';

describe('Dual-Runtime HTTP Integration (Bun & Node.js)', () => {
  it('starts an HTTP server with auto-detected runtime adapter, serves requests, and stops gracefully', async () => {
    const lifecycleOrder: string[] = [];

    const app = new Zee({ maxBodySize: 64 })
      .decorate('service', 'zee-http')
      .onStart(({ server, service }) => {
        lifecycleOrder.push(`start-1:${service}:${server.port}`);
      })
      .onStart(() => {
        lifecycleOrder.push('start-2');
      })
      .onStop(() => {
        lifecycleOrder.push('stop-1');
      })
      .onStop(() => {
        lifecycleOrder.push('stop-2');
      })
      .get('/hello', ({ service, server }) => ({
        message: 'world',
        service,
        port: server?.port ?? null,
      }))
      .get('/users/:id', ({ params, query, server, request }) => ({
        id: params.id,
        role: query.role ?? 'member',
        hasIp: server?.requestIP(request) !== undefined,
      }))
      .post('/echo', ({ body }) => body)
      .get('/cookies', ({ cookie }) => {
        cookie.sid!.set({ value: 'xyz', maxAge: 60 });
        cookie.pref!.set({ value: 'dark', httpOnly: false });
        return { ok: true };
      })
      .get('/sse', () =>
        sse(
          (async function* () {
            yield { event: 'ping', data: { count: 1 } };
            yield { event: 'ping', data: { count: 2 } };
          })()
        )
      );

    let callbackPort = 0;
    const server = await app.listen(
      { port: 0, hostname: '127.0.0.1' },
      (s) => {
        callbackPort = s.port;
      }
    );

    try {
      assert.ok(server.port > 0);
      assert.equal(callbackPort, server.port);
      assert.equal(app.server?.port, server.port);
      assert.deepEqual(lifecycleOrder, [
        `start-1:zee-http:${server.port}`,
        'start-2',
      ]);

      const baseUrl = `http://127.0.0.1:${server.port}`;

      // 1. Static GET + server context
      const r1 = await fetch(`${baseUrl}/hello`);
      assert.equal(r1.status, 200);
      assert.deepEqual(await r1.json(), {
        message: 'world',
        service: 'zee-http',
        port: server.port,
      });

      // 2. HEAD fallback to GET
      const rHead = await fetch(`${baseUrl}/hello`, { method: 'HEAD' });
      assert.equal(rHead.status, 200);
      assert.equal(await rHead.text(), '');

      // 3. Dynamic param + query + requestIP
      const r2 = await fetch(`${baseUrl}/users/42?role=admin`);
      assert.equal(r2.status, 200);
      assert.deepEqual(await r2.json(), {
        id: '42',
        role: 'admin',
        hasIp: true,
      });

      // 4. POST JSON body
      const r3 = await fetch(`${baseUrl}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hello: 'tcp' }),
      });
      assert.equal(r3.status, 200);
      assert.deepEqual(await r3.json(), { hello: 'tcp' });

      // 5. Payload too large (413) over real HTTP wire
      const r413 = await fetch(`${baseUrl}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ huge: 'a'.repeat(200) }),
      });
      assert.equal(r413.status, 413);

      // 6. Multiple Set-Cookie headers over real HTTP wire
      const rCookie = await fetch(`${baseUrl}/cookies`);
      assert.equal(rCookie.status, 200);
      const setCookies = rCookie.headers.getSetCookie();
      assert.equal(setCookies.length, 2);
      assert.ok(setCookies.some((c) => c.startsWith('sid=xyz')));
      assert.ok(setCookies.some((c) => c.startsWith('pref=dark')));

      // 7. Streaming SSE over real HTTP wire
      const rSse = await fetch(`${baseUrl}/sse`);
      assert.equal(rSse.status, 200);
      assert.ok(rSse.headers.get('content-type')?.includes('text/event-stream'));
      const sseBody = await rSse.text();
      assert.ok(sseBody.includes('event: ping\ndata: {"count":1}\n\n'));
      assert.ok(sseBody.includes('event: ping\ndata: {"count":2}\n\n'));

      // 8. 404 Not Found over real HTTP wire
      const r404 = await fetch(`${baseUrl}/does-not-exist`);
      assert.equal(r404.status, 404);
    } finally {
      await app.stop(true);
    }

    assert.equal(app.server, null);
    // onStop hooks must run in reverse LIFO order
    assert.deepEqual(lifecycleOrder, [
      `start-1:zee-http:${server.port}`,
      'start-2',
      'stop-2',
      'stop-1',
    ]);
  });

  it('rejects listen() clearly on WebStandardAdapter while allowing fetch()', async () => {
    const app = new Zee({ adapter: webStandardAdapter() }).get('/', () => 'edge');

    const res = await app.fetch(new Request('http://localhost/'));
    assert.equal(await res.text(), 'edge');

    await assert.rejects(async () => {
      await app.listen(0);
    }, /WebStandardAdapter does not support app\.listen/);
  });
});
