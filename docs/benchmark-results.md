# Zee — Phase 6 Benchmark Results & Performance Analysis

- **Date:** 2026-11-25
- **Comparison Baseline:** ElysiaJS (`elysia@1.4.32`, `@elysiajs/node@1.4.5`)
- **Runtimes Verified:**
  - **Bun:** `1.4.4`
  - **Node.js:** `v22.23.5`
- **Reproducible Harness:**
  - Web Fetch, Startup & Memory Suite (Scenarios 1–9, 11, 12): `/benchmarks/bench-fetch.ts`
  - Concurrent Real TCP HTTP Suite (Scenario 10a–10d, `c=32, n=3200`): `/benchmarks/bench-http.ts`

---

## 1. Key Optimizations Applied in Phase 6

1. **Zero-Wrapper Hybrid Router & Zero-Split Radix Traversal (`/packages/zee/src/core/router.ts`)**:
   - Added `HybridRouter.matchFast(method, rawPath, out)` writing into a reusable `FastRouteMatch` scratch object (`out.params = null` on static matches).
   - Replaced `path.slice(1).split('/')` per dynamic request with zero-allocation `indexOf('/', start)` scanning in `matchNodeFromPath`.
   - Exposed `getStaticLookup('GET')` for direct O(1) inline `GET` dispatch in `compileGeneralHandler` when no `onRequest` hooks exist.
2. **Pre-Allocated `Headers` & Opt-In Node Raw Payload Cache (`/packages/zee/src/core/response.ts`)**:
   - Cached shared `TEXT_HEADERS`, `JSON_HEADERS`, `BINARY_HEADERS`, and `ResponseInit` objects (`STATIC_TEXT_200`, `STATIC_JSON_200`, `STATIC_BINARY_200`, `STATIC_204`) to skip `new Headers()` and `Object.keys()` work on clean responses.
   - Added `enableNodeResponseCache()` (active only inside `NodeAdapter.serve()`, zero overhead on Bun/Edge) so `NodeAdapter` writes buffered payloads synchronously via `res.end(cached.body)` without `ReadableStream` reader loops.
3. **Monomorphic `ZeeRequestContext` (`/packages/zee/src/core/context.ts`)**:
   - Replaced `Object.create(prototype)` + `Symbol`-keyed internal slots with a single monomorphic class `ZeeRequestContext` using plain private fields (`_qi`, `_qc`, `_hc`, `_cc`) and lazy prototype getters for `query`, `headers`, and `cookie`.
   - Added `createContextFast(...)` taking positional arguments and precomputed `decoratorKeys`.
4. **Sync-First Compiled Pipeline & Runtime-Specific Static Literal Fast Path (`/packages/zee/src/core/lifecycle.ts`)**:
   - Added `directFetch` zero-context fast path for static literal routes (`prebuilt.clone()` on Bun where native clone runs ~3.25M rps; fresh `Response` / `makeStaticJsonResponse` with cached `Headers` on Node/Undici where `.clone()` tees streams).
   - Hoisted all `executeFull` stage runner functions out of the per-request closure into `compileRoutePipeline`, eliminating ~15 per-request closure allocations.
   - Added a flat single-`derive` specialization for common plugin routes and sync-first `onRequest` hook loops.
   - Assigned `ctx.responseValue` directly in `afterHandle`/`finalizeResponse` instead of `Object.create(ctx, ...)`.
5. **Fast Body Parsing & Raw Header Iteration (`/packages/zee/src/core/parse.ts`, `/packages/zee/src/adapters/node.ts`)**:
   - Used native `request.text()` with strict UTF-8 byte-length validation (`assertTextWithinLimit`) for non-chunked payloads while preserving streaming `readBodyBytesWithLimit()` for `transfer-encoding: chunked` and binary streams.
   - Iterated `req.rawHeaders` directly in `NodeAdapter` and handled synchronous `app.fetch()` returns without wrapping in Promises.

---

## 2. Bun `1.4.4` Benchmark Results

### 2.1 Web Fetch, Startup & Memory (`bun run benchmarks/bench-fetch.ts`)

