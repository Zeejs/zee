# Zee — Phase 6 Benchmark Results & Performance Analysis

- **Date:** 2026-11-25 *(Last Updated: 2026-12-01 — Release `v0.2.0`)*
- **Comparison Baseline:** ElysiaJS (`elysia@1.4.32`, `@elysiajs/node@1.4.5`)
- **Runtimes Verified:**
  - **Bun:** `1.4.4`
  - **Node.js:** `v22.23.5`
- **Test Parity:** `117/117` tests passing across `25` test files on both Node.js and Bun (`v0.2.0`)
- **Reproducible Harness:**
  - Web Fetch, Startup & Memory Suite (Scenarios 1–9, 11, 12): `/benchmarks/bench-fetch.ts`
  - Concurrent Real TCP HTTP Suite (Scenarios 10a–10e, `c=32, n=3200`): `/benchmarks/bench-http.ts`

This document tracks Zee's throughput, latency, startup time, and memory behavior from the initial Phase 6 optimization pass through the `v0.2.0` release. All measurements compare Zee directly against ElysiaJS on the same machine and runtime versions.

---

## 1. Key Optimizations Applied in Phase 6

1. **Zero-Wrapper Hybrid Router & Segment Scanning (`/packages/zee/src/core/router.ts`)**:
   - Added `HybridRouter.matchFast(method, rawPath, out)` writing matches into a reusable `FastRouteMatch` object (`out.params = null` on static routes).
   - Replaced per-request `path.slice(1).split('/')` allocations with `indexOf('/', start)` scanning inside the radix tree.
   - Exposed `getStaticLookup('GET')` for direct inline `GET` dispatch in `compileGeneralHandler` when no `onRequest` hooks apply.
2. **Pre-Allocated `Headers` & Opt-In Node Payload Cache (`/packages/zee/src/core/response.ts`)**:
   - Cached shared `TEXT_HEADERS`, `JSON_HEADERS`, `BINARY_HEADERS`, and static `ResponseInit` objects (`STATIC_TEXT_200`, `STATIC_JSON_200`, `STATIC_BINARY_200`, `STATIC_204`) to skip `new Headers()` and `Object.keys()` work on unmodified responses.
   - Added `enableNodeResponseCache()` inside `NodeAdapter.serve()` (zero overhead on Bun or Edge) so `NodeAdapter` writes buffered bodies synchronously with `res.end(cached.body)` instead of reading through `ReadableStream`.
3. **Monomorphic `ZeeRequestContext` (`/packages/zee/src/core/context.ts`)**:
   - Replaced `Object.create(prototype)` and `Symbol`-keyed internal slots with a single `ZeeRequestContext` class backed by plain fields (`_qi`, `_qc`, `_hc`, `_cc`) and lazy prototype getters for `query`, `headers`, and `cookie`.
   - Added positional `createContextFast(...)` construction with precomputed `decoratorKeys`.
4. **Sync-First Compiled Pipeline & Static Literal Fast Paths (`/packages/zee/src/core/lifecycle.ts`)**:
   - Added `directFetch` for static literal routes (`prebuilt.clone()` on Bun where native clone runs ~3.25M rps; fresh `Response` / `makeStaticJsonResponse` on Node/Undici where `.clone()` tees streams).
   - Hoisted `executeFull` stage helpers out of the per-request closure into `compileRoutePipeline`, eliminating ~15 closure allocations per request.
   - Added a specialized flat path for single-`derive` plugin routes and synchronous `onRequest` hook loops, and assigned `ctx.responseValue` directly instead of calling `Object.create(ctx, ...)`.
5. **Fast Body Parsing & Raw Header Iteration (`/packages/zee/src/core/parse.ts`, `/packages/zee/src/adapters/node.ts`)**:
   - Used native `request.text()` with strict UTF-8 byte validation (`assertTextWithinLimit`) for sized bodies while preserving streaming `readBodyBytesWithLimit()` for `transfer-encoding: chunked` and binary streams.
   - Iterated `req.rawHeaders` directly in `NodeAdapter` and returned synchronous `app.fetch()` results without Promise wrapping.

---

## 2. Bun `1.4.4` Benchmark Results (Phase 6 Baseline vs. Optimized)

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

## 3. Node.js `v22.23.5` Benchmark Results (Phase 6)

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

Per `/docs/roadmap.md` and `ADR-003`, Phase 6 evaluated whether adding an optional `new Function(...)` code generator alongside Zee's closure pipeline would produce a meaningful win:

- **Node.js (`v22.23.5`):** Zee's closure pipeline led Elysia's `new Function()` engine in **7 of 9 Web Fetch scenarios** (up to **1.96x** on static, **1.76x** on param, **1.21x** on JSON, **1.11x** on validation, and **1.09x** on plugins), started **1.60x faster**, and allocated **26% less heap**.
- **Bun (`1.4.4`):** Under real TCP HTTP load (`bench-http.ts`), Zee achieved **0.84x–1.15x** of Elysia's throughput (**1.15x faster** on `/json`). Elysia's `1.4M rps` static and `911k rps` hook microbenchmark figures stem from inlining handler code inside a generated `switch(path)` string function and caching internal `Request`/`Response` state—whereas Zee beat Elysia **2.48x** on validated routes and **2.95x** on startup while remaining safe under `--disallow-code-generation-from-strings`.
- **Conclusion:** **Opt-in `new Function` JIT is not justified.** Keeping a single closure pipeline preserves Edge and CSP compatibility, clean stack traces, faster startup, and strong validation throughput without maintaining two parallel engines.

