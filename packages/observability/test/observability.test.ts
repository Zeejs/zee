import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee } from '@zee-js/zee';
import { logger, requestId, serverTiming, type LogEntry } from '@zee-js/observability';

describe('@zee-js/observability', () => {
  it('generates and sanitizes x-request-id headers against CRLF/invalid input', async () => {
    const app = new Zee()
      .use(requestId())
      .get('/ping', ({ requestId }) => ({ requestId }));

    const r1 = await app.fetch(new Request('http://localhost/ping'));
    const generated = r1.headers.get('x-request-id');
    assert.ok(generated && generated.length >= 16);
    assert.deepEqual(await r1.json(), { requestId: generated });

    const r2 = await app.fetch(
      new Request('http://localhost/ping', {
        headers: { 'x-request-id': 'req-trace-42' },
      })
    );
    assert.equal(r2.headers.get('x-request-id'), 'req-trace-42');

    // Unsafe incoming request ID is rejected and replaced
    const r3 = await app.fetch(
      new Request('http://localhost/ping', {
        headers: { 'x-request-id': 'bad id with spaces' },
      })
    );
    assert.notEqual(r3.headers.get('x-request-id'), 'bad id with spaces');
  });

  it('logs structured entries in afterResponse and redacts sensitive headers', async () => {
    const logs: LogEntry[] = [];
    const app = new Zee()
      .use(requestId())
      .use(logger({ includeHeaders: true, sink: (entry) => logs.push(entry) }))
      .get('/users/:id', ({ params }) => ({ id: params.id }))
      .get('/fail', () => {
        throw new Error('database offline');
      });

    const res = await app.fetch(
      new Request('http://localhost/users/9', {
        headers: {
          authorization: 'Bearer secret-token',
          cookie: 'sid=abc',
          'x-custom': 'visible',
        },
      })
    );
    assert.equal(res.status, 200);

    await app.fetch(new Request('http://localhost/fail'));
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(logs.length, 2);
    assert.equal(logs[0]!.level, 'info');
    assert.equal(logs[0]!.route, '/users/:id');
    assert.equal(logs[0]!.headers?.authorization, '[REDACTED]');
    assert.equal(logs[0]!.headers?.cookie, '[REDACTED]');
    assert.equal(logs[0]!.headers?.['x-custom'], 'visible');

    assert.equal(logs[1]!.level, 'error');
    assert.equal(logs[1]!.status, 500);
    assert.equal(logs[1]!.error, 'database offline');
  });

  it('emits RFC Server-Timing headers from app.trace() stage instrumentation', async () => {
    const app = new Zee()
      .use(serverTiming())
      .get('/compute', () => ({ computed: true }));

    const res = await app.fetch(new Request('http://localhost/compute'));
    assert.equal(res.status, 200);
    const st = res.headers.get('server-timing') ?? '';
    assert.ok(st.includes('handle;dur='), `Expected handle timing in "${st}"`);
    assert.ok(st.includes('total;dur='), `Expected total timing in "${st}"`);
  });
});
