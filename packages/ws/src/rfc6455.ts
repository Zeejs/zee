import crypto from 'node:crypto';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const textEncoder = new TextEncoder();

export const enum WsOpcode {
  Continuation = 0x0,
  Text = 0x1,
  Binary = 0x2,
  Close = 0x8,
  Ping = 0x9,
  Pong = 0xa,
}

export function computeWebSocketAccept(clientKey: string): string {
  return crypto
    .createHash('sha1')
    .update(clientKey.trim() + WS_GUID, 'utf8')
    .digest('base64');
}

export function encodeFrame(
  opcode: number,
  payload: Uint8Array = new Uint8Array(0)
): Buffer {
  const len = payload.byteLength;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);

  if (len < 126) {
    out[1] = len;
  } else if (len <= 0xffff) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }

  if (len > 0) {
    out.set(payload, headerLen);
  }
  return out;
}

export function isValidWireCloseCode(code: number): boolean {
  if (!Number.isInteger(code)) return false;
  if (code >= 1000 && code <= 1014) {
    return code !== 1004 && code !== 1005 && code !== 1006;
  }
  return code >= 3000 && code <= 4999;
}

function truncateUtf8Bytes(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (bytes.byteLength <= maxBytes) return bytes;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return bytes.subarray(0, end);
}

export function encodeCloseFrame(code = 1000, reason = ''): Buffer {
  const safeCode = isValidWireCloseCode(code) ? code : 1000;
  const rawReason = reason ? textEncoder.encode(reason) : new Uint8Array(0);
  const reasonBytes = truncateUtf8Bytes(rawReason, 123);
  const payload = Buffer.allocUnsafe(2 + reasonBytes.byteLength);
  payload.writeUInt16BE(safeCode, 0);
  if (reasonBytes.byteLength > 0) {
    payload.set(reasonBytes, 2);
  }
  return encodeFrame(WsOpcode.Close, payload);
}

export interface Rfc6455Callbacks {
  onMessage(data: string | Uint8Array): void;
  onClose(code: number, reason: string): void;
  onDrain?(): void;
  onError?(err: Error): void;
}

export class NodeRfc6455Socket {
  private readonly socket: Duplex;
  private readonly maxPayloadSize: number;
  private readonly callbacks: Rfc6455Callbacks;
  private buffer: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private fragBytes = 0;
  private closeSent = false;
  readyState = 1; // 1 = OPEN, 2 = CLOSING, 3 = CLOSED

  constructor(
    socket: Duplex,
    initialHead: Buffer,
    maxPayloadSize: number,
    callbacks: Rfc6455Callbacks
  ) {
    this.socket = socket;
    this.maxPayloadSize = maxPayloadSize;
    this.callbacks = callbacks;

    if (initialHead && initialHead.byteLength > 0) {
      this.buffer = Buffer.from(initialHead);
    }

    socket.on('data', this.handleData);
    socket.on('close', this.handleSocketClose);
    socket.on('error', this.handleSocketError);
    socket.on('drain', this.handleSocketDrain);

    if (this.buffer.byteLength > 0) {
      queueMicrotask(() => this.drainFrames());
    }
  }

  send(data: string | Uint8Array | ArrayBuffer): boolean {
    if (this.readyState !== 1) return false;
    if (typeof data === 'string') {
      return this.socket.write(
        encodeFrame(WsOpcode.Text, textEncoder.encode(data))
      );
    }
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    return this.socket.write(encodeFrame(WsOpcode.Binary, bytes));
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    if (!this.closeSent) {
      this.closeSent = true;
      try {
        this.socket.write(encodeCloseFrame(code, reason));
      } catch {
        // ignore write on closing socket
      }
    }
    this.socket.end();
  }

  private handleSocketDrain = () => {
    this.callbacks.onDrain?.();
  };

  private handleSocketError = (err: Error) => {
    this.callbacks.onError?.(err);
  };

  private cleanupListeners(): void {
    this.socket.off('data', this.handleData);
    this.socket.off('close', this.handleSocketClose);
    this.socket.off('error', this.handleSocketError);
    this.socket.off('drain', this.handleSocketDrain);
  }

  private handleSocketClose = () => {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.cleanupListeners();
    this.callbacks.onClose(1000, '');
  };