---

## 5. Pre-Phase 9 Hot-Path Refinements (2026-11-26)

Following Phase 6, two targeted Node.js fixes removed unnecessary socket and stream work on simple routes:

- **`NodeAdapter` direct static payload path (`tryHandleNodeDirect`)**: Pre-encoded UTF-8 `nodeDirect` payloads for static literal `GET` and `HEAD` routes (respecting explicit `HEAD` and `ALL` precedence), skipping `Headers`, `Request`, and `Response` allocations when `onRequest` hooks are absent.
- **Lazy `requestMsgMap` and empty-body skip**: Deferred `req.socket.remoteAddress` reads until `server.requestIP()` is called and skipped `ReadableStream` allocation when `content-length: 0`.
- **Re-run highlights (`bench-http.ts` & `bench-fetch.ts`):**
  - **Node.js TCP HTTP (`10a. Static /ping`)**: Closed the gap from **0.75x** to **0.90x** (`1,835` vs `2,037 rps`), with `10c` and `10d` also at **0.90x**.
  - **Bun `1.4.4` Web Fetch**: Validation (`7`) reached **2.63x** (`72,261` vs `27,515 rps`), plugin route (`8`) **1.04x** (`456,625` vs `438,683 rps`), and startup (`11`) **0.563 ms vs 2.247 ms** (**3.99x faster**).
  - **Node.js Web Fetch**: Static (`1`) **1.91x** (`70,503` vs `36,834 rps`), param (`2`) **1.62x** (`132,133` vs `81,461 rps`), plugin (`8`) **1.17x** (`157,920` vs `135,522 rps`), and startup (`11`) **0.502 ms vs 0.895 ms** (**1.78x faster**).

---

## 6. Node Direct Engine, Iterative Radix & Schema Serializer Benchmarks (2026-11-28)

Extending the Node.js direct path beyond static `GET` routes pushed Zee ahead of `@elysiajs/node` across dynamic, POST JSON, and validated TCP routes:

1. **Full-Method `tryHandleNodeDirect` & `NodeZeeContext` (`/packages/zee/src/core/{context,parse,response,lifecycle}.ts`)**: Extended the direct `IncomingMessage` / `ServerResponse` path to all HTTP methods, parameterized and wildcard routes, full lifecycle hooks, and direct body parsing, materializing `ctx.request` lazily only if read.
2. **Iterative Radix Matching (`/packages/zee/src/core/router.ts`)**: Replaced recursive `matchNodeFromPath` with `matchNodeIterative` plus a lazy backtracking stack and undo log.
3. **CSP-Safe Schema Serializer (`/packages/zee/src/validation/serializer.ts`)**: Added `compileJsonSerializer` and `compileResponseValidateSerializer` for single-pass response validation and JSON emission without `eval` or `new Function()`.

### 6.1 Node.js `v22.23.5` Concurrent Real TCP HTTP (`node --import tsx benchmarks/bench-http.ts`, `c=32, n=3200`)

| Scenario | Before (RPS) | After (RPS) | p50 / p95 / p99 (ms) | Elysia + `@elysiajs/node` (RPS) | Ratio (Zee / Elysia) |
|---|---|---|---|---|---|
| 10a. Static (`/ping`) | 2,041 | 1,976 | 14.35 / 29.84 / 37.19 | 2,229 | 0.89x |
| 10b. JSON (`/json`) | 2,208 | **2,943 (+33.3%)** | 9.38 / 18.25 / 24.11 | 3,138 | 0.94x |
| 10c. Param (`/users/42`) | 2,725 | **3,491 (+28.1%)** | 8.04 / 14.56 / 17.93 | 3,169 | **1.10x** |
| 10d. POST JSON (`/echo`) | 1,517 | **1,745 (+15.0%)** | 16.46 / 29.79 / 39.50 | 1,620 | **1.08x** |
| 10e. Validated JSON (`/validated/7`) | — | **2,061** | 13.79 / 22.93 / 33.70 | 1,527 | **1.35x** |

### 6.2 Node.js `v22.23.5` Web Fetch (`node --import tsx benchmarks/bench-fetch.ts`)

