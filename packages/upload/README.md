# @zee-js/upload

Streaming `multipart/form-data` parser and plugin for **Zee**. Processes incoming uploads chunk-by-chunk across Web Fetch, Bun, and Node.js without buffering entire files in memory.

## Install

```bash
npm install @zee-js/upload
```

## Quick Start

```ts
import { Zee } from '@zee-js/zee';
import { multipartUpload, type MultipartUploadResult } from '@zee-js/upload';

const app = new Zee()
  .use(
    multipartUpload({
      storage: 'disk',
      destDir: './uploads',
      maxFileSize: 25 * 1024 * 1024,
      allowedMimeTypes: ['image/*', 'application/pdf'],
      autoCleanup: false,
    })
  )
  .post('/upload', ({ body }) => {
    const upload = body as MultipartUploadResult;
    return {
      fields: upload.fields,
      files: upload.fileList.map((f) => ({
        name: f.filename,
        size: f.size,
        type: f.mimeType,
        path: f.path,
      })),
    };
  });
```

## Highlights

- **Incremental boundary parsing**: Scans `ReadableStream<Uint8Array>` chunks directly so boundaries split across chunks parse cleanly.
- **Three storage strategies**: Choose bounded `'memory'` buffers, confined `'disk'` writes (`realpath` + `O_EXCL` protection and partial-file cleanup), or custom `onFile(part)` streaming with backpressure.
- **Upload limits**: Enforces incremental caps on `maxFileSize`, `maxTotalSize`, `maxFiles`, `maxFields`, `maxFieldSize`, and `maxHeaderSize`, alongside MIME/extension allowlists and filename sanitization.

## License

MIT