  private handleData = (chunk: Buffer) => {
    this.buffer =
      this.buffer.byteLength === 0
        ? chunk
        : Buffer.concat([this.buffer, chunk]);
    this.drainFrames();
  };

  private fail(code: number, reason: string): void {
    this.close(code, reason);
    this.socket.destroy();
  }

  private drainFrames(): void {
    while (this.readyState === 1 && this.buffer.byteLength >= 2) {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      // Client-to-server frames MUST be masked per RFC 6455 Section 5.1
      if (!masked) {
        this.fail(1002, 'Client frames must be masked');
        return;
      }

      if (payloadLen === 126) {
        if (this.buffer.byteLength < offset + 2) return;
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.byteLength < offset + 8) return;
        const bigLen = this.buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(this.maxPayloadSize)) {
          this.fail(1009, 'Payload Too Large');
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > this.maxPayloadSize) {
        this.fail(1009, 'Payload Too Large');
        return;
      }

      const totalNeeded = offset + 4 + payloadLen;
      if (this.buffer.byteLength < totalNeeded) return;

      const maskKey = this.buffer.subarray(offset, offset + 4);
      const maskedPayload = this.buffer.subarray(offset + 4, totalNeeded);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedPayload[i]! ^ maskKey[i & 3]!;
      }

      this.buffer =
        totalNeeded === this.buffer.byteLength
          ? Buffer.alloc(0)
          : this.buffer.subarray(totalNeeded);

      // Control frames (opcode >= 0x8) may appear between fragmented data frames
      if (opcode >= 0x8) {
        if (!fin || payloadLen > 125) {
          this.fail(1002, 'Invalid control frame');
          return;
        }
        if (opcode === WsOpcode.Close) {
          let code = 1000;
          let reason = '';
          let replyCode = 1000;
          if (payloadLen === 1) {
            code = 1002;
            replyCode = 1002;
          } else if (payloadLen >= 2) {
            code = payload.readUInt16BE(0);
            replyCode = isValidWireCloseCode(code) ? code : 1002;
            if (!isValidWireCloseCode(code)) {
              code = 1002;
            } else if (payloadLen > 2) {
              try {
                reason = textDecoder.decode(payload.subarray(2));
              } catch {
                code = 1007;
                replyCode = 1007;
              }
            }
          }
          if (!this.closeSent) {
            this.closeSent = true;
            try {
              this.socket.write(encodeCloseFrame(replyCode, reason));
            } catch {
              // ignore
            }
          }
          this.readyState = 3;
          this.cleanupListeners();
          this.socket.end();
          this.callbacks.onClose(code, reason);
          return;
        }
        if (opcode === WsOpcode.Ping) {
          try {
            this.socket.write(encodeFrame(WsOpcode.Pong, payload));
          } catch {
            // ignore
          }
        }
        continue;
      }

      // Data frame
      if (opcode === WsOpcode.Continuation) {
        if (this.fragOpcode === null) {
          this.fail(1002, 'Unexpected continuation frame');
          return;
        }
        this.fragBytes += payloadLen;
        if (this.fragBytes > this.maxPayloadSize) {
          this.fail(1009, 'Payload Too Large');
          return;
        }
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks, this.fragBytes);
          const fullOpcode = this.fragOpcode;
          this.fragOpcode = null;
          this.fragChunks = [];
          this.fragBytes = 0;
          this.dispatchData(fullOpcode, full);
        }
      } else if (opcode === WsOpcode.Text || opcode === WsOpcode.Binary) {
        if (this.fragOpcode !== null) {
          this.fail(1002, 'Expected continuation frame');
          return;
        }
        if (fin) {
          this.dispatchData(opcode, payload);
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
          this.fragBytes = payloadLen;
        }
      } else {
        this.fail(1002, `Unsupported opcode ${opcode}`);
        return;
      }
    }
  }

  private dispatchData(opcode: number, payload: Buffer): void {
    if (opcode === WsOpcode.Text) {
      try {
        this.callbacks.onMessage(textDecoder.decode(payload));
      } catch {
        this.fail(1007, 'Invalid UTF-8 text payload');
      }
      return;
    }
    this.callbacks.onMessage(new Uint8Array(payload));
  }
}