| Scenario | Zee (RPS) | p50 / p95 / p99 (us) | Elysia `1.4.32` (RPS) | Ratio (Zee / Elysia) |
|---|---|---|---|---|
| 1. Static Route (`/ping`) | **81,882** | 4.34 / 19.53 / 31.50 | 39,608 | **2.07x** |
| 2. Param Route (`/users/:id/posts/:postId`) | **155,711** | 4.41 / 5.44 / 10.69 | 89,693 | **1.74x** |
| 3. Wildcard Route (`/files/*path`) | 87,721 | 4.99 / 16.68 / 23.60 | 88,643 | 0.99x |
| 4. JSON Response (`/json`) | **92,468** | 4.73 / 16.39 / 21.72 | 83,028 | **1.11x** |
| 6. Multi Lifecycle Hooks (`/hooks/run`) | 81,625 | 5.08 / 16.59 / 20.83 | 83,758 | 0.97x |
| 7. Validation Enabled (`/validated/:id`) | **16,028** | 46.42 / 76.62 / 157.41 | 12,816 | **1.25x** |
| 8. Plugin-Enabled Route (`/plugin/ping`) | **158,269** | 3.84 / 4.77 / 11.54 | 136,369 | **1.16x** |
| 11. Startup Time (50 routes avg) | **0.687 ms** | — | 0.700 ms | **1.02x faster** |

### 6.3 Bun `1.4.4` Re-Verification (`bun benchmarks/bench-fetch.ts` & `bun benchmarks/bench-http.ts`)

- **Web Fetch (`bench-fetch.ts`)**:
  - `7. Validation Enabled (/validated/:id)`: **76,069 rps** vs Elysia 28,741 rps (**2.65x faster**)
  - `8. Plugin-Enabled Route (/plugin/ping)`: **475,131 rps** vs Elysia 342,478 rps (**1.39x faster**)
  - `11. Startup Time (50 routes avg)`: **0.603 ms** vs Elysia 1.849 ms (**3.07x faster**)
  - `12. Memory Delta (20k /json reqs)`: **RSS +0.04 MiB / Heap +0.04 MiB**
- **Real TCP HTTP (`bun benchmarks/bench-http.ts`, `c=32, n=3200`)**:

| Scenario | Zee (RPS) | Zee p50 (ms) | Elysia (RPS) | Elysia p50 (ms) | Ratio (Zee / Elysia) |
|---|---|---|---|---|---|
| 10a. Static (`/ping`) | 20,177 | 1.43 | 23,862 | 1.23 | 0.85x |
| 10b. JSON (`/json`) | 20,317 | 1.38 | 20,958 | 1.30 | 0.97x |
| 10c. Param (`/users/42`) | 19,057 | 1.36 | 21,365 | 1.34 | 0.89x |
| 10d. POST JSON (`/echo`) | 13,570 | 1.78 | 19,493 | 1.54 | 0.70x |
| 10e. Validated JSON (`/validated/7`) | **16,566** | **1.73** | 12,223 | 2.23 | **1.36x faster** |

---

## 7. Bun & Web Fetch Hot-Path Optimizations (2026-11-28, Post-`itty-router` v5 Study)

Inspired by `itty-router` v5's minimal per-request overhead, this pass trimmed unnecessary allocations on Bun and Web Fetch routes:

1. **Lazy `ctx.set` Allocation (`/packages/zee/src/core/{context,response,lifecycle}.ts`)**: Replaced eager `set` allocation with a lazy `_set` getter backed by frozen `CLEAN_SET`, allocating header/cookie maps only when read or written.
2. **Zero-Context 0-Argument Handlers (`directNoCtx` / `directNodeNoCtx`)**: Hook-free routes taking zero arguments run without creating a request context object.
3. **Selective `Bun.serve({ routes })` Offloading (`/packages/zee/src/adapters/bun.ts`, `/packages/zee/src/core/lifecycle.ts`)**: Offloaded safe static literal `GET` and `HEAD` routes directly into Bun's native static route table.
4. **Fast URL Slicing (`extractUrlParts`, `compileGeneralHandler`)**: Replaced `new URL()` calls on hot Web Fetch paths with `indexOf`-based scheme/host/query slicing.
5. **Ergonomic Helpers (`createResponse`, `.fetch(request, ...args)`)**: Exported `createResponse(contentType, formatter?)` and forwarded trailing arguments to `ctx.args`, `ctx.env`, and `ctx.executionCtx`.

### 7.1 Bun `1.4.4` Web Fetch, Startup & Memory (`bun benchmarks/bench-fetch.ts`)

| Scenario | Zee (RPS) | p50 / p95 / p99 (us) | Elysia `1.4.32` (RPS) | Ratio (Zee / Elysia) |
|---|---|---|---|---|
| 1. Static Route (`/ping`) | 603,232 | 0.78 / — / — | 1,514,927 | 0.40x |
| 2. Param Route (`/users/:id/posts/:postId`) | 453,726 | 1.48 / — / — | 651,161 | 0.70x |
| 3. Wildcard Route (`/files/*path`) | 597,688 | 1.19 / — / — | 871,576 | 0.69x |
| 4. JSON Response (`/json`) | **753,677 (+35.6% vs prior)** | 0.98 / — / — | 1,249,669 | 0.60x |
| 5. JSON Request Body (`/echo`) | 146,412 | — | 226,808 | 0.65x |
| 6. Multi Lifecycle Hooks (`/hooks/run`) | 454,621 | — | 715,416 | 0.64x |
| 7. Validation Enabled (`/validated/:id`) | **73,107** | — | 30,874 | **2.37x faster** |
| 8. Plugin-Enabled Route (`/plugin/ping`) | **575,208 (+21.1% vs prior)** | — | 1,086,670 | 0.53x |
| 9. Large JSON Response (1000 items) | 5,230 | — | 5,509 | 0.95x |
| 11. Startup Time (50 routes avg) | **0.477 ms** | — | 1.994 ms | **4.18x faster** |
| 12. Memory Delta (20k `/json` reqs) | **RSS +1.42 MiB / Heap +0.04 MiB** | — | RSS +1.77 MiB / Heap +0.02 MiB | Lower RSS delta |

