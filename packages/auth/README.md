# @zee-js/auth

Authentication and authorization plugins for **Zee**, including Web Crypto HMAC JWTs (`jwt`), signed cookie sessions (`session`), SHA-256 hashed API keys (`apiKey`), and RBAC route macros (`rbac`, `requireRoles`, `requirePermissions`).

## Install

```bash
npm install @zee-js/auth
```

## Quick Start

```ts
import { Zee } from '@zee-js/zee';
import { jwt, rbac } from '@zee-js/auth';

const app = new Zee()
  .use(jwt({ secret: process.env.JWT_SECRET! }))
  .use(rbac())
  .get('/admin', ({ user }) => ({ sub: user.sub }), {
    requireAuth: true,
    roles: 'admin',
  });
```

## Highlights

- **JWTs without native addons**: Signs and verifies `HS256`/`HS384`/`HS512` tokens using Web Crypto and rejects `alg:none` tokens.
- **Hardened cookie sessions**: Supports `HttpOnly`, `SameSite`, `Secure`, `Partitioned`, session ID regeneration, and rolling expiration.
- **Plugin-order independent RBAC**: `rbac()` works cleanly alongside `jwt()`, `session()`, or `apiKey()` regardless of registration order.

## License

MIT
