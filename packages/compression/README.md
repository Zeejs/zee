# @zee-js/compression

Zero-dependency HTTP response compression plugin for **Zee**, supporting Brotli (`br`), `gzip`, and `deflate` across Bun, Node.js, and Web Fetch.

## Install

```bash
npm install @zee-js/compression
```

## Quick Start

```ts
import { Zee } from '@zee-js/zee';
import { compression } from '@zee-js/compression';

const app = new Zee()
  .use(
    compression({
      encodings: ['br', 'gzip', 'deflate'],
      threshold: 1024,
      brotliOptions: { quality: 4 },
    })
  )
  .get('/data', () => ({ items: Array.from({ length: 200 }, (_, i) => i) }));
```

## Highlights

- **RFC 9110 `Accept-Encoding` negotiation**: Respects client `q`-weights, `q=0` exclusions, `*` wildcards, and configurable server preference order.
- **Buffered and streaming payloads**: Compresses finite bodies larger than `threshold` with updated `Content-Length`, and transforms `ReadableStream` bodies incrementally via `node:zlib` or `CompressionStream`.
- **Safe HTTP & cache defaults**: Merges `Vary: Accept-Encoding`, converts strong `ETag` values to weak `W/` tags, honors `Cache-Control: no-transform`, and skips `HEAD`, `204`, `304`, `206`, `text/event-stream`, and already-encoded responses.

## License

MIT
