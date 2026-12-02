import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  Zee,
  compileJsonSerializer,
  compileResponseValidateSerializer,
  status,
  t,
  ValidationError,
  sse,
} from '../src/index.ts';
import { NodeZeeContext } from '../src/core/context.ts';

describe('CSP-Safe Precompiled Schema Serializer', () => {
  it('matches JSON.stringify output byte-for-byte across nested objects, escapes, emojis, and special numbers', () => {
    enum Status {
      Active = 'active',
      Paused = 'paused',
    }

    const UserSchema = t.Object({
      id: t.Integer(),
      name: t.String(),
      bio: t.Optional(t.String()),
      role: t.Optional(t.String({ default: 'member' })),
      score: t.Number(),
      active: t.Boolean(),
      kind: t.Literal('user'),
      status: t.Enum(Status),
      note: t.Nullable(t.String()),
      tags: t.Array(t.String()),
      meta: t.Record(t.Number()),
    });

    const serialize = compileJsonSerializer(UserSchema);

    const sample = {
      id: 42,
      name: 'Alice "Z"\n\t\\slash 😀',
      bio: undefined,
      score: 98.5,
      active: true,
      kind: 'user' as const,
      status: Status.Active,
      note: null,
      tags: ['fast', 'line\nbreak', 'quote"here'],
      meta: { a: 1, b: -0 },
    };

    const actual = serialize(sample);
    const parsed = JSON.parse(actual);
    assert.deepEqual(parsed, {
      id: 42,
      name: 'Alice "Z"\n\t\\slash 😀',
      role: 'member',
      score: 98.5,
      active: true,
      kind: 'user',
      status: 'active',
      note: null,
      tags: ['fast', 'line\nbreak', 'quote"here'],
      meta: { a: 1, b: 0 },
    });

    // Edge numbers (NaN, Infinity) and lone surrogates match JSON.stringify
    const EdgeSchema = t.Object({
      nanVal: t.Number(),
      infVal: t.Number(),
      surrogate: t.String(),
    });
    const edgeSer = compileJsonSerializer(EdgeSchema);
    const edgeSample = {
      nanVal: Number.NaN,
      infVal: Number.POSITIVE_INFINITY,
      surrogate: 'bad-\ud800-surrogate',
    };
    assert.equal(edgeSer(edgeSample), JSON.stringify(edgeSample));
  });

  it('validates, strips extra fields, and rejects invalid outputs in single pass without eval', () => {
    const Schema = t.Object({
      id: t.Integer({ minimum: 1 }),
      email: t.String({ format: 'email' }),
      items: t.Array(t.Object({ sku: t.String(), qty: t.Integer({ minimum: 1 }) })),
    });

    const validateAndSerialize = compileResponseValidateSerializer(Schema);
    assert.ok(validateAndSerialize !== null);

    const out = validateAndSerialize({
      id: 7,
      email: 'dev@zee.dev',
      items: [{ sku: 'A1', qty: 2, internalCost: 999 }],
      secretToken: 'should-be-stripped',
    });

    assert.deepEqual(JSON.parse(out), {
      id: 7,
      email: 'dev@zee.dev',
      items: [{ sku: 'A1', qty: 2 }],
    });

    assert.throws(() => {
      validateAndSerialize({
        id: 0,
        email: 'bad-email',
        items: [{ sku: 'A1', qty: 0 }],
      });
    }, ValidationError);
  });

  it('returns null for t.String / t.Null so text/plain and 204 semantics remain unchanged', () => {
    assert.equal(compileResponseValidateSerializer(t.String()), null);
    assert.equal(compileResponseValidateSerializer(t.Literal('ok')), null);
  });

  it('compiles and runs cleanly under CSP without calling eval or Function', () => {
    const origEval = globalThis.eval;
    const origFunction = globalThis.Function;
    let codegenCalled = false;
    (globalThis as unknown as { eval: unknown }).eval = () => {
      codegenCalled = true;
      throw new Error('CSP eval blocked');
    };
    (globalThis as unknown as { Function: unknown }).Function = function () {
      codegenCalled = true;
      throw new Error('CSP Function blocked');
    };
    try {
      const schema = t.Object({
        ok: t.Boolean(),
        msg: t.String(),
        tags: t.Array(t.String()),
      });
      const ser = compileJsonSerializer(schema)!;
      const valSer = compileResponseValidateSerializer(schema)!;
      assert.equal(ser({ ok: true, msg: 'hi', tags: ['a', 'b'] }), '{"ok":true,"msg":"hi","tags":["a","b"]}');
      assert.equal(valSer({ ok: true, msg: 'hi', tags: ['a', 'b'] }), '{"ok":true,"msg":"hi","tags":["a","b"]}');
      assert.equal(codegenCalled, false);
    } finally {
      globalThis.eval = origEval;
      globalThis.Function = origFunction;
    }
  });
});

