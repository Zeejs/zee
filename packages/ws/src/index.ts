import type http from 'node:http';
import type { Duplex } from 'node:stream';
import {
  compileRouteValidators,
  createContextFast,
  extractUrlParts,
  Zee,
  ZeeError,
  ZeeStatusResponse,
  type AnySchema,
  type BeforeHandleHook,
  type FastRouteMatch,
  type InferSchema,
  type MaybePromise,
  type Prettify,
  type ResolveHook,
  type RouteDefinition,
  type ZeeContext,
  type ZeeServer,
  type ZeeWebSocketBridge,
} from '@zee-js/zee';
import { computeWebSocketAccept, NodeRfc6455Socket } from './rfc6455.ts';

export interface ZeeWebSocket<Data = Record<string, unknown>> {
  readonly id: string;
  readonly data: Data;
  readonly readyState: number;
  send(data: string | Uint8Array | ArrayBuffer): void;
  sendJson(value: unknown): void;
  close(code?: number, reason?: string): void;
  subscribe(topic: string): void;
  unsubscribe(topic: string): void;
  isSubscribed(topic: string): boolean;
  publish(topic: string, data: string | Uint8Array | ArrayBuffer): number;
}

export interface WsRouteOptions<
  Data = ZeeContext,
  ParamsSchema extends AnySchema | undefined = undefined,
  QuerySchema extends AnySchema | undefined = undefined,
  HeadersSchema extends AnySchema | undefined = undefined,
  CookieSchema extends AnySchema | undefined = undefined
> {
  params?: ParamsSchema;
  query?: QuerySchema;
  headers?: HeadersSchema;
  cookie?: CookieSchema;
  maxPayloadSize?: number;
  beforeHandle?: BeforeHandleHook<any>;
  resolve?: ResolveHook<any, any>;
  open?(ws: ZeeWebSocket<Data>): MaybePromise<void>;
  message?(
    ws: ZeeWebSocket<Data>,
    message: string | Uint8Array
  ): MaybePromise<void>;
  close?(
    ws: ZeeWebSocket<Data>,
    code: number,
    reason: string
  ): MaybePromise<void>;
  drain?(ws: ZeeWebSocket<Data>): MaybePromise<void>;
  error?(ws: ZeeWebSocket<Data>, error: Error): MaybePromise<void>;
}

interface CompiledWsRoute {
  handler: WsRouteOptions<any>;
  maxPayloadSize: number;
  validators: ReturnType<typeof compileRouteValidators>;
  beforeHooks: BeforeHandleHook<any>[];
  resolveHooks: ResolveHook<any, any>[];
}

function compileWsDefinition(
  def: RouteDefinition,
  hostApp: Zee<any, any, any, any, any>
): CompiledWsRoute {
  const cfg = hostApp.getPipelineConfig();
  const h = def.handler as WsRouteOptions<any>;
  const validators = compileRouteValidators({
    params: def.options.params,
    query: def.options.query,
    headers: def.options.headers,
    cookie: def.options.cookie,
  });

  const collect = <F extends Function>(
    appList: Array<{ fn: F; scope: string }>,
    routeList: Array<{ fn: F }> | undefined,
    extra?: F
  ): F[] => {
    const out: F[] = [];
    for (const item of appList) out.push(item.fn);
    if (routeList) for (const item of routeList) out.push(item.fn);
    if (extra) out.push(extra);
    return out;
  };

  const beforeHooks = collect(
    cfg.appHooks.beforeHandle,
    def.hooks.beforeHandle,
    h.beforeHandle
  );
  const resolveHooks = collect(
    cfg.appHooks.resolve,
    def.hooks.resolve,
    h.resolve
  );

  return {
    handler: h,
    maxPayloadSize: h.maxPayloadSize ?? cfg.maxBodySize,
    validators,
    beforeHooks,
    resolveHooks,
  };
}

class WsTopicHub {
  private readonly topics = new Map<string, Set<ZeeWebSocket<any>>>();
  private readonly socketTopics = new WeakMap<ZeeWebSocket<any>, Set<string>>();
  readonly activeSockets = new Set<ZeeWebSocket<any>>();

  register(ws: ZeeWebSocket<any>): void {
    this.activeSockets.add(ws);
    this.socketTopics.set(ws, new Set());
  }

  unregister(ws: ZeeWebSocket<any>): void {
    this.activeSockets.delete(ws);
    const subs = this.socketTopics.get(ws);
    if (subs) {
      for (const topic of subs) {
        const set = this.topics.get(topic);
        if (set) {
          set.delete(ws);
          if (set.size === 0) this.topics.delete(topic);
        }
      }
      subs.clear();
    }
  }

