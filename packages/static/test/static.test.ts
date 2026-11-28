import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Zee } from '@zee-js/zee';
import { serveFile, staticPlugin } from '@zee-js/static';

describe('@zee-js/static', () => {
  let tmpDir: string;
  let outsideFile: string;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zee-static-'));
    outsideFile = path.join(os.tmpdir(), `zee-outside-${Date.now()}.txt`);
    await fsp.writeFile(outsideFile, 'TOP_SECRET_OUTSIDE');
    await fsp.writeFile(path.join(tmpDir, 'index.html'), '<h1>Home</h1>');
    await fsp.writeFile(path.join(tmpDir, 'app.js'), 'console.log("zee");');
    await fsp.writeFile(path.join(tmpDir, '.env'), 'API_SECRET=123');
    await fsp.mkdir(path.join(tmpDir, 'sub'));
    await fsp.writeFile(path.join(tmpDir, 'sub', 'data.json'), '{"hello":"world"}');
    await fsp.symlink(outsideFile, path.join(tmpDir, 'escape-link.txt'));
  });

  after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
    await fsp.rm(outsideFile, { force: true });
  });

  it('serves files with MIME types, ETag 304, Byte Ranges, and blocks traversal/dotfiles/symlinks', async () => {
    const app = new Zee()
      .use(staticPlugin({ assets: tmpDir, prefix: '/assets', cacheControl: 'public, max-age=60' }))
      .get('/direct', ({ request }) =>
        serveFile(path.join(tmpDir, 'app.js'), request, { download: true })
      );

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      // Index fallback
      const rIndex = await fetch(`${srv.url.origin}/assets`);
      assert.equal(rIndex.status, 200);
      assert.ok(rIndex.headers.get('content-type')?.includes('text/html'));
      assert.equal(await rIndex.text(), '<h1>Home</h1>');

      // Subdirectory + MIME + ETag 304
      const rJs = await fetch(`${srv.url.origin}/assets/app.js`);
      assert.equal(rJs.status, 200);
      assert.ok(rJs.headers.get('content-type')?.includes('application/javascript'));
      assert.equal(rJs.headers.get('cache-control'), 'public, max-age=60');
      const etag = rJs.headers.get('etag');
      assert.ok(etag);

      const r304 = await fetch(`${srv.url.origin}/assets/app.js`, {
        headers: { 'if-none-match': etag! },
      });
      assert.equal(r304.status, 304);

      // Range 206 Partial Content
      const rRange = await fetch(`${srv.url.origin}/assets/app.js`, {
        headers: { range: 'bytes=0-6' },
      });
      assert.equal(rRange.status, 206);
      assert.equal(await rRange.text(), 'console');

      // Path traversal attacks blocked (percent-encoded and backslash bypasses + raw HTTP)
      const trav1 = await app.fetch(new Request('http://localhost/assets/..%2Foutside.txt'));
      assert.equal(trav1.status, 403);
      const trav2 = await app.fetch(new Request('http://localhost/assets/..%2F..%2Fetc/passwd'));
      assert.equal(trav2.status, 403);
      const travBackslash = await app.fetch(new Request('http://localhost/assets/..%5Coutside.txt'));
      assert.equal(travBackslash.status, 403);
      const travNull = await app.fetch(new Request('http://localhost/assets/app.js%00.png'));
      assert.equal(travNull.status, 403);

      // Dotfiles blocked by default
      const dot = await fetch(`${srv.url.origin}/assets/.env`);
      assert.equal(dot.status, 403);

      // Symlink escaping rootDir blocked
      const sym = await fetch(`${srv.url.origin}/assets/escape-link.txt`);
      assert.equal(sym.status, 403);

      // Direct download response
      const dl = await fetch(`${srv.url.origin}/direct`);
      assert.equal(dl.status, 200);
      assert.equal(
        dl.headers.get('content-disposition'),
        'attachment; filename="app.js"'
      );
    } finally {
      await app.stop(true);
    }
  });
});