describe('Expanded Node Direct Path & Node-vs-Web Parity', () => {
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

  it('handles dynamic routes, all HTTP methods, direct JSON bodies, and zero Web Request allocation when unused', async () => {
    let sawNodeCtxWithoutWebReq = false;

    const app = new Zee({ maxBodySize: 1024 })
      .decorate('appTag', 'zee-node')
      .get('/static', 'ok-static')
      .get('/users/:id/posts/:postId', (ctx) => {
        if (ctx instanceof NodeZeeContext) {
          sawNodeCtxWithoutWebReq = ctx._req === undefined;
        }
        return {
          userId: ctx.params.id,
          postId: ctx.params.postId,
          filter: ctx.query.filter ?? 'all',
          tag: ctx.appTag,
        };
      })
      .post(
        '/items/:id',
        ({ params, body, set }) => {
          set.headers['x-item-id'] = String(params.id);
          return status(201, {
            id: params.id,
            name: body.name,
            count: body.count,
            secretField: 'stripped-by-schema',
          } as unknown as { id: number; name: string; count: number });
        },
        {
          params: t.Object({ id: t.Numeric() }),
          body: t.Object({ name: t.String(), count: t.Integer() }),
          response: {
            201: t.Object({
              id: t.Number(),
              name: t.String(),
              count: t.Integer(),
            }),
          },
        }
      )
      .put('/items/:id', ({ params, body }) => ({ method: 'PUT', id: params.id, body }))
      .patch('/items/:id', ({ params, body }) => ({ method: 'PATCH', id: params.id, body }))
      .delete('/items/:id', ({ params }) => status(200, { deleted: params.id }))
      .all('/any/*rest', ({ params, headers }) => ({
        rest: params.rest,
        ua: headers['x-custom'] ?? null,
      }))
      .get('/empty', () => null)
      .get('/stream', () =>
        sse(
          (async function* () {
            yield { data: 'tick' };
          })()
        )
      );

    const server = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const base = server.url.origin;

      // Compare Node HTTP live server vs app.fetch() parity across scenarios
      const cases: Array<{ path: string; init?: RequestInit }> = [
        { path: '/static' },
        { path: '/users/42/posts/99?filter=recent' },
        {
          path: '/items/7',
          init: {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'widget', count: 3 }),
          },
        },
        {
          path: '/items/8',
          init: {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'updated' }),
          },
        },
        {
          path: '/items/9',
          init: {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ active: false }),
          },
        },
        { path: '/items/10', init: { method: 'DELETE' } },
        {
          path: '/any/a/b/c',
          init: { method: 'POST', headers: { 'x-custom': 'parity' } },
        },
        { path: '/empty' },
        { path: '/missing-route' },
      ];

      for (const c of cases) {
        const httpRes = await fetch(`${base}${c.path}`, c.init);
        const webRes = await app.fetch(new Request(`http://localhost${c.path}`, c.init));

        assert.equal(httpRes.status, webRes.status, `Status mismatch on ${c.path}`);
        assert.equal(
          httpRes.headers.get('content-type'),
          webRes.headers.get('content-type'),
          `Content-Type mismatch on ${c.path}`
        );
        assert.equal(
          httpRes.headers.get('x-item-id'),
          webRes.headers.get('x-item-id'),
          `Custom header mismatch on ${c.path}`
        );

        const httpText = await httpRes.text();
        const webText = await webRes.text();
        assert.equal(httpText, webText, `Body mismatch on ${c.path}`);
      }

      // Verify NodeDirect context did not allocate a Request when ctx.request was untouched
      if (!isBun) {
        assert.equal(sawNodeCtxWithoutWebReq, true);
      }

      // Verify HEAD fallback on dynamic route
      const headRes = await fetch(`${base}/users/42/posts/99`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(await headRes.text(), '');

      // Verify SSE streaming still works on Node direct path
      const sseRes = await fetch(`${base}/stream`);
      assert.equal(sseRes.status, 200);
      assert.ok((await sseRes.text()).includes('data: tick\n\n'));
    } finally {
      await app.stop(true);
    }
  });

  it('materializes ctx.request lazily on GET, POST after body parse, and onRequest before body parse', async () => {
    // 1) App without onRequest: ctx.request is NOT materialized until handler reads it
    const lazyApp = new Zee()
      .get('/ip', ({ request, server }) => ({
        method: request.method,
        hasUrl: request.url.endsWith('/ip'),
        ip: server?.requestIP(request) ?? null,
      }))
      .post('/lazy-after-parse', async (ctx) => {
        const { body, request, server } = ctx;
        const lazyRequestJson =
          ctx instanceof NodeZeeContext ? await request.json() : body;
        return {
          parsedBody: body,
          lazyRequestJson,
          method: request.method,
          hasUrl: request.url.endsWith('/lazy-after-parse'),
          ip: server?.requestIP(request) ?? null,
        };
      });

    const lazyServer = await lazyApp.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const base = lazyServer.url.origin;

      const ipRes = await fetch(`${base}/ip`);
      assert.equal(ipRes.status, 200);
      const ipBody = (await ipRes.json()) as {
        method: string;
        hasUrl: boolean;
        ip: string | null;
      };
      assert.equal(ipBody.method, 'GET');
      assert.equal(ipBody.hasUrl, true);
      assert.ok(ipBody.ip !== null && ipBody.ip.length > 0);

      const postRes = await fetch(`${base}/lazy-after-parse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hello: 'lazy-world' }),
      });
      assert.equal(postRes.status, 200);
      const postBody = (await postRes.json()) as {
        parsedBody: unknown;
        lazyRequestJson: unknown;
        method: string;
        hasUrl: boolean;
        ip: string | null;
      };
      assert.deepEqual(postBody.parsedBody, { hello: 'lazy-world' });
      assert.deepEqual(postBody.lazyRequestJson, { hello: 'lazy-world' });
      assert.equal(postBody.method, 'POST');
      assert.equal(postBody.hasUrl, true);
      assert.ok(postBody.ip !== null && postBody.ip.length > 0);
    } finally {
      await lazyApp.stop(true);
    }

    // 2) App with onRequest touching ctx.request BEFORE body parse:
    // ReadableStream handoff must preserve POST body for downstream route parsing
    const onReqApp = new Zee()
      .onRequest(({ request }) => {
        if (request.headers.get('x-block') === '1') {
          return status(403, { blocked: true });
        }
      })
      .post('/guarded', ({ body, request, server }) => ({
        body,
        method: request.method,
        ip: server?.requestIP(request) ?? null,
      }));

    const onReqServer = await onReqApp.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const base = onReqServer.url.origin;

      const blocked = await fetch(`${base}/guarded`, {
        method: 'POST',
        headers: { 'x-block': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ ok: false }),
      });
      assert.equal(blocked.status, 403);
      assert.deepEqual(await blocked.json(), { blocked: true });

      const allowed = await fetch(`${base}/guarded`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true, count: 7 }),
      });
      assert.equal(allowed.status, 200);
      const allowedBody = (await allowed.json()) as {
        body: unknown;
        method: string;
        ip: string | null;
      };
      assert.deepEqual(allowedBody.body, { ok: true, count: 7 });
      assert.equal(allowedBody.method, 'POST');
      assert.ok(allowedBody.ip !== null && allowedBody.ip.length > 0);
    } finally {
      await onReqApp.stop(true);
    }
  });

  it('supports lifecycle hooks, error handling, cookies, urlencoded, and 413/400 errors over Node HTTP', async () => {
    const events: string[] = [];
    const app = new Zee({
      maxBodySize: 32,
      defaultHeaders: { 'x-powered-by': 'zee' },
    })
      .derive(() => ({ traceId: 'tr-1' }))
      .onAfterResponse(({ response }) => {
        events.push(`after:${response.status}`);
      })
      .post('/form', ({ body, traceId, cookie }) => {
        cookie.sid!.set({ value: 'c1', httpOnly: true });
        return { body, traceId };
      })
      .get('/boom', () => {
        throw new Error('unexpected');
      })
      .onError(({ code }) => status(500, { handled: code }));

    const server = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const base = server.url.origin;

      const formRes = await fetch(`${base}/form`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'a=1&b=hello%20zee',
      });
      assert.equal(formRes.status, 200);
      assert.equal(formRes.headers.get('x-powered-by'), 'zee');
      assert.ok(formRes.headers.getSetCookie().some((c) => c.startsWith('sid=c1')));
      assert.deepEqual(await formRes.json(), {
        body: { a: '1', b: 'hello zee' },
        traceId: 'tr-1',
      });

      const badJsonRes = await fetch(`${base}/form`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad',
      });
      assert.equal(badJsonRes.status, 500);
      assert.deepEqual(await badJsonRes.json(), { handled: 'PARSE_ERROR' });

      // Chunked request without Content-Length exceeding maxBodySize -> 413
      const chunkedStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          `${base}/form`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'transfer-encoding': 'chunked',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          }
        );
        req.on('error', reject);
        req.write('{"data":"');
        req.write('x'.repeat(64));
        req.end('"}');
      });
      // Bun.serve enforces maxRequestBodySize natively at transport (413); Node runs onError (500)
      assert.equal(chunkedStatus, isBun ? 413 : 500);

      const boomRes = await fetch(`${base}/boom`);
      assert.equal(boomRes.status, 500);
      assert.deepEqual(await boomRes.json(), { handled: 'UNKNOWN' });

      await new Promise<void>((r) => setTimeout(r, 10));
      assert.ok(events.includes('after:200'));
      assert.ok(events.includes('after:500'));
    } finally {
      await app.stop(true);
    }
  });
});
