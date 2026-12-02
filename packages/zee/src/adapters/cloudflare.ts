import { extractUrlParts } from '../core/context.ts';
import { HybridRouter, normalizeRoutePath } from '../core/router.ts';
import type { MaybePromise } from '../core/types.ts';
import type { ZeeAppLike } from './types.ts';

export interface CfExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface CfScheduledController {
  readonly cron?: string;
  readonly scheduledTime?: number;
  noRetry?(): void;
}

export interface CfWebSocketLike {
  readonly readyState?: number;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  serializeAttachment?(value: unknown): void;
  deserializeAttachment?(): unknown;
}

export interface CfDurableObjectStateLike {
  readonly id?: { toString(): string };
  acceptWebSocket?(ws: CfWebSocketLike, tags?: string[]): void;
  getWebSockets?(tag?: string): CfWebSocketLike[];
  getTags?(ws: CfWebSocketLike): string[];
  waitUntil?(promise: Promise<unknown>): void;
  storage?: unknown;
}

export type AppOrFactory<App extends ZeeAppLike = ZeeAppLike> =
  | App
  | (() => MaybePromise<App>);

async function resolveApp<App extends ZeeAppLike>(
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

export interface CloudflareWorkersOptions<
  Env = Record<string, unknown>,
> {
  /** Optional Cloudflare Cron Trigger handler (`export default cloudflareWorkers(app, { scheduled })`) */
  scheduled?: (
    controller: CfScheduledController,
    env: Env,
    ctx: CfExecutionContext
  ) => MaybePromise<void>;
  /** Optional catch-all error handler returning a custom Response */
  onError?: (
    error: unknown,
    request: Request,
    env: Env,
    ctx: CfExecutionContext
  ) => MaybePromise<Response>;
}

export interface CloudflareWorkerHandler<Env = Record<string, unknown>> {
  fetch(
    request: Request,
    env?: Env,
    ctx?: CfExecutionContext
  ): Promise<Response>;
  scheduled?(
    controller: CfScheduledController,
    env: Env,
    ctx: CfExecutionContext
  ): Promise<void>;
}

/**
 * Cloudflare Workers fetch/scheduled preset for Zee.
 *
 * Lazily runs `await app.ready()` once per isolate and forwards `(request, env, ctx)`
 * into `app.fetch(request, env, ctx)` so handlers access `ctx.env` and `ctx.executionCtx`.
 */
export function cloudflareWorkers<
  App extends ZeeAppLike = ZeeAppLike,
  Env = Record<string, unknown>,
>(
  appOrFactory: AppOrFactory<App>,
  options: CloudflareWorkersOptions<Env> = {}
): CloudflareWorkerHandler<Env> {
  let cachedReady: Promise<App> | null = null;
  const getReadyApp = (): Promise<App> => {
    if (!cachedReady) {
      cachedReady = resolveApp(appOrFactory);
    }
    return cachedReady;
  };

  const worker: CloudflareWorkerHandler<Env> = {
    async fetch(
      request: Request,
      env = {} as Env,
      ctx = { waitUntil() {} } as CfExecutionContext
    ): Promise<Response> {
      try {
        const app = await getReadyApp();
        return await app.fetch(request, env, ctx);
      } catch (err) {
        if (options.onError) {
          return await options.onError(err, request, env, ctx);
        }
        throw err;
      }
    },
  };

  if (options.scheduled) {
    const onScheduled = options.scheduled;
    worker.scheduled = async (controller, env, ctx) => {
      await getReadyApp();
      await onScheduled(controller, env, ctx);
    };
  }

  return worker;
}

/** Alias for `cloudflareWorkers` */
export const cloudflare = cloudflareWorkers;

export interface CloudflarePagesContext<
  Env = Record<string, unknown>,
  Params = Record<string, string>,
> {
  readonly request: Request;
  readonly env: Env;
  readonly params?: Params;
  waitUntil(promise: Promise<unknown>): void;
  next?(): Promise<Response>;
}

/**
 * Cloudflare Pages Functions (`onRequest`) preset.
 */
export function cloudflarePages<
  App extends ZeeAppLike = ZeeAppLike,
  Env = Record<string, unknown>,
>(appOrFactory: AppOrFactory<App>) {
  let cachedReady: Promise<App> | null = null;
  const getReadyApp = (): Promise<App> => {
    if (!cachedReady) {
      cachedReady = resolveApp(appOrFactory);
    }
    return cachedReady;
  };

  return async function onRequest(
    context: CloudflarePagesContext<Env>
  ): Promise<Response> {
    const app = await getReadyApp();
    return app.fetch(context.request, context.env, context);
  };
}

/* -------------------------------------------------------------------------- */
/* Cloudflare Durable Objects WebSocket Hibernation API Preset                */
/* -------------------------------------------------------------------------- */

export interface CfWebSocketAttachment {
  readonly path: string;
  readonly url: string;
  readonly params: Record<string, string>;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
  readonly tags: string[];
  readonly connectedAt: number;
  readonly meta?: Record<string, unknown>;
}

export interface CfHibernationSocketContext<
  Env = Record<string, unknown>,
  Meta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly ws: CfWebSocketLike;
  readonly state: CfDurableObjectStateLike;
  readonly env: Env;
  readonly path: string;
  readonly url: string;
  readonly params: Record<string, string>;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
  readonly tags: string[];
  getAttachment(): CfWebSocketAttachment & { meta?: Meta };
  setAttachment(meta: Meta): void;
  send(data: string | ArrayBuffer | Uint8Array): void;
  sendJson(value: unknown): void;
  close(code?: number, reason?: string): void;
  broadcast(
    data: string | ArrayBuffer | Uint8Array | unknown,
    options?: { tag?: string; excludeSelf?: boolean }
  ): number;
}