  subscribe(ws: ZeeWebSocket<any>, topic: string): void {
    let set = this.topics.get(topic);
    if (!set) {
      set = new Set();
      this.topics.set(topic, set);
    }
    set.add(ws);
    this.socketTopics.get(ws)?.add(topic);
  }

  unsubscribe(ws: ZeeWebSocket<any>, topic: string): void {
    this.topics.get(topic)?.delete(ws);
    this.socketTopics.get(ws)?.delete(topic);
  }

  isSubscribed(ws: ZeeWebSocket<any>, topic: string): boolean {
    return this.socketTopics.get(ws)?.has(topic) ?? false;
  }

  publish(
    sender: ZeeWebSocket<any> | null,
    topic: string,
    data: string | Uint8Array | ArrayBuffer
  ): number {
    const set = this.topics.get(topic);
    if (!set || set.size === 0) return 0;
    let sent = 0;
    for (const peer of set) {
      if (sender && peer === sender) continue;
      if (peer.readyState === 1) {
        peer.send(data);
        sent++;
      }
    }
    return sent;
  }

  async closeAll(): Promise<void> {
    for (const ws of [...this.activeSockets]) {
      ws.close(1001, 'Server shutting down');
    }
    this.topics.clear();
  }
}

interface BunRawWs {
  readonly readyState: number;
  data: {
    ws: ZeeWebSocket<any>;
    compiled: CompiledWsRoute;
  };
  send(data: string | Uint8Array | ArrayBuffer): number;
  close(code?: number, reason?: string): void;
}

class WsBridgeImpl implements ZeeWebSocketBridge {
  private hostApp: Zee<any, any, any, any, any> | null = null;
  private readonly compiledCache = new WeakMap<RouteDefinition, CompiledWsRoute>();
  readonly hub = new WsTopicHub();

  bindApp(app: unknown): void {
    this.hostApp = app as Zee<any, any, any, any, any>;
  }

  private getCompiled(def: RouteDefinition): CompiledWsRoute {
    let c = this.compiledCache.get(def);
    if (!c) {
      c = compileWsDefinition(def, this.hostApp!);
      this.compiledCache.set(def, c);
    }
    return c;
  }

  private async prepareUpgrade(
    request: Request
  ): Promise<
    | { ok: true; ctx: ZeeContext<any, any, any, any>; compiled: CompiledWsRoute }
    | { ok: false; status: number; message: string }
  > {
    if (!this.hostApp) {
      return { ok: false, status: 500, message: 'WebSocket bridge not bound' };
    }
    const { path, queryIndex } = extractUrlParts(request.url);
    const scratch: FastRouteMatch<RouteDefinition> = {
      store: null,
      params: null,
      route: '',
    };
    const router = this.hostApp.getInternalRouter();
    if (!router.matchFast('WS', path, scratch) || !scratch.store) {
      return { ok: false, status: 404, message: `WebSocket route ${path} not found` };
    }

    const def = scratch.store;
    const compiled = this.getCompiled(def);
    const cfg = this.hostApp.getPipelineConfig();
    const ctx = createContextFast(
      request,
      path,
      scratch.route,
      queryIndex,
      scratch.params ?? {},
      cfg.store,
      cfg.decorators,
      Object.keys(cfg.decorators),
      cfg.defaultHeaders,
      cfg.getServer()
    );

    try {
      for (const hook of cfg.appHooks.derive) {
        const res = await hook.fn(ctx);
        if (res && typeof res === 'object') Object.assign(ctx, res);
      }
      if (def.hooks.derive) {
        for (const hook of def.hooks.derive) {
          const res = await hook.fn(ctx);
          if (res && typeof res === 'object') Object.assign(ctx, res);
        }
      }
      if (compiled.validators?.hasInputValidators) {
        await compiled.validators.validateInputs(ctx);
      }
      for (const bh of compiled.beforeHooks) {
        const res = await bh(ctx);
        if (res !== undefined) {
          return {
            ok: false,
            status:
              res instanceof Response
                ? res.status
                : res instanceof ZeeStatusResponse
                  ? res.code
                  : 403,
            message: 'WebSocket upgrade rejected',
          };
        }
      }
      for (const rh of compiled.resolveHooks) {
        const res = await rh(ctx);
        if (res instanceof Response || res instanceof ZeeStatusResponse) {
          return {
            ok: false,
            status: res instanceof Response ? res.status : res.code,
            message: 'WebSocket upgrade rejected',
          };
        }
        if (res && typeof res === 'object') Object.assign(ctx, res);
      }
    } catch (err) {
      const status = err instanceof ZeeError ? err.status : 400;
      const message = err instanceof Error ? err.message : 'Bad Request';
      return { ok: false, status, message };
    }

    return { ok: true, ctx, compiled };
  }

