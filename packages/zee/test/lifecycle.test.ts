import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Zee, ZeeError, status } from '../src/index.ts';

describe('Request Lifecycle Engine', () => {
  it('executes all lifecycle stages in exact chronological order', async () => {
    const events: string[] = [];

    const app = new Zee()
      .onRequest(() => {
        events.push('request');
      })
      .onParse(async (ctx) => {
        events.push('parse');
        return await ctx.request.json();
      })
      .onTransform(() => {
        events.push('transform');
      })
      .derive(() => {
        events.push('derive');
        return { derivedTag: 'ok' };
      })
      .onBeforeHandle(() => {
        events.push('beforeHandle');
      })
      .resolve(() => {
        events.push('resolve');
        return { resolvedTag: 'ok' };
      })
      .onAfterHandle(({ responseValue }) => {
        events.push('afterHandle');
        return { wrapped: responseValue };
      })
      .onMapResponse(({ responseValue, set }) => {
        events.push('mapResponse');
        return Response.json(responseValue, { status: set.status });
      })
      .onAfterResponse(() => {
        events.push('afterResponse');
      })
      .post('/items', ({ body, derivedTag, resolvedTag }) => {
        events.push('handler');
        return { body, derivedTag, resolvedTag };
      });

    const res = await app.fetch(
      new Request('http://localhost/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'zee' }),
      })
    );

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      wrapped: {
        body: { name: 'zee' },
        derivedTag: 'ok',
        resolvedTag: 'ok',
      },
    });

    // Wait one microtask turn for afterResponse
    await new Promise<void>((r) => queueMicrotask(() => r()));

    assert.deepEqual(events, [
      'request',
      'parse',
      'transform',
      'derive',
      'beforeHandle',
      'resolve',
      'handler',
      'afterHandle',
      'mapResponse',
      'afterResponse',
    ]);
  });

  it('supports early termination from onRequest and onBeforeHandle', async () => {
    let handlerCalled = false;

    const app = new Zee()
      .onRequest(({ request }) => {
        if (request.headers.get('x-block') === '1') {
          return status(403, { blocked: 'request' });
        }
      })
      .get(
        '/protected',
        () => {
          handlerCalled = true;
          return { ok: true };
        },
        {
          onBeforeHandle({ headers }) {
            if (!headers.authorization) {
              return status(401, { error: 'Unauthorized' });
            }
          },
        }
      );

    const r1 = await app.fetch(
      new Request('http://localhost/protected', {
        headers: { 'x-block': '1' },
      })
    );
    assert.equal(r1.status, 403);
    assert.deepEqual(await r1.json(), { blocked: 'request' });
    assert.equal(handlerCalled, false);

    const r2 = await app.fetch(new Request('http://localhost/protected'));
    assert.equal(r2.status, 401);
    assert.deepEqual(await r2.json(), { error: 'Unauthorized' });
    assert.equal(handlerCalled, false);

    const r3 = await app.fetch(
      new Request('http://localhost/protected', {
        headers: { authorization: 'Bearer tok' },
      })
    );
    assert.equal(r3.status, 200);
    assert.deepEqual(await r3.json(), { ok: true });
    assert.equal(handlerCalled, true);
  });

  it('supports resolve short-circuiting with status()', async () => {
    const app = new Zee()
      .resolve(({ headers }) => {
        if (headers['x-api-key'] !== 'secret') {
          return status(401, { error: 'Bad key' });
        }
        return { clientId: 'client-1' };
      })
      .get('/me', ({ clientId }) => ({ clientId }));

    const fail = await app.fetch(new Request('http://localhost/me'));
    assert.equal(fail.status, 401);

    const ok = await app.fetch(
      new Request('http://localhost/me', { headers: { 'x-api-key': 'secret' } })
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { clientId: 'client-1' });
  });

  it('handles route-level, custom, and global error handlers plus production redaction', async () => {
    class BillingError extends Error {}

    const app = new Zee({ production: true })
      .error({ BILLING_ERROR: BillingError })
      .onError(({ code, error, set }) => {
        if (code === 'BILLING_ERROR') {
          set.status = 402;
          return { code, detail: error.message };
        }
        if (code === 'NOT_FOUND') {
          set.status = 404;
          return { code: 'CUSTOM_404' };
        }
      })
      .get('/billing', () => {
        throw new BillingError('Card declined');
      })
      .get('/crash', () => {
        throw new Error('DB password leaked');
      })
      .get('/local-err', () => {
        throw new ZeeError('Local failure', { status: 400, code: 'LOCAL' });
      }, {
        onError({ code }) {
          return status(409, { intercepted: code });
        },
      });

    const r1 = await app.fetch(new Request('http://localhost/billing'));
    assert.equal(r1.status, 402);
    assert.deepEqual(await r1.json(), { code: 'BILLING_ERROR', detail: 'Card declined' });

    const r2 = await app.fetch(new Request('http://localhost/missing'));
    assert.equal(r2.status, 404);
    assert.deepEqual(await r2.json(), { code: 'CUSTOM_404' });

    const r3 = await app.fetch(new Request('http://localhost/crash'));
    assert.equal(r3.status, 500);
    const crashBody = (await r3.json()) as { error: string };
    assert.equal(crashBody.error, 'Internal Server Error');

    const r4 = await app.fetch(new Request('http://localhost/local-err'));
    assert.equal(r4.status, 409);
    assert.deepEqual(await r4.json(), { intercepted: 'LOCAL' });
  });

  it('emits trace timing events when trace() is registered', async () => {
    const traced: string[] = [];
    const app = new Zee()
      .trace((rec) => {
        traced.push(rec.event);
      })
      .get('/t', () => 'ok');

    const res = await app.fetch(new Request('http://localhost/t'));
    assert.equal(await res.text(), 'ok');
    assert.ok(traced.includes('handle'));
    assert.ok(traced.includes('mapResponse'));
  });
});