export interface CfHibernationUpgradeContext<Env = Record<string, unknown>> {
  readonly request: Request;
  readonly state: CfDurableObjectStateLike;
  readonly env: Env;
  readonly path: string;
  readonly params: Record<string, string>;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
}

export interface CfHibernationRouteHandler<
  Env = Record<string, unknown>,
  Meta extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Optional auth/validation hook before accepting the WebSocket upgrade */
  beforeUpgrade?: (
    ctx: CfHibernationUpgradeContext<Env>
  ) => MaybePromise<Response | void>;
  /** Compute Durable Object hibernation tags (up to 10 tags, <=256 chars each) */
  tags?: (ctx: CfHibernationUpgradeContext<Env>) => MaybePromise<string[]>;
  /** Initial metadata stored in `ws.serializeAttachment` */
  attachment?: (
    ctx: CfHibernationUpgradeContext<Env>
  ) => MaybePromise<Meta>;
  open?: (ctx: CfHibernationSocketContext<Env, Meta>) => MaybePromise<void>;
  message?: (
    ctx: CfHibernationSocketContext<Env, Meta>,
    message: string | ArrayBuffer | Uint8Array
  ) => MaybePromise<void>;
  close?: (
    ctx: CfHibernationSocketContext<Env, Meta>,
    code: number,
    reason: string,
    wasClean: boolean
  ) => MaybePromise<void>;
  error?: (
    ctx: CfHibernationSocketContext<Env, Meta>,
    error: unknown
  ) => MaybePromise<void>;
}

export interface CloudflareHibernationOptions<Env = Record<string, unknown>> {
  /** Route map keyed by path pattern (e.g. `'/ws/rooms/:room'`), matched on WebSocket upgrades */
  routes?: Record<string, CfHibernationRouteHandler<Env, any>>;
  /** Fallback wildcard handler used when `routes` has no match or only one WebSocket handler is needed */
  defaultWebSocket?: CfHibernationRouteHandler<Env, any>;
  /** Durable Object `alarm()` handler */
  alarm?: (
    state: CfDurableObjectStateLike,
    env: Env
  ) => MaybePromise<void>;
  /** Custom WebSocketPair factory (defaults to `globalThis.WebSocketPair`) */
  createWebSocketPair?: () =>
    | [CfWebSocketLike, CfWebSocketLike]
    | { 0: CfWebSocketLike; 1: CfWebSocketLike };
  /** Custom 101 Switching Protocols Response builder (used for non-Cloudflare test environments) */
  createUpgradeResponse?: (clientSocket: CfWebSocketLike) => Response;
}

function parseQueryRecord(rawQuery: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!rawQuery) return out;
  const sp = new URLSearchParams(rawQuery);
  sp.forEach((v, k) => {
    if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
      out[k] = v;
    }
  });
  return out;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function emitSwitchingProtocolsResponse(
  clientSocket: CfWebSocketLike,
  customBuilder?: (client: CfWebSocketLike) => Response
): Response {
  if (customBuilder) {
    return customBuilder(clientSocket);
  }
  try {
    return new Response(null, {
      status: 101,
      webSocket: clientSocket,
    } as unknown as ResponseInit);
  } catch {
    // Node/WinterCG test shims reject status 101 in standard Response(); return a Response-like carrier
    return {
      status: 101,
      ok: false,
      webSocket: clientSocket,
      headers: new Headers(),
    } as unknown as Response;
  }
}