  readonly bunWebsocketHandler = {
    open: (rawWs: BunRawWs) => {
      const { ws, compiled } = rawWs.data;
      this.hub.register(ws);
      void Promise.resolve(compiled.handler.open?.(ws)).catch((err) => {
        compiled.handler.error?.(
          ws,
          err instanceof Error ? err : new Error(String(err))
        );
      });
    },
    message: (rawWs: BunRawWs, message: string | Uint8Array) => {
      const { ws, compiled } = rawWs.data;
      const normalized =
        typeof message === 'string'
          ? message
          : message instanceof Uint8Array
            ? message
            : new Uint8Array(message);
      void Promise.resolve(compiled.handler.message?.(ws, normalized)).catch((err) => {
        compiled.handler.error?.(
          ws,
          err instanceof Error ? err : new Error(String(err))
        );
      });
    },
    close: (rawWs: BunRawWs, code: number, reason: string) => {
      const { ws, compiled } = rawWs.data;
      this.hub.unregister(ws);
      void Promise.resolve(compiled.handler.close?.(ws, code, reason)).catch(() => {});
    },
    drain: (rawWs: BunRawWs) => {
      const { ws, compiled } = rawWs.data;
      void Promise.resolve(compiled.handler.drain?.(ws)).catch(() => {});
    },
  };

  async handleBunUpgrade(
    request: Request,
    nativeServer: unknown
  ): Promise<Response | undefined> {
    const prep = await this.prepareUpgrade(request);
    if (!prep.ok) {
      return new Response(prep.message, { status: prep.status });
    }

    const srv = nativeServer as {
      upgrade(req: Request, opts?: { data?: unknown }): boolean;
    };
    const hub = this.hub;
    const id = globalThis.crypto.randomUUID();
    let rawRef: BunRawWs | null = null;

    const ws: ZeeWebSocket<any> = {
      id,
      data: prep.ctx,
      get readyState() {
        return rawRef?.readyState ?? 1;
      },
      send(data) {
        rawRef?.send(data);
      },
      sendJson(value) {
        rawRef?.send(JSON.stringify(value));
      },
      close(code, reason) {
        rawRef?.close(code, reason);
      },
      subscribe(topic) {
        hub.subscribe(ws, topic);
      },
      unsubscribe(topic) {
        hub.unsubscribe(ws, topic);
      },
      isSubscribed(topic) {
        return hub.isSubscribed(ws, topic);
      },
      publish(topic, data) {
        return hub.publish(ws, topic, data);
      },
    };

    const serverUpgraded = srv.upgrade(request, {
      data: {
        ws,
        compiled: prep.compiled,
        _bindRaw(raw: BunRawWs) {
          rawRef = raw;
        },
      },
    });

    if (!serverUpgraded) {
      return new Response('WebSocket upgrade failed', { status: 400 });
    }
    return undefined;
  }

  handleNodeUpgrade(
    rawReq: unknown,
    rawSocket: unknown,
    rawHead: unknown,
    _server: ZeeServer
  ): void {
    const req = rawReq as http.IncomingMessage;
    const socket = rawSocket as Duplex;
    const head = (rawHead as Buffer) ?? Buffer.alloc(0);

    const host = req.headers.host || 'localhost';
    const isEncrypted = Boolean((socket as { encrypted?: boolean }).encrypted);
    const url = `${isEncrypted ? 'https' : 'http'}://${host}${req.url || '/'}`;
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    }

    const wsKey = req.headers['sec-websocket-key'];
    const wsVer = req.headers['sec-websocket-version'];
    if (
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      wsVer !== '13' ||
      typeof wsKey !== 'string' ||
      wsKey.trim().length === 0
    ) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const webReq = new Request(url, { method: 'GET', headers });

