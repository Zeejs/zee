# Zee Framework Examples

All examples run on both **Bun** (`bun run`) and **Node.js** (`npx tsx`).

1. **`basic-api/`** — Minimal REST API with path params, query filtering, `ZeeError`, and `status()` responses.
2. **`modular-api/`** — Multi-module composition (`prefix`, `local` derive scoping, `@zee-js/cors`, `@zee-js/observability`).
3. **`validation/`** — Input/output validation and coercion using Zee `t`, `@sinclair/typebox`, and `zod` via Standard Schema V1.
4. **`plugins/`** — Reusable `definePlugin()`, `(name, seed)` deduplication, `.guard()`, `.macro()`, and `onStart`/`onStop` hooks.
5. **`database/`** — Dual-runtime SQLite (`bun:sqlite` / `node:sqlite`) CRUD, transactions, and caching via `@zee-js/db`.
6. **`authentication/`** — JWT signing/verification, RBAC role guards, signed HttpOnly sessions, API key macros, and security headers.

## Running Any Example

```bash
# Bun
bun examples/basic-api/src/index.ts

# Node.js
npx tsx examples/basic-api/src/index.ts
```

## Inspecting Routes with Zee CLI

```bash
bun packages/cli/src/index.ts routes examples/basic-api/src/index.ts
```
