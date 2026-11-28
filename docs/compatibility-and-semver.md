# Compatibility & SemVer Policy

## Supported Runtimes

| Runtime / Tool | Minimum Supported | Verified Version | Notes |
|---|---|---|---|
| **Bun** | `>= 1.1.0` | `1.4.4` | Primary performance-oriented runtime (`Bun.serve`, native WebSocket pub-sub, `bun:sqlite`) |
| **Node.js** | `>= 20.0.0` | `v22.23.5` | Mandatory LTS runtime (`node:http`, `node:https`, RFC 6455 `@zee-js/ws`, `node:sqlite`) |
| **TypeScript** | `>= 5.7.0` | `7.0.2` | ESM-first (`moduleResolution: "bundler"` or `"nodenext"`) |
| **Web Standard / Edge** | Fetch API | Web Standard | Core `app.fetch(Request)` via `@zee-js/zee/web` (without Node/Bun TCP server APIs) |

## Module Format

All Zee packages are published exclusively as **native ECMAScript Modules (ESM)** (`"type": "module"`) with full TypeScript declaration files (`.d.ts`) and `"sideEffects": false` for bundler tree-shaking. CommonJS `require()` distribution is intentionally omitted.

## Runtime Behavior Notes

- **`app.listen()` vs `app.fetch()`**: Both Bun and Node.js share the exact same compiled lifecycle, router, error mapping, and validation pipeline. On `@zee-js/zee/web` (`WebStandardAdapter`), calling `app.listen()` throws a clear `Error` because serverless/edge workers invoke `app.fetch()` directly.
- **`sqlitePlugin` (`@zee-js/db`)**: Uses `bun:sqlite` on Bun and `node:sqlite` (`DatabaseSync`, available unflagged in Node 22.5+ / experimental in Node 22.0–22.4) on Node.js behind one identical synchronous query + nested `SAVEPOINT` transaction API.
- **WebSockets (`@zee-js/ws`)**: Uses `Bun.serve` native WebSocket upgrades and topic pub-sub on Bun, and an RFC 6455 upgrade bridge over Node `http.Server` / `https.Server` on Node.js.

## Semantic Versioning (SemVer) Policy

Zee adheres strictly to **Semantic Versioning 2.0.0**:

- **`0.x.y` (Pre-1.0)**: Minor versions (`0.x.0`) may introduce controlled API refinements documented in `/CHANGELOG.md`; patch versions (`0.x.y`) are strictly backwards-compatible bug fixes, security patches, and performance improvements.
- **`>= 1.0.0`**:
  - **Patch (`x.y.Z`)**: Bug fixes, security updates, and internal optimizations with no breaking API or type changes.
  - **Minor (`x.Y.0`)**: Additive features, new optional plugin options, and non-breaking type enhancements.
  - **Major (`X.0.0`)**: Breaking public API, lifecycle semantics, minimum runtime version bumps, or public type changes.
- **Deprecation Policy**: Public APIs scheduled for removal are marked `@deprecated` with JSDoc + migration notes at least one minor release prior to removal in a major release.
- **Ecosystem Alignment**: All official `@zee-js/*` packages share aligned major/minor compatibility with `@zee-js/zee` via explicit `peerDependencies`.
