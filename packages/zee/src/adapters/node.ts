import http from 'node:http';
import https from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import {
  enableNodeResponseCache,
  takeNodeRawPayload,
} from '../core/response.ts';
import type {
  ListenOptions,
  RuntimeAdapter,
  ZeeAppLike,
  ZeeServer,
} from './types.ts';

function rawHeadersToWebHeaders(rawHeaders: string[]): Headers {
  const headers = new Headers();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    headers.append(rawHeaders[i]!, rawHeaders[i + 1]!);
  }
  return headers;
}

function incomingToRequest(
  req: http.IncomingMessage,
  isTLS: boolean,
  trustProxy: boolean
): Request {
  let proto = isTLS ? 'https' : 'http';
  if (trustProxy) {
    const fwdProto = req.headers['x-forwarded-proto'];
    if (typeof fwdProto === 'string' && fwdProto.length > 0) {
      proto = fwdProto.split(',')[0]!.trim();
    }
  }

  const host = req.headers.host || 'localhost';
  const url = `${proto}://${host}${req.url || '/'}`;
  const method = req.method || 'GET';
  const headers = rawHeadersToWebHeaders(req.rawHeaders);

  if (
    method === 'GET' ||
    method === 'HEAD' ||
    req.headers['content-length'] === '0'
  ) {
    return new Request(url, { method, headers });
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const onData = (chunk: Buffer | Uint8Array) => {
        if (closed) return;
        controller.enqueue(
          chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
        );
      };
      const onEnd = () => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.close();
      };
      const onError = (err: Error) => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.error(err);
      };
      const onClose = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          // Ignore already closed stream
        }
      };
      const cleanup = () => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.off('aborted', onClose);
      };

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('aborted', onClose);
    },
    cancel() {
      req.destroy();
    },
  });

  const init: RequestInit & { duplex: 'half' } = {
    method,
    headers,
    body,
    duplex: 'half',
  };

  return new Request(url, init);
}

function writeWebResponseToNode(
  webRes: Response,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> | void {
  if (res.destroyed || res.writableEnded) return;

  const cached = takeNodeRawPayload(webRes);
  if (cached !== undefined) {
    res.statusCode = cached.status;
    if (!cached.hasCustomHeaders) {
      if (cached.contentType !== undefined) {
        res.setHeader('content-type', cached.contentType);
      }
    } else {
      const setCookies =
        typeof webRes.headers.getSetCookie === 'function'
          ? webRes.headers.getSetCookie()
          : [];
      if (setCookies.length > 0) {
        res.setHeader('set-cookie', setCookies);
      }
      webRes.headers.forEach((value, key) => {
        if (key === 'set-cookie') return;
        res.setHeader(key, value);
      });
    }

    if (
      cached.body === null ||
      req.method === 'HEAD' ||
      cached.status === 204 ||
      cached.status === 304
    ) {
      res.end();
      return;
    }

    res.end(cached.body);
    return;
  }

  res.statusCode = webRes.status;

  const setCookies =
    typeof webRes.headers.getSetCookie === 'function'
      ? webRes.headers.getSetCookie()
      : [];

  if (setCookies.length > 0) {
    res.setHeader('set-cookie', setCookies);
  }

  webRes.headers.forEach((value, key) => {
    if (key === 'set-cookie') return;
    res.setHeader(key, value);
  });

  if (
    !webRes.body ||
    req.method === 'HEAD' ||
    webRes.status === 204 ||
    webRes.status === 304
  ) {
    if (webRes.body) {
      void webRes.body.cancel().catch(() => {});
    }
    res.end();
    return;
  }

  return streamWebBodyToNode(webRes.body, res);
}

async function streamWebBodyToNode(
  body: ReadableStream<Uint8Array>,
  res: http.ServerResponse
): Promise<void> {
  const reader = body.getReader();
  const onClose = () => {
    void reader.cancel().catch(() => {});
  };
  res.once('close', onClose);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed || res.writableEnded) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value && value.byteLength > 0) {
        const canContinue = res.write(value);
        if (!canContinue) {
          await new Promise<void>((resolve) => {
            const onDrain = () => {
              res.off('close', onDrain);
              resolve();
            };
            res.once('drain', onDrain);
            res.once('close', onDrain);
          });
        }
      }
    }
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  } finally {
    res.off('close', onClose);
    reader.releaseLock();
  }
}

