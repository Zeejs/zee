import type { MaybePromise } from '../core/types.ts';
import type { AppOrFactory } from './cloudflare.ts';
import type { ListenOptions, ZeeAppLike, ZeeServer } from './types.ts';

export interface DenoNetAddr {
  readonly transport?: string;
  readonly hostname?: string;
  readonly port?: number;
}

export interface DenoServeInfo {
  readonly remoteAddr?: DenoNetAddr;
  readonly completed?: Promise<void>;
}

export interface DenoHttpServer {
  readonly addr?: DenoNetAddr;
  readonly finished?: Promise<void>;
  shutdown(): Promise<void>;
  unref?(): void;
  ref?(): void;
}

export type DenoServeFn = (
  options: Record<string, unknown>,
  handler: (request: Request, info: DenoServeInfo) => MaybePromise<Response>
) => DenoHttpServer;

export interface DenoHandlerOptions<Env = Record<string, unknown>> {
  /** Extra environment bindings forwarded as properties on `ctx.env` */
  env?: Env;
  /** Trust incoming `x-forwarded-for` headers when resolving IP */
  trustProxy?: boolean;
}

export interface DenoServeOptions<Env = Record<string, unknown>>
  extends ListenOptions,
    DenoHandlerOptions<Env> {
  /** Optional custom `Deno.serve` implementation (useful for unit testing) */
  serveFn?: DenoServeFn;
  /** AbortSignal to shut down the Deno listener */
  signal?: AbortSignal;
  /** Callback invoked when Deno starts listening */
  onListen?: (localAddr: DenoNetAddr) => void;
}

async function resolveReadyApp<App extends ZeeAppLike>(
  appOrFactory: AppOrFactory<App>
): Promise<App> {
  const app =
    typeof appOrFactory === 'function'
      ? await (appOrFactory as () => MaybePromise<App>)()
      : appOrFactory;
  if ('ready' in app && typeof (app as { ready?: () => Promise<unknown> }).ready === 'function') {
    await (app as { ready: () => Promise<unknown> }).ready();
  }
  return app;
}

export interface DenoRequestEnv<Env = Record<string, unknown>> {
  readonly runtime: 'deno';
  readonly info?: DenoServeInfo;
  readonly remoteAddress: string | null;
  readonly bindings?: Env;
}

/**
 * Returns a Deno-native `(request, info) => Promise<Response>` handler suitable
 * for `Deno.serve(denoHandler(app))`.
 */
export function denoHandler<
  App extends ZeeAppLike = ZeeAppLike,
  Env = Record<string, unknown>,
>(
  appOrFactory: AppOrFactory<App>,
  options: DenoHandlerOptions<Env> = {}
) {
  let cachedReady: Promise<App> | null = null;
  const getReadyApp = (): Promise<App> => {
    if (!cachedReady) {
      cachedReady = resolveReadyApp(appOrFactory);
    }
    return cachedReady;
  };

  return async function handleDenoRequest(
    request: Request,
    info?: DenoServeInfo
  ): Promise<Response> {
    const app = await getReadyApp();
    let remoteAddress = info?.remoteAddr?.hostname ?? null;
    if (options.trustProxy) {
      const xff = request.headers.get('x-forwarded-for');
      if (xff) {
        remoteAddress = xff.split(',')[0]?.trim() || remoteAddress;
      }
    }
    const envObj: DenoRequestEnv<Env> = {
      runtime: 'deno',
      info,
      remoteAddress,
      bindings: options.env,
    };
    return app.fetch(request, envObj, info);
  };
}

/** Alias for `denoHandler` */
export const deno = denoHandler;

function decodeTlsText(input?: string | Uint8Array): string | undefined {
  if (input === undefined) return undefined;
  if (typeof input === 'string') return input;
  return new TextDecoder().decode(input);
}

/**
 * Starts `Deno.serve` wired to Zee's lifecycle (`ready`, `onStart`, `onStop`)
 * and returns a standard `ZeeServer` handle.
 */
export async function serveDeno<
  App extends ZeeAppLike = ZeeAppLike,
  Env = Record<string, unknown>,
>(
  appOrFactory: App,
  options: DenoServeOptions<Env> = {}
): Promise<ZeeServer> {
  const app = await resolveReadyApp(appOrFactory);
  app.compile();

  const denoGlobal = (globalThis as { Deno?: { serve?: DenoServeFn } }).Deno;
  const serveFn = options.serveFn ?? denoGlobal?.serve;
  if (typeof serveFn !== 'function') {
    throw new Error(
      'Deno.serve is unavailable in this runtime. Run under Deno or pass options.serveFn.'
    );
  }

  const reqInfoMap = new WeakMap<Request, DenoServeInfo>();
  const innerHandler = denoHandler(app, options);

  const port = options.port ?? 3000;
  const hostname = options.hostname ?? '0.0.0.0';
  let boundPort = port;
  let boundHost = hostname;

  const denoServeOpts: Record<string, unknown> = {
    port,
    hostname,
    onListen(addr: DenoNetAddr) {
      if (addr.port !== undefined) boundPort = addr.port;
      if (addr.hostname) boundHost = addr.hostname;
      options.onListen?.(addr);
    },
  };
  if (options.signal) denoServeOpts.signal = options.signal;
  if (options.tls?.cert && options.tls?.key) {
    denoServeOpts.cert = decodeTlsText(options.tls.cert);
    denoServeOpts.key = decodeTlsText(options.tls.key);
  }

  const rawServer = serveFn(denoServeOpts, (req, info) => {
    reqInfoMap.set(req, info);
    return innerHandler(req, info);
  });

  if (rawServer.addr?.port !== undefined) boundPort = rawServer.addr.port;
  if (rawServer.addr?.hostname) boundHost = rawServer.addr.hostname;

  const displayHost =
    boundHost === '0.0.0.0' || boundHost === '::' ? 'localhost' : boundHost;

  let stopped = false;
  const server: ZeeServer = {
    port: boundPort,
    hostname: boundHost,
    url: new URL(
      `${options.tls?.cert ? 'https' : 'http'}://${displayHost}:${boundPort}`
    ),
    development: options.development ?? !(app.config.production ?? false),
    raw: rawServer,
    requestIP(request: Request): string | null {
      if (options.trustProxy) {
        const fwd = request.headers.get('x-forwarded-for');
        if (fwd) {
          const first = fwd.split(',')[0]?.trim();
          if (first) return first;
        }
      }
      return reqInfoMap.get(request)?.remoteAddr?.hostname ?? null;
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await app.runStopHooks(server);
      await rawServer.shutdown();
    },
  };

  app.server = server;
  await app.runStartHooks(server);
  return server;
}
