import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee } from '@zee-js/zee';
import { apiKey, createJwtService, jwt, rbac, session } from '@zee-js/auth';

describe('@zee-js/auth', () => {
  it('signs and verifies Web Crypto JWTs, rejects alg:none, and enforces RBAC roles/permissions', async () => {
    const secret = 'super-secret-jwt-key-for-testing-32bytes';
    const app = new Zee()
      .use(jwt({ secret, issuer: 'zee-auth', audience: 'api', expiresInSec: 60 }))
      .use(rbac())
      .post('/login', async ({ jwt }) => ({
        token: await jwt.sign({
          sub: 'u-1',
          roles: ['editor'],
          permissions: ['posts:write'],
        }),
      }))
      .get(
        '/me',
        ({ user }) => ({ sub: user.sub, roles: user.roles }),
        { requireAuth: true }
      )
      .delete(
        '/admin',
        () => ({ deleted: true }),
        { requireAuth: true, roles: 'admin' }
      )
      .post(
        '/posts',
        () => ({ created: true }),
        { requireAuth: true, permissions: ['posts:write'] }
      );

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const loginRes = await fetch(`${srv.url.origin}/login`, { method: 'POST' });
      const { token } = (await loginRes.json()) as { token: string };

      const unauth = await fetch(`${srv.url.origin}/me`);
      assert.equal(unauth.status, 401);

      // Unsigned alg:none attack token rejected
      const fakeHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const fakeBody = Buffer.from(JSON.stringify({ sub: 'u-1', roles: ['admin'] })).toString('base64url');
      const algNoneRes = await fetch(`${srv.url.origin}/me`, {
        headers: { authorization: `Bearer ${fakeHeader}.${fakeBody}.sig` },
      });
      assert.equal(algNoneRes.status, 401);

      const meRes = await fetch(`${srv.url.origin}/me`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(meRes.status, 200);
      assert.deepEqual(await meRes.json(), { sub: 'u-1', roles: ['editor'] });

      // Lacks 'admin' role -> 403 Forbidden
      const adminRes = await fetch(`${srv.url.origin}/admin`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(adminRes.status, 403);

      // Has 'posts:write' permission -> 200
      const postRes = await fetch(`${srv.url.origin}/posts`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(postRes.status, 200);
    } finally {
      await app.stop(true);
    }
  });

  it('rejects expired JWT tokens', async () => {
    const svc = createJwtService({ secret: 'expired-check-secret-key-32bytes' });
    const expired = await svc.sign({ sub: 'u-2', exp: Math.floor(Date.now() / 1000) - 10 });
    assert.equal(await svc.verify(expired), null);
  });

  it('manages signed HttpOnly sessions with regeneration and destroy', async () => {
    const app = new Zee()
      .use(session<{ user?: string }>({ secret: 'session-hmac-secret-32-bytes-key' }))
      .post('/login', async ({ session }) => {
        await session.regenerate();
        session.set('user', 'alice');
        return { sid: session.id };
      })
      .get('/whoami', ({ session }) => ({ user: session.get('user') ?? null }))
      .post('/logout', async ({ session }) => {
        await session.destroy();
        return { ok: true };
      });

    const rLogin = await app.fetch(
      new Request('http://localhost/login', { method: 'POST' })
    );
    assert.equal(rLogin.status, 200);
    const setCookie = rLogin.headers.getSetCookie()[0]!;
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Lax'));
    const cookiePair = setCookie.split(';')[0]!;

    const rWho = await app.fetch(
      new Request('http://localhost/whoami', { headers: { cookie: cookiePair } })
    );
    assert.deepEqual(await rWho.json(), { user: 'alice' });

    // Tampered session signature must not load data
    const rTamper = await app.fetch(
      new Request('http://localhost/whoami', {
        headers: { cookie: `${cookiePair}tampered` },
      })
    );
    assert.deepEqual(await rTamper.json(), { user: null });

    await app.fetch(
      new Request('http://localhost/logout', {
        method: 'POST',
        headers: { cookie: cookiePair },
      })
    );
    const rAfterLogout = await app.fetch(
      new Request('http://localhost/whoami', { headers: { cookie: cookiePair } })
    );
    assert.deepEqual(await rAfterLogout.json(), { user: null });
  });

  it('authenticates SHA-256 hashed API keys via requireApiKey macro', async () => {
    const app = new Zee()
      .use(
        apiKey({
          keys: {
            'zee_live_key_123': { id: 'svc-billing', roles: ['service'] },
          },
        })
      )
      .get(
        '/billing',
        ({ apiKeyRecord }) => ({ serviceId: apiKeyRecord.id }),
        { requireApiKey: true }
      );

    assert.equal(
      (await app.fetch(new Request('http://localhost/billing'))).status,
      401
    );
    assert.equal(
      (
        await app.fetch(
          new Request('http://localhost/billing', {
            headers: { 'x-api-key': 'wrong' },
          })
        )
      ).status,
      401
    );

    const ok = await app.fetch(
      new Request('http://localhost/billing', {
        headers: { 'x-api-key': 'zee_live_key_123' },
      })
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { serviceId: 'svc-billing' });
  });

  it('runs rbac() after jwt() regardless of plugin registration order and supports rolling sessions', async () => {
    const secret = 'reverse-order-jwt-secret-32-bytes-key';
    const app = new Zee()
      .use(rbac())
      .use(jwt({ secret }))
      .use(session<{ uid?: string }>({ secret, ttlMs: 120_000, rolling: true }))
      .post('/token', async ({ jwt }) => ({
        token: await jwt.sign({ sub: 'u-9', roles: ['viewer'] }),
      }))
      .delete('/danger', () => ({ ok: true }), { requireAuth: true, roles: 'admin' })
      .post('/sess', ({ session }) => {
        session.set('uid', 'u-9');
        return { ok: true };
      })
      .get('/sess-read', ({ session }) => ({ uid: session.get('uid') ?? null }));

    const tokRes = await app.fetch(new Request('http://localhost/token', { method: 'POST' }));
    const { token } = (await tokRes.json()) as { token: string };

    // Authenticated without 'admin' role must return 403 (not 401), even though rbac() preceded jwt()
    const denied = await app.fetch(
      new Request('http://localhost/danger', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      })
    );
    assert.equal(denied.status, 403);

    // Rolling session re-issues Set-Cookie on read-only requests without session.set()
    const loginRes = await app.fetch(new Request('http://localhost/sess', { method: 'POST' }));
    const cookiePair = loginRes.headers.getSetCookie()[0]!.split(';')[0]!;

    const readRes = await app.fetch(
      new Request('http://localhost/sess-read', { headers: { cookie: cookiePair } })
    );
    assert.deepEqual(await readRes.json(), { uid: 'u-9' });
    const refreshedCookies = readRes.headers.getSetCookie();
    assert.ok(refreshedCookies.some((c) => c.startsWith('zee_sid=')));
  });
});

