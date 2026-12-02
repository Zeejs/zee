import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Zee } from '@zee-js/zee';
import {
  multipartUpload,
  parseMultipartStream,
  sanitizeFilename,
  type MultipartUploadResult,
} from '@zee-js/upload';

function chunkedStream(
  payload: Uint8Array,
  chunkSize: number
): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= payload.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, payload.byteLength);
      controller.enqueue(payload.subarray(offset, end));
      offset = end;
    },
  });
}

describe('@zee-js/upload', () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zee-upload-test-'));
  });

  after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('sanitizes unsafe filenames and path traversal attempts', () => {
    assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeFilename('C:\\Windows\\System32\\cmd.exe'), 'cmd.exe');
    assert.equal(sanitizeFilename('hello\x00world\r\n.txt'), 'helloworld.txt');
    assert.equal(sanitizeFilename('..'), 'file');
    assert.equal(sanitizeFilename('...'), 'file');
    assert.equal(sanitizeFilename(''), '');
  });

  it('parses multipart payloads split across tiny 3-byte chunks including boundary lookalikes', async () => {
    const boundary = '----ZeeBoundaryTest123';
    const binaryBody = new Uint8Array([
      0x00, 0x0d, 0x0a, 0x2d, 0x2d, 0x66, 0x61, 0x6b, 0x65, 0x0d, 0x0a, 0xff,
      0xfe, 0x41, 0x42,
    ]);
    const encoder = new TextEncoder();
    const parts = [
      encoder.encode(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="title"\r\n\r\n` +
          `Hello Streaming\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="tag"\r\n\r\n` +
          `one\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="tag"\r\n\r\n` +
          `two\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="__proto__"\r\n\r\n` +
          `polluted\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="attachment"; filename="../../dir/bin-data.bin"; filename*=UTF-8''laporan%20final.bin\r\n` +
          `Content-Type: application/octet-stream\r\n\r\n`
      ),
      binaryBody,
      encoder.encode(`\r\n--${boundary}--\r\n`),
    ];

    const totalLen = parts.reduce((sum, p) => sum + p.byteLength, 0);
    const full = new Uint8Array(totalLen);
    let pos = 0;
    for (const p of parts) {
      full.set(p, pos);
      pos += p.byteLength;
    }

    const result = await parseMultipartStream(
      chunkedStream(full, 3),
      `multipart/form-data; boundary="${boundary}"`
    );

    assert.equal(result.fields.title, 'Hello Streaming');
    assert.deepEqual(result.fields.tag, ['one', 'two']);
    assert.equal(Object.prototype.hasOwnProperty.call(result.fields, '__proto__'), false);
    assert.equal(({} as { polluted?: unknown }).polluted, undefined);

    const file = result.fileList[0]!;
    assert.equal(file.fieldName, 'attachment');
    assert.equal(file.filename, 'laporan final.bin');
    assert.equal(file.mimeType, 'application/octet-stream');
    assert.equal(file.size, binaryBody.byteLength);
    assert.deepEqual(await file.bytes(), binaryBody);
  });

  it('streams directly to disk inside confined destDir and cleans up partial files on size failure', async () => {
    const uploadDir = path.join(tmpDir, 'disk-mode');
    const app = new Zee()
      .use(
        multipartUpload({
          storage: 'disk',
          destDir: uploadDir,
          maxFileSize: 64,
        })
      )
      .post('/save', async ({ body }) => {
        const res = body as MultipartUploadResult;
        const f = res.fileList[0]!;
        return {
          filename: f.filename,
          size: f.size,
          path: f.path,
          content: await f.text(),
        };
      });

    const fdOk = new FormData();
    fdOk.append('doc', new File(['hello-disk-upload'], '../../escape/note.txt', { type: 'text/plain' }));

    const okRes = await app.fetch(
      new Request('http://localhost/save', { method: 'POST', body: fdOk })
    );
    assert.equal(okRes.status, 200);
    const okData = (await okRes.json()) as {
      filename: string;
      size: number;
      path: string;
      content: string;
    };
    assert.equal(okData.filename, 'note.txt');
    assert.equal(okData.content, 'hello-disk-upload');
    const realUploadDir = await fsp.realpath(uploadDir);
    assert.ok(okData.path.startsWith(realUploadDir + path.sep));
    const diskText = await fsp.readFile(okData.path, 'utf8');
    assert.equal(diskText, 'hello-disk-upload');

    // Remove the good file so we can assert zero orphan files after a failing upload
    await fsp.unlink(okData.path);

    const fdTooBig = new FormData();
    fdTooBig.append('doc', new File(['x'.repeat(200)], 'huge.txt', { type: 'text/plain' }));
    const bigRes = await app.fetch(
      new Request('http://localhost/save', { method: 'POST', body: fdTooBig })
    );
    assert.equal(bigRes.status, 413);

    const leftover = await fsp.readdir(realUploadDir);
    assert.equal(leftover.length, 0);
  });

  it('supports custom onFile(part) true streaming without buffering and enforces MIME/extension/count limits', async () => {
    const app = new Zee()
      .use(
        multipartUpload({
          allowedMimeTypes: ['text/plain', 'image/*'],
          allowedExtensions: ['.txt', '.png'],
          maxFiles: 2,
          maxFields: 2,
          async onFile(part) {
            const hash = crypto.createHash('sha256');
            let bytes = 0;
            const reader = part.stream.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              bytes += value.byteLength;
              hash.update(value);
            }
            return { sha256: hash.digest('hex'), bytes };
          },
        })
      )
      .post('/hash', ({ body }) => {
        const res = body as MultipartUploadResult<{ sha256: string; bytes: number }>;
        return {
          note: res.fields.note,
          hashes: res.fileList.map((f) => ({
            filename: f.filename,
            size: f.size,
            meta: f.meta,
          })),
        };
      })
      .post('/json-passthrough', ({ body }) => ({ received: body }));

    const payload = 'streamed-file-payload-'.repeat(100);
    const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');

    const fd = new FormData();
    fd.append('note', 'checksum');
    fd.append('file', new File([payload], 'report.txt', { type: 'text/plain' }));

    const res = await app.fetch(
      new Request('http://localhost/hash', { method: 'POST', body: fd })
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      note: string;
      hashes: Array<{ filename: string; size: number; meta: { sha256: string; bytes: number } }>;
    };
    assert.equal(body.note, 'checksum');
    assert.equal(body.hashes[0]!.meta.sha256, expectedHash);
    assert.equal(body.hashes[0]!.size, payload.length);

    // Reject disallowed MIME type
    const badMimeFd = new FormData();
    badMimeFd.append('file', new File(['alert(1)'], 'xss.txt', { type: 'text/html' }));
    const badMimeRes = await app.fetch(
      new Request('http://localhost/hash', { method: 'POST', body: badMimeFd })
    );
    assert.equal(badMimeRes.status, 415);

    // Reject disallowed extension
    const badExtFd = new FormData();
    badExtFd.append('file', new File(['bin'], 'run.exe', { type: 'text/plain' }));
    const badExtRes = await app.fetch(
      new Request('http://localhost/hash', { method: 'POST', body: badExtFd })
    );
    assert.equal(badExtRes.status, 415);

    // Reject too many files
    const tooManyFilesFd = new FormData();
    tooManyFilesFd.append('f1', new File(['a'], 'a.txt', { type: 'text/plain' }));
    tooManyFilesFd.append('f2', new File(['b'], 'b.txt', { type: 'text/plain' }));
    tooManyFilesFd.append('f3', new File(['c'], 'c.txt', { type: 'text/plain' }));
    const tooManyRes = await app.fetch(
      new Request('http://localhost/hash', { method: 'POST', body: tooManyFilesFd })
    );
    assert.equal(tooManyRes.status, 413);

    // Non-multipart JSON route works normally
    const jsonRes = await app.fetch(
      new Request('http://localhost/json-passthrough', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      })
    );
    assert.equal(jsonRes.status, 200);
    assert.deepEqual(await jsonRes.json(), { received: { ok: true } });
  });

  it('works over live HTTP adapter (Node IncomingMessage & Bun.serve) with autoCleanup', async () => {
    const liveDir = path.join(tmpDir, 'live-http');
    const app = new Zee()
      .use(
        multipartUpload({
          storage: 'disk',
          destDir: liveDir,
          autoCleanup: true,
        })
      )
      .post('/upload-live', async ({ body }) => {
        const res = body as MultipartUploadResult;
        const file = res.fileList[0]!;
        return {
          user: res.fields.user,
          filename: file.filename,
          text: await file.text(),
          path: file.path,
        };
      });

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const fd = new FormData();
      fd.append('user', 'alice');
      fd.append('avatar', new File(['live-http-content'], 'avatar.txt', { type: 'text/plain' }));

      const res = await fetch(`${srv.url.origin}/upload-live`, {
        method: 'POST',
        body: fd,
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as {
        user: string;
        filename: string;
        text: string;
        path: string;
      };
      assert.equal(data.user, 'alice');
      assert.equal(data.filename, 'avatar.txt');
      assert.equal(data.text, 'live-http-content');

      // Allow onAfterResponse microtask cleanup to finish
      await new Promise((r) => setTimeout(r, 30));
      const filesAfter = await fsp.readdir(liveDir);
      assert.equal(filesAfter.length, 0);
    } finally {
      await app.stop(true);
    }
  });
});
