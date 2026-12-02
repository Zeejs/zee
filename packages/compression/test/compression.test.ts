import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { Zee, sse } from '@zee-js/zee';
import { cors } from '@zee-js/cors';
import {
  compression,
  isCompressibleContentType,
  negotiateEncoding,
} from '@zee-js/compression';

describe('@zee-js/compression', () => {
  it('negotiates Accept-Encoding using q-values, exclusions, wildcards, and server preference', () => {
    assert.equal(negotiateEncoding('gzip, deflate, br'), 'br');
    assert.equal(negotiateEncoding('gzip, deflate'), 'gzip');
    assert.equal(negotiateEncoding('br;q=0.5, gzip;q=0.9'), 'gzip');
    assert.equal(negotiateEncoding('br;q=0, gzip;q=0.8'), 'gzip');
    assert.equal(negotiateEncoding('*;q=0'), null);
    assert.equal(negotiateEncoding('br;q=0, *;q=0.5'), 'gzip');
    assert.equal(negotiateEncoding('deflate', ['gzip', 'deflate']), 'deflate');
    assert.equal(negotiateEncoding(null), null);
  });

  it('classifies compressible vs incompressible MIME types accurately', () => {
    assert.equal(isCompressibleContentType('application/json; charset=utf-8'), true);
    assert.equal(isCompressibleContentType('text/html'), true);
    assert.equal(isCompressibleContentType('application/problem+json'), true);
    assert.equal(isCompressibleContentType('image/svg+xml'), true);
    assert.equal(isCompressibleContentType('text/event-stream'), false);
    assert.equal(isCompressibleContentType('image/png'), false);
    assert.equal(isCompressibleContentType('application/zip'), false);
    assert.equal(isCompressibleContentType('application/octet-stream'), false);
    assert.equal(
      isCompressibleContentType('application/octet-stream', ['application/octet-stream']),
      true
    );
  });

  it('compresses buffered responses with br, gzip, and deflate, weakens ETags, and merges Vary', async () => {
    const bigPayload = { message: 'zee-compression-payload-'.repeat(80) };
    const app = new Zee()
      .use(compression({ threshold: 100 }))
      .use(cors({ origin: ['https://example.com'] }))
      .get('/big', ({ set }) => {
        set.headers['etag'] = '"strong-etag-1"';
        return bigPayload;
      })
      .get('/small', () => ({ ok: true }))
      .get('/no-transform', ({ set }) => {
        set.headers['cache-control'] = 'public, no-transform';
        return bigPayload;
      })
      .get('/binary', () => new Uint8Array(2048).fill(7))
      .get('/empty', () => null)
      .get('/events', () =>
        sse(async function* () {
          yield { event: 'ping', data: 'a'.repeat(1500) };
        })
      );

    // Brotli
    const brRes = await app.fetch(
      new Request('http://localhost/big', {
        headers: {
          'accept-encoding': 'gzip, br',
          origin: 'https://example.com',
        },
      })
    );
    assert.equal(brRes.status, 200);
    assert.equal(brRes.headers.get('content-encoding'), 'br');
    assert.equal(brRes.headers.get('etag'), 'W/"strong-etag-1"');
    assert.equal(brRes.headers.get('access-control-allow-origin'), 'https://example.com');
    const varyBr = brRes.headers.get('vary')?.toLowerCase() ?? '';
    assert.ok(varyBr.includes('origin'));
    assert.ok(varyBr.includes('accept-encoding'));
    const brBytes = Buffer.from(await brRes.arrayBuffer());
    assert.equal(
      Number(brRes.headers.get('content-length')),
      brBytes.byteLength
    );
    assert.deepEqual(
      JSON.parse(zlib.brotliDecompressSync(brBytes).toString('utf8')),
      bigPayload
    );

    // Gzip
    const gzRes = await app.fetch(
      new Request('http://localhost/big', {
        headers: { 'accept-encoding': 'gzip' },
      })
    );
    assert.equal(gzRes.headers.get('content-encoding'), 'gzip');
    const gzBytes = Buffer.from(await gzRes.arrayBuffer());
    assert.deepEqual(
      JSON.parse(zlib.gunzipSync(gzBytes).toString('utf8')),
      bigPayload
    );

    // Deflate
    const defRes = await app.fetch(
      new Request('http://localhost/big', {
        headers: { 'accept-encoding': 'deflate' },
      })
    );
    assert.equal(defRes.headers.get('content-encoding'), 'deflate');
    const defBytes = Buffer.from(await defRes.arrayBuffer());
    assert.deepEqual(
      JSON.parse(zlib.inflateSync(defBytes).toString('utf8')),
      bigPayload
    );

    // Threshold skip
    const smallRes = await app.fetch(
      new Request('http://localhost/small', {
        headers: { 'accept-encoding': 'br, gzip' },
      })
    );
    assert.equal(smallRes.headers.get('content-encoding'), null);
    assert.deepEqual(await smallRes.json(), { ok: true });

    // Cache-Control: no-transform skip
    const noTxRes = await app.fetch(
      new Request('http://localhost/no-transform', {
        headers: { 'accept-encoding': 'br, gzip' },
      })
    );
    assert.equal(noTxRes.headers.get('content-encoding'), null);
    assert.deepEqual(await noTxRes.json(), bigPayload);

    // Incompressible binary skip
    const binRes = await app.fetch(
      new Request('http://localhost/binary', {
        headers: { 'accept-encoding': 'br, gzip' },
      })
    );
    assert.equal(binRes.headers.get('content-encoding'), null);
    assert.equal((await binRes.arrayBuffer()).byteLength, 2048);

    // HEAD skip
    const headRes = await app.fetch(
      new Request('http://localhost/big', {
        method: 'HEAD',
        headers: { 'accept-encoding': 'br, gzip' },
      })
    );
    assert.equal(headRes.headers.get('content-encoding'), null);

    // 204 skip
    const emptyRes = await app.fetch(
      new Request('http://localhost/empty', {
        headers: { 'accept-encoding': 'br, gzip' },
      })
    );
    assert.equal(emptyRes.status, 204);
    assert.equal(emptyRes.headers.get('content-encoding'), null);

    // SSE skip
    const sseRes = await app.fetch(
      new Request('http://localhost/events', {
        headers: { 'accept-encoding': 'br, gzip' },
      })
    );
    assert.equal(sseRes.headers.get('content-encoding'), null);
    const sseText = await sseRes.text();
    assert.ok(sseText.includes('event: ping'));
  });

  it('compresses streaming ReadableStream responses with br and gzip', async () => {
    const expected = Array.from({ length: 40 }, (_, i) => `line-${i}:${'z'.repeat(40)}\n`).join('');
    const app = new Zee()
      .use(compression({ threshold: 100 }))
      .get('/stream', () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < 40; i++) {
              controller.enqueue(encoder.encode(`line-${i}:${'z'.repeat(40)}\n`));
            }
            controller.close();
          },
        });
        return new Response(stream, {
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      });

    const brRes = await app.fetch(
      new Request('http://localhost/stream', {
        headers: { 'accept-encoding': 'br' },
      })
    );
    assert.equal(brRes.headers.get('content-encoding'), 'br');
    assert.equal(brRes.headers.get('content-length'), null);
    const decompressedBr = zlib
      .brotliDecompressSync(Buffer.from(await brRes.arrayBuffer()))
      .toString('utf8');
    assert.equal(decompressedBr, expected);

    const gzRes = await app.fetch(
      new Request('http://localhost/stream', {
        headers: { 'accept-encoding': 'gzip' },
      })
    );
    assert.equal(gzRes.headers.get('content-encoding'), 'gzip');
    const decompressedGz = zlib
      .gunzipSync(Buffer.from(await gzRes.arrayBuffer()))
      .toString('utf8');
    assert.equal(decompressedGz, expected);
  });

  it('serves compressed responses end-to-end over live HTTP adapter (Node & Bun)', async () => {
    const payload = { text: 'compress-over-http-'.repeat(120) };
    const app = new Zee()
      .use(compression({ threshold: 128 }))
      .get('/data', () => payload)
      .get('/stream-text', () => {
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(c) {
              for (let i = 0; i < 20; i++) {
                c.enqueue(encoder.encode(`row-${i}-` + 'x'.repeat(80) + '\n'));
              }
              c.close();
            },
          }),
          { headers: { 'content-type': 'text/plain; charset=utf-8' } }
        );
      });

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      // Standard fetch transparently decompresses br/gzip and exposes JSON
      const r1 = await fetch(`${srv.url.origin}/data`, {
        headers: { 'accept-encoding': 'br' },
      });
      assert.equal(r1.status, 200);
      assert.deepEqual(await r1.json(), payload);

      const r2 = await fetch(`${srv.url.origin}/stream-text`, {
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(r2.status, 200);
      const streamedText = await r2.text();
      assert.ok(streamedText.includes('row-0-'));
      assert.ok(streamedText.includes('row-19-'));
    } finally {
      await app.stop(true);
    }
  });
});