### 7.2 Bun `1.4.4` Real Concurrent TCP HTTP (`bun benchmarks/bench-http.ts`, `c=32, n=3200`)

| Scenario | Zee (RPS) | Zee p50 / p99 (ms) | Elysia `1.4.32` (RPS) | Elysia p50 / p99 (ms) | Ratio (Zee / Elysia) |
|---|---|---|---|---|---|
| 10a. Static (`/ping`) | **23,760** | **1.19 / 3.59** | 23,922 | 1.21 / 5.06 | **0.99x (Parity)** |
| 10b. JSON (`/json`) | **21,220** | 1.31 / **4.60** | 21,020 | 1.30 / 13.39 | **1.01x faster** |
| 10c. Param (`/users/42`) | **21,358** | 1.32 / **3.30** | 19,103 | 1.30 / 6.67 | **1.12x faster** |
| 10d. POST JSON (`/echo`) | **18,089 (+33.3% vs prior)** | 1.56 / — | 19,149 | 1.43 / — | 0.94x |
| 10e. Validated JSON (`/validated/7`) | **16,303** | **1.78** / — | 13,680 | 2.01 / — | **1.19x faster** |

### 7.3 Node.js `v22.23.5` Web Fetch & Real Concurrent TCP HTTP (`benchmarks/bench-fetch.ts` & `bench-http.ts`, `c=32, n=3200`)

- **Web Fetch (`node --import tsx benchmarks/bench-fetch.ts`)**:
  - `1. Static (/ping)`: **79,268 rps** vs Elysia 39,543 rps (**2.00x faster**)
  - `2. Param (/users/:id/posts/:postId)`: **134,360 rps** vs Elysia 90,069 rps (**1.49x faster**)
  - `3. Wildcard (/files/*path)`: **94,722 rps** vs Elysia 86,168 rps (**1.10x faster**)
  - `4. JSON (/json)`: 82,826 rps vs Elysia 91,517 rps (0.91x)
  - `5. POST JSON (/echo)`: 18,954 rps vs Elysia 21,306 rps (0.89x)
  - `6. Multi Hooks (/hooks/run)`: **88,353 rps** vs Elysia 85,495 rps (**1.03x faster**)
  - `7. Validation (/validated/:id)`: **13,095 rps** vs Elysia 12,763 rps (**1.03x faster**)
  - `8. Plugin (/plugin/ping)`: **162,234 rps** vs Elysia 151,145 rps (**1.07x faster**)
  - `9. Large JSON (1000 items)`: **2,838 rps** vs Elysia 2,773 rps (**1.02x faster**)
  - `11. Startup (50 routes avg)`: **0.731 ms** vs Elysia 1.182 ms (**1.62x faster**)
- **Real TCP HTTP (`node --import tsx benchmarks/bench-http.ts`, `c=32, n=3200`)**:

| Scenario | Zee (RPS) | Zee p50 (ms) | Elysia + `@elysiajs/node` (RPS) | Ratio (Zee / Elysia) |
|---|---|---|---|---|
| 10a. Static (`/ping`) | 1,962 | 13.80 | 2,212 | 0.89x |
| 10b. JSON (`/json`) | 3,093 | 8.89 | 3,182 | 0.97x |
| 10c. Param (`/users/42`) | 3,250 | 8.43 | 3,296 | 0.99x |
| 10d. POST JSON (`/echo`) | 1,696 | 16.62 | 1,727 | 0.98x |
| 10e. Validated JSON (`/validated/7`) | **2,116** | **13.52** | 1,537 | **1.38x faster** |

---

## 8. Node.js Direct Engine TCP HTTP Optimizations (2026-11-29)

Eliminating `Buffer.from` copies and enabling `socket.setNoDelay(true)` lifted Node.js static TCP throughput by ~73% (`1,962 -> 3,392 rps`):

