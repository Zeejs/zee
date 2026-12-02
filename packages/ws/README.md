# @zee-js/ws

Unified WebSocket plugin (`ws`, `publishToTopic`) for **Zee**. Runs on `Bun.serve` native WebSockets on Bun and an RFC 6455 upgrade bridge over `node:http` / `node:https` on Node.js.

## Install

```bash
npm install @zee-js/ws
```

## Quick Start

```ts
import { Zee, t } from '@zee-js/zee';
import { ws } from '@zee-js/ws';

const app = new Zee().use(
  ws('/chat/:room', {
    params: t.Object({ room: t.String() }),
    open(socket) {
      socket.subscribe(socket.data.params.room);
    },
    message(socket, msg) {
      socket.publish(socket.data.params.room, msg);
    },
  })
);
```

## Highlights

- **Topic pub-sub on both runtimes**: Subscribe, unsubscribe, and broadcast across room topics with the same API on Bun and Node.js.
- **Validated upgrades**: Validates path params, query strings, headers, and cookies on handshake before accepting the socket.

## License

MIT
