import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee } from '@zee-js/zee';
import { csrf, rateLimit, securityHeaders } from '@zee-js/security';

describe('@zee-js/security', () => {
  it('applies default and custom security headers including CSP and HSTS', async () => {
    const app = new Zee()
      .use(
        securityHeaders({
          contentSecurityPolicy: {
            'default-src': ["'self'"],
            'object-src': ["'none'"],
          },
          strictTransportSecurity: { maxAge: 31536000, includeSubDomains: true, preload: true },
        })
      )
      .get('/ok', () => 'ok');

    const res = await app.fetch(new Request('http://localhost/ok'));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(
      res.headers.get('content-security-policy'),
      "default-src 'self'; object-src 'none'"
    );
    assert.equal(
      res.headers.get('strict-transport-security'),
      'max-age=31536000; includeSubDomains; preload'
    );
  });

  it('enforces rate limits with 429 and RateLimit-* headers over HTTP and cleans up on stop', async () => {
    const app = new Zee()
      .use(rateLimit({ max: 2, windowMs: 10_000 }))
      .get('/ping', () => 'pong');

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const r1 = await fetch(`${srv.url.origin}/ping`);
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get('ratelimit-limit'), '2');
      assert.equal(r1.headers.get('ratelimit-remaining'), '1');

      const r2 = await fetch(`${srv.url.origin}/ping`);
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('ratelimit-remaining'), '0');

      const r3 = await fetch(`${srv.url.origin}/ping`);
      assert.equal(r3.status, 429);
      assert.ok(Number(r3.headers.get('retry-after')) >= 1);
    } finally {
      await app.stop(true);
    }
  });

  it('issues HMAC-signed CSRF tokens and blocks missing, forged, or cross-origin mutations', async () => {
    const app = new Zee()
      .use(csrf({ secret: 'test-csrf-secret-key-at-least-32-bytes' }))
      .get('/csrf-token', async ({ csrfToken }) => ({
        token: await csrfToken(),
      }))
      .post('/transfer', ({ body }) => ({ transferred: true, body }));

    const tokRes = await app.fetch(new Request('http://localhost/csrf-token'));
    assert.equal(tokRes.status, 200);
    const { token } = (await tokRes.json()) as { token: string };
    assert.ok(token.includes('.'));

    // Missing CSRF token
    const missing = await app.fetch(
      new Request('http://localhost/transfer', {
        method: 'POST',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        body: '{"amount":100}',
      })
    );
    assert.equal(missing.status, 403);

    // Tampered token
    const forged = await app.fetch(
      new Request('http://localhost/transfer', {
        method: 'POST',
        headers: {
          host: 'localhost',
          cookie: `zee_csrf=${token}`,
          'x-csrf-token': `${token}tamper`,
          'content-type': 'application/json',
        },
        body: '{"amount":100}',
      })
    );
    assert.equal(forged.status, 403);

    // Cross-origin header blocked
    const crossOrigin = await app.fetch(
      new Request('http://localhost/transfer', {
        method: 'POST',
        headers: {
          host: 'localhost',
          origin: 'https://evil.example',
          cookie: `zee_csrf=${token}`,
          'x-csrf-token': token,
          'content-type': 'application/json',
        },
        body: '{"amount":100}',
      })
    );
    assert.equal(crossOrigin.status, 403);

    // Valid same-origin + signed token succeeds
    const ok = await app.fetch(
      new Request('http://localhost/transfer', {
        method: 'POST',
        headers: {
          host: 'localhost',
          origin: 'http://localhost',
          cookie: `zee_csrf=${token}`,
          'x-csrf-token': token,
          'content-type': 'application/json',
        },
        body: '{"amount":100}',
      })
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { transferred: true, body: { amount: 100 } });
  });
});
