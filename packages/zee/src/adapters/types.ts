import type { NodeDirectRequestOptions } from '../core/context.ts';
import type { MaybePromise } from '../core/types.ts';

export interface ListenTLSOptions {
  key?: string | Uint8Array;
  cert?: string | Uint8Array;
  ca?: string | Uint8Array;
  passphrase?: string;
}

export interface ListenOptions {
  port?: number;
  hostname?: string;
  reusePort?: boolean;
  idleTimeout?: number;
  maxRequestBodySize?: number;
  development?: boolean;
  tls?: ListenTLSOptions;
  trustProxy?: boolean;
}

export interface ZeeServer {
  readonly port: number;
  readonly hostname: string;
  readonly url: URL;
  readonly development: boolean;
  readonly raw: unknown;
  requestIP(request: Request): string | null;
  stop(closeActiveConnections?: boolean): Promise<void>;
  reload?(): Promise<void> | void;
}

export type ListenCallback = (server: ZeeServer) => void;

export interface ZeeWebSocketBridge {
  readonly bunWebsocketHandler?: unknown;
  handleBunUpgrade?(
    request: Request,
    nativeServer: unknown
  ): MaybePromise<Response | undefined>;
  handleNodeUpgrade?(
    req: unknown,
    socket: unknown,
    head: unknown,
    server: ZeeServer
  ): void;
  closeAll?(): Promise<void> | void;
}

export interface ZeeAppLike {
  readonly config: {
    maxBodySize?: number;
    production?: boolean;
  };
  server: ZeeServer | null;
  compile(): unknown;
  readonly fetch: (request: Request, ...args: unknown[]) => MaybePromise<Response>;
  tryHandleNodeDirect?(
    req: unknown,
    res: unknown,
    options?: NodeDirectRequestOptions
  ): boolean;
  runStartHooks(server: ZeeServer): Promise<void>;
  runStopHooks(server: ZeeServer): Promise<void>;
  getWebSocketBridge?(): ZeeWebSocketBridge | null;
  getBunStaticRoutes?():
    | Record<string, Response | Record<string, Response>>
    | undefined;
  getBunServeRoutes?():
    | Record<
        string,
        | Response
        | ((request: Request, nativeServer?: unknown) => MaybePromise<Response>)
        | Record<
            string,
            | Response
            | ((request: Request, nativeServer?: unknown) => MaybePromise<Response>)
          >
      >
    | undefined;
}

export interface RuntimeAdapter {
  readonly name: 'bun' | 'node' | 'web' | (string & {});
  serve(
    app: ZeeAppLike,
    options: ListenOptions
  ): Promise<ZeeServer>;
}
