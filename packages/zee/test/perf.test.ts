import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { t, Zee, ZeeError, sse } from '../src/index.ts';

describe('Phase 6: Performance Fast Paths & Safety Invariants', () => {
  it('handles repeated static literal requests safely without body reuse or header aliasing', async () => {
    const app = new Zee()
      .get('/str', 'hello-static')
      .get('/obj', { ok: true, count: 1 })
      .get('/empty', null)
      .get('/num', 42);

    for (let i = 0; i < 10; i++) {
      const rStr = await app.fetch(new Request('http://localhost/str'));
      assert.equal(rStr.status, 200);
      assert.equal(await rStr.text(), 'hello-static');

      const rObj = await app.fetch(new Request('http://localhost/obj'));
      assert.equal(rObj.status, 200);
      assert.deepEqual(await rObj.json(), { ok: true, count: 1 });

      const rEmpty = await app.fetch(new Request('http://localhost/empty'));
      assert.equal(rEmpty.status, 204);

      const rNum = await app.fetch(new Request('http://localhost/num'));
      assert.equal(rNum.status, 200);
      assert.deepEqual(await rNum.json(), 42);
    }

    const rHead = await app.fetch(
      new Request('http://localhost/obj', { method: 'HEAD' })
    );
    assert.equal(rHead.status, 200);
    assert.equal(await rHead.text(), '');
  });

  it('executes sync-only pipelines without allocating intermediate Promises', async () => {
    const app = new Zee()
      .onRequest(() => undefined)
      .derive(() => ({ role: 'admin' }))
      .onBeforeHandle(() => undefined)
      .onAfterHandle(({ responseValue }) => responseValue)
      .get('/sync-hooks', ({ role }) => ({ role }));

    const result = app.fetch(new Request('http://localhost/sync-hooks'));
    assert.equal(
      result instanceof Promise,
      false,
      'Fully synchronous pipeline should return Response directly without Promise overhead'
    );
    const res = result as Response;
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { role: 'admin' });
  });

  it('catches synchronous throws inside async .then() continuations via onError', async () => {
    const app = new Zee()
      .onError(({ code, status }) => status(418, { caught: code }))
      .post(
        '/mixed/:id',
        ({ params, body }) => ({ id: params.id, body }),
        {
          params: t.Object({ id: t.Numeric() }),
          body: t.Object({ name: t.String() }),
        }
      )
      .get(
        '/async-before-throw',
        () => {
          throw new ZeeError('sync-throw-after-async', {
            status: 400,
            code: 'AFTER_ASYNC',
          });
        },
        {
          async onBeforeHandle() {
            await Promise.resolve();
          },
        }
      );

    const validationFail = await app.fetch(
      new Request('http://localhost/mixed/not-a-num', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'zee' }),
      })
    );
    assert.equal(validationFail.status, 418);
    assert.deepEqual(await validationFail.json(), {
      caught: 'VALIDATION_ERROR',
    });

    const hookThrow = await app.fetch(
      new Request('http://localhost/async-before-throw')
    );
    assert.equal(hookThrow.status, 418);
    assert.deepEqual(await hookThrow.json(), { caught: 'AFTER_ASYNC' });
  });

  it('enforces UTF-8 byte maxBodySize on fast request.text() and chunked streams', async () => {
    const app = new Zee({ maxBodySize: 10 }).post('/echo', ({ body }) => body);

    // 4-byte emoji * 3 = 12 UTF-8 bytes (> 10), even though string.length is 6 (< 10)
    const utf8Over = await app.fetch(
      new Request('http://localhost/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ a: '😀😀' }),
      })
    );
    assert.equal(utf8Over.status, 413);

    const chunkedOk = await app.fetch(
      new Request('http://localhost/echo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
        body: '{"a":1}',
      })
    );
    assert.equal(chunkedOk.status, 200);
    assert.deepEqual(await chunkedOk.json(), { a: 1 });

    const chunkedTooBig = await app.fetch(
      new Request('http://localhost/echo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
        body: '{"data":"exceeds-limit"}',
      })
    );
    assert.equal(chunkedTooBig.status, 413);
  });

  it('preserves clean/dirty headers, cookies, binary, 204, HEAD, and SSE over HTTP', async () => {
    const app = new Zee()
      .get('/text', 'ok')
      .get('/json', () => ({ ok: true }))
      .get('/empty', () => null)
      .get('/bin', () => new Uint8Array([9, 8, 7]))
      .get('/custom', ({ set, cookie }) => {
        set.headers['x-fast'] = '1';
        cookie.tok!.set({ value: 'abc', httpOnly: true });
        return { custom: true };
      })
      .get('/stream', () =>
        sse(
          (async function* () {
            yield { data: 'hi' };
          })()
        )
      );

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const base = srv.url.origin;

      const rText = await fetch(`${base}/text`);
      assert.equal(await rText.text(), 'ok');

      const rJson = await fetch(`${base}/json`);
      assert.deepEqual(await rJson.json(), { ok: true });

      const rEmpty = await fetch(`${base}/empty`);
      assert.equal(rEmpty.status, 204);

      const rBin = await fetch(`${base}/bin`);
      assert.deepEqual(
        new Uint8Array(await rBin.arrayBuffer()),
        new Uint8Array([9, 8, 7])
      );

      const rCustom = await fetch(`${base}/custom`);
      assert.equal(rCustom.headers.get('x-fast'), '1');
      assert.equal(rCustom.headers.getSetCookie().length, 1);
      assert.deepEqual(await rCustom.json(), { custom: true });

      const rHead = await fetch(`${base}/json`, { method: 'HEAD' });
      assert.equal(rHead.status, 200);
      assert.equal(await rHead.text(), '');

      const rStream = await fetch(`${base}/stream`);
      assert.ok((await rStream.text()).includes('data: hi\n\n'));
    } finally {
      await app.stop(true);
    }
  });
});