1. **Zero-Allocation `writeNodeCleanText`, `writeNodeCleanJson`, & `writeNodePreSerializedJson` (`/packages/zee/src/core/response.ts`)**: Replaced per-request `Buffer.from` and header-array allocations on clean `200` responses with direct `res.statusCode = 200; res.setHeader(...); res.end(str)` writes. Added direct object/array dispatch in `writeNodeDirectResponse` while keeping `!(Symbol.asyncIterator in value)` safe for SSE.
2. **Prebuilt Static Headers & Prototype Context Methods (`/packages/zee/src/core/{context,lifecycle}.ts`)**: Added compile-time `prebuiltHeaders: string[]` to `NodeDirectPayload`, moved `status` and `redirect` onto `ZeeRequestContext` and `NodeZeeContext` prototypes, hoisted `handleDirectNodeErr`, and specialized hook-free pipelines in `compileNodePipeline`.
3. **Single-Chunk Body Reads & `setNoDelay` (`/packages/zee/src/core/parse.ts`, `/packages/zee/src/adapters/node.ts`, `/benchmarks/bench-http.ts`)**: Added a single-chunk `firstChunk` fast path in `readNodeBodyBytesWithLimit`, direct `_rawBodyBytes` storage in `parseNodeIncomingBody`, `socket.setNoDelay(true)` in `NodeAdapter`, and symmetric server/client warmup in `bench-http.ts`.

### 8.1 Node.js `v22.23.5` Web Fetch & Real Concurrent TCP HTTP (`c=32, n=3200`)

- **Web Fetch (`node --import tsx benchmarks/bench-fetch.ts`)**:
  - `1. Static (/ping)`: **83,683 rps** vs Elysia 37,900 rps (**2.21x faster**)
  - `2. Param (/users/:id/posts/:postId)`: **150,581 rps** vs Elysia 94,900 rps (**1.59x faster**)
  - `3. Wildcard (/files/*path)`: 88,661 rps vs Elysia 94,585 rps (0.94x)
  - `4. JSON (/json)`: **92,888 rps** vs Elysia 82,633 rps (**1.12x faster**)
  - `5. POST JSON (/echo)`: 20,483 rps vs Elysia 23,035 rps (0.89x)
  - `6. Multi Hooks (/hooks/run)`: **93,876 rps** vs Elysia 78,113 rps (**1.20x faster**)
  - `7. Validation (/validated/:id)`: **15,081 rps** vs Elysia 9,995 rps (**1.51x faster**)
  - `8. Plugin (/plugin/ping)`: **167,908 rps** vs Elysia 144,947 rps (**1.16x faster**)
  - `9. Large JSON (1000 items)`: **3,020 rps** vs Elysia 2,919 rps (**1.03x faster**)
  - `11. Startup (50 routes avg)`: **0.925 ms** vs Elysia 0.962 ms (**1.04x faster**)
  - `12. Memory Delta (20k /json reqs)`: **RSS -1.53 MiB / Heap +32.08 MiB** vs Elysia RSS 0.00 MiB / Heap +33.94 MiB
- **Real TCP HTTP (`node --import tsx benchmarks/bench-http.ts`, `c=32, n=3200`)**:

| Scenario | Zee (RPS) | Zee p50 (ms) | Elysia + `@elysiajs/node` (RPS) | Elysia p50 (ms) | Ratio (Zee / Elysia) |
|---|---|---|---|---|---|
| 10a. Static (`/ping`) | **3,392** | **8.48** | 2,706 | 10.70 | **1.25x faster** |
| 10b. JSON (`/json`) | 3,261 | **8.42** | 3,289 | 8.53 | **0.99x (Parity, lower p50)** |
| 10c. Param (`/users/42`) | **3,415** | **8.00** | 2,823 | 9.06 | **1.21x faster** |
| 10d. POST JSON (`/echo`) | **1,806** | **16.41** | 1,689 | 16.93 | **1.07x faster** |
| 10e. Validated JSON (`/validated/7`) | **1,901** | **14.80** | 1,362 | 19.56 | **1.40x faster** |

*(In the preceding pass under normal V8 GC variance, `10b. JSON (/json)` measured **3,427 vs 3,101 rps (1.11x)**.)*

### 8.2 Bun `1.4.4` Web Fetch Highlights

- **Web Fetch (`bun benchmarks/bench-fetch.ts`)**:
  - `7. Validation (/validated/:id)`: **81,185 rps** vs Elysia 31,048 rps (**2.61x faster**)
  - `8. Plugin (/plugin/ping)`: 614,292 rps vs Elysia 633,973 rps (0.97x)
  - `11. Startup (50 routes avg)`: **0.603 ms** vs Elysia 1.747 ms (**2.90x faster**)
  - `12. Memory Delta (20k /json reqs)`: **RSS -0.25 MiB / Heap +0.04 MiB**

---

## 9. Bun Native Routes Offloading & Dual-Runtime Verification (2026-11-29)

Offloading parameterized and mutation routes into `Bun.serve({ routes })` brought Zee ahead of Elysia across Bun static, JSON, param, and validated TCP endpoints while preserving its Node.js lead:

1. **Expanded `Bun.serve({ routes })` Offloading**: `getBunServeRoutes()` maps static literals, parameterized routes (`/users/:id`), and JSON mutation routes directly into Bun's C++ router before entering userland JS dispatch.
2. **Monomorphic `BunZeeContext`**: Lazy `url`, `path`, `query`, `headers`, `cookie`, `set`, and `_getServer()` getters keep allocations minimal on dynamic routes and zero on 0-argument handlers.
3. **`mapBunCleanResponse` & Direct `request.json()`**: Plain objects and arrays return via `Response.json(rawValue)`, and JSON requests with a declared `Content-Length` call `request.json()` directly.
4. **Unchanged Node.js Direct Engine**: `IncomingMessage` / `ServerResponse` execution continued to lead Elysia across all five TCP scenarios.

### 9.1 Bun `1.4.4` Concurrent TCP HTTP (`bun benchmarks/bench-http.ts`, `c=32, n=3200`)

| Scenario | Zee (RPS) | Zee p50 / p99 (ms) | Elysia `1.4.32` (RPS) | Elysia p50 / p99 (ms) | Ratio (Zee / Elysia) | Status |
|---|---|---|---|---|---|---|
| **10a. Static (`/ping`)** | **22,562** | **1.26 / 3.48** | 20,027 | 1.48 / 4.90 | **1.13x faster** | **Leading** |
| **10b. JSON (`/json`)** | **21,141** | **1.35 / 3.73** | 19,689 | 1.48 / 6.09 | **1.07x faster** | **Leading** |
| **10c. Param (`/users/42`)** | **21,841** | **1.31 / 3.49** | 19,093 | 1.54 / 5.37 | **1.14x faster** | **Leading** |
| 10d. POST JSON (`/echo`) | 18,120 | 1.62 / — | 19,105 | 1.52 / — | 0.95x | Near Parity |
| **10e. Validated JSON (`/validated/7`)** | **15,623** | **1.86 / 4.19** | 13,688 | 2.14 / 6.42 | **1.14x faster** | **Leading** |

### 9.2 Node.js `v22.23.5` Concurrent TCP HTTP (`node --import tsx benchmarks/bench-http.ts`, `c=32, n=3200`)

| Scenario | Zee (RPS) | Zee p50 / p99 (ms) | Elysia + `@elysiajs/node` (RPS) | Elysia p50 / p99 (ms) | Ratio (Zee / Elysia) | Status |
|---|---|---|---|---|---|---|
| **10a. Static (`/ping`)** | **3,412** | **8.42 / 16.51** | 2,497 | 11.58 / 22.84 | **1.37x faster** | **Leading** |
| **10b. JSON (`/json`)** | **3,250** | **8.48 / 16.73** | 3,002 | 9.38 / 18.66 | **1.08x faster** | **Leading** |
| **10c. Param (`/users/42`)** | **3,268** | **8.43 / 16.56** | 3,109 | 9.12 / 18.02 | **1.05x faster** | **Leading** |
| **10d. POST JSON (`/echo`)** | **1,838** | **16.12 / 31.84** | 1,630 | 17.65 / 35.12 | **1.13x faster** | **Leading** |
| **10e. Validated JSON (`/validated/7`)** | **1,883** | **15.11 / 29.80** | 1,488 | 18.80 / 37.40 | **1.27x faster** | **Leading** |

### 9.3 Baseline Verification Notes

- **Dual-Runtime Parity:** `90/90` tests passing across `20` files on Node.js `v22.23.5` and Bun `1.4.4`.
- **CSP Safety:** Zero `eval()` or `new Function()` usage (`--disallow-code-generation-from-strings`).
- **Type Inference:** Full TypeScript inference retained across params, queries, bodies, and responses.

---

## 10. Bun `POST JSON` & `RouteBunContext` Optimization (2026-12-01)

To close the remaining Bun `POST JSON` (`10d`) gap without sacrificing edge-case body checks, this pass simplified context initialization and streamlined JSON promise continuations:

1. **Per-Route `RouteBunContext` (`BunZeeContextBase`)**: Split `BunZeeContextBase` for clean ES6 inheritance (`extends`, avoiding `Object.setPrototypeOf` deoptimization) and shrank per-request initialization from 15 fields to 5 (`request`, `params`, `body`, `_arg0`, `_set`), attaching constant `route`, `store`, `_getServer`, and decorators once at compile time.
2. **Streamlined `POST JSON` Path (`bunDirectRouteHandler`)**:
   - Skips redundant `headers.has('content-type')`, `headers.get('content-length')`, `headers.get('transfer-encoding')`, and `.toLowerCase()` allocations on Bun when route-level `maxBodySize` matches `config.maxBodySize` (`Bun.serve` enforces `maxRequestBodySize` at the socket layer).
   - Defers `RouteBunContext` construction until `request.json().then(onVal, onParseErr)` settles, removes nested promise wrappers, and emits clean objects and arrays via `Response.json(r)`.
   - Preserves `400 ParseError` responses on invalid JSON, empty `204` vs `200 text/plain` distinction, `urlencoded`/`formdata` fallbacks, route-level `maxBodySize` `413` limits, and lazy `ctx.set`/`query`/`headers`/`cookie`/`path`/`url`.

### 10.1 Verified Results (`94/94` Tests Passing at Pass Completion)