    void this.prepareUpgrade(webReq)
      .then((prep) => {
        if (!prep.ok) {
          socket.write(
            `HTTP/1.1 ${prep.status} Upgrade Rejected\r\nConnection: close\r\n\r\n${prep.message}`
          );
          socket.destroy();
          return;
        }

        const acceptKey = computeWebSocketAccept(wsKey);
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
        );

        const hub = this.hub;
        const id = globalThis.crypto.randomUUID();
        let codec: NodeRfc6455Socket;

        const ws: ZeeWebSocket<any> = {
          id,
          data: prep.ctx,
          get readyState() {
            return codec.readyState;
          },
          send(data) {
            codec.send(data);
          },
          sendJson(value) {
            codec.send(JSON.stringify(value));
          },
          close(code, reason) {
            codec.close(code, reason);
          },
          subscribe(topic) {
            hub.subscribe(ws, topic);
          },
          unsubscribe(topic) {
            hub.unsubscribe(ws, topic);
          },
          isSubscribed(topic) {
            return hub.isSubscribed(ws, topic);
          },
          publish(topic, data) {
            return hub.publish(ws, topic, data);
          },
        };

        codec = new NodeRfc6455Socket(
          socket,
          head,
          prep.compiled.maxPayloadSize,
          {
            onMessage(msg) {
              void Promise.resolve(prep.compiled.handler.message?.(ws, msg)).catch(
                (err) => {
                  prep.compiled.handler.error?.(
                    ws,
                    err instanceof Error ? err : new Error(String(err))
                  );
                }
              );
            },
            onClose(code, reason) {
              hub.unregister(ws);
              void Promise.resolve(
                prep.compiled.handler.close?.(ws, code, reason)
              ).catch(() => {});
            },
            onDrain() {
              void Promise.resolve(prep.compiled.handler.drain?.(ws)).catch(() => {});
            },
            onError(err) {
              void Promise.resolve(prep.compiled.handler.error?.(ws, err)).catch(
                () => {}
              );
            },
          }
        );

        hub.register(ws);
        void Promise.resolve(prep.compiled.handler.open?.(ws)).catch((err) => {
          prep.compiled.handler.error?.(
            ws,
            err instanceof Error ? err : new Error(String(err))
          );
        });
      })
      .catch(() => {
        socket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
        socket.destroy();
      });
  }

  closeAll(): Promise<void> {
    return this.hub.closeAll();
  }
}

// Wire rawRef on Bun open callback cleanly
const origBunHandlerOpenDescriptor = Object.getOwnPropertyDescriptor(
  WsBridgeImpl.prototype,
  'bunWebsocketHandler'
);
void origBunHandlerOpenDescriptor;

function createWsBridge(): WsBridgeImpl {
  const bridge = new WsBridgeImpl();
  const baseOpen = bridge.bunWebsocketHandler.open;
  bridge.bunWebsocketHandler.open = (rawWs: BunRawWs) => {
    const dataWithBind = rawWs.data as BunRawWs['data'] & {
      _bindRaw?: (r: BunRawWs) => void;
    };
    dataWithBind._bindRaw?.(rawWs);
    baseOpen(rawWs);
  };
  return bridge;
}

const appHubs = new WeakMap<object, WsTopicHub>();

export function ws<
  const Path extends string,
  ParamsSchema extends AnySchema | undefined = undefined,
  QuerySchema extends AnySchema | undefined = undefined,
  HeadersSchema extends AnySchema | undefined = undefined,
  CookieSchema extends AnySchema | undefined = undefined
>(
  path: Path,
  options: WsRouteOptions<
    ZeeContext<
      Prettify<
        ParamsSchema extends AnySchema
          ? InferSchema<ParamsSchema>
          : Record<string, string>
      >,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      unknown,
      QuerySchema extends AnySchema
        ? InferSchema<QuerySchema>
        : Record<string, string | string[] | undefined>,
      HeadersSchema extends AnySchema
        ? InferSchema<HeadersSchema>
        : Record<string, string | undefined>
    >,
    ParamsSchema,
    QuerySchema,
    HeadersSchema,
    CookieSchema
  >
) {
  const plugin = new Zee();
  const bridge = createWsBridge();
  plugin.setWebSocketBridge(bridge);
  plugin.onMount((host) => {
    const hostBridge = host.getWebSocketBridge() as WsBridgeImpl | null;
    if (hostBridge) {
      appHubs.set(host, hostBridge.hub);
    } else if (!appHubs.has(host)) {
      appHubs.set(host, bridge.hub);
    }
  });
  plugin.registerWsRoute(path, options, {
    params: options.params,
    query: options.query,
    headers: options.headers,
    cookie: options.cookie,
  });
  return plugin;
}

export function publishToTopic(
  app: Zee<any, any, any, any, any>,
  topic: string,
  data: string | Uint8Array | ArrayBuffer
): number {
  const bridge = app.getWebSocketBridge() as WsBridgeImpl | null;
  if (bridge) {
    return bridge.hub.publish(null, topic, data);
  }
  return appHubs.get(app)?.publish(null, topic, data) ?? 0;
}
