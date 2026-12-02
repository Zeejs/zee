# @zee-js/static

Static file and directory serving (`staticPlugin`, `serveFile`) for **Zee** with MIME detection, ETag `304` validation, Byte Range (`206`) responses, dotfile policies, and symlink confinement.

## Install

```bash
npm install @zee-js/static
```

## Quick Start

```ts
import { Zee } from '@zee-js/zee';
import { staticPlugin } from '@zee-js/static';

const app = new Zee().use(
  staticPlugin({
    assets: './public',
    prefix: '/assets',
    index: 'index.html',
  })
);
```

## Highlights

- **Path and symlink confinement**: Blocks traversal sequences, null bytes, disallowed dotfiles, and symlinks resolving outside `assets`.
- **Caching and streaming**: Supports `If-None-Match` `304` responses, partial `Range` requests, custom `cacheControl`, and `spaFallback`.

## License

MIT