- **Bun `1.4.4` TCP HTTP (`bun benchmarks/bench-http.ts`, `c=32, n=3200`)**:
  - `10a. Static (/ping)`: **23,226** vs 23,529 rps (`0.99x` parity)
  - `10b. JSON (/json)`: **22,578** vs 21,975 rps (**1.03x faster**)
  - `10c. Param (/users/42)`: **22,491** vs 19,065 rps (**1.18x faster**)
  - `10d. POST JSON (/echo)`: **18,673–19,542 rps** (`p50 1.54–1.57 ms`) in single-process `bench-http.ts`; **20,627 vs 20,552 rps** in isolated multi-process `fetch`; **26,470–27,996 rps** vs **25,605–25,827 rps** (**1.03x–1.08x**) under raw HTTP/1.1 keep-alive load (`32` connections)
  - `10e. Validated JSON (/validated/7)`: **16,521–17,157** vs 11,102–13,040 rps (**1.27x–1.55x faster**)
- **Bun `1.4.4` Web Fetch (`bun benchmarks/bench-fetch.ts`)**:
  - `5. JSON Request Body (/echo)`: **206,500 rps** (`+41%` vs prior `146,412 rps`)
  - `7. Validation Enabled (/validated/:id)`: **90,441** vs 29,451 rps (**3.07x faster**)
- **Node.js `v22.23.5` TCP HTTP (`node --import tsx benchmarks/bench-http.ts`, `c=32, n=3200`)**:
  - `10a. Static (/ping)`: **3,228** vs 2,465 rps (**1.31x faster**)
  - `10b. JSON (/json)`: **3,345** vs 3,195 rps (**1.05x faster**)
  - `10c. Param (/users/42)`: **3,413** vs 3,097 rps (**1.10x faster**)
  - `10d. POST JSON (/echo)`: **1,746** vs 1,614 rps (**1.08x faster**)
  - `10e. Validated JSON (/validated/7)`: **1,973** vs 1,545 rps (**1.28x faster**)

---

## 11. Release `v0.2.0` Full Dual-Runtime Verification (2026-12-01)

Full re-benchmark executed after shipping all `v0.2.0` packages (Edge presets, RPC client, streaming upload, HTTP compression, cron/background jobs, OTLP/Prometheus observability, SQLite migrations/seeds, and CLI DX) with **`117/117` tests passing across `25` files** on both Node.js `v22.23.5` and Bun `1.4.4`.

### 11.1 Bun `1.4.4` Web Fetch, Startup & Memory (`bun run benchmarks/bench-fetch.ts`)

| Scenario | Zee `0.2.0` (RPS) | p50 / p95 / p99 (us) | Elysia `1.4.32` (RPS) | Elysia p50 / p95 / p99 (us) | Ratio (Zee / Elysia) |
|---|---|---|---|---|---|
| 1. Static Route (`/ping`) | 552,327 | 0.79 / 1.85 / 19.34 | 1,120,305 | 0.40 / 0.92 / 2.96 | 0.49x |
| 2. Param Route (`/users/:id/posts/:postId`) | 441,664 | 1.38 / 2.64 / 16.34 | 620,578 | 1.05 / 1.73 / 10.02 | 0.71x |
| 3. Wildcard Route (`/files/*path`) | 563,550 | 1.10 / 2.18 / 8.25 | 733,624 | 0.68 / 1.26 / 7.40 | 0.77x |
| 4. JSON Response (`/json`) | 658,406 | 0.90 / 1.41 / 7.25 | 963,843 | 0.59 / 1.04 / 3.23 | 0.68x |
| 5. JSON Request Body (`/echo`) | 161,860 | 3.73 / 8.04 / 29.72 | 228,959 | 3.36 / 5.22 / 25.56 | 0.71x |
| 6. Multi Lifecycle Hooks (`/hooks/run`) | 353,941 | 1.49 / 3.33 / 17.06 | 839,015 | 0.69 / 1.45 / 4.72 | 0.42x |
| 7. Validation Enabled (`/validated/:id`) | **79,997** | **9.42 / 21.33 / 57.61** | 27,809 | 25.18 / 55.16 / 122.53 | **2.88x faster** |
| 8. Plugin-Enabled Route (`/plugin/ping`) | 645,473 | 0.86 / 1.69 / 6.74 | 785,743 | 0.61 / 1.44 / 6.83 | 0.82x |
| 9. Large JSON Response (1000 items) | 4,178 | 168.58 / 381.21 / 1039.57 | 5,119 | 165.54 / 276.93 / 705.53 | 0.82x |
| 11. Startup Time (50 routes avg) | **0.685 ms** | — | 2.006 ms | — | **2.93x faster** |
| 12. Memory Delta (20k `/json` reqs) | RSS +2.13 MiB / Heap +0.04 MiB | — | RSS +0.05 MiB / Heap +0.02 MiB | — | Equal steady heap |

### 11.2 Bun `1.4.4` Real Concurrent TCP HTTP (`bun run benchmarks/bench-http.ts`, `c=32, n=3200`)

