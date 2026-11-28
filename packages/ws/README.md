# @zee-js/ws

Unified WebSocket plugin (`ws`, `publishToTopic`) for **Zee**, backed natively by `Bun.serve` on Bun and an RFC 6455 upgrade bridge on Node.js (`node:http` / `node:https`).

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

## License

MIT
