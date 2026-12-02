import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { t, Zee } from '@zee-js/zee';
import { publishToTopic, ws } from '@zee-js/ws';

function openSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const onErr = () => reject(new Error('WebSocket connection failed'));
    socket.addEventListener('error', onErr, { once: true });
    socket.addEventListener(
      'open',
      () => {
        socket.removeEventListener('error', onErr);
        resolve(socket);
      },
      { once: true }
    );
  });
}

function nextMessage(socket: WebSocket): Promise<string | ArrayBuffer | Blob> {
  return new Promise((resolve) => {
    socket.addEventListener('message', (ev) => resolve(ev.data), { once: true });
  });
}

function closeSocket(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) {
      resolve(1000);
      return;
    }
    socket.addEventListener('close', (ev) => resolve(ev.code), { once: true });
    socket.close(1000, 'bye');
  });
}

describe('@zee-js/ws (Bun & Node.js)', () => {
  it('upgrades real WebSocket connections, echoes text/binary, and broadcasts pub-sub topics', async () => {
    const app = new Zee()
      .get('/health', () => ({ ok: true }))
      .use(
        ws('/chat/:room', {
          params: t.Object({ room: t.String() }),
          query: t.Object({ token: t.String() }),
          beforeHandle({ query }) {
            if ((query as { token?: string }).token !== 'allow') {
              return new Response('Unauthorized', { status: 401 });
            }
          },
          open(socket) {
            const room = (socket.data as { params: { room: string } }).params.room;
            socket.subscribe(room);
            socket.sendJson({ joined: room });
          },
          message(socket, msg) {
            if (typeof msg === 'string') {
              const room = (socket.data as { params: { room: string } }).params.room;
              socket.send(`echo:${msg}`);
              socket.publish(room, `broadcast:${msg}`);
            } else {
              // Echo binary payload back
              socket.send(msg);
            }
          },
        })
      );

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const wsOrigin = srv.url.origin.replace(/^http/, 'ws');

      // Regular HTTP route on same server still works
      const health = await fetch(`${srv.url.origin}/health`);
      assert.deepEqual(await health.json(), { ok: true });

      // Unauthorized upgrade rejected before switching protocols
      await assert.rejects(() => openSocket(`${wsOrigin}/chat/general?token=bad`));

      // Connect two clients to same room
      const c1 = await openSocket(`${wsOrigin}/chat/general?token=allow`);
      const c1Join = await nextMessage(c1);
      assert.deepEqual(JSON.parse(String(c1Join)), { joined: 'general' });

      const c2 = await openSocket(`${wsOrigin}/chat/general?token=allow`);
      const c2Join = await nextMessage(c2);
      assert.deepEqual(JSON.parse(String(c2Join)), { joined: 'general' });

      // Client 1 sends text -> gets echo & Client 2 receives broadcast
      const pEcho = nextMessage(c1);
      const pBroadcast = nextMessage(c2);
      c1.send('hello-ws');
      assert.equal(await pEcho, 'echo:hello-ws');
      assert.equal(await pBroadcast, 'broadcast:hello-ws');

      // Server-initiated topic publish
      const pTopic = nextMessage(c1);
      const delivered = publishToTopic(app, 'general', 'server-notice');
      assert.equal(delivered, 2);
      assert.equal(await pTopic, 'server-notice');

      // Binary frame round-trip
      const pBin = nextMessage(c1);
      c1.send(new Uint8Array([10, 20, 30, 40]));
      const binOut = await pBin;
      const arr =
        binOut instanceof ArrayBuffer
          ? new Uint8Array(binOut)
          : binOut instanceof Uint8Array
            ? binOut
            : new Uint8Array(await (binOut as Blob).arrayBuffer());
      assert.deepEqual(Array.from(arr), [10, 20, 30, 40]);

      await closeSocket(c1);
      await closeSocket(c2);
    } finally {
      await app.stop(true);
    }
  });

  it('validates RFC 6455 close codes and truncates close reasons cleanly on UTF-8 boundaries', async () => {
    const { encodeCloseFrame, isValidWireCloseCode } = await import('../src/rfc6455.ts');

    assert.equal(isValidWireCloseCode(1000), true);
    assert.equal(isValidWireCloseCode(1005), false);
    assert.equal(isValidWireCloseCode(1006), false);
    assert.equal(isValidWireCloseCode(999), false);
    assert.equal(isValidWireCloseCode(4000), true);

    // Invalid wire code 1005 normalized to 1000
    const normalizedFrame = encodeCloseFrame(1005, 'ok');
    assert.equal(normalizedFrame.readUInt16BE(2), 1000);

    // Long multi-byte UTF-8 reason ('😀' is 4 bytes each): must <= 125 payload bytes & valid UTF-8
    const longEmojiReason = '😀'.repeat(40);
    const closeFrame = encodeCloseFrame(1000, longEmojiReason);
    const payloadLen = closeFrame[1]! & 0x7f;
    assert.ok(payloadLen <= 125, `Control payload too large: ${payloadLen}`);
    const decodedReason = new TextDecoder('utf-8', { fatal: true }).decode(
      closeFrame.subarray(4)
    );
    assert.equal(decodedReason, '😀'.repeat(30)); // 30 * 4 = 120 <= 123
  });
});