export interface CloudflareHibernationHandler<Env = Record<string, unknown>> {
  fetch(
    request: Request,
    state: CfDurableObjectStateLike,
    env: Env
  ): Promise<Response>;
  webSocketMessage(
    ws: CfWebSocketLike,
    message: string | ArrayBuffer | Uint8Array,
    state: CfDurableObjectStateLike,
    env: Env
  ): Promise<void>;
  webSocketClose(
    ws: CfWebSocketLike,
    code: number,
    reason: string,
    wasClean: boolean,
    state: CfDurableObjectStateLike,
    env: Env
  ): Promise<void>;
  webSocketError(
    ws: CfWebSocketLike,
    error: unknown,
    state: CfDurableObjectStateLike,
    env: Env
  ): Promise<void>;
  alarm?(state: CfDurableObjectStateLike, env: Env): Promise<void>;
}

/**
 * Builds a Cloudflare Durable Objects WebSocket Hibernation handler combining
 * Zee HTTP routing (`app.fetch`) with zero-memory-sleep hibernating WebSockets.
 */
export function createCloudflareHibernationHandler<
  App extends ZeeAppLike = ZeeAppLike,
  Env = Record<string, unknown>,
>(
  appOrFactory: AppOrFactory<App>,
  options: CloudflareHibernationOptions<Env> = {}
): CloudflareHibernationHandler<Env> {
  let cachedReady: Promise<App> | null = null;
  const getReadyApp = (): Promise<App> => {
    if (!cachedReady) {
      cachedReady = resolveApp(appOrFactory);
    }
    return cachedReady;
  };

  const wsRouter = new HybridRouter<CfHibernationRouteHandler<Env, any>>();
  if (options.routes) {
    for (const [pattern, handler] of Object.entries(options.routes)) {
      wsRouter.add('WS', normalizeRoutePath(pattern), handler);
    }
  }

  const resolveWsHandler = (
    path: string
  ): {
    handler: CfHibernationRouteHandler<Env, any>;
    params: Record<string, string>;
  } | null => {
    const matched = wsRouter.find('WS', normalizeRoutePath(path));
    if (matched) {
      return { handler: matched.store, params: matched.params };
    }
    if (options.defaultWebSocket) {
      return { handler: options.defaultWebSocket, params: {} };
    }
    return null;
  };

  const buildSocketContext = (
    ws: CfWebSocketLike,
    state: CfDurableObjectStateLike,
    env: Env
  ): {
    ctx: CfHibernationSocketContext<Env>;
    attachment: CfWebSocketAttachment;
  } => {
    const rawAttachment = ws.deserializeAttachment?.() as
      | CfWebSocketAttachment
      | undefined;
    const attachment: CfWebSocketAttachment = rawAttachment ?? {
      path: '/',
      url: 'http://localhost/',
      params: {},
      query: {},
      headers: {},
      tags: state.getTags?.(ws) ?? [],
      connectedAt: Date.now(),
    };

    const ctx: CfHibernationSocketContext<Env> = {
      ws,
      state,
      env,
      path: attachment.path,
      url: attachment.url,
      params: attachment.params,
      query: attachment.query,
      headers: attachment.headers,
      tags: attachment.tags,
      getAttachment: () =>
        (ws.deserializeAttachment?.() as CfWebSocketAttachment | undefined) ??
        attachment,
      setAttachment(meta: Record<string, unknown>) {
        const current = ctx.getAttachment();
        const next: CfWebSocketAttachment = {
          ...current,
          meta,
        };
        ws.serializeAttachment?.(next);
      },
      send(data) {
        ws.send(data);
      },
      sendJson(value) {
        ws.send(JSON.stringify(value));
      },
      close(code, reason) {
        ws.close(code, reason);
      },
      broadcast(data, broadcastOpts) {
        const sockets = state.getWebSockets?.(broadcastOpts?.tag) ?? [];
        const payload =
          typeof data === 'string' ||
          data instanceof Uint8Array ||
          data instanceof ArrayBuffer
            ? data
            : JSON.stringify(data);
        let sent = 0;
        for (let i = 0; i < sockets.length; i++) {
          const target = sockets[i]!;
          if (broadcastOpts?.excludeSelf && target === ws) continue;
          try {
            target.send(payload);
            sent++;
          } catch {
            // Skip broken sockets during fan-out
          }
        }
        return sent;
      },
    };

    return { ctx, attachment };
  };

  const createPair = (): [CfWebSocketLike, CfWebSocketLike] => {
    if (options.createWebSocketPair) {
      const pair = options.createWebSocketPair();
      return [pair[0], pair[1]];
    }
    const PairCtor = (
      globalThis as {
        WebSocketPair?: new () => { 0: CfWebSocketLike; 1: CfWebSocketLike };
      }
    ).WebSocketPair;
    if (!PairCtor) {
      throw new Error(
        'Cloudflare WebSocketPair is unavailable in this runtime. Pass options.createWebSocketPair in tests.'
      );
    }
    const pair = new PairCtor();
    return [pair[0], pair[1]];
  };

  return {
    async fetch(
      request: Request,
      state: CfDurableObjectStateLike,
      env: Env
    ): Promise<Response> {
      const upgradeHeader = request.headers.get('upgrade');
      if (upgradeHeader && upgradeHeader.toLowerCase() === 'websocket') {
        const parts = extractUrlParts(request.url);
        const resolved = resolveWsHandler(parts.path);
        if (resolved) {
          const rawQuery =
            parts.queryIndex === -1
              ? ''
              : request.url.slice(parts.queryIndex + 1).split('#', 1)[0] ?? '';
          const upgradeCtx: CfHibernationUpgradeContext<Env> = {
            request,
            state,
            env,
            path: parts.path,
            params: resolved.params,
            query: parseQueryRecord(rawQuery),
            headers: headersToRecord(request.headers),
          };
          if (resolved.handler.beforeUpgrade) {
            const early = await resolved.handler.beforeUpgrade(upgradeCtx);
            if (early instanceof Response) {
              return early;
            }
          }

          const tags = resolved.handler.tags
            ? await resolved.handler.tags(upgradeCtx)
            : [];
          const meta = resolved.handler.attachment
            ? await resolved.handler.attachment(upgradeCtx)
            : undefined;

          const [clientSocket, serverSocket] = createPair();
          if (typeof state.acceptWebSocket === 'function') {
            state.acceptWebSocket(serverSocket, tags);
          } else {
            throw new Error(
              'DurableObjectState.acceptWebSocket is required for Cloudflare Hibernation API'
            );
          }

          const initialAttachment: CfWebSocketAttachment = {
            path: parts.path,
            url: request.url,
            params: resolved.params,
            query: upgradeCtx.query,
            headers: upgradeCtx.headers,
            tags,
            connectedAt: Date.now(),
            meta,
          };
          serverSocket.serializeAttachment?.(initialAttachment);

          if (resolved.handler.open) {
            const { ctx } = buildSocketContext(serverSocket, state, env);
            await resolved.handler.open(ctx);
          }

          return emitSwitchingProtocolsResponse(
            clientSocket,
            options.createUpgradeResponse
          );
        }
      }

      const app = await getReadyApp();
      return app.fetch(request, env, state);
    },

    async webSocketMessage(ws, message, state, env) {
      const { ctx, attachment } = buildSocketContext(ws, state, env);
      const resolved = resolveWsHandler(attachment.path);
      if (resolved?.handler.message) {
        await resolved.handler.message(ctx, message);
      }
    },

    async webSocketClose(ws, code, reason, wasClean, state, env) {
      const { ctx, attachment } = buildSocketContext(ws, state, env);
      const resolved = resolveWsHandler(attachment.path);
      if (resolved?.handler.close) {
        await resolved.handler.close(ctx, code, reason, wasClean);
      }
    },

    async webSocketError(ws, error, state, env) {
      const { ctx, attachment } = buildSocketContext(ws, state, env);
      const resolved = resolveWsHandler(attachment.path);
      if (resolved?.handler.error) {
        await resolved.handler.error(ctx, error);
      }
    },

    async alarm(state, env) {
      if (options.alarm) {
        await options.alarm(state, env);
      }
    },
  };
}

