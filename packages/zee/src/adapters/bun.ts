import type { MaybePromise } from '../core/types.ts';
import type {
  ListenOptions,
  RuntimeAdapter,
  ZeeAppLike,
  ZeeServer,
} from './types.ts';

interface BunNativeServer {
  port: number;
  hostname: string;
  url: URL;
  development: boolean;
  stop(closeActiveConnections?: boolean): Promise<void> | void;
  reload?(options: Record<string, unknown>): void;
  requestIP?(request: Request): { address: string } | null;
}

interface BunGlobal {
  serve(options: {
    port?: number;
    hostname?: string;
    reusePort?: boolean;
    idleTimeout?: number;
    maxRequestBodySize?: number;
    development?: boolean;
    tls?: {
      key?: string | Uint8Array;
      cert?: string | Uint8Array;
      ca?: string | Uint8Array;
      passphrase?: string;
    };
    websocket?: unknown;
    routes?: Record<
      string,
      | Response
      | ((request: Request, nativeServer: BunNativeServer) => MaybePromise<Response>)
      | Record<
          string,
          | Response
          | ((request: Request, nativeServer: BunNativeServer) => MaybePromise<Response>)
        >
    >;
    fetch: (request: Request, server: BunNativeServer) => MaybePromise<Response>;
  }): BunNativeServer;
}

function getBunGlobal(): BunGlobal {
  const bun = (globalThis as { Bun?: BunGlobal }).Bun;
  if (!bun || typeof bun.serve !== 'function') {
    throw new Error(
      'BunAdapter requires the Bun runtime (globalThis.Bun.serve is unavailable).'
    );
  }
  return bun;
}

export class BunAdapter implements RuntimeAdapter {
  readonly name = 'bun' as const;

  async serve(app: ZeeAppLike, options: ListenOptions): Promise<ZeeServer> {
    const bun = getBunGlobal();
    app.compile();

    const development =
      options.development ?? !(app.config.production ?? false);
    const wsBridge = app.getWebSocketBridge?.() ?? null;
    const bunRoutes =
      (app.getBunServeRoutes?.() as Parameters<BunGlobal['serve']>[0]['routes']) ??
      app.getBunStaticRoutes?.();

    const serveOptions: Parameters<BunGlobal['serve']>[0] = {
      port: options.port ?? 3000,
      hostname: options.hostname ?? '0.0.0.0',
      reusePort: options.reusePort ?? true,
      idleTimeout: options.idleTimeout ?? 30,
      maxRequestBodySize: options.maxRequestBodySize ?? app.config.maxBodySize,
      development,
      tls: options.tls,
      websocket: wsBridge?.bunWebsocketHandler,
      routes: bunRoutes,
      fetch: wsBridge
        ? (request: Request, nativeServer: BunNativeServer) => {
            if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
              const upgraded = wsBridge.handleBunUpgrade?.(request, nativeServer);
              if (upgraded instanceof Promise) {
                return upgraded.then((res) =>
                  res ?? app.fetch(request, nativeServer)
                );
              }
              if (upgraded !== undefined) {
                return upgraded;
              }
            }
            return app.fetch(request, nativeServer);
          }
        : (request: Request, nativeServer: BunNativeServer) =>
            app.fetch(request, nativeServer),
    };

    const nativeServer = bun.serve(serveOptions);
    const boundPort = nativeServer.port;
    const boundHostname = nativeServer.hostname || options.hostname || 'localhost';
    const resolvedUrl =
      nativeServer.url ??
      new URL(
        `${options.tls ? 'https' : 'http'}://${boundHostname === '0.0.0.0' || boundHostname === '::' ? 'localhost' : boundHostname}:${boundPort}`
      );

    let stopped = false;
    const server: ZeeServer = {
      port: boundPort,
      hostname: boundHostname,
      url: resolvedUrl,
      development: nativeServer.development,
      raw: nativeServer,
      requestIP(request: Request): string | null {
        if (options.trustProxy) {
          const fwd = request.headers.get('x-forwarded-for');
          if (fwd) {
            const first = fwd.split(',')[0]?.trim();
            if (first) return first;
          }
        }
        return nativeServer.requestIP?.(request)?.address ?? null;
      },
      async stop(closeActiveConnections = false): Promise<void> {
        if (stopped) return;
        stopped = true;
        await wsBridge?.closeAll?.();
        await app.runStopHooks(server);
        await nativeServer.stop(closeActiveConnections);
      },
      reload() {
        nativeServer.reload?.(serveOptions);
      },
    };

    app.server = server;
    await app.runStartHooks(server);
    return server;
  }
}

export function bunAdapter(): RuntimeAdapter {
  return new BunAdapter();
}

export default bunAdapter;
