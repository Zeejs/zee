import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee, sse, t } from '../src/index.ts';
import { cors } from '../../cors/src/index.ts';
import { csrf, securityHeaders } from '../../security/src/index.ts';
import { session } from '../../auth/src/index.ts';
import { requestId, serverTiming } from '../../observability/src/index.ts';

describe('Phase 7 Security, Cookies, Production Redaction & SSE Integration', () => {
  it('enforces maxBodySize over HTTP, redacts unexpected errors in production, and preserves security/CORS headers', async () => {
    const app = new Zee({ production: true, maxBodySize: 128 })
      .use(cors({ origin: 'https://app.example', credentials: true }))
      .use(
        securityHeaders({
          contentSecurityPolicy: { 'default-src': ["'self'"] },
          strictTransportSecurity: true,
        })
      )
      .use(requestId())
      .post(
        '/echo',
        ({ body }) => ({ ok: true, size: JSON.stringify(body).length }),
        { body: t.Object({ msg: t.String() }) }
      )
      .get('/boom', () => {
        throw new Error('pg://postgres:supersecret@10.0.0.5:5432/prod');
      });

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      // 1. Oversized request body rejected cleanly with 413 (socket-level on Bun, parser-level on Node)
      const bigBody = JSON.stringify({ msg: 'x'.repeat(512) });
      const resBig = await fetch(`${srv.url.origin}/echo`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://app.example',
        },
        body: bigBody,
      });
      assert.equal(resBig.status, 413);

      // Parser-level 413 via app.fetch also preserves CORS and security headers
      const resBigFetch = await app.fetch(
        new Request('http://localhost/echo', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://app.example',
          },
          body: bigBody,
        })
      );
      assert.equal(resBigFetch.status, 413);
      assert.equal(
        resBigFetch.headers.get('access-control-allow-origin'),
        'https://app.example'
      );
      assert.equal(resBigFetch.headers.get('x-content-type-options'), 'nosniff');

      // 2. Unhandled internal error redacted in production mode
      const resBoom = await fetch(`${srv.url.origin}/boom`, {
        headers: { origin: 'https://app.example' },
      });
      assert.equal(resBoom.status, 500);
      const text = await resBoom.text();
      assert.ok(!text.includes('supersecret'));
      assert.ok(!text.includes('postgres'));
      assert.equal(
        resBoom.headers.get('access-control-allow-origin'),
        'https://app.example'
      );
      assert.ok(resBoom.headers.get('strict-transport-security')?.includes('max-age='));
      assert.ok(resBoom.headers.get('x-request-id'));
    } finally {
      await app.stop(true);
    }
  });

  it('sets Secure, HttpOnly, SameSite=None, Partitioned flags on cross-site session & CSRF cookies', async () => {
    const app = new Zee()
      .use(
        session<{ role?: string }>({
          secret: 'cross-site-session-secret-32-bytes',
          sameSite: 'none',
        })
      )
      .use(csrf({ secret: 'cross-site-csrf-secret-32-bytes', sameSite: 'none' }))
      .get('/bootstrap', async ({ session, csrfToken }) => {
        session.set('role', 'member');
        const token = await csrfToken();
        return { token };
      });

    const res = await app.fetch(new Request('http://localhost/bootstrap'));
    assert.equal(res.status, 200);
    const cookies = res.headers.getSetCookie();
    assert.equal(cookies.length, 2);

    const sidCookie = cookies.find((c) => c.startsWith('zee_sid='));
    const csrfCookie = cookies.find((c) => c.startsWith('zee_csrf='));
    if (!sidCookie || !csrfCookie) {
      assert.fail('Expected both zee_sid and zee_csrf Set-Cookie headers');
    }

    const cookiePairList: string[] = [sidCookie, csrfCookie];
    for (const c of cookiePairList) {
      assert.ok(c.includes('Secure'), `Expected Secure flag in "${c}"`);
      assert.ok(c.includes('SameSite=None'), `Expected SameSite=None in "${c}"`);
      assert.ok(c.includes('Partitioned'), `Expected Partitioned in "${c}"`);
    }
    assert.ok(sidCookie.includes('HttpOnly'));
  });

  it('streams Server-Sent Events cleanly alongside observability plugins and isolates concurrent Server-Timing', async () => {
    const app = new Zee()
      .use(requestId())
      .use(serverTiming())
      .get('/events', () =>
        sse(async function* () {
          yield { id: '1', event: 'tick', data: { step: 1 } };
          yield { id: '2', event: 'tick', data: { step: 2 } };
        })
      )
      .get('/slow-a', async () => {
        await new Promise((r) => setTimeout(r, 15));
        return { which: 'a' };
      })
      .get('/fast-b', () => ({ which: 'b' }));

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const sseRes = await fetch(`${srv.url.origin}/events`);
      assert.equal(sseRes.status, 200);
      assert.ok(
        sseRes.headers.get('content-type')?.includes('text/event-stream')
      );
      assert.ok(sseRes.headers.get('x-request-id'));
      const sseText = await sseRes.text();
      assert.ok(sseText.includes('event: tick'));
      assert.ok(sseText.includes('data: {"step":1}'));
      assert.ok(sseText.includes('data: {"step":2}'));

      // Concurrent async + sync requests keep Server-Timing isolated
      const [resA, resB] = await Promise.all([
        fetch(`${srv.url.origin}/slow-a`),
        fetch(`${srv.url.origin}/fast-b`),
      ]);
      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);
      const stA = resA.headers.get('server-timing') ?? '';
      const stB = resB.headers.get('server-timing') ?? '';
      assert.ok(stA.includes('handle;dur='));
      assert.ok(stB.includes('handle;dur='));
    } finally {
      await app.stop(true);
    }
  });
});
