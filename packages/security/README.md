# @zee-js/security

Security headers (`securityHeaders`), rate limiting (`rateLimit`), and HMAC double-submit CSRF protection (`csrf`) for **Zee**.

```ts
import { Zee } from '@zee-js/zee';
import { securityHeaders, rateLimit, csrf } from '@zee-js/security';

const app = new Zee()
  .use(securityHeaders())
  .use(rateLimit({ max: 100, windowMs: 60_000 }))
  .use(csrf({ secret: process.env.ZEE_CSRF_SECRET! }));
```

## License

MIT