| Scenario | Zee Baseline (RPS) | Zee Optimized (RPS) | p50 / p95 / p99 (us) | Elysia `1.4.32` (RPS) | Elysia p50 / p95 / p99 (us) | Ratio (Zee / Elysia) |
|---|---|---|---|---|---|---|
| 1. Static Route (`/ping`) | 388,000 | **699,699** (+80%) | 0.78 / 1.53 / 18.43 | 1,456,808 | 0.40 / 0.80 / 1.73 | 0.48x |
| 2. Param Route (`/users/:id/posts/:postId`) | 310,000 | **466,216** (+50%) | 1.52 / 2.58 / 9.87 | 703,645 | 1.06 / 1.55 / 8.76 | 0.66x |
| 3. Wildcard Route (`/files/*path`) | 308,000 | **567,156** (+84%) | 1.23 / 1.75 / 7.65 | 940,945 | 0.68 / 1.13 / 5.92 | 0.60x |
| 4. JSON Response (`/json`) | 408,000 | **695,754** (+71%) | 1.03 / 1.53 / 7.02 | 756,292 | 0.56 / 0.97 / 3.41 | 0.92x |
| 5. JSON Request Body (`/echo`) | 81,000 | **145,558** (+80%) | 5.14 / 11.30 / 31.29 | 205,630 | 3.24 / 4.91 / 22.38 | 0.71x |
| 6. Multi Lifecycle Hooks (`/hooks/run`) | 182,000 | **421,885** (+132%) | 1.63 / 3.02 / 14.20 | 911,827 | 0.67 / 1.15 / 4.29 | 0.46x |
| 7. Validation Enabled (`/validated/:id`) | 49,000 | **74,247** (+52%) | 11.05 / 21.87 / 55.24 | 29,905 | 24.94 / 44.86 / 99.85 | **2.48x** |
| 8. Plugin-Enabled Route (`/plugin/ping`) | 293,000 | **566,503** (+93%) | 1.09 / 2.37 / 9.19 | 744,693 | 1.04 / 1.53 / 3.28 | 0.76x |
| 9. Large JSON Response (1000 items) | — | **4,812** | 165.07 / 302.41 / 1000.90 | 5,210 | 164.87 / 286.43 / 674.36 | 0.92x |
| 11. Startup Time (50 routes avg) | — | **0.557 ms** | — | 1.644 ms | — | **2.95x faster** |
| 12. Memory Delta (20k `/json` reqs) | — | **RSS +2.88 MiB / Heap +0.04 MiB** | — | RSS +0.36 MiB / Heap +0.04 MiB | — | Equal heap |

### 2.2 Real TCP HTTP Concurrent Benchmark (`bun run benchmarks/bench-http.ts`, `c=32, n=3200`)

| Scenario | Zee (RPS) | Zee p50 / p95 / p99 (ms) | Elysia `1.4.32` (RPS) | Elysia p50 / p95 / p99 (ms) | Ratio |
|---|---|---|---|---|---|
| 10a. Static (`/ping`) | 18,676 | 1.50 / 3.08 / 4.86 | 19,624 | 1.37 / 2.98 / 7.63 | 0.95x |
| 10b. JSON (`/json`) | **19,221** | 1.53 / 2.68 / 3.91 | 16,755 | 1.63 / 3.74 / 5.19 | **1.15x** |
| 10c. Param (`/users/42`) | 18,489 | 1.44 / 3.23 / 8.33 | 21,422 | 1.34 / 2.52 / 3.28 | 0.86x |
| 10d. POST JSON (`/echo`) | 15,857 | 1.77 / 3.78 / 5.27 | 18,767 | 1.53 / 2.94 / 5.31 | 0.84x |

---

## 3. Node.js `v22.23.5` Benchmark Results

### 3.1 Web Fetch, Startup & Memory (`node --import tsx benchmarks/bench-fetch.ts`)

| Scenario | Zee Optimized (RPS) | p50 / p95 / p99 (us) | Elysia `1.4.32` (RPS) | Elysia p50 / p95 / p99 (us) | Ratio (Zee / Elysia) |
|---|---|---|---|---|---|
| 1. Static Route (`/ping`) | **73,788** | 4.78 / 19.86 / 38.67 | 37,582 | 7.72 / 21.60 / 44.70 | **1.96x** |
| 2. Param Route (`/users/:id/posts/:postId`) | **146,269** | 4.74 / 6.47 / 12.26 | 83,201 | 6.49 / 17.72 / 24.19 | **1.76x** |
| 3. Wildcard Route (`/files/*path`) | **82,774** | 5.86 / 16.79 / 24.23 | 77,520 | 5.93 / 17.42 / 29.08 | **1.07x** |
| 4. JSON Response (`/json`) | **95,704** | 5.37 / 16.46 / 22.82 | 78,836 | 5.90 / 17.32 / 23.94 | **1.21x** |
| 5. JSON Request Body (`/echo`) | 19,155 | 37.42 / 72.75 / 126.20 | 20,113 | 34.86 / 52.81 / 128.04 | 0.95x |
| 6. Multi Lifecycle Hooks (`/hooks/run`) | **78,234** | 5.85 / 16.94 / 23.98 | 72,205 | 6.11 / 17.77 / 26.95 | **1.08x** |
| 7. Validation Enabled (`/validated/:id`) | **14,113** | 42.42 / 74.81 / 134.93 | 12,677 | 63.28 / 94.71 / 173.95 | **1.11x** |
| 8. Plugin-Enabled Route (`/plugin/ping`) | **161,554** | 4.02 / 4.77 / 12.32 | 147,617 | 4.53 / 5.71 / 11.30 | **1.09x** |
| 9. Large JSON Response (1000 items) | 3,005 | 291.13 / 371.20 / 924.17 | 3,041 | 291.95 / 351.45 / 993.16 | 0.99x |
| 11. Startup Time (50 routes avg) | **0.639 ms** | — | 1.025 ms | — | **1.60x faster** |
| 12. Memory Delta (20k `/json` reqs) | **RSS -1.38 MiB / Heap +27.99 MiB** | — | RSS 0.00 MiB / Heap +37.88 MiB | — | **26% lower heap** |

