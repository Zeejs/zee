import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee, t } from '../src/index.ts';
import { createTestClient, testClient, testServer } from '../src/testing/index.ts';

describe('zee/testing helpers', () => {
  it('dispatches typed route calls, query params, bodies, and maintains cookie jar state', async () => {
    const app = new Zee({ prefix: '/api' })
      .get('/ping', () => ({ pong: true }))
      .get(
        '/users/:id',
        ({ params, query }) => ({
          id: params.id,
          role: query.role ?? 'guest',
        }),
        {
          params: t.Object({ id: t.String() }),
          query: t.Object({ role: t.Optional(t.String()) }),
        }
      )
      .post('/login', ({ body, set }) => {
        const user = (body as { user: string }).user;
        set.cookie.sid = { value: `tok:${user}`, httpOnly: true, path: '/' };
        return { loggedIn: user };
      })
      .get('/whoami', ({ cookie }) => ({
        sid: cookie.sid?.value ?? null,
      }))
      .post('/logout', ({ set }) => {
        set.cookie.sid = { value: undefined, maxAge: 0, path: '/' };
        return { loggedOut: true };
      });

    const client = createTestClient(app);

    const pingRes = await client.call('GET /api/ping');
    assert.equal(pingRes.status, 200);
    assert.equal(pingRes.ok, true);
    assert.deepEqual(pingRes.data, { pong: true });

    const userRes = await client.call('GET /api/users/:id', {
      params: { id: '42' },
      query: { role: 'admin' },
    });
    assert.equal(userRes.status, 200);
    assert.deepEqual(userRes.data, { id: '42', role: 'admin' });

    // Cookie jar captures Set-Cookie automatically
    const loginRes = await client.post<{ loggedIn: string }>('/api/login', {
      body: { user: 'alice' },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(client.cookies.get('sid'), 'tok:alice');

    const whoRes = await client.get<{ sid: string | null }>('/api/whoami');
    assert.deepEqual(whoRes.data, { sid: 'tok:alice' });

    // Clearing via Max-Age=0 removes cookie from jar
    await client.post('/api/logout');
    assert.equal(client.cookies.has('sid'), false);

    const afterLogout = await client.get<{ sid: string | null }>('/api/whoami');
    assert.deepEqual(afterLogout.data, { sid: null });
  });

  it('starts ephemeral testServer on random localhost port and cleans up', async () => {
    let stopped = false;
    const app = new Zee()
      .onStop(() => {
        stopped = true;
      })
      .get('/hello', () => ({ ok: true }));

    const client = testClient(app);
    assert.equal((await client.get<{ ok: boolean }>('/hello')).data.ok, true);

    const srv = await testServer(app);
    try {
      assert.ok(srv.origin.startsWith('http://127.0.0.1:'));
      assert.ok(srv.wsOrigin.startsWith('ws://127.0.0.1:'));
      const res = await srv.fetch('/hello');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
    } finally {
      await srv.stop(true);
    }
    assert.equal(stopped, true);
  });
});
