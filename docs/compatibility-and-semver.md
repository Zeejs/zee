# Compatibility & SemVer Policy

## Supported Runtimes

| Runtime / Tool | Minimum Supported | Verified Version | Notes |
|---|---|---|---|
| **Bun** | `>= 1.1.0` | `1.4.4` | Native `Bun.serve` routes offloading, WebSocket pub-sub, and `bun:sqlite` |
| **Node.js** | `>= 20.0.0` | `v22.23.5` | Direct `node:http` / `node:https` fast path, RFC 6455 `@zee-js/ws`, and `node:sqlite` |
| **TypeScript** | `>= 5.7.0` | `7.0.2` | ESM-first (`"moduleResolution": "bundler"` or `"nodenext"`) |
| **Web Standard / Edge** | Fetch API | Web Standard | `app.fetch(Request)` via `@zee-js/zee/web` and presets under `@zee-js/zee/edge` |

## Module Format

All `@zee-js/*` packages ship exclusively as native **ECMAScript Modules (ESM)** (`"type": "module"`) with full `.d.ts` declarations and `"sideEffects": false` for bundler tree-shaking. CommonJS `require()` builds are not distributed.

## Runtime Behavior Notes

- **`app.listen()` vs `app.fetch()`**: Bun and Node.js run the exact same router, lifecycle, validation, and error-handling pipeline. On `@zee-js/zee/web` (or Edge presets), calling `app.listen()` throws an `Error` because serverless hosts invoke `fetch()` directly.
- **`@zee-js/zee/edge`**: Exposes thin runtime wrappers for Cloudflare Workers and Pages (plus Durable Objects WebSocket Hibernation), Deno (`Deno.serve`), AWS Lambda (API Gateway v1/v2, ALB, and Function URLs), and Vercel Edge.
- **`sqlitePlugin` (`@zee-js/db`)**: Backs `bun:sqlite` on Bun and `node:sqlite` (`DatabaseSync`, unflagged in Node 22.5+ and behind `--experimental-sqlite` in Node 22.0–22.4) with one synchronous query, migration, and nested `SAVEPOINT` transaction API.
- **WebSockets (`@zee-js/ws`)**: Uses native `Bun.serve` WebSocket upgrades and topic pub-sub on Bun, and an RFC 6455 upgrade bridge over Node `http.Server` / `https.Server` on Node.js.

## Semantic Versioning (SemVer) Policy

Zee follows **Semantic Versioning 2.0.0**:

- **`0.x.y` (Pre-1.0)**: Minor releases (`0.x.0`) may introduce documented API refinements tracked in `/CHANGELOG.md`. Patch releases (`0.x.y`) are strictly backwards-compatible bug fixes, security patches, and performance updates.
- **`>= 1.0.0`**:
  - **Patch (`x.y.Z`)**: Bug fixes, security updates, and internal optimizations without breaking API or type changes.
  - **Minor (`x.Y.0`)**: Additive APIs, optional configuration flags, and non-breaking type improvements.
  - **Major (`X.0.0`)**: Breaking public APIs, lifecycle changes, minimum runtime bumps, or breaking public types.
- **Deprecation Policy**: Public APIs scheduled for removal are marked `@deprecated` with JSDoc migration notes at least one minor release before removal in a major version.
- **Workspace Alignment**: All 14 official `@zee-js/*` packages align minor compatibility with `@zee-js/zee` via explicit `peerDependencies`.
