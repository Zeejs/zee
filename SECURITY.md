# Security Policy

## Reporting a Vulnerability

Do not open public GitHub issues for undisclosed security vulnerabilities. Report them privately through the maintainers' security contact with reproduction steps, affected package names, and the runtime version (Bun or Node.js).

## Built-In Protections

- **Streaming Body Size Limits (`maxBodySize`)**: Enforced across raw, JSON, URL-encoded, and `multipart/form-data` payloads—including chunked streams without a `Content-Length` header. Oversized payloads fail with `413 Payload Too Large` before buffering.
- **Prototype Pollution Guards**: Schema validation, body parsing, and query decoding drop `__proto__`, `constructor`, and `prototype` keys cleanly without mutating prototypes.
- **Production Error Redaction (`production: true`)**: Unhandled errors and response schema failures return generic `500 Internal Server Error` payloads without leaking stack traces or internal details.
- **Cookie Defaults & Flags**: Supports `HttpOnly`, `Secure`, `SameSite=Strict|Lax|None`, and `Partitioned`. Setting `SameSite=None` automatically enforces `Secure` and `Partitioned` in `@zee-js/auth` and `@zee-js/security`.
- **Cryptography & Token Checks (`@zee-js/auth`, `@zee-js/security`)**: Uses Web Crypto HMAC-SHA256/384/512 JWTs with strict `alg` enforcement (blocking `alg:none` and algorithm confusion), constant-time comparisons for CSRF tokens and SHA-256 API keys, and origin checks.
- **Static Path Confinement (`@zee-js/static`, `@zee-js/upload`)**: Blocks directory traversal, null bytes, disallowed dotfiles, and symlinks pointing outside the configured root directory via `realpath()` checks.