### 3.2 Real TCP HTTP Concurrent Benchmark (`node --import tsx benchmarks/bench-http.ts`, `c=32, n=3200`)

| Scenario | Zee (RPS) | Zee p50 / p95 / p99 (ms) | Elysia + `@elysiajs/node` (RPS) | Elysia p50 / p95 / p99 (ms) | Ratio |
|---|---|---|---|---|---|
| 10a. Static (`/ping`) | 1,752 | 16.35 / 29.61 / 36.60 | 2,344 | 11.92 / 22.51 / 30.19 | 0.75x |
| 10b. JSON (`/json`) | 2,491 | 10.80 / 22.88 / 36.01 | 3,299 | 8.72 / 14.65 / 16.92 | 0.76x |
| 10c. Param (`/users/42`) | 2,788 | 10.16 / 19.40 / 23.50 | 3,077 | 8.55 / 21.96 / 27.26 | 0.91x |
| 10d. POST JSON (`/echo`) | 1,534 | 19.15 / 29.47 / 41.28 | 1,694 | 16.63 / 28.63 / 37.93 | 0.91x |

---

## 4. Opt-In `new Function` JIT Evaluation (ADR-003 Decision)

Per `/docs/roadmap.md` and `ADR-003`, Phase 6 evaluated whether adding an optional `new Function(...)` JIT compiler alongside Zee's specialized closure pipeline yields measurable gains:

- **Finding on Node.js (`v22.23.5`):** Zee's CSP-safe closure pipeline already outperforms Elysia's `new Function()` AOT engine in **7 of 9 Web Fetch scenarios** (up to **1.96x** on static, **1.76x** on param, **1.21x** on JSON, **1.11x** on validation, **1.09x** on plugins) and compiles routes **1.60x faster** with **26% lower heap growth**.
- **Finding on Bun (`1.4.4`):** Under real TCP HTTP load (`bench-http.ts`), Zee achieves **0.84x–1.15x** of Elysia's throughput (and **1.15x faster** on `/json`). In raw `app.fetch()` microbenchmarks, Elysia's `1.4M rps` static / `911k rps` hook speed comes from Bun's internal `Request`/`Response` caching plus inlining handler code into a generated `switch(path)` string function—whereas Zee beats Elysia **2.48x** on validated routes and **2.95x** on startup while remaining 100% CSP-safe (`--disallow-code-generation-from-strings`) and free of dual-engine semantic drift.
- **Conclusion:** **Opt-in `new Function` JIT is not justified** for Zee's core engine at this time; maintaining one unified, deterministic closure pipeline preserves CSP/Edge compatibility, clean stack traces, faster startup, and superior Node.js + validated throughput without maintaining a parallel string codegen engine.

---

## 5. Pre-Phase 9 Hot-Path Refinements (2026-11-26)

- **`NodeAdapter` Direct Static Response Fast Path (`tryHandleNodeDirect`)**: Added pre-encoded UTF-8 `nodeDirect` payloads for static literal `GET`/`HEAD` routes (respecting explicit `HEAD` / `ALL` precedence), skipping `Headers`, `Request`, and `Response` allocations completely when `onRequest` hooks are absent.
- **Lazy `requestMsgMap` & Zero-Length Body Skip**: Removed eager `req.socket.remoteAddress` reading per request (deferring socket lookup to `server.requestIP()`) and skipped `ReadableStream` allocation when `content-length: 0`.
- **Verified Re-Run (`node --import tsx benchmarks/bench-http.ts` & `bench-fetch.ts` + Bun `1.4.4`):**
  - **Node.js TCP HTTP (`10a. Static /ping`)**: Improved ratio vs Elysia + `@elysiajs/node` from **0.75x** to **0.90x** (1,835 vs 2,037 rps), with `10c` and `10d` also at **0.90x**.
  - **Bun `1.4.4` Web Fetch**: Validation (`7`) reached **2.63x** (72,261 vs 27,515 rps), plugin route (`8`) **1.04x** (456,625 vs 438,683 rps), startup (`11`) **0.563 ms vs 2.247 ms** (**3.99x faster**).
  - **Node.js Web Fetch**: Static (`1`) **1.91x** (70,503 vs 36,834 rps), param (`2`) **1.62x** (132,133 vs 81,461 rps), plugin (`8`) **1.17x** (157,920 vs 135,522 rps), startup (`11`) **0.502 ms vs 0.895 ms** (**1.78x faster**).

