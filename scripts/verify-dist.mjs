import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const isBun = typeof globalThis.Bun !== 'undefined';

function pkgDist(pkg, file = 'index.js') {
  return pathToFileURL(path.join(ROOT, 'packages', pkg, 'dist', file)).href;
}

async function main() {
  // 1. Verify core exports and subpaths directly from compiled dist/ JS (zero tsx/TypeScript loader)
  const zeeMod = await import(pkgDist('zee', 'index.js'));
  const schemaMod = await import(pkgDist('zee', 'validation/t.js'));
  const testingMod = await import(pkgDist('zee', 'testing/index.js'));
  const webMod = await import(pkgDist('zee', 'adapters/web.js'));
  const edgeMod = await import(pkgDist('zee', 'adapters/edge.js'));
  const nodeMod = await import(pkgDist('zee', 'adapters/node.js'));
  const bunMod = await import(pkgDist('zee', 'adapters/bun.js'));

  assert.equal(typeof zeeMod.Zee, 'function');
  assert.equal(typeof schemaMod.t.Object, 'function');
  assert.equal(typeof testingMod.testClient, 'function');
  assert.equal(typeof webMod.webStandardAdapter, 'function');
  assert.equal(typeof edgeMod.cloudflareWorkers, 'function');
  assert.equal(typeof edgeMod.createCloudflareDurableObject, 'function');
  assert.equal(typeof edgeMod.denoHandler, 'function');
  assert.equal(typeof edgeMod.lambdaHandler, 'function');
  assert.equal(typeof edgeMod.vercelEdge, 'function');
  assert.equal(typeof nodeMod.nodeAdapter, 'function');
  assert.equal(typeof bunMod.bunAdapter, 'function');

  // 2. Load compiled optional packages directly from dist/
  // Note: optional packages import 'zee'; link or verify via Node/Bun after checking exports.
  const { Zee, t } = zeeMod;
  const { testClient } = testingMod;

  const app = new Zee({ prefix: '/v1' })
    .get('/health', () => ({ ok: true, runtime: isBun ? 'bun' : 'node' }))
    .post(
      '/items',
      ({ body }) => ({ created: body.name }),
      { body: t.Object({ name: t.String({ minLength: 1 }) }) }
    );

  const client = testClient(app);
  const resHealth = await client.get('/v1/health');
  assert.equal(resHealth.status, 200);
  assert.equal(resHealth.data.ok, true);

  const resItem = await client.post('/v1/items', { body: { name: 'dist-check' } });
  assert.equal(resItem.status, 200);
  assert.deepEqual(resItem.data, { created: 'dist-check' });

  const badItem = await client.post('/v1/items', { body: { name: '' } });
  assert.equal(badItem.status, 422);

  // 3. Verify live HTTP adapter startup/shutdown from compiled dist/
  const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
  try {
    const httpRes = await fetch(`${srv.url.origin}/v1/health`);
    assert.equal(httpRes.status, 200);
    assert.equal((await httpRes.json()).ok, true);
  } finally {
    await app.stop(true);
  }

  // 4. Verify compiled .d.ts files contain zero leftover relative .ts imports
  const pkgNames = [
    'zee',
    'client',
    'auth',
    'cli',
    'cors',
    'db',
    'observability',
    'openapi',
    'security',
    'static',
    'ws',
    'upload',
    'compression',
    'cron',
  ];

  async function scanDts(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await scanDts(full);
      } else if (e.name.endsWith('.d.ts')) {
        const text = await fsp.readFile(full, 'utf8');
        assert.equal(
          /from\s+['"]\.\.?\/[^'"]+\.ts['"]/.test(text),
          false,
          `Found unrewritten .ts import in ${full}`
        );
      }
    }
  }

  for (const pkg of pkgNames) {
    const distDir = path.join(ROOT, 'packages', pkg, 'dist');
    assert.ok(fs.existsSync(path.join(distDir, 'index.js')), `Missing ${pkg}/dist/index.js`);
    assert.ok(fs.existsSync(path.join(distDir, 'index.d.ts')), `Missing ${pkg}/dist/index.d.ts`);
    await scanDts(distDir);
  }

  // 5. Smoke-check compiled dist/ across all packages in a truly isolated temp node_modules
  // (copying only package.json + dist/ so zero ancestor tsconfig paths or src/ files are visible)
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zee-dist-verify-'));
  try {
    const nm = path.join(tmpDir, 'node_modules');
    await fsp.mkdir(path.join(nm, '@zee-js'), { recursive: true });
    for (const pkg of pkgNames) {
      const targetDir = path.join(nm, '@zee-js', pkg);
      await fsp.mkdir(targetDir, { recursive: true });
      await fsp.copyFile(
        path.join(ROOT, 'packages', pkg, 'package.json'),
        path.join(targetDir, 'package.json')
      );
      await fsp.cp(
        path.join(ROOT, 'packages', pkg, 'dist'),
        path.join(targetDir, 'dist'),
        { recursive: true }
      );
    }
    await fsp.symlink(path.join(ROOT, 'node_modules', 'zod'), path.join(nm, 'zod'), 'dir');

    const smokeFile = path.join(tmpDir, 'smoke.mjs');
    await fsp.writeFile(
      smokeFile,
      `
import assert from 'node:assert/strict';
import { Zee, t } from '@zee-js/zee';
import {
  cloudflareWorkers,
  createCloudflareDurableObject,
  denoHandler,
  lambdaHandler,
  vercelEdge,
} from '@zee-js/zee/edge';
import { cors } from '@zee-js/cors';
import { securityHeaders, rateLimit, csrf } from '@zee-js/security';
import { jwt, session, apiKey, rbac } from '@zee-js/auth';
import {
  requestId,
  serverTiming,
  otel,
  prometheusMetrics,
  healthChecks,
} from '@zee-js/observability';
import { openapi } from '@zee-js/openapi';
import { ws } from '@zee-js/ws';
import { staticPlugin } from '@zee-js/static';
import {
  sqlitePlugin,
  MemoryCacheStore,
  cachePlugin,
  generateMigrationFile,
  generateSeedFile,
} from '@zee-js/db';
import { inspectRoutes, diffRoutes, checkBunCompileCompatibility } from '@zee-js/cli';
import { createClient } from '@zee-js/client';
import { multipartUpload } from '@zee-js/upload';
import { compression } from '@zee-js/compression';
import { cron, backgroundJobs } from '@zee-js/cron';

const isBunRuntime = typeof globalThis.Bun !== 'undefined';
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
const supportsSqlite = isBunRuntime || major > 22 || (major === 22 && minor >= 5);

const app = new Zee()
  .use(cors())
  .use(compression({ threshold: 32 }))
  .use(multipartUpload())
  .use(securityHeaders())
  .use(requestId())
  .use(serverTiming())
  .use(otel({ serviceName: 'smoke-svc', flushIntervalMs: 0 }))
  .use(prometheusMetrics())
  .use(healthChecks())
  .use(cron({ name: 'smoke-tick', intervalMs: 60000, run: () => {} }))
  .use(backgroundJobs({ workers: { ping: () => {} } }))
  .use(rateLimit({ max: 50 }))
  .use(csrf({ secret: 'smoke-test-csrf-secret-32-bytes' }))
  .use(jwt({ secret: 'smoke-test-jwt-secret-32-bytes!' }))
  .use(rbac())
  .use(session({ secret: 'smoke-test-sess-secret-32-bytes' }))
  .use(apiKey({ keys: { 'k1': { id: 'svc' } } }))
  .use(openapi())
  .use(ws('/ws', { message() {} }))
  .use(staticPlugin({ assets: '.' }))
  .use(cachePlugin({ store: new MemoryCacheStore({ sweepIntervalMs: 0 }) }))
  .get('/ok', () => ({ ok: true }));

if (supportsSqlite && typeof sqlitePlugin === 'function') {
  app.use(sqlitePlugin({ filename: ':memory:' }));
}

await app.ready();
const res = await app.fetch(new Request('http://localhost/ok'));
assert.equal(res.status, 200);
assert.deepEqual(await res.json(), { ok: true });
const healthRes = await app.fetch(new Request('http://localhost/healthz'));
assert.equal(healthRes.status, 200);
const readyRes = await app.fetch(new Request('http://localhost/readyz'));
assert.equal(readyRes.status, 200);
const metricsRes = await app.fetch(new Request('http://localhost/metrics'));
assert.equal(metricsRes.status, 200);
const rpc = createClient(app);
const rpcRes = await rpc.ok.get();
assert.equal(rpcRes.ok, true);
assert.deepEqual(rpcRes.data, { ok: true });
const routes = inspectRoutes(app);
assert.ok(routes.length >= 1);
const diff = diffRoutes([], routes);
assert.ok(diff.added.length >= 1);
assert.equal(typeof generateMigrationFile, 'function');
assert.equal(typeof generateSeedFile, 'function');
assert.equal(typeof checkBunCompileCompatibility, 'function');

const cfWorker = cloudflareWorkers(app);
const cfRes = await cfWorker.fetch(new Request('http://localhost/ok'), { REGION: 'id' });
assert.equal(cfRes.status, 200);
assert.equal(typeof createCloudflareDurableObject, 'function');
assert.equal(typeof denoHandler(app), 'function');
assert.equal(typeof vercelEdge(app), 'function');
const awsRes = await lambdaHandler(app)({
  version: '2.0',
  rawPath: '/ok',
  requestContext: { http: { method: 'GET', path: '/ok' } },
});
assert.equal(awsRes.statusCode, 200);

const specRes = await app.fetch(new Request('http://localhost/openapi.json'));
assert.equal(specRes.status, 200);
`,
      'utf8'
    );

    const { execFileSync } = await import('node:child_process');
    execFileSync(process.execPath, [smokeFile], { stdio: 'inherit' });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  console.log(
    `Verified compiled dist/ packages (${isBun ? 'Bun' : 'Node.js'}) across all ${pkgNames.length} packages successfully.`
  );
}

await main();