/**
 * Returns a Cloudflare Durable Object class with built-in Zee HTTP routing
 * and Cloudflare WebSocket Hibernation API lifecycle methods.
 */
export function createCloudflareDurableObject<
  App extends ZeeAppLike = ZeeAppLike,
  Env = Record<string, unknown>,
>(
  appOrFactory: AppOrFactory<App>,
  options: CloudflareHibernationOptions<Env> = {}
) {
  const handler = createCloudflareHibernationHandler(appOrFactory, options);

  return class ZeeCloudflareDurableObject {
    readonly state: CfDurableObjectStateLike;
    readonly env: Env;

    constructor(state: CfDurableObjectStateLike, env: Env) {
      this.state = state;
      this.env = env;
    }

    fetch(request: Request): Promise<Response> {
      return handler.fetch(request, this.state, this.env);
    }

    webSocketMessage(
      ws: CfWebSocketLike,
      message: string | ArrayBuffer | Uint8Array
    ): Promise<void> {
      return handler.webSocketMessage(ws, message, this.state, this.env);
    }

    webSocketClose(
      ws: CfWebSocketLike,
      code: number,
      reason: string,
      wasClean: boolean
    ): Promise<void> {
      return handler.webSocketClose(
        ws,
        code,
        reason,
        wasClean,
        this.state,
        this.env
      );
    }

    webSocketError(ws: CfWebSocketLike, error: unknown): Promise<void> {
      return handler.webSocketError(ws, error, this.state, this.env);
    }

    alarm(): Promise<void> {
      return handler.alarm
        ? handler.alarm(this.state, this.env)
        : Promise.resolve();
    }
  };
}
