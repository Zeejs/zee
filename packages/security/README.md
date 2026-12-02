# @zee-js/security

Security plugins for **Zee**: HTTP security headers (`securityHeaders`), rate limiting (`rateLimit`), and HMAC double-submit CSRF protection (`csrf`).

## Install

```bash
npm install @zee-js/security
```

## Quick Start

```ts
import { Zee } from '@zee-js/zee';
import { securityHeaders, rateLimit, csrf } from '@zee-js/security';

const app = new Zee()
  .use(securityHeaders())
  .use(rateLimit({ max: 100, windowMs: 60_000 }))
  .use(csrf({ secret: process.env.ZEE_CSRF_SECRET! }));
```

## Highlights

- **Security headers**: Configures CSP directives, HSTS, `X-Frame-Options`, `X-Content-Type-Options`, and cross-origin isolation policies.
- **Rate limiting**: Tracks per-client windows with standard `RateLimit-*` headers and cleans up timers on `app.stop()`.
- **CSRF protection**: Validates HMAC-signed double-submit tokens using constant-time comparisons and origin checks.

## License

MIT