function sendInternalError(res: http.ServerResponse): void {
  if (!res.headersSent && !res.destroyed) {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(
      JSON.stringify({
        error: 'Internal Server Error',
        code: 'INTERNAL_SERVER_ERROR',
      })
    );
  } else if (!res.destroyed && !res.writableEnded) {
    res.end();
  }
}

export class NodeAdapter implements RuntimeAdapter {
  readonly name = 'node' as const;

  async serve(app: ZeeAppLike, options: ListenOptions): Promise<ZeeServer> {
    enableNodeResponseCache();
    app.compile();

    const isTLS = Boolean(options.tls?.key && options.tls?.cert);
    const trustProxy = options.trustProxy ?? false;
    const hostname = options.hostname ?? '127.0.0.1';
    const port = options.port ?? 3000;
    const development =
      options.development ?? !(app.config.production ?? false);

    const requestMsgMap = new WeakMap<Request, http.IncomingMessage>();
    const activeSockets = new Set<Socket>();
    const wsBridge = app.getWebSocketBridge?.() ?? null;
    const hasTryDirect = typeof app.tryHandleNodeDirect === 'function';

    const handleHttp = (
      req: http.IncomingMessage,
      res: http.ServerResponse
    ): void => {
      if (hasTryDirect && app.tryHandleNodeDirect!(req, res)) {
        return;
      }

      const webReq = incomingToRequest(req, isTLS, trustProxy);
      requestMsgMap.set(webReq, req);

      try {
        const result = app.fetch(webReq);
        if (result instanceof Promise) {
          result
            .then((webRes) => writeWebResponseToNode(webRes, req, res))
            .catch(() => sendInternalError(res));
          return;
        }
        const writeRes = writeWebResponseToNode(result, req, res);
        if (writeRes instanceof Promise) {
          writeRes.catch(() => sendInternalError(res));
        }
      } catch {
        sendInternalError(res);
      }
    };

    const nodeServer = isTLS
      ? https.createServer(
          {
            key: options.tls!.key as string | Buffer,
            cert: options.tls!.cert as string | Buffer,
            ca: options.tls!.ca as string | Buffer | undefined,
            passphrase: options.tls!.passphrase,
          },
          handleHttp
        )
      : http.createServer(handleHttp);

    if (options.idleTimeout !== undefined) {
      nodeServer.keepAliveTimeout = options.idleTimeout * 1000;
    }

    nodeServer.on('connection', (socket: Socket) => {
      activeSockets.add(socket);
      socket.once('close', () => {
        activeSockets.delete(socket);
      });
    });

    if (wsBridge?.handleNodeUpgrade) {
      nodeServer.on('upgrade', (req, socket, head) => {
        wsBridge.handleNodeUpgrade!(req, socket, head, server);
      });
    }

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        nodeServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        nodeServer.off('error', onError);
        resolve();
      };
      nodeServer.once('error', onError);
      nodeServer.once('listening', onListening);
      nodeServer.listen({
        port,
        host: hostname,
      });
    });

    const address = nodeServer.address() as AddressInfo | string | null;
    const boundPort =
      address && typeof address === 'object' ? address.port : port;
    const displayHost =
      hostname === '0.0.0.0' || hostname === '::' ? 'localhost' : hostname;

    let stopped = false;
    const server: ZeeServer = {
      port: boundPort,
      hostname,
      url: new URL(`${isTLS ? 'https' : 'http'}://${displayHost}:${boundPort}`),
      development,
      raw: nodeServer,
      requestIP(request: Request): string | null {
        if (trustProxy) {
          const fwd = request.headers.get('x-forwarded-for');
          if (fwd) {
            const first = fwd.split(',')[0]?.trim();
            if (first) return first;
          }
        }
        return requestMsgMap.get(request)?.socket?.remoteAddress ?? null;
      },
      async stop(closeActiveConnections = false): Promise<void> {
        if (stopped) return;
        stopped = true;
        await wsBridge?.closeAll?.();
        await app.runStopHooks(server);
        if (closeActiveConnections) {
          if (typeof nodeServer.closeAllConnections === 'function') {
            nodeServer.closeAllConnections();
          }
          for (const socket of activeSockets) {
            socket.destroy();
          }
        } else if (typeof nodeServer.closeIdleConnections === 'function') {
          nodeServer.closeIdleConnections();
        }
        await new Promise<void>((resolve, reject) => {
          nodeServer.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      },
    };

    app.server = server;
    await app.runStartHooks(server);
    return server;
  }
}

export function nodeAdapter(): RuntimeAdapter {
  return new NodeAdapter();
}

export default nodeAdapter;
