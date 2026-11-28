# Security Policy

## Reporting a Vulnerability

Please do not open public GitHub issues for undisclosed security vulnerabilities. Report vulnerabilities privately via the project maintainers' security contact with reproduction details, affected package(s), and runtime version (Bun / Node.js).

## Built-In Security Protections

- **Streaming Body Size Limits (`maxBodySize`)**: Enforced across raw, JSON, URL-encoded, and `multipart/form-data` payloads—including chunked transfers without a `Content-Length` header—returning `413 Payload Too Large` before unbounded buffering.
- **Prototype Pollution Mitigation**: Schema validation and body parsing drop `__proto__`, `constructor`, and `prototype` keys cleanly without mutating object prototypes.
- **Production Error Redaction (`production: true`)**: Unhandled internal exceptions and response validation failures return opaque `500 Internal Server Error` payloads without leaking stack traces or internal messages.
- **Cookie Security**: Support for `HttpOnly`, `Secure`, `SameSite=Strict|Lax|None`, and `Partitioned` attributes (`SameSite=None` automatically enforces `Secure` and `Partitioned` in `@zee/auth` and `@zee/security`).
- **Cryptography & Token Verification (`@zee/auth` & `@zee/security`)**: Web Crypto HMAC-SHA256/384/512 JWTs with strict `alg` enforcement (blocking `alg:none` and algorithm confusion), constant-time byte comparisons for CSRF and SHA-256-hashed API keys, and origin verification.
- **Static Path Confinement (`@zee/static`)**: Multi-stage path traversal normalization, null-byte rejection, dotfile policies, and `realpath()` symlink confinement checks.
