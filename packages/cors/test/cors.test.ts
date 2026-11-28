import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee } from '@zee-js/zee';
import { cors } from '@zee-js/cors';

describe('@zee-js/cors', () => {
  it('handles OPTIONS preflight and actual GET requests with wildcard origin', async () => {
    const app = new Zee()
      .use(cors())
      .get('/hello', () => ({ ok: true }));

    const preflight = await app.fetch(
      new Request('http://localhost/hello', {
        method: 'OPTIONS',
        headers: {
          origin: 'https://example.com',
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'content-type, authorization',
        },
      })
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.ok(preflight.headers.get('access-control-allow-methods')?.includes('GET'));
    assert.equal(
      preflight.headers.get('access-control-allow-headers'),
      'content-type, authorization'
    );

    const res = await app.fetch(
      new Request('http://localhost/hello', {
        headers: { origin: 'https://example.com' },
      })
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('rejects wildcard origin combined with credentials: true', () => {
    assert.throws(
      () => cors({ origin: '*', credentials: true }),
      /cannot combine credentials: true with wildcard/i
    );
    assert.throws(
      () => cors({ origin: true, credentials: true }),
      /cannot combine credentials: true with wildcard/i
    );
  });

  it('validates dynamic origin allowlists, sets Vary: Origin, and preserves CORS on errors over HTTP', async () => {
    const app = new Zee()
      .use(
        cors({
          origin: ['https://app.example.com', /^https:\/\/.*\.trusted\.dev$/],
          credentials: true,
          exposedHeaders: ['x-request-id'],
          maxAge: 600,
        })
      )
      .get('/data', () => ({ secret: 1 }))
      .get('/boom', () => {
        throw new Error('boom');
      });

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const allowed = await fetch(`${srv.url.origin}/data`, {
        headers: { origin: 'https://sub.trusted.dev' },
      });
      assert.equal(allowed.status, 200);
      assert.equal(
        allowed.headers.get('access-control-allow-origin'),
        'https://sub.trusted.dev'
      );
      assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
      assert.equal(allowed.headers.get('vary'), 'Origin');
      assert.equal(allowed.headers.get('access-control-expose-headers'), 'x-request-id');

      const denied = await fetch(`${srv.url.origin}/data`, {
        headers: { origin: 'https://evil.example' },
      });
      assert.equal(denied.status, 200);
      assert.equal(denied.headers.get('access-control-allow-origin'), null);

      const errRes = await fetch(`${srv.url.origin}/boom`, {
        headers: { origin: 'https://app.example.com' },
      });
      assert.equal(errRes.status, 500);
      assert.equal(
        errRes.headers.get('access-control-allow-origin'),
        'https://app.example.com'
      );
    } finally {
      await app.stop(true);
    }
  });
});
