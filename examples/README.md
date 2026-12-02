# Zee Examples

Six runnable applications demonstrating core routing, validation, plugins, SQLite, authentication, and observability. Every example runs identically on **Bun** (`bun run`) and **Node.js** (`npx tsx`).

1. **`basic-api/`** — Minimal REST API with path params, query filtering, `ZeeError`, and `status()` responses.
2. **`modular-api/`** — Multi-module composition using `prefix`, `local` derive scoping, `@zee-js/cors`, and `@zee-js/observability`.
3. **`validation/`** — Input and response validation with coercion across Zee `t`, `@sinclair/typebox`, and `zod` via Standard Schema V1.
4. **`plugins/`** — Reusable `definePlugin()` modules, `(name, seed)` deduplication, `.guard()`, `.macro()`, and `onStart`/`onStop` hooks.
5. **`database/`** — Dual-runtime SQLite (`bun:sqlite` / `node:sqlite`) CRUD, nested transactions, and caching via `@zee-js/db`.
6. **`authentication/`** — Web Crypto JWTs, RBAC role guards, signed `HttpOnly` sessions, API key macros, and security headers.

## Running an Example

```bash
# Bun
bun examples/basic-api/src/index.ts

# Node.js
npx tsx examples/basic-api/src/index.ts
```

## Inspecting Routes or Watching Changes

```bash
# Print registered routes and schemas
bun packages/cli/src/index.ts routes examples/basic-api/src/index.ts

# Start in watch mode with live route diffs
bun packages/cli/src/index.ts dev examples/basic-api/src/index.ts
```