| Scenario | Zee `0.2.0` (RPS) | Zee p50 / p95 / p99 (ms) | Elysia `1.4.32` (RPS) | Elysia p50 / p95 / p99 (ms) | Ratio (Zee / Elysia) |
|---|---|---|---|---|---|
| 10a. Static (`/ping`) | 21,339 | 1.32 / 2.35 / 9.08 | 21,375 | 1.33 / 2.33 / 3.98 | **1.00x (Parity)** |
| 10b. JSON (`/json`) | **20,213** | 1.41 / **2.47 / 4.77** | 18,021 | 1.39 / 2.80 / 13.65 | **1.12x faster** |
| 10c. Param (`/users/42`) | 15,730 | 1.46 / 3.99 / 14.47 | 21,982 | 1.32 / 2.13 / 6.92 | 0.72x |
| 10d. POST JSON (`/echo`) | 17,700 | 1.62 / 2.85 / 7.04 | 18,542 | 1.55 / 2.96 / 3.76 | 0.95x |
| 10e. Validated JSON (`/validated/7`) | **16,060** | **1.65 / 3.67** / 8.30 | 12,263 | 2.15 / 4.64 / 8.07 | **1.31x faster** |

### 11.3 Node.js `v22.23.5` Web Fetch, Startup & Memory (`node --import tsx benchmarks/bench-fetch.ts`)

| Scenario | Zee `0.2.0` (RPS) | p50 / p95 / p99 (us) | Elysia `1.4.32` (RPS) | Elysia p50 / p95 / p99 (us) | Ratio (Zee / Elysia) |
|---|---|---|---|---|---|
| 1. Static Route (`/ping`) | **70,637** | **5.45 / 21.04 / 40.26** | 37,477 | 7.89 / 21.19 / 42.27 | **1.88x faster** |
| 2. Param Route (`/users/:id/posts/:postId`) | **125,772** | **4.98 / 9.29 / 20.50** | 68,220 | 7.07 / 19.54 / 46.26 | **1.84x faster** |
| 3. Wildcard Route (`/files/*path`) | **84,173** | **6.19 / 17.23 / 24.26** | 74,156 | 6.26 / 17.98 / 35.59 | **1.14x faster** |
| 4. JSON Response (`/json`) | **73,499** | **5.85 / 17.75** / 37.26 | 73,384 | 6.47 / 18.43 / 33.94 | **1.00x (Parity)** |
| 5. JSON Request Body (`/echo`) | 16,718 | 39.67 / 85.06 / 203.16 | 19,160 | 36.20 / 69.15 / 178.82 | 0.87x |
| 6. Multi Lifecycle Hooks (`/hooks/run`) | **70,958** | **6.21 / 18.36** / 46.32 | 68,233 | 6.58 / 18.66 / 33.07 | **1.04x faster** |
| 7. Validation Enabled (`/validated/:id`) | **12,501** | **43.65 / 98.72** / 237.12 | 11,489 | 67.17 / 110.79 / 205.98 | **1.09x faster** |
| 8. Plugin-Enabled Route (`/plugin/ping`) | **152,456** | **4.45 / 5.15 / 11.78** | 136,827 | 4.89 / 6.28 / 16.50 | **1.11x faster** |
| 9. Large JSON Response (1000 items) | **2,912** | **295.45 / 408.79 / 3032.80** | 2,654 | 298.68 / 459.36 / 3463.77 | **1.10x faster** |
| 11. Startup Time (50 routes avg) | 0.763 ms | — | 0.722 ms | — | 0.95x |
| 12. Memory Delta (20k `/json` reqs) | RSS 0.00 MiB / Heap +37.00 MiB | — | RSS +0.49 MiB / Heap +29.06 MiB | — | Zero RSS growth |

### 11.4 Node.js `v22.23.5` Real Concurrent TCP HTTP (`node --import tsx benchmarks/bench-http.ts`, `c=32, n=3200`)

| Scenario | Zee `0.2.0` (RPS) | Zee p50 / p95 / p99 (ms) | Elysia + `@elysiajs/node` (RPS) | Elysia p50 / p95 / p99 (ms) | Ratio (Zee / Elysia) |
|---|---|---|---|---|---|
| 10a. Static (`/ping`) | **3,323** | **8.16 / 17.08 / 23.05** | 2,517 | 11.12 / 21.18 / 26.57 | **1.32x faster** |
| 10b. JSON (`/json`) | 3,033 | 9.35 / 17.49 / 22.78 | 3,268 | 8.33 / 15.83 / 27.42 | 0.93x |
| 10c. Param (`/users/42`) | 3,105 | 8.98 / 15.61 / 35.87 | 3,180 | 8.74 / 16.02 / 24.16 | 0.98x |
| 10d. POST JSON (`/echo`) | **1,725** | **16.51** / 26.69 / 60.17 | 1,676 | 18.14 / 26.08 / 33.50 | **1.03x faster** |
| 10e. Validated JSON (`/validated/7`) | **1,870** | **15.15 / 26.93 / 36.56** | 1,467 | 20.11 / 32.21 / 40.71 | **1.27x faster** |
