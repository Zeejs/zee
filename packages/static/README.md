# @zee-js/static

Confined static file and directory serving (`staticPlugin`, `serveFile`) for **Zee** with MIME detection, ETag `304`, Byte Ranges `206`, dotfile policies, and symlink traversal protection.

```ts
import { Zee } from '@zee-js/zee';
import { staticPlugin } from '@zee-js/static';

const app = new Zee().use(
  staticPlugin({ assets: './public', prefix: '/assets' })
);
```

## License

MIT
