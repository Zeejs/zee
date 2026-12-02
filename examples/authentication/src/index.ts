import { Zee, t } from '@zee-js/zee';
import { apiKey, jwt, rbac, session } from '@zee-js/auth';
import { securityHeaders } from '@zee-js/security';

function ephemeralSecret(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

export function createApp() {
  const jwtSecret = process.env.ZEE_JWT_SECRET ?? ephemeralSecret();
  const sessionSecret = process.env.ZEE_SESSION_SECRET ?? ephemeralSecret();
  const serviceKey =
    process.env.ZEE_SERVICE_API_KEY ??
    Buffer.from(ephemeralSecret()).toString('base64url');

  return new Zee()
    .use(securityHeaders())
    .use(jwt({ secret: jwtSecret, issuer: 'zee-example', expiresInSec: 900 }))
    .use(rbac())
    .use(session<{ username?: string }>({ secret: sessionSecret }))
    .use(
      apiKey({
        keys: {
          [serviceKey]: { id: 'svc-metrics', roles: ['service'] },
        },
      })
    )
    .post(
      '/auth/token',
      async ({ body, jwt, session }) => {
        await session.regenerate();
        session.set('username', body.username);
        const token = await jwt.sign({
          sub: body.username,
          roles: body.role === 'admin' ? ['user', 'admin'] : ['user'],
          permissions: body.role === 'admin' ? ['users:read', 'users:write'] : ['users:read'],
        });
        return { token, sessionId: session.id };
      },
      {
        body: t.Object({
          username: t.String({ minLength: 2 }),
          role: t.Optional(t.Enum({ user: 'user', admin: 'admin' })),
        }),
      }
    )
    .get(
      '/auth/me',
      ({ user, session }) => ({
        subject: user.sub,
        roles: user.roles,
        sessionUser: session.get('username') ?? null,
      }),
      { requireAuth: true }
    )
    .delete(
      '/admin/users/:id',
      ({ params, user }) => ({ deletedUser: params.id, by: user.sub }),
      { requireAuth: true, roles: 'admin' }
    )
    .post('/auth/logout', async ({ session }) => {
      await session.destroy();
      return { loggedOut: true };
    });
}

export const app = createApp();

if ((import.meta as { main?: boolean }).main) {
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}
