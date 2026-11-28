# @zee-js/auth

Web Crypto HMAC JWT (`jwt`), signed HttpOnly/SameSite/Partitioned cookie sessions (`session`), SHA-256 hashed API keys (`apiKey`), and RBAC macros (`rbac`, `requireRoles`, `requirePermissions`) for **Zee**.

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

## License

MIT
