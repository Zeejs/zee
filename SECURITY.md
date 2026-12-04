# Security Policy

## Supported Versions

| Version | Supported | Notes |
|---|---|---|
| `0.2.x` | Yes | Active maintenance and security patches |
| `< 0.2.0` | No | Upgrade to `0.2.x` |

## Reporting a Vulnerability

**Do not open public GitHub issues or pull requests for undisclosed security vulnerabilities.**

Please report vulnerabilities privately using one of these channels:

1. **GitHub Private Security Advisories (Preferred):**
   [https://github.com/Zeejs/zee/security/advisories/new](https://github.com/Zeejs/zee/security/advisories/new)
2. **Direct Maintainer Contact:** Reach out privately to the repository maintainers via GitHub if advisories are unavailable.

Include:
- Affected package(s) (`@zee-js/...`) and version
- Target runtime (Bun, Node.js, or Edge runtime + version)
- Minimal reproduction steps or proof-of-concept
- Potential impact assessment

We aim to acknowledge reports within **48 hours** and provide a status update or remediation timeline within **5 business days**.

## Built-In Protections

- **Streaming Body Size Limits (`maxBodySize`)**: Enforced across raw, JSON, URL-encoded, and `multipart/form-data` payloads—including chunked streams without a `Content-Length` header. Oversized payloads fail with `413 Payload Too Large` before buffering.
- **Prototype Pollution Guards**: Schema validation, body parsing, multipart field collection, and query decoding drop `__proto__`, `constructor`, and `prototype` keys cleanly without mutating prototypes.
- **CSP-Safe Execution (`0 eval` / `new Function`)**: Core validation and response JSON serialization compile to plain closures safe under `--disallow-code-generation-from-strings`.
- **Production Error Redaction (`production: true`)**: Unhandled errors and response schema failures return generic `500 Internal Server Error` payloads without leaking stack traces or internal details.
- **Cookie Defaults & Flags**: Supports `HttpOnly`, `Secure`, `SameSite=Strict|Lax|None`, and `Partitioned`. Setting `SameSite=None` automatically enforces `Secure` and `Partitioned` in `@zee-js/auth` and `@zee-js/security`.
- **Cryptography & Token Checks (`@zee-js/auth`, `@zee-js/security`)**: Uses Web Crypto HMAC-SHA256/384/512 JWTs with strict `alg` enforcement (blocking `alg:none` and algorithm confusion), constant-time comparisons for CSRF tokens and SHA-256 API keys, and origin checks.
- **Static & Upload Path Confinement (`@zee-js/static`, `@zee-js/upload`)**: Blocks directory traversal, null bytes, disallowed dotfiles, and symlinks pointing outside the configured root directory via `realpath()` checks.
- **Database & Cache Hardening (`@zee-js/db`)**: Enforces parameterized query bindings, strict identifier validation on migration table/file generators, PostgreSQL advisory-locked migrations, and fail-open circuit breaking for Redis caches.

## Automated PR Security Verification

Every pull request can be checked locally and in CI using:

```bash
npm run review:pr -- --strict
```

This script audits changed files for leaked credentials/tokens, dynamic `eval`/`new Function` execution, unsafe shell/SQL string interpolation, GitHub Actions script injection, and Zee architectural invariants.
