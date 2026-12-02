import http from 'node:http';
import https from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { NodeDirectRequestOptions } from '../core/context.ts';
import {
  incomingToWebRequest,
  type NodeIncomingMessageLike,
} from '../core/parse.ts';
import {
  enableNodeResponseCache,
  sendNodeInternalError,
  writeWebResponseDirectToNode,
} from '../core/response.ts';
import type {
  ListenOptions,
  RuntimeAdapter,
  ZeeAppLike,
  ZeeServer,
} from './types.ts';

function buildIncomingUrl(
  req: http.IncomingMessage,
  isTLS: boolean,
  trustProxy: boolean
): string {
  let proto = isTLS ? 'https' : 'http';
  if (trustProxy) {
    const fwdProto = req.headers['x-forwarded-proto'];
    if (typeof fwdProto === 'string' && fwdProto.length > 0) {
      proto = fwdProto.split(',')[0]!.trim();
    }
  }
  const host = req.headers.host || 'localhost';
  return `${proto}://${host}${req.url || '/'}`;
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
    const nodeDirectOptions: NodeDirectRequestOptions = {
      isTLS,
      trustProxy,
      requestMsgMap: requestMsgMap as WeakMap<Request, unknown>,
    };

    const handleHttp = (
      req: http.IncomingMessage,
      res: http.ServerResponse
    ): void => {
      if (hasTryDirect && app.tryHandleNodeDirect!(req, res, nodeDirectOptions)) {
        return;
      }

      const webReq = incomingToWebRequest(
        req as unknown as NodeIncomingMessageLike,
        buildIncomingUrl(req, isTLS, trustProxy)
      );
      requestMsgMap.set(webReq, req);

      try {
        const result = app.fetch(webReq);
        if (result instanceof Promise) {
          result
            .then((webRes) =>
              writeWebResponseDirectToNode(webRes, req.method || 'GET', res)
            )
            .catch(() => sendNodeInternalError(res));
          return;
        }
        const writeRes = writeWebResponseDirectToNode(
          result,
          req.method || 'GET',
          res
        );
        if (writeRes instanceof Promise) {
          writeRes.catch(() => sendNodeInternalError(res));
        }
      } catch {
        sendNodeInternalError(res);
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
      socket.setNoDelay(true);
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
