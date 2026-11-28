import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Zee, sse } from '../src/index.ts';

describe('Zee Core Engine', () => {
  it('handles static literals, sync handlers, async handlers, HEAD fallback, and ALL fallback', async () => {
    const app = new Zee()
      .get('/literal', 'pong')
      .get('/json', ({ set }) => {
        set.headers['x-custom'] = 'zee';
        return { hello: 'world' };
      })
      .get('/async/:id', async ({ params }) => ({ id: params.id }))
      .get('/empty', () => null)
      .all('/fallback', ({ request }) => ({ method: request.method }));

    const lit = await app.fetch(new Request('http://localhost/literal'));
    assert.equal(lit.status, 200);
    assert.equal(await lit.text(), 'pong');

    const json = await app.fetch(new Request('http://localhost/json'));
    assert.equal(json.headers.get('x-custom'), 'zee');
    assert.deepEqual(await json.json(), { hello: 'world' });

    const head = await app.fetch(
      new Request('http://localhost/json', { method: 'HEAD' })
    );
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('x-custom'), 'zee');
    assert.equal(await head.text(), '');

    const asyncRes = await app.fetch(new Request('http://localhost/async/123'));
    assert.deepEqual(await asyncRes.json(), { id: '123' });

    const empty = await app.fetch(new Request('http://localhost/empty'));
    assert.equal(empty.status, 204);

    const allRes = await app.fetch(
      new Request('http://localhost/fallback', { method: 'PATCH' })
    );
    assert.deepEqual(await allRes.json(), { method: 'PATCH' });
  });

  it('parses query strings, arrays, cookies, headers, and bodies lazily', async () => {
    const app = new Zee()
      .get('/search', ({ query, headers, cookie }) => {
        cookie.session!.set({ value: 'abc', maxAge: 3600 });
        cookie.theme!.value = 'dark';
        return {
          q: query.q,
          tags: query.tag,
          ua: headers['user-agent'],
          existingCookie: cookie.pref!.value,
        };
      })
      .post('/json', ({ body }) => body)
      .post('/form', ({ body }) => body)
      .post('/text', ({ body }) => body);

    const res = await app.fetch(
      new Request('http://localhost/search?q=hello+world&tag=ts&tag=bun', {
        headers: {
          'user-agent': 'zee-test',
          cookie: 'pref=compact',
        },
      })
    );

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      q: 'hello world',
      tags: ['ts', 'bun'],
      ua: 'zee-test',
      existingCookie: 'compact',
    });

    const setCookies = res.headers.getSetCookie();
    assert.equal(setCookies.length, 2);
    assert.ok(setCookies[0]!.includes('session=abc'));
    assert.ok(setCookies[0]!.includes('HttpOnly'));
    assert.ok(setCookies[1]!.includes('theme=dark'));

    const postJson = await app.fetch(
      new Request('http://localhost/json', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ count: 42 }),
      })
    );
    assert.deepEqual(await postJson.json(), { count: 42 });

    const postForm = await app.fetch(
      new Request('http://localhost/form', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'a=1&b=hello+zee',
      })
    );
    assert.deepEqual(await postForm.json(), { a: '1', b: 'hello zee' });

    const postText = await app.fetch(
      new Request('http://localhost/text', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'raw text',
      })
    );
    assert.equal(await postText.text(), 'raw text');
  });

  it('supports decorate(), state(), group() without double hook execution, and guard()', async () => {
    let rootHookRuns = 0;
    let groupHookRuns = 0;

    const app = new Zee({ prefix: '/api' })
      .decorate('version', '1.0')
      .state('hits', 0)
      .onBeforeHandle(() => {
        rootHookRuns++;
      })
      .group('/v1', (v1) =>
        v1
          .onBeforeHandle(() => {
            groupHookRuns++;
          })
          .get('/status', ({ version, store }) => {
            store.hits++;
            return { version, hits: store.hits };
          })
      )
      .guard(
        {
          onBeforeHandle({ headers, status }) {
            if (headers['x-guard'] !== 'pass') {
              return status(403, { error: 'Guarded' });
            }
          },
        },
        (guarded) => guarded.get('/admin', () => ({ admin: true }))
      );

    assert.equal(app.routes.length, 2);

    const r1 = await app.fetch(new Request('http://localhost/api/v1/status'));
    assert.deepEqual(await r1.json(), { version: '1.0', hits: 1 });
    assert.equal(rootHookRuns, 1);
    assert.equal(groupHookRuns, 1);

    const r2 = await app.fetch(new Request('http://localhost/api/admin'));
    assert.equal(r2.status, 403);

    const r3 = await app.fetch(
      new Request('http://localhost/api/admin', {
        headers: { 'x-guard': 'pass' },
      })
    );
    assert.equal(r3.status, 200);
    assert.deepEqual(await r3.json(), { admin: true });
  });

  it('supports redirects, binary responses, and SSE streams', async () => {
    const app = new Zee()
      .get('/go', ({ redirect }) => redirect('https://example.com', 301))
      .get('/bin', () => new Uint8Array([1, 2, 3]))
      .get('/events', () =>
        sse(
          (async function* () {
            yield { event: 'tick', data: { n: 1 } };
            yield 'done';
          })()
        )
      );

    const redir = await app.fetch(new Request('http://localhost/go'));
    assert.equal(redir.status, 301);
    assert.equal(redir.headers.get('location'), 'https://example.com');

    const bin = await app.fetch(new Request('http://localhost/bin'));
    assert.deepEqual(new Uint8Array(await bin.arrayBuffer()), new Uint8Array([1, 2, 3]));

    const events = await app.fetch(new Request('http://localhost/events'));
    assert.ok(events.headers.get('content-type')?.includes('text/event-stream'));
    const sseText = await events.text();
    assert.ok(sseText.includes('event: tick\ndata: {"n":1}\n\n'));
    assert.ok(sseText.includes('data: done\n\n'));
  });

  it('enforces security guardrails: maxBodySize, malformed JSON, CRLF injection, and prototype keys', async () => {
    const app = new Zee({ maxBodySize: 16 })
      .post('/echo', ({ body }) => body)
      .get('/query', ({ query }) => ({
        normal: query.normal,
        polluted: ({} as Record<string, unknown>).polluted ?? null,
      }))
      .get('/crlf', ({ set }) => {
        set.headers['x-bad'] = 'ok\r\nInjected: bad';
        return 'no';
      });

    const tooBig = await app.fetch(
      new Request('http://localhost/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: 'this payload is way over 16 bytes' }),
      })
    );
    assert.equal(tooBig.status, 413);

    const badJson = await app.fetch(
      new Request('http://localhost/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad',
      })
    );
    assert.equal(badJson.status, 400);

    const proto = await app.fetch(
      new Request('http://localhost/query?__proto__[polluted]=yes&normal=1')
    );
    assert.deepEqual(await proto.json(), { normal: '1', polluted: null });

    const crlf = await app.fetch(new Request('http://localhost/crlf'));
    assert.equal(crlf.status, 500);
  });
});
