# @zee-js/observability

Request ID propagation (`requestId`), structured JSON logging with header redaction (`logger`), and `Server-Timing` instrumentation (`serverTiming`) for **Zee**.

```ts
import { Zee } from '@zee-js/zee';
import { requestId, logger, serverTiming } from '@zee-js/observability';

const app = new Zee()
  .use(requestId())
  .use(logger({ level: 'info' }))
  .use(serverTiming())
  .get('/health', ({ requestId }) => ({ ok: true, requestId }));
```

## License

MIT
