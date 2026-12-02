import type { ZeeServer } from '../adapters/types.ts';
import {
  compileRouteValidators,
  type CompiledRouteValidators,
} from '../validation/validator.ts';
import {
  BunZeeContextBase,
  createBunContextFast,
  createBunRouteContextCtor,
  createContextFast,
  createNodeContextFast,
  NodeZeeContext,
  ZeeRequestContext,
  type NodeDirectRequestOptions,
} from './context.ts';
import {
  formatDefaultErrorResponse,
  getErrorCode,
  NotFoundError,
  ParseError,
  ZeeStatusResponse,
} from './error.ts';
import { parseNodeIncomingBody, parseRequestBody, type NodeIncomingMessageLike } from './parse.ts';
import {
  CLEAN_SET,
  makeJsonResponse,
  makeStaticJsonResponse,
  mapBunCleanResponse,
  mapResponseValue,
  sendNodeInternalError,
  writeNodeDirectResponse,
  writeNodePreSerializedJson,
  writeWebResponseDirectToNode,
  type NodeServerResponseLike,
} from './response.ts';
import type { FastRouteMatch, HybridRouter } from './router.ts';
import { expandOptionalParams } from './router.ts';
import type {
  AfterResponseHook,
  BodyParseMode,
  ConflictStrategy,
  CookieOptions,
  ErrorContext,
  ErrorHook,
  HookContainer,
  InternalRouteOptions,
  LifeCycleStore,
  MapResponseHook,
  MaybePromise,
  SetContext,
  TraceEventName,
  TraceHook,
  ZeeContext,
} from './types.ts';

export interface NodeDirectPayload {
  status: number;
  body: Uint8Array | null;
  contentType?: string;
  headers?: Array<[string, string]>;
  hasContentLengthHeader?: boolean;
  prebuiltHeaders?: string[];
}

export type NodeCompiledPipeline = (
  ctx: NodeZeeContext,
  res: NodeServerResponseLike,
  method: string
) => MaybePromise<void>;

export type NodeDispatcher = (
  rawReq: NodeIncomingMessageLike,
  rawRes: NodeServerResponseLike,
  options?: NodeDirectRequestOptions
) => boolean;

export type BunStaticRoutesMap = Record<
  string,
  Response | Record<string, Response>
>;

export type BunRouteHandler = (
  request: Request,
  nativeServer?: unknown
) => MaybePromise<Response>;

export type BunServeRoutesMap = Record<
  string,
  Response | BunRouteHandler | Record<string, Response | BunRouteHandler>
>;

export interface RouteDefinition {
  method: string;
  path: string;
  handler: unknown;
  hooks: Partial<LifeCycleStore>;
  options: InternalRouteOptions;
  pluginKey?: string;
  compiled?: (ctx: ZeeContext<any, any, any, any>) => MaybePromise<Response>;
  compiledNode?: NodeCompiledPipeline;
  directFetch?: () => Response;
  bunDirectRouteHandler?: BunRouteHandler;
  directNoCtx?: (
    request: Request,
    path: string,
    route: string,
    queryIndex: number,
    extraArgs: readonly unknown[] | undefined,
    isHead: boolean
  ) => MaybePromise<Response>;
  directNodeNoCtx?: (
    rawReq: NodeIncomingMessageLike,
    rawRes: NodeServerResponseLike,
    rawUrl: string,
    path: string,
    route: string,
    queryIndex: number,
    method: string,
    isTLS: boolean,
    trustProxy: boolean,
    requestMsgMap: WeakMap<Request, unknown> | undefined
  ) => MaybePromise<void>;
  nodeDirect?: NodeDirectPayload;
}

export interface PipelineCompileConfig {
  store: Record<string, unknown>;
  decorators: Record<string, unknown>;
  defaultHeaders?: Record<string, string>;
  cookieDefaults?: CookieOptions;
  maxBodySize: number;
  isProduction: boolean;
  strictPath?: boolean;
  onConflict?: ConflictStrategy;
  customErrors: Map<Function, string>;
  appHooks: LifeCycleStore;
  getServer: () => ZeeServer | null;
}

const EMPTY_PARAMS: Record<string, string | undefined> = {};

const ZERO_ARG_FN_RE =
  /^\s*(?:async\s+)?(?:function(?:\s+[\w$]+)?\s*|[\w$]+\s*)?\(\s*\)/;

function readCtxSet(
  ctx: ZeeContext<any, any, any, any> | NodeZeeContext | BunZeeContextBase
): SetContext {
  if (
    ctx instanceof ZeeRequestContext ||
    ctx instanceof NodeZeeContext ||
    ctx instanceof BunZeeContextBase
  ) {
    return ctx._set ?? CLEAN_SET;
  }
  return (ctx as ZeeContext<any, any, any, any>).set;
}

function finishBunContextResponse(
  ctx: BunZeeContextBase,
  val: unknown,
  cookieDefaults?: CookieOptions
): Response {
  const s = ctx._set;
  return s === undefined
    ? mapBunCleanResponse(val, cookieDefaults)
    : mapResponseValue(val, s, cookieDefaults);
}

function toArray<T>(val: T | T[] | undefined): T[] {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

function sortByScope<F extends Function>(
  appList: HookContainer<F>[]
): F[] {
  if (appList.length === 0) return [];
  const globals: F[] = [];
  const scoped: F[] = [];
  const locals: F[] = [];
  for (let i = 0; i < appList.length; i++) {
    const h = appList[i]!;
    if (h.scope === 'global') globals.push(h.fn);
    else if (h.scope === 'scoped') scoped.push(h.fn);
    else locals.push(h.fn);
  }
  return [...globals, ...scoped, ...locals];
}

function collectStageHooks<F extends Function>(
  appList: HookContainer<F>[],
  routeList: HookContainer<F>[] | undefined,
  optList?: F | F[]
): F[] {
  return [
    ...sortByScope(appList),
    ...(routeList?.map((h) => h.fn) ?? []),
    ...toArray(optList),
  ];
}

function scheduleAfterResponse(
  hooks: AfterResponseHook<any>[],
  ctx: ZeeContext<any, any, any, any>,
  response: Response,
  responseValue: unknown,
  traces: TraceHook[],
  routePath: string
): void {
  const run = async () => {
    const start = traces.length > 0 ? performance.now() : 0;
    const afterCtx = Object.create(ctx, {
      response: { value: response, enumerable: true },
      responseValue: { value: responseValue, enumerable: true },
    });
    for (let i = 0; i < hooks.length; i++) {
      try {
        await hooks[i]!(afterCtx);
      } catch {
        // After-response cleanup errors must not crash the process
      }
    }
    if (traces.length > 0) {
      emitTrace(traces, 'afterResponse', routePath, performance.now() - start);
    }
  };
  queueMicrotask(() => {
    void run();
  });
}

function emitTrace(
  traces: TraceHook[],
  event: TraceEventName,
  route: string,
  durationMs: number
): void {
  const record = { event, route, durationMs };
  for (let i = 0; i < traces.length; i++) {
    traces[i]!(record);
  }
}

function applyLateSetHeaders(
  res: Response,
  set: SetContext
): Response {
  if (set === CLEAN_SET) return res;
  let headers: Headers | undefined;
  for (const key in set.headers) {
    const val = set.headers[key];
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === 'vary' && res.headers.has('vary')) {
      const existing = res.headers.get('vary')!;
      const existingLower = existing
        .split(',')
        .map((t) => t.trim().toLowerCase());
      const toAdd = val
        .split(',')
        .map((t) => t.trim())
        .filter(
          (t) =>
            t.length > 0 &&
            !existingLower.includes(t.toLowerCase()) &&
            !existingLower.includes('*')
        );
      if (toAdd.length > 0) {
        if (headers === undefined) headers = new Headers(res.headers);
        headers.set('vary', `${existing}, ${toAdd.join(', ')}`);
      }
      continue;
    }
    if (!res.headers.has(key)) {
      if (headers === undefined) {
        headers = new Headers(res.headers);
      }
      headers.set(key, val);
    }
  }
  if (headers === undefined) return res;
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function finalizeResponse(
  rawValue: unknown,
  ctx: ZeeContext<any, any, any, any>,
  mapResponseHooks: MapResponseHook<any>[],
  cookieDefaults: CookieOptions | undefined,
  traces: TraceHook[],
  routePath: string
): MaybePromise<Response> {
  const start = traces.length > 0 ? performance.now() : 0;

  if (mapResponseHooks.length === 0) {
    const res = mapResponseValue(rawValue, readCtxSet(ctx), cookieDefaults);
    if (traces.length > 0) {
      emitTrace(traces, 'mapResponse', routePath, performance.now() - start);
    }
    return res;
  }

  const mapCtx = ctx as unknown as ZeeContext<any, any, any, any> & {
    responseValue: unknown;
  };
  mapCtx.responseValue = rawValue;

  let mappedRes: Response | undefined;
  let i = 0;
  const step = (): MaybePromise<Response> => {
    while (i < mapResponseHooks.length) {
      const res = mapResponseHooks[i++]!(mapCtx);
      if (res instanceof Promise) {
        return res.then((resolved) => {
          if (resolved instanceof Response) {
            mappedRes = resolved;
            mapCtx.responseValue = resolved;
          }
          return step();
        });
      }
      if (res instanceof Response) {
        mappedRes = res;
        mapCtx.responseValue = res;
      }
    }
    const finalRes =
      mappedRes !== undefined
        ? applyLateSetHeaders(mappedRes, readCtxSet(ctx))
        : mapResponseValue(rawValue, readCtxSet(ctx), cookieDefaults);
    if (traces.length > 0) {
      emitTrace(traces, 'mapResponse', routePath, performance.now() - start);
    }
    return finalRes;
  };

  return step();
}

function safeErrorResponse(
  error: unknown,
  ctx: ZeeContext<any, any, any, any>,
  config: PipelineCompileConfig
): Response {
  const formatted = formatDefaultErrorResponse(error, config.isProduction);
  ctx.set.status = formatted.status;
  try {
    return mapResponseValue(formatted.body, ctx.set, config.cookieDefaults);
  } catch {
    return new Response(
      JSON.stringify({
        error: 'Internal Server Error',
        code: 'INTERNAL_SERVER_ERROR',
      }),
      {
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }
    );
  }
}

function finalizeDefaultError(
  error: unknown,
  ctx: ZeeContext<any, any, any, any>,
  mapResponseHooks: MapResponseHook<any>[],
  config: PipelineCompileConfig,
  traces: TraceHook[],
  routePath: string
): MaybePromise<Response> {
  if (mapResponseHooks.length === 0) {
    return safeErrorResponse(error, ctx, config);
  }
  const formatted = formatDefaultErrorResponse(error, config.isProduction);
  ctx.set.status = formatted.status;
  try {
    const fin = finalizeResponse(
      formatted.body,
      ctx,
      mapResponseHooks,
      config.cookieDefaults,
      traces,
      routePath
    );
    if (fin instanceof Promise) {
      return fin.catch(() => safeErrorResponse(error, ctx, config));
    }
    return fin;
  } catch {
    return safeErrorResponse(error, ctx, config);
  }
}

function runErrorPipeline(
  error: unknown,
  ctx: ZeeContext<any, any, any, any>,
  errorHooks: ErrorHook<any>[],
  mapResponseHooks: MapResponseHook<any>[],
  config: PipelineCompileConfig,
  traces: TraceHook[],
  routePath: string
): MaybePromise<Response> {
  const start = traces.length > 0 ? performance.now() : 0;
  const code = getErrorCode(error, config.customErrors);
  const errObj = error instanceof Error ? error : new Error(String(error));

  // Materialize lazy ctx.set before creating errCtx prototype wrapper so error hooks mutate ctx._set
  void ctx.set;

  const errCtx: ErrorContext<any, any, any> = Object.create(ctx, {
    code: { value: code, enumerable: true },
    error: { value: errObj, enumerable: true },
  });

  if (errorHooks.length === 0) {
    if (traces.length > 0) {
      emitTrace(traces, 'error', routePath, performance.now() - start);
    }
    return finalizeDefaultError(
      error,
      ctx,
      mapResponseHooks,
      config,
      traces,
      routePath
    );
  }

  let i = 0;
  const step = (): MaybePromise<Response> => {
    while (i < errorHooks.length) {
      try {
        const res = errorHooks[i++]!(errCtx);
        if (res instanceof Promise) {
          return res.then(
            (resolved) => {
              if (resolved !== undefined) {
                if (traces.length > 0) {
                  emitTrace(traces, 'error', routePath, performance.now() - start);
                }
                return finalizeResponse(
                  resolved,
                  ctx,
                  mapResponseHooks,
                  config.cookieDefaults,
                  traces,
                  routePath
                );
              }
              return step();
            },
            (nestedErr) => safeErrorResponse(nestedErr, ctx, config)
          );
        }
        if (res !== undefined) {
          if (traces.length > 0) {
            emitTrace(traces, 'error', routePath, performance.now() - start);
          }
          return finalizeResponse(
            res,
            ctx,
            mapResponseHooks,
            config.cookieDefaults,
            traces,
            routePath
          );
        }
      } catch (nestedErr) {
        return safeErrorResponse(nestedErr, ctx, config);
      }
    }

    if (traces.length > 0) {
      emitTrace(traces, 'error', routePath, performance.now() - start);
    }
    return finalizeDefaultError(
      error,
      ctx,
      mapResponseHooks,
      config,
      traces,
      routePath
    );
  };

  return step();
}

const isBunRuntime =
  typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

const nodeEncoder = new TextEncoder();

function buildNodeDirectPayload(
  handler: unknown,
  config: PipelineCompileConfig
): NodeDirectPayload | undefined {
  let value = handler;
  let status = 200;
  if (value instanceof ZeeStatusResponse) {
    status = value.code;
    value = value.response;
  }
  if (
    value instanceof Response ||
    (typeof Blob !== 'undefined' && value instanceof Blob) ||
    (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream)
  ) {
    return undefined;
  }

  let body: Uint8Array | null = null;
  let contentType: string | undefined;

  if (value === undefined || value === null) {
    if (status === 200) status = 204;
  } else if (typeof value === 'string') {
    contentType = 'text/plain; charset=utf-8';
    body = typeof Buffer !== 'undefined' ? Buffer.from(value, 'utf8') : nodeEncoder.encode(value);
  } else if (value instanceof Uint8Array) {
    contentType = 'application/octet-stream';
    body = typeof Buffer !== 'undefined' ? Buffer.from(value) : value;
  } else if (value instanceof ArrayBuffer) {
    contentType = 'application/octet-stream';
    body = typeof Buffer !== 'undefined' ? Buffer.from(value) : new Uint8Array(value);
  } else if (typeof value === 'object' || typeof value === 'number' || typeof value === 'boolean') {
    contentType = 'application/json; charset=utf-8';
    const json = JSON.stringify(value);
    body = typeof Buffer !== 'undefined' ? Buffer.from(json, 'utf8') : nodeEncoder.encode(json);
  } else {
    contentType = 'text/plain; charset=utf-8';
    const str = String(value);
    body = typeof Buffer !== 'undefined' ? Buffer.from(str, 'utf8') : nodeEncoder.encode(str);
  }

  let headers: Array<[string, string]> | undefined;
  let hasContentLengthHeader = false;
  if (config.defaultHeaders) {
    const entries = Object.entries(config.defaultHeaders);
    if (entries.length > 0) {
      headers = entries;
      for (let i = 0; i < entries.length; i++) {
        if (entries[i]![0].toLowerCase() === 'content-length') {
          hasContentLengthHeader = true;
          break;
        }
      }
    }
  }

  const prebuiltHeaders: string[] = [];
  if (contentType !== undefined) {
    prebuiltHeaders.push('content-type', contentType);
  }
  if (headers !== undefined) {
    for (let i = 0; i < headers.length; i++) {
      prebuiltHeaders.push(headers[i]![0].toLowerCase(), headers[i]![1]);
    }
  }
  if (body !== null && status !== 204 && status !== 304 && !hasContentLengthHeader) {
    prebuiltHeaders.push('content-length', String(body.byteLength));
  }

  return { status, body, contentType, headers, hasContentLengthHeader, prebuiltHeaders };
}

function createStaticLiteralBuilder(
  handler: unknown,
  config: PipelineCompileConfig
): () => Response {
  // On Bun, prebuilt.clone() executes in ~3.2M rps natively.
  // On Node/Undici, Response.clone() tees a stream; constructing fresh Response with cached Headers is 2x faster.
  if (!isBunRuntime && !config.defaultHeaders) {
    if (typeof handler === 'string') {
      return () => mapResponseValue(handler, CLEAN_SET, config.cookieDefaults);
    }
    if (handler === null || handler === undefined) {
      return () => mapResponseValue(null, CLEAN_SET, config.cookieDefaults);
    }
    if (
      (typeof handler === 'object' ||
        typeof handler === 'number' ||
        typeof handler === 'boolean') &&
      !(handler instanceof Response) &&
      !(handler instanceof ZeeStatusResponse) &&
      !(handler instanceof Uint8Array) &&
      !(handler instanceof ArrayBuffer) &&
      !(typeof Blob !== 'undefined' && handler instanceof Blob) &&
      !(typeof ReadableStream !== 'undefined' && handler instanceof ReadableStream)
    ) {
      const preJson = JSON.stringify(handler);
      return () => makeStaticJsonResponse(preJson);
    }
  }

  const prebuilt = mapResponseValue(
    handler,
    {
      status: 200,
      headers: config.defaultHeaders ? { ...config.defaultHeaders } : {},
      cookie: {},
    },
    config.cookieDefaults
  );
  return () => prebuilt.clone();
}

/**
 * Compiles a single specialized closure pipeline for a route.
 * Skips unused lifecycle stages, allocates stage closures once at compile time,
 * and avoids Promise allocations on all synchronous paths.
 */
export function compileRoutePipeline(
  routeDef: RouteDefinition,
  config: PipelineCompileConfig
): (ctx: ZeeContext<any, any, any, any>) => MaybePromise<Response> {
  routeDef.directFetch = undefined;
  routeDef.bunDirectRouteHandler = undefined;
  routeDef.directNoCtx = undefined;
  routeDef.directNodeNoCtx = undefined;
  routeDef.compiledNode = undefined;
  routeDef.nodeDirect = undefined;

  const { appHooks } = config;
  const routeHooks = routeDef.hooks;
  const opts = routeDef.options;

  const parseHooks = collectStageHooks(appHooks.parse, routeHooks.parse, opts.onParse);
  const transformHooks = collectStageHooks(
    appHooks.transform,
    routeHooks.transform,
    opts.onTransform
  );
  const deriveHooks = collectStageHooks(appHooks.derive, routeHooks.derive);
  const beforeHandleHooks = collectStageHooks(
    appHooks.beforeHandle,
    routeHooks.beforeHandle,
    opts.onBeforeHandle
  );
  const resolveHooks = collectStageHooks(appHooks.resolve, routeHooks.resolve);
  const afterHandleHooks = collectStageHooks(
    appHooks.afterHandle,
    routeHooks.afterHandle,
    opts.onAfterHandle
  );
  const mapResponseHooks = collectStageHooks(
    appHooks.mapResponse,
    routeHooks.mapResponse,
    opts.onMapResponse
  );
  // Error hooks execute route-local -> scoped -> global (innermost first)
  const errorHooks: ErrorHook<any>[] = [
    ...toArray(opts.onError),
    ...(routeHooks.error?.map((h) => h.fn).reverse() ?? []),
    ...sortByScope(appHooks.error).reverse(),
  ];
  const afterResponseHooks = collectStageHooks(
    appHooks.afterResponse,
    routeHooks.afterResponse,
    opts.onAfterResponse
  );
  const traces = collectStageHooks(appHooks.trace, routeHooks.trace);

  const parseMode: BodyParseMode = opts.parse ?? 'auto';
  const maxBodySize = opts.maxBodySize ?? config.maxBodySize;
  const handler = routeDef.handler;
  const isFnHandler = typeof handler === 'function';
  const routePath = routeDef.path;

  const validators = compileRouteValidators({
    body: opts.body,
    query: opts.query,
    params: opts.params,
    headers: opts.headers,
    cookie: opts.cookie,
    response: opts.response,
  });

  const hasParse = parseHooks.length > 0;
  const hasTransformHooks = transformHooks.length > 0;
  const hasDeriveHooks = deriveHooks.length > 0;
  const hasTransform = hasTransformHooks || hasDeriveHooks;
  const hasInputValidation = validators?.hasInputValidators ?? false;
  const hasResponseValidation = validators?.hasResponseValidator ?? false;
  const hasBeforeHooks = beforeHandleHooks.length > 0;
  const hasResolveHooks = resolveHooks.length > 0;
  const hasBefore = hasBeforeHooks || hasResolveHooks;
  const hasAfter = afterHandleHooks.length > 0;
  const hasAfterResponse = afterResponseHooks.length > 0;
  const hasTrace = traces.length > 0;

  // Ultra-fast static literal path: no hooks, no validators, literal response
  if (
    !isFnHandler &&
    !hasParse &&
    !hasTransform &&
    !hasInputValidation &&
    !hasResponseValidation &&
    !hasBefore &&
    !hasAfter &&
    mapResponseHooks.length === 0 &&
    !hasAfterResponse &&
    !hasTrace
  ) {
    const directBuilder = createStaticLiteralBuilder(handler, config);
    routeDef.directFetch = directBuilder;
    if (!isBunRuntime) {
      routeDef.nodeDirect = buildNodeDirectPayload(handler, config);
    }
    return () => directBuilder();
  }

  // Fast sync-first path when no pre-handler/post-handler hooks or validators exist
  const canSkipParseAlways =
    parseMode === 'none' ||
    ((routeDef.method === 'GET' || routeDef.method === 'HEAD') && !hasParse);

  if (
    canSkipParseAlways &&
    !hasTransform &&
    !hasInputValidation &&
    !hasResponseValidation &&
    !hasBefore &&
    !hasAfter &&
    mapResponseHooks.length === 0 &&
    !hasAfterResponse &&
    !hasTrace
  ) {
    const hasDefaultHeaders =
      config.defaultHeaders !== undefined &&
      Object.keys(config.defaultHeaders).length > 0;
    const decoratorKeys = Object.keys(config.decorators);
    let isZeroArgFn = false;
    if (isFnHandler && !hasDefaultHeaders) {
      const fn = handler as Function;
      if (fn.length === 0) {
        const fnStr = Function.prototype.toString.call(fn);
        isZeroArgFn =
          ZERO_ARG_FN_RE.test(fnStr) &&
          !/\barguments\b/.test(fnStr) &&
          !/\[native code\]/.test(fnStr);
      }
    }

    if (isZeroArgFn) {
      const zeroFn = handler as () => MaybePromise<unknown>;
      routeDef.directNoCtx = (
        request,
        path,
        route,
        queryIndex,
        extraArgs,
        isHead
      ) => {
        const finish = (val: unknown): Response => {
          const res = mapResponseValue(val, CLEAN_SET, config.cookieDefaults);
          if (!isHead) return res;
          if (res.body) void res.body.cancel().catch(() => {});
          return new Response(null, { status: res.status, headers: res.headers });
        };
        const handleErr = (err: unknown): MaybePromise<Response> => {
          const errCtx = createContextFast(
            request,
            path,
            route,
            queryIndex,
            EMPTY_PARAMS,
            config.store,
            config.decorators,
            decoratorKeys,
            config.defaultHeaders,
            config.getServer(),
            extraArgs
          );
          const errRes = runErrorPipeline(
            err,
            errCtx,
            errorHooks,
            mapResponseHooks,
            config,
            traces,
            routePath
          );
          if (!isHead) return errRes;
          if (errRes instanceof Promise) {
            return errRes.then((r) => {
              if (r.body) void r.body.cancel().catch(() => {});
              return new Response(null, { status: r.status, headers: r.headers });
            });
          }
          if (errRes.body) void errRes.body.cancel().catch(() => {});
          return new Response(null, { status: errRes.status, headers: errRes.headers });
        };
        try {
          const result = zeroFn();
          if (result instanceof Promise) {
            return result.then(finish, handleErr);
          }
          return finish(result);
        } catch (err) {
          return handleErr(err);
        }
      };

      if (!isBunRuntime) {
        const handleDirectNodeErr = (
          err: unknown,
          rawReq: NodeIncomingMessageLike,
          rawRes: NodeServerResponseLike,
          rawUrl: string,
          path: string,
          route: string,
          queryIndex: number,
          method: string,
          isTLS: boolean,
          trustProxy: boolean,
          requestMsgMap: WeakMap<Request, unknown> | undefined
        ): MaybePromise<void> => {
          const errCtx = createNodeContextFast(
            rawReq,
            rawUrl,
            path,
            route,
            queryIndex,
            EMPTY_PARAMS,
            config.store,
            config.decorators,
            decoratorKeys,
            config.defaultHeaders,
            config.getServer(),
            isTLS,
            trustProxy,
            requestMsgMap
          );
          return runNodeErrorPipeline(
            err,
            errCtx,
            errorHooks,
            mapResponseHooks,
            config,
            traces,
            routePath,
            method,
            rawRes
          );
        };

        routeDef.directNodeNoCtx = (
          rawReq,
          rawRes,
          rawUrl,
          path,
          route,
          queryIndex,
          method,
          isTLS,
          trustProxy,
          requestMsgMap
        ) => {
          try {
            const result = zeroFn();
            if (result instanceof Promise) {
              return result.then(
                (val) =>
                  writeNodeDirectResponse(
                    val,
                    CLEAN_SET,
                    method,
                    rawRes,
                    config.cookieDefaults
                  ),
                (err) =>
                  handleDirectNodeErr(
                    err,
                    rawReq,
                    rawRes,
                    rawUrl,
                    path,
                    route,
                    queryIndex,
                    method,
                    isTLS,
                    trustProxy,
                    requestMsgMap
                  )
              );
            }
            return writeNodeDirectResponse(
              result,
              CLEAN_SET,
              method,
              rawRes,
              config.cookieDefaults
            );
          } catch (err) {
            return handleDirectNodeErr(
              err,
              rawReq,
              rawRes,
              rawUrl,
              path,
              route,
              queryIndex,
              method,
              isTLS,
              trustProxy,
              requestMsgMap
            );
          }
        };
      }
    }

    if (isBunRuntime) {
      const cookieDefaults = config.cookieDefaults;
      if (isZeroArgFn) {
        const zeroFn = handler as () => MaybePromise<unknown>;
        const handleZeroErr = (
          err: unknown,
          request: Request,
          nativeServer: unknown
        ): MaybePromise<Response> => {
          const errCtx = createBunContextFast(
            request,
            routePath,
            undefined,
            EMPTY_PARAMS,
            config.store,
            config.decorators,
            decoratorKeys,
            config.defaultHeaders,
            config.getServer,
            nativeServer
          );
          return runErrorPipeline(
            err,
            errCtx,
            errorHooks,
            mapResponseHooks,
            config,
            traces,
            routePath
          );
        };
        routeDef.bunDirectRouteHandler = (request, nativeServer) => {
          try {
            const result = zeroFn();
            if (result instanceof Promise) {
              return result.then(
                (val) => mapBunCleanResponse(val, cookieDefaults),
                (err) => handleZeroErr(err, request, nativeServer)
              );
            }
            return mapBunCleanResponse(result, cookieDefaults);
          } catch (err) {
            return handleZeroErr(err, request, nativeServer);
          }
        };
      } else {
        const isStaticRoute =
          routePath.indexOf(':') === -1 &&
          routePath.indexOf('*') === -1 &&
          routePath.indexOf('?') === -1;
        const staticPath = isStaticRoute ? routePath : undefined;
        const RouteCtx = createBunRouteContextCtor(
          routePath,
          staticPath,
          config.store,
          config.decorators,
          decoratorKeys,
          config.defaultHeaders,
          config.getServer
        );
        routeDef.bunDirectRouteHandler = (request, nativeServer) => {
          const params = isStaticRoute
            ? EMPTY_PARAMS
            : ((request as { params?: Record<string, string | undefined> })
                .params ?? EMPTY_PARAMS);
          const ctx = new RouteCtx(request, undefined, params, nativeServer);
          try {
            const result = isFnHandler
              ? (handler as (c: any) => MaybePromise<unknown>)(ctx)
              : handler;
            if (result instanceof Promise) {
              return result.then(
                (val) => finishBunContextResponse(ctx, val, cookieDefaults),
                (err) =>
                  runErrorPipeline(
                    err,
                    ctx as unknown as ZeeContext<any, any, any, any>,
                    errorHooks,
                    mapResponseHooks,
                    config,
                    traces,
                    routePath
                  )
              );
            }
            return finishBunContextResponse(ctx, result, cookieDefaults);
          } catch (err) {
            return runErrorPipeline(
              err,
              ctx as unknown as ZeeContext<any, any, any, any>,
              errorHooks,
              mapResponseHooks,
              config,
              traces,
              routePath
            );
          }
        };
      }
    } else {
      routeDef.compiledNode = (ctx, res, method) => {
        try {
          const result = isFnHandler
            ? (handler as (c: typeof ctx) => MaybePromise<unknown>)(ctx)
            : handler;
          if (result instanceof Promise) {
            return result.then(
              (val) =>
                writeNodeDirectResponse(
                  val,
                  ctx._set ?? CLEAN_SET,
                  method,
                  res,
                  config.cookieDefaults
                ),
              (err) =>
                runNodeErrorPipeline(
                  err,
                  ctx,
                  errorHooks,
                  mapResponseHooks,
                  config,
                  traces,
                  routePath,
                  method,
                  res
                )
            );
          }
          return writeNodeDirectResponse(
            result,
            ctx._set ?? CLEAN_SET,
            method,
            res,
            config.cookieDefaults
          );
        } catch (err) {
          return runNodeErrorPipeline(
            err,
            ctx,
            errorHooks,
            mapResponseHooks,
            config,
            traces,
            routePath,
            method,
            res
          );
        }
      };
    }
    return (ctx) => {
      try {
        const result = isFnHandler
          ? (handler as (c: typeof ctx) => MaybePromise<unknown>)(ctx)
          : handler;
        if (result instanceof Promise) {
          return result.then(
            (val) => mapResponseValue(val, readCtxSet(ctx), config.cookieDefaults),
            (err) =>
              runErrorPipeline(
                err,
                ctx,
                errorHooks,
                mapResponseHooks,
                config,
                traces,
                routePath
              )
          );
        }
        return mapResponseValue(result, readCtxSet(ctx), config.cookieDefaults);
      } catch (err) {
        return runErrorPipeline(
          err,
          ctx,
          errorHooks,
          mapResponseHooks,
          config,
          traces,
          routePath
        );
      }
    };
  }

  // Fast flat sync-first path for single-derive + handler routes (common plugin pattern)
  if (
    canSkipParseAlways &&
    !hasTransformHooks &&
    deriveHooks.length === 1 &&
    !hasBeforeHooks &&
    !hasResolveHooks &&
    !hasInputValidation &&
    !hasAfter &&
    !hasResponseValidation &&
    mapResponseHooks.length === 0 &&
    !hasAfterResponse &&
    !hasTrace
  ) {
    const derive0 = deriveHooks[0]!;
    if (!isBunRuntime) {
      routeDef.compiledNode = (ctx, res, method) => {
        try {
          const d = derive0(ctx);
          if (d instanceof Promise) {
            return d
              .then((resolved) => {
                if (resolved && typeof resolved === 'object') {
                  Object.assign(ctx, resolved);
                }
                const r = isFnHandler
                  ? (handler as (c: typeof ctx) => MaybePromise<unknown>)(ctx)
                  : handler;
                return r instanceof Promise
                  ? r.then((v) =>
                      writeNodeDirectResponse(
                        v,
                        ctx._set ?? CLEAN_SET,
                        method,
                        res,
                        config.cookieDefaults
                      )
                    )
                  : writeNodeDirectResponse(
                      r,
                      ctx._set ?? CLEAN_SET,
                      method,
                      res,
                      config.cookieDefaults
                    );
              })
              .catch((err) =>
                runNodeErrorPipeline(
                  err,
                  ctx,
                  errorHooks,
                  mapResponseHooks,
                  config,
                  traces,
                  routePath,
                  method,
                  res
                )
              );
          }
          if (d && typeof d === 'object') {
            Object.assign(ctx, d);
          }
          const r = isFnHandler
            ? (handler as (c: typeof ctx) => MaybePromise<unknown>)(ctx)
            : handler;
          if (r instanceof Promise) {
            return r.then(
              (v) =>
                writeNodeDirectResponse(
                  v,
                  ctx._set ?? CLEAN_SET,
                  method,
                  res,
                  config.cookieDefaults
                ),
              (err) =>
                runNodeErrorPipeline(
                  err,
                  ctx,
                  errorHooks,
                  mapResponseHooks,
                  config,
                  traces,
                  routePath,
                  method,
                  res
                )
            );
          }
          return writeNodeDirectResponse(
            r,
            ctx._set ?? CLEAN_SET,
            method,
            res,
            config.cookieDefaults
          );
        } catch (err) {
          return runNodeErrorPipeline(
            err,
            ctx,
            errorHooks,
            mapResponseHooks,
            config,
            traces,
            routePath,
            method,
            res
          );
        }
      };
    }
    return (ctx) => {
      try {
        const d = derive0(ctx);
        if (d instanceof Promise) {
          return d
            .then((resolved) => {
              if (resolved && typeof resolved === 'object') {
                Object.assign(ctx, resolved);
              }
              const r = isFnHandler
                ? (handler as (c: typeof ctx) => MaybePromise<unknown>)(ctx)
                : handler;
              return r instanceof Promise
                ? r.then((v) =>
                    mapResponseValue(v, readCtxSet(ctx), config.cookieDefaults)
                  )
                : mapResponseValue(r, readCtxSet(ctx), config.cookieDefaults);
            })
            .catch((err) =>
              runErrorPipeline(
                err,
                ctx,
                errorHooks,
                mapResponseHooks,
                config,
                traces,
                routePath
              )
            );
        }
        if (d && typeof d === 'object') {
          Object.assign(ctx, d);
        }
        const r = isFnHandler
          ? (handler as (c: typeof ctx) => MaybePromise<unknown>)(ctx)
          : handler;
        if (r instanceof Promise) {
          return r.then(
            (v) => mapResponseValue(v, readCtxSet(ctx), config.cookieDefaults),
            (err) =>
              runErrorPipeline(
                err,
                ctx,
                errorHooks,
                mapResponseHooks,
                config,
                traces,
                routePath
              )
          );
        }
        return mapResponseValue(r, readCtxSet(ctx), config.cookieDefaults);
      } catch (err) {
        return runErrorPipeline(
          err,
          ctx,
          errorHooks,
          mapResponseHooks,
          config,
          traces,
          routePath
        );
      }
    };
  }

  if (
    isBunRuntime &&
    !hasParse &&
    !hasTransform &&
    !hasInputValidation &&
    !hasResponseValidation &&
    !hasBefore &&
    !hasAfter &&
    mapResponseHooks.length === 0 &&
    !hasAfterResponse &&
    !hasTrace
  ) {
    const decoratorKeys = Object.keys(config.decorators);
    const isStaticRoute =
      routePath.indexOf(':') === -1 &&
      routePath.indexOf('*') === -1 &&
      routePath.indexOf('?') === -1;
    const staticPath = isStaticRoute ? routePath : undefined;
    const cookieDefaults = config.cookieDefaults;
    const fnHandler = isFnHandler
      ? (handler as (c: any) => MaybePromise<unknown>)
      : null;
    const RouteCtx = createBunRouteContextCtor(
      routePath,
      staticPath,
      config.store,
      config.decorators,
      decoratorKeys,
      config.defaultHeaders,
      config.getServer
    );
    const hasCustomMaxBodySize =
      opts.maxBodySize !== undefined && opts.maxBodySize !== config.maxBodySize;

    const handlePipelineErr = (
      err: unknown,
      ctx: BunZeeContextBase
    ): MaybePromise<Response> =>
      runErrorPipeline(
        err,
        ctx as unknown as ZeeContext<any, any, any, any>,
        errorHooks,
        mapResponseHooks,
        config,
        traces,
        routePath
      );

    const invokeCtx = (ctx: BunZeeContextBase): MaybePromise<Response> => {
      try {
        const result = fnHandler !== null ? fnHandler(ctx) : handler;
        if (result instanceof Promise) {
          return result.then(
            (v) => finishBunContextResponse(ctx, v, cookieDefaults),
            (err) => handlePipelineErr(err, ctx)
          );
        }
        return finishBunContextResponse(ctx, result, cookieDefaults);
      } catch (err) {
        return handlePipelineErr(err, ctx);
      }
    };

    if (
      !hasCustomMaxBodySize &&
      (parseMode === 'auto' || parseMode === 'json')
    ) {
      routeDef.bunDirectRouteHandler = (request, nativeServer) => {
        const params = isStaticRoute
          ? EMPTY_PARAMS
          : ((request as { params?: Record<string, string | undefined> })
              .params ?? EMPTY_PARAMS);

        const ct =
          parseMode === 'json'
            ? 'application/json'
            : request.headers.get('content-type');

        if (
          ct === 'application/json' ||
          (ct !== null &&
            ct.charCodeAt(16) === 59 &&
            ct.startsWith('application/json;'))
        ) {
          if (request.body !== null) {
            return request.json().then(
              (val) => {
                const ctx = new RouteCtx(request, val, params, nativeServer);
                try {
                  const r = fnHandler !== null ? fnHandler(ctx) : handler;
                  if (r instanceof Promise) {
                    return r.then(
                      (v) => finishBunContextResponse(ctx, v, cookieDefaults),
                      (err) => handlePipelineErr(err, ctx)
                    );
                  }
                  if (
                    ctx._set === undefined &&
                    r !== null &&
                    typeof r === 'object' &&
                    (r.constructor === Object || r.constructor === Array) &&
                    (r as { [Symbol.asyncIterator]?: unknown })[
                      Symbol.asyncIterator
                    ] === undefined
                  ) {
                    return Response.json(r);
                  }
                  return finishBunContextResponse(ctx, r, cookieDefaults);
                } catch (err) {
                  return handlePipelineErr(err, ctx);
                }
              },
              (err) => {
                const errCtx = new RouteCtx(
                  request,
                  undefined,
                  params,
                  nativeServer
                );
                return handlePipelineErr(
                  new ParseError('Invalid JSON body', err),
                  errCtx
                );
              }
            );
          }
          const ctx = new RouteCtx(request, undefined, params, nativeServer);
          return invokeCtx(ctx);
        }

        if (ct !== null) {
          const ctx = new RouteCtx(request, undefined, params, nativeServer);
          try {
            const parsedRes = parseRequestBody(request, parseMode, maxBodySize);
            if (parsedRes instanceof Promise) {
              return parsedRes.then(
                (val) => {
                  ctx.body = val;
                  return invokeCtx(ctx);
                },
                (err) => handlePipelineErr(err, ctx)
              );
            }
            ctx.body = parsedRes;
          } catch (err) {
            return handlePipelineErr(err, ctx);
          }
          return invokeCtx(ctx);
        }

        const ctx = new RouteCtx(request, undefined, params, nativeServer);
        return invokeCtx(ctx);
      };
    } else {
      routeDef.bunDirectRouteHandler = (request, nativeServer) => {
        const params = isStaticRoute
          ? EMPTY_PARAMS
          : ((request as { params?: Record<string, string | undefined> })
              .params ?? EMPTY_PARAMS);
        const ctx = new RouteCtx(request, undefined, params, nativeServer);
        try {
          if (parseMode !== 'auto' || request.headers.has('content-type')) {
            const parsedRes = parseRequestBody(request, parseMode, maxBodySize);
            if (parsedRes instanceof Promise) {
              return parsedRes.then(
                (val) => {
                  ctx.body = val;
                  return invokeCtx(ctx);
                },
                (err) => handlePipelineErr(err, ctx)
              );
            }
            ctx.body = parsedRes;
          }
          return invokeCtx(ctx);
        } catch (err) {
          return handlePipelineErr(err, ctx);
        }
      };
    }
  }

  if (!isBunRuntime) {
    routeDef.compiledNode = compileNodeRoutePipeline({
      handler,
      isFnHandler,
      routePath,
      parseMode,
      maxBodySize,
      validators,
      parseHooks,
      transformHooks,
      deriveHooks,
      beforeHandleHooks,
      resolveHooks,
      afterHandleHooks,
      mapResponseHooks,
      errorHooks,
      afterResponseHooks,
      traces,
      config,
    });
  }

  // Compile-time hoisted stage runners (zero per-request closure allocation on sync paths)
  const handleError = (
    err: unknown,
    ctx: ZeeContext<any, any, any, any>
  ): MaybePromise<Response> => {
    const errRes = runErrorPipeline(
      err,
      ctx,
      errorHooks,
      mapResponseHooks,
      config,
      traces,
      routePath
    );
    if (!hasAfterResponse) return errRes;
    if (errRes instanceof Promise) {
      return errRes.then((r) => {
        scheduleAfterResponse(
          afterResponseHooks,
          ctx,
          r,
          undefined,
          traces,
          routePath
        );
        return r;
      });
    }
    scheduleAfterResponse(
      afterResponseHooks,
      ctx,
      errRes,
      undefined,
      traces,
      routePath
    );
    return errRes;
  };

  const runFinalize = (
    ctx: ZeeContext<any, any, any, any>,
    rawVal: unknown
  ): MaybePromise<Response> => {
    const res = finalizeResponse(
      rawVal,
      ctx,
      mapResponseHooks,
      config.cookieDefaults,
      traces,
      routePath
    );
    if (res instanceof Promise) {
      return res.then((resolved) => {
        if (hasAfterResponse) {
          scheduleAfterResponse(
            afterResponseHooks,
            ctx,
            resolved,
            rawVal,
            traces,
            routePath
          );
        }
        return resolved;
      });
    }
    if (hasAfterResponse) {
      scheduleAfterResponse(
        afterResponseHooks,
        ctx,
        res,
        rawVal,
        traces,
        routePath
      );
    }
    return res;
  };

  const runRespVal = (
    ctx: ZeeContext<any, any, any, any>,
    rawVal: unknown
  ): MaybePromise<Response> => {
    if (hasResponseValidation && !(rawVal instanceof Response)) {
      if (rawVal instanceof ZeeStatusResponse) {
        const code = rawVal.code;
        if (mapResponseHooks.length === 0 && validators!.hasResponseSerializer) {
          ctx.set.status = code;
          const jsonStr = validators!.validateAndSerializeResponse(
            code,
            rawVal.response
          );
          if (jsonStr !== undefined) {
            const res = makeJsonResponse(jsonStr, ctx.set, config.cookieDefaults);
            if (hasAfterResponse) {
              scheduleAfterResponse(
                afterResponseHooks,
                ctx,
                res,
                rawVal.response,
                traces,
                routePath
              );
            }
            return res;
          }
        }
        const vRes = validators!.validateResponse(code, rawVal.response);
        if (vRes instanceof Promise) {
          return vRes.then((validated) =>
            runFinalize(ctx, new ZeeStatusResponse(code, validated))
          );
        }
        return runFinalize(ctx, new ZeeStatusResponse(code, vRes));
      }
      const currentSet = readCtxSet(ctx);
      if (mapResponseHooks.length === 0 && validators!.hasResponseSerializer) {
        const jsonStr = validators!.validateAndSerializeResponse(
          currentSet.status,
          rawVal
        );
        if (jsonStr !== undefined) {
          const res = makeJsonResponse(jsonStr, currentSet, config.cookieDefaults);
          if (hasAfterResponse) {
            scheduleAfterResponse(
              afterResponseHooks,
              ctx,
              res,
              rawVal,
              traces,
              routePath
            );
          }
          return res;
        }
      }
      const vRes = validators!.validateResponse(currentSet.status, rawVal);
      if (vRes instanceof Promise) {
        return vRes.then((validated) => runFinalize(ctx, validated));
      }
      return runFinalize(ctx, vRes);
    }
    return runFinalize(ctx, rawVal);
  };

  const runAfterFrom = (
    ctx: ZeeContext<any, any, any, any>,
    startIdx: number,
    rawVal: unknown,
    t0: number
  ): MaybePromise<Response> => {
    const afterCtx = ctx as unknown as ZeeContext<any, any, any, any> & {
      responseValue: unknown;
    };
    for (let i = startIdx; i < afterHandleHooks.length; i++) {
      afterCtx.responseValue = rawVal;
      const next = afterHandleHooks[i]!(afterCtx);
      if (next instanceof Promise) {
        return next.then((resolved) =>
          runAfterFrom(
            ctx,
            i + 1,
            resolved !== undefined ? resolved : rawVal,
            t0
          )
        );
      }
      if (next !== undefined) {
        rawVal = next;
      }
    }
    if (hasTrace) emitTrace(traces, 'afterHandle', routePath, performance.now() - t0);
    return runRespVal(ctx, rawVal);
  };

  const runAfter = (
    ctx: ZeeContext<any, any, any, any>,
    rawVal: unknown
  ): MaybePromise<Response> => {
    if (!hasAfter) return runRespVal(ctx, rawVal);
    const t0 = hasTrace ? performance.now() : 0;
    return runAfterFrom(ctx, 0, rawVal, t0);
  };

  const runHandler = (
    ctx: ZeeContext<any, any, any, any>
  ): MaybePromise<Response> => {
    const t0 = hasTrace ? performance.now() : 0;
    const result = isFnHandler
      ? (handler as (c: typeof ctx) => MaybePromise<unknown>)(ctx)
      : handler;
    if (result instanceof Promise) {
      return result.then((val) => {
        if (hasTrace) emitTrace(traces, 'handle', routePath, performance.now() - t0);
        return runAfter(ctx, val);
      });
    }
    if (hasTrace) emitTrace(traces, 'handle', routePath, performance.now() - t0);
    return runAfter(ctx, result);
  };

  const runResolveFrom = (
    ctx: ZeeContext<any, any, any, any>,
    startIdx: number,
    t0: number
  ): MaybePromise<Response> => {
    for (let i = startIdx; i < resolveHooks.length; i++) {
      const res = resolveHooks[i]!(ctx);
      if (res instanceof Promise) {
        return res.then((resolved) => {
          if (resolved instanceof Response || resolved instanceof ZeeStatusResponse) {
            if (hasTrace) {
              emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
            }
            return runAfter(ctx, resolved);
          }
          if (resolved && typeof resolved === 'object') {
            Object.assign(ctx, resolved);
          }
          return runResolveFrom(ctx, i + 1, t0);
        });
      }
      if (res instanceof Response || res instanceof ZeeStatusResponse) {
        if (hasTrace) {
          emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
        }
        return runAfter(ctx, res);
      }
      if (res && typeof res === 'object') {
        Object.assign(ctx, res);
      }
    }
    if (hasTrace) {
      emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
    }
    return runHandler(ctx);
  };

  const runBeforeFrom = (
    ctx: ZeeContext<any, any, any, any>,
    startIdx: number,
    t0: number
  ): MaybePromise<Response> => {
    for (let i = startIdx; i < beforeHandleHooks.length; i++) {
      const res = beforeHandleHooks[i]!(ctx);
      if (res instanceof Promise) {
        return res.then((resolved) => {
          if (resolved !== undefined) {
            if (hasTrace) {
              emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
            }
            return runAfter(ctx, resolved);
          }
          return runBeforeFrom(ctx, i + 1, t0);
        });
      }
      if (res !== undefined) {
        if (hasTrace) {
          emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
        }
        return runAfter(ctx, res);
      }
    }
    if (hasResolveHooks) return runResolveFrom(ctx, 0, t0);
    if (hasTrace) {
      emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
    }
    return runHandler(ctx);
  };

  const runBefore = (
    ctx: ZeeContext<any, any, any, any>
  ): MaybePromise<Response> => {
    if (!hasBefore) return runHandler(ctx);
    const t0 = hasTrace ? performance.now() : 0;
    if (hasBeforeHooks) return runBeforeFrom(ctx, 0, t0);
    return runResolveFrom(ctx, 0, t0);
  };

  const runValidate = (
    ctx: ZeeContext<any, any, any, any>
  ): MaybePromise<Response> => {
    if (!hasInputValidation) return runBefore(ctx);
    const vRes = validators!.validateInputs(ctx);
    if (vRes instanceof Promise) {
      return vRes.then(() => runBefore(ctx));
    }
    return runBefore(ctx);
  };

  const runDeriveFrom = (
    ctx: ZeeContext<any, any, any, any>,
    startIdx: number,
    t0: number
  ): MaybePromise<Response> => {
    for (let i = startIdx; i < deriveHooks.length; i++) {
      const res = deriveHooks[i]!(ctx);
      if (res instanceof Promise) {
        return res.then((derived) => {
          if (derived && typeof derived === 'object') {
            Object.assign(ctx, derived);
          }
          return runDeriveFrom(ctx, i + 1, t0);
        });
      }
      if (res && typeof res === 'object') {
        Object.assign(ctx, res);
      }
    }
    if (hasTrace) {
      emitTrace(traces, 'transform', routePath, performance.now() - t0);
    }
    return runValidate(ctx);
  };

  const runTransformFrom = (
    ctx: ZeeContext<any, any, any, any>,
    startIdx: number,
    t0: number
  ): MaybePromise<Response> => {
    for (let i = startIdx; i < transformHooks.length; i++) {
      const res = transformHooks[i]!(ctx);
      if (res instanceof Promise) {
        return res.then(() => runTransformFrom(ctx, i + 1, t0));
      }
    }
    if (hasDeriveHooks) return runDeriveFrom(ctx, 0, t0);
    if (hasTrace) {
      emitTrace(traces, 'transform', routePath, performance.now() - t0);
    }
    return runValidate(ctx);
  };

  const runTransform = (
    ctx: ZeeContext<any, any, any, any>
  ): MaybePromise<Response> => {
    if (!hasTransform) return runValidate(ctx);
    const t0 = hasTrace ? performance.now() : 0;
    if (hasTransformHooks) return runTransformFrom(ctx, 0, t0);
    return runDeriveFrom(ctx, 0, t0);
  };

  const runDefaultParse = (
    ctx: ZeeContext<any, any, any, any>,
    method: string,
    t0: number
  ): MaybePromise<Response> => {
    if (
      method !== 'GET' &&
      method !== 'HEAD' &&
      (parseMode !== 'auto' || ctx.request.headers.has('content-type'))
    ) {
      const parsedRes = parseRequestBody(ctx.request, parseMode, maxBodySize);
      if (parsedRes instanceof Promise) {
        return parsedRes.then((val) => {
          ctx.body = val;
          if (hasTrace) {
            emitTrace(traces, 'parse', routePath, performance.now() - t0);
          }
          return runTransform(ctx);
        });
      }
      ctx.body = parsedRes;
    }
    if (hasTrace) emitTrace(traces, 'parse', routePath, performance.now() - t0);
    return runTransform(ctx);
  };

  const runParseHooksFrom = (
    ctx: ZeeContext<any, any, any, any>,
    startIdx: number,
    ct: string,
    method: string,
    t0: number
  ): MaybePromise<Response> => {
    for (let i = startIdx; i < parseHooks.length; i++) {
      const out = parseHooks[i]!(ctx, ct);
      if (out instanceof Promise) {
        return out.then((resolved) => {
          if (resolved !== undefined) {
            ctx.body = resolved;
            if (hasTrace) {
              emitTrace(traces, 'parse', routePath, performance.now() - t0);
            }
            return runTransform(ctx);
          }
          return runParseHooksFrom(ctx, i + 1, ct, method, t0);
        });
      }
      if (out !== undefined) {
        ctx.body = out;
        if (hasTrace) emitTrace(traces, 'parse', routePath, performance.now() - t0);
        return runTransform(ctx);
      }
    }
    return runDefaultParse(ctx, method, t0);
  };

  // Full specialized sync-first pipeline: zero closure allocations per sync request
  return (ctx: ZeeContext<any, any, any, any>): MaybePromise<Response> => {
    try {
      const method = ctx.request.method;
      let out: MaybePromise<Response>;
      if (
        parseMode !== 'none' &&
        (hasParse || (method !== 'GET' && method !== 'HEAD'))
      ) {
        const t0 = hasTrace ? performance.now() : 0;
        if (hasParse) {
          const ct = ctx.request.headers.get('content-type') ?? '';
          out = runParseHooksFrom(ctx, 0, ct, method, t0);
        } else {
          out = runDefaultParse(ctx, method, t0);
        }
      } else {
        out = runTransform(ctx);
      }
      if (out instanceof Promise) {
        return out.catch((err) => handleError(err, ctx));
      }
      return out;
    } catch (err) {
      return handleError(err, ctx);
    }
  };
}

export function compileGeneralHandler(
  router: HybridRouter<RouteDefinition>,
  config: PipelineCompileConfig
): (request: Request, extraArgs?: readonly unknown[]) => MaybePromise<Response> {
  const requestHooks = sortByScope(config.appHooks.request);
  const errorHooks = sortByScope(config.appHooks.error).reverse();
  const mapResponseHooks = sortByScope(config.appHooks.mapResponse);
  const afterResponseHooks = sortByScope(config.appHooks.afterResponse);
  const traces = sortByScope(config.appHooks.trace);

  const hasRequestHooks = requestHooks.length > 0;
  const hasAll = router.hasMethod.has('ALL');
  const staticGetMap = router.getStaticLookup('GET');
  const decoratorKeys = Object.keys(config.decorators);
  const matchScratch: FastRouteMatch<RouteDefinition> = {
    store: null,
    params: null,
    route: '',
  };

  const dispatchMatched = (
    request: Request,
    path: string,
    queryIndex: number,
    extraArgs: readonly unknown[] | undefined
  ): MaybePromise<Response> => {
    const method = request.method;
    let found = router.matchFast(method, path, matchScratch);

    if (!found && method === 'HEAD') {
      found = router.matchFast('GET', path, matchScratch);
      if (found) {
        const store = matchScratch.store!;
        const route = matchScratch.route;
        const params = matchScratch.params;
        matchScratch.store = null;
        matchScratch.params = null;

        if (store.directFetch !== undefined) {
          const directRes = store.directFetch();
          return new Response(null, {
            status: directRes.status,
            headers: directRes.headers,
          });
        }

        if (store.directNoCtx !== undefined) {
          return store.directNoCtx(request, path, route, queryIndex, extraArgs, true);
        }

        const ctx = createContextFast(
          request,
          path,
          route,
          queryIndex,
          params ?? {},
          config.store,
          config.decorators,
          decoratorKeys,
          config.defaultHeaders,
          config.getServer(),
          extraArgs
        );
        const res = store.compiled!(ctx);
        if (res instanceof Promise) {
          return res.then((r) => {
            if (r.body) void r.body.cancel().catch(() => {});
            return new Response(null, { status: r.status, headers: r.headers });
          });
        }
        if (res.body) void res.body.cancel().catch(() => {});
        return new Response(null, { status: res.status, headers: res.headers });
      }
    }

    if (!found && hasAll) {
      found = router.matchFast('ALL', path, matchScratch);
    }

    if (!found) {
      const ctx = createContextFast(
        request,
        path,
        path,
        queryIndex,
        EMPTY_PARAMS,
        config.store,
        config.decorators,
        decoratorKeys,
        config.defaultHeaders,
        config.getServer(),
        extraArgs
      );
      const errRes = runErrorPipeline(
        new NotFoundError(`Route ${method} ${path} not found`),
        ctx,
        errorHooks,
        mapResponseHooks,
        config,
        traces,
        path
      );
      if (afterResponseHooks.length > 0) {
        if (errRes instanceof Promise) {
          return errRes.then((r) => {
            scheduleAfterResponse(afterResponseHooks, ctx, r, undefined, traces, path);
            return r;
          });
        }
        scheduleAfterResponse(afterResponseHooks, ctx, errRes, undefined, traces, path);
      }
      return errRes;
    }

    const store = matchScratch.store!;
    const route = matchScratch.route;
    const params = matchScratch.params;
    matchScratch.store = null;
    matchScratch.params = null;

    if (store.directFetch !== undefined) {
      return store.directFetch();
    }

    if (store.directNoCtx !== undefined) {
      return store.directNoCtx(request, path, route, queryIndex, extraArgs, false);
    }

    const ctx = createContextFast(
      request,
      path,
      route,
      queryIndex,
      params ?? {},
      config.store,
      config.decorators,
      decoratorKeys,
      config.defaultHeaders,
      config.getServer(),
      extraArgs
    );

    return store.compiled!(ctx);
  };

  if (!hasRequestHooks) {
    return (
      request: Request,
      extraArgs?: readonly unknown[]
    ): MaybePromise<Response> => {
      const rawUrl = request.url;
      let slashStart: number;
      if (rawUrl.charCodeAt(0) === 47) {
        slashStart = 0;
      } else if (
        rawUrl.charCodeAt(0) === 104 &&
        rawUrl.charCodeAt(4) === 58 &&
        rawUrl.charCodeAt(5) === 47 &&
        rawUrl.charCodeAt(6) === 47
      ) {
        slashStart = rawUrl.indexOf('/', 7);
      } else if (
        rawUrl.charCodeAt(0) === 104 &&
        rawUrl.charCodeAt(5) === 58 &&
        rawUrl.charCodeAt(6) === 47 &&
        rawUrl.charCodeAt(7) === 47
      ) {
        slashStart = rawUrl.indexOf('/', 8);
      } else {
        const schemeEnd = rawUrl.indexOf('://');
        slashStart =
          schemeEnd !== -1
            ? rawUrl.indexOf('/', schemeEnd + 3)
            : rawUrl.indexOf('/');
      }
      const queryIndex = rawUrl.indexOf('?', slashStart === -1 ? 0 : slashStart);

      let path: string;
      if (slashStart === -1) {
        path = '/';
      } else if (queryIndex === -1) {
        path = rawUrl.slice(slashStart);
      } else {
        path = slashStart === queryIndex ? '/' : rawUrl.slice(slashStart, queryIndex);
      }

      if (staticGetMap !== undefined && request.method === 'GET') {
        const hit = staticGetMap.get(path);
        if (hit !== undefined) {
          const store = hit.store;
          if (store.directFetch !== undefined) {
            return store.directFetch();
          }
          if (store.directNoCtx !== undefined) {
            return store.directNoCtx(
              request,
              path,
              hit.route,
              queryIndex,
              extraArgs,
              false
            );
          }
          const ctx = createContextFast(
            request,
            path,
            hit.route,
            queryIndex,
            {},
            config.store,
            config.decorators,
            decoratorKeys,
            config.defaultHeaders,
            config.getServer(),
            extraArgs
          );
          return store.compiled!(ctx);
        }
      }

      return dispatchMatched(request, path, queryIndex, extraArgs);
    };
  }

  return (
    request: Request,
    extraArgs?: readonly unknown[]
  ): MaybePromise<Response> => {
    const rawUrl = request.url;
    let slashStart: number;
    if (rawUrl.charCodeAt(0) === 47) {
      slashStart = 0;
    } else if (
      rawUrl.charCodeAt(0) === 104 &&
      rawUrl.charCodeAt(4) === 58 &&
      rawUrl.charCodeAt(5) === 47 &&
      rawUrl.charCodeAt(6) === 47
    ) {
      slashStart = rawUrl.indexOf('/', 7);
    } else if (
      rawUrl.charCodeAt(0) === 104 &&
      rawUrl.charCodeAt(5) === 58 &&
      rawUrl.charCodeAt(6) === 47 &&
      rawUrl.charCodeAt(7) === 47
    ) {
      slashStart = rawUrl.indexOf('/', 8);
    } else {
      const schemeEnd = rawUrl.indexOf('://');
      slashStart =
        schemeEnd !== -1
          ? rawUrl.indexOf('/', schemeEnd + 3)
          : rawUrl.indexOf('/');
    }
    const queryIndex = rawUrl.indexOf('?', slashStart === -1 ? 0 : slashStart);

    let path: string;
    if (slashStart === -1) {
      path = '/';
    } else if (queryIndex === -1) {
      path = rawUrl.slice(slashStart);
    } else {
      path = slashStart === queryIndex ? '/' : rawUrl.slice(slashStart, queryIndex);
    }

    const preCtx = createContextFast(
      request,
      path,
      path,
      queryIndex,
      EMPTY_PARAMS,
      config.store,
      config.decorators,
      decoratorKeys,
      config.defaultHeaders,
      config.getServer(),
      extraArgs
    );

    const handleReqErr = (err: unknown): MaybePromise<Response> =>
      runErrorPipeline(
        err,
        preCtx,
        errorHooks,
        mapResponseHooks,
        config,
        traces,
        path
      );

    const finishEarly = (res: unknown, t0: number): MaybePromise<Response> => {
      if (traces.length > 0) {
        emitTrace(traces, 'request', path, performance.now() - t0);
      }
      const fin = finalizeResponse(
        res,
        preCtx,
        mapResponseHooks,
        config.cookieDefaults,
        traces,
        path
      );
      if (fin instanceof Promise) {
        return fin.then((finalRes) => {
          if (afterResponseHooks.length > 0) {
            scheduleAfterResponse(
              afterResponseHooks,
              preCtx,
              finalRes,
              res,
              traces,
              path
            );
          }
          return finalRes;
        });
      }
      if (afterResponseHooks.length > 0) {
        scheduleAfterResponse(afterResponseHooks, preCtx, fin, res, traces, path);
      }
      return fin;
    };

    const runReqFrom = (startIdx: number, t0: number): MaybePromise<Response> => {
      for (let i = startIdx; i < requestHooks.length; i++) {
        const res = requestHooks[i]!(preCtx);
        if (res instanceof Promise) {
          return res.then((resolved) => {
            if (resolved !== undefined) {
              return finishEarly(resolved, t0);
            }
            return runReqFrom(i + 1, t0);
          });
        }
        if (res !== undefined) {
          return finishEarly(res, t0);
        }
      }
      if (traces.length > 0) {
        emitTrace(traces, 'request', path, performance.now() - t0);
      }
      return dispatchMatched(request, path, queryIndex, extraArgs);
    };

    try {
      const t0 = traces.length > 0 ? performance.now() : 0;
      const out = runReqFrom(0, t0);
      if (out instanceof Promise) {
        return out.catch(handleReqErr);
      }
      return out;
    } catch (err) {
      return handleReqErr(err);
    }
  };
}

function scheduleNodeAfterResponse(
  hooks: AfterResponseHook<any>[],
  ctx: ZeeContext<any, any, any, any>,
  status: number,
  responseValue: unknown,
  traces: TraceHook[],
  routePath: string
): void {
  const lazyResponse = new Response(null, { status });
  scheduleAfterResponse(hooks, ctx, lazyResponse, responseValue, traces, routePath);
}

function finalizeNodeResponse(
  rawValue: unknown,
  ctx: ZeeContext<any, any, any, any>,
  mapResponseHooks: MapResponseHook<any>[],
  cookieDefaults: CookieOptions | undefined,
  traces: TraceHook[],
  routePath: string,
  reqMethod: string,
  res: NodeServerResponseLike
): MaybePromise<void> {
  const start = traces.length > 0 ? performance.now() : 0;

  if (mapResponseHooks.length === 0) {
    const out = writeNodeDirectResponse(
      rawValue,
      readCtxSet(ctx),
      reqMethod,
      res,
      cookieDefaults
    );
    if (traces.length > 0) {
      emitTrace(traces, 'mapResponse', routePath, performance.now() - start);
    }
    return out;
  }

  const mapCtx = ctx as unknown as ZeeContext<any, any, any, any> & {
    responseValue: unknown;
  };
  mapCtx.responseValue = rawValue;

  let mappedRes: Response | undefined;
  let i = 0;
  const step = (): MaybePromise<void> => {
    while (i < mapResponseHooks.length) {
      const hookOut = mapResponseHooks[i++]!(mapCtx);
      if (hookOut instanceof Promise) {
        return hookOut.then((resolved) => {
          if (resolved instanceof Response) {
            mappedRes = resolved;
            mapCtx.responseValue = resolved;
          }
          return step();
        });
      }
      if (hookOut instanceof Response) {
        mappedRes = hookOut;
        mapCtx.responseValue = hookOut;
      }
    }
    if (mappedRes !== undefined) {
      const finalRes = applyLateSetHeaders(mappedRes, readCtxSet(ctx));
      if (traces.length > 0) {
        emitTrace(traces, 'mapResponse', routePath, performance.now() - start);
      }
      return writeWebResponseDirectToNode(finalRes, reqMethod, res);
    }
    const out = writeNodeDirectResponse(
      rawValue,
      readCtxSet(ctx),
      reqMethod,
      res,
      cookieDefaults
    );
    if (traces.length > 0) {
      emitTrace(traces, 'mapResponse', routePath, performance.now() - start);
    }
    return out;
  };

  return step();
}

function safeNodeErrorResponse(
  error: unknown,
  ctx: ZeeContext<any, any, any, any>,
  config: PipelineCompileConfig,
  reqMethod: string,
  res: NodeServerResponseLike
): MaybePromise<void> {
  const formatted = formatDefaultErrorResponse(error, config.isProduction);
  ctx.set.status = formatted.status;
  try {
    return writeNodeDirectResponse(
      formatted.body,
      ctx.set,
      reqMethod,
      res,
      config.cookieDefaults
    );
  } catch {
    sendNodeInternalError(res);
  }
}

function finalizeNodeDefaultError(
  error: unknown,
  ctx: ZeeContext<any, any, any, any>,
  mapResponseHooks: MapResponseHook<any>[],
  config: PipelineCompileConfig,
  traces: TraceHook[],
  routePath: string,
  reqMethod: string,
  res: NodeServerResponseLike
): MaybePromise<void> {
  if (mapResponseHooks.length === 0) {
    return safeNodeErrorResponse(error, ctx, config, reqMethod, res);
  }
  const formatted = formatDefaultErrorResponse(error, config.isProduction);
  ctx.set.status = formatted.status;
  try {
    const fin = finalizeNodeResponse(
      formatted.body,
      ctx,
      mapResponseHooks,
      config.cookieDefaults,
      traces,
      routePath,
      reqMethod,
      res
    );
    if (fin instanceof Promise) {
      return fin.catch(() =>
        safeNodeErrorResponse(error, ctx, config, reqMethod, res)
      );
    }
    return fin;
  } catch {
    return safeNodeErrorResponse(error, ctx, config, reqMethod, res);
  }
}

function runNodeErrorPipeline(
  error: unknown,
  ctx: ZeeContext<any, any, any, any>,
  errorHooks: ErrorHook<any>[],
  mapResponseHooks: MapResponseHook<any>[],
  config: PipelineCompileConfig,
  traces: TraceHook[],
  routePath: string,
  reqMethod: string,
  res: NodeServerResponseLike
): MaybePromise<void> {
  const start = traces.length > 0 ? performance.now() : 0;
  const code = getErrorCode(error, config.customErrors);
  const errObj = error instanceof Error ? error : new Error(String(error));

  // Materialize lazy ctx.set before creating errCtx prototype wrapper so error hooks mutate ctx._set
  void ctx.set;

  const errCtx: ErrorContext<any, any, any> = Object.create(ctx, {
    code: { value: code, enumerable: true },
    error: { value: errObj, enumerable: true },
  });

  if (errorHooks.length === 0) {
    if (traces.length > 0) {
      emitTrace(traces, 'error', routePath, performance.now() - start);
    }
    return finalizeNodeDefaultError(
      error,
      ctx,
      mapResponseHooks,
      config,
      traces,
      routePath,
      reqMethod,
      res
    );
  }

  let i = 0;
  const step = (): MaybePromise<void> => {
    while (i < errorHooks.length) {
      try {
        const hookRes = errorHooks[i++]!(errCtx);
        if (hookRes instanceof Promise) {
          return hookRes.then(
            (resolved) => {
              if (resolved !== undefined) {
                if (traces.length > 0) {
                  emitTrace(traces, 'error', routePath, performance.now() - start);
                }
                return finalizeNodeResponse(
                  resolved,
                  ctx,
                  mapResponseHooks,
                  config.cookieDefaults,
                  traces,
                  routePath,
                  reqMethod,
                  res
                );
              }
              return step();
            },
            (nestedErr) =>
              safeNodeErrorResponse(nestedErr, ctx, config, reqMethod, res)
          );
        }
        if (hookRes !== undefined) {
          if (traces.length > 0) {
            emitTrace(traces, 'error', routePath, performance.now() - start);
          }
          return finalizeNodeResponse(
            hookRes,
            ctx,
            mapResponseHooks,
            config.cookieDefaults,
            traces,
            routePath,
            reqMethod,
            res
          );
        }
      } catch (nestedErr) {
        return safeNodeErrorResponse(nestedErr, ctx, config, reqMethod, res);
      }
    }

    if (traces.length > 0) {
      emitTrace(traces, 'error', routePath, performance.now() - start);
    }
    return finalizeNodeDefaultError(
      error,
      ctx,
      mapResponseHooks,
      config,
      traces,
      routePath,
      reqMethod,
      res
    );
  };

  return step();
}

interface NodePipelineParts {
  handler: unknown;
  isFnHandler: boolean;
  routePath: string;
  parseMode: BodyParseMode;
  maxBodySize: number;
  validators: CompiledRouteValidators | null;
  parseHooks: Array<(ctx: any, ct: string) => MaybePromise<unknown>>;
  transformHooks: Array<(ctx: any) => MaybePromise<void>>;
  deriveHooks: Array<(ctx: any) => MaybePromise<Record<string, unknown>>>;
  beforeHandleHooks: Array<(ctx: any) => MaybePromise<unknown>>;
  resolveHooks: Array<(ctx: any) => MaybePromise<unknown>>;
  afterHandleHooks: Array<(ctx: any) => MaybePromise<unknown>>;
  mapResponseHooks: MapResponseHook<any>[];
  errorHooks: ErrorHook<any>[];
  afterResponseHooks: AfterResponseHook<any>[];
  traces: TraceHook[];
  config: PipelineCompileConfig;
}

function compileNodeRoutePipeline(parts: NodePipelineParts): NodeCompiledPipeline {
  const {
    handler,
    isFnHandler,
    routePath,
    parseMode,
    maxBodySize,
    validators,
    parseHooks,
    transformHooks,
    deriveHooks,
    beforeHandleHooks,
    resolveHooks,
    afterHandleHooks,
    mapResponseHooks,
    errorHooks,
    afterResponseHooks,
    traces,
    config,
  } = parts;

  const hasParse = parseHooks.length > 0;
  const hasTransformHooks = transformHooks.length > 0;
  const hasDeriveHooks = deriveHooks.length > 0;
  const hasTransform = hasTransformHooks || hasDeriveHooks;
  const hasInputValidation = validators?.hasInputValidators ?? false;
  const hasResponseValidation = validators?.hasResponseValidator ?? false;
  const hasResponseSerializer = validators?.hasResponseSerializer ?? false;
  const hasBeforeHooks = beforeHandleHooks.length > 0;
  const hasResolveHooks = resolveHooks.length > 0;
  const hasBefore = hasBeforeHooks || hasResolveHooks;
  const hasAfter = afterHandleHooks.length > 0;
  const hasAfterResponse = afterResponseHooks.length > 0;
  const hasTrace = traces.length > 0;

  const handleError = (
    err: unknown,
    ctx: NodeZeeContext,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    const errOut = runNodeErrorPipeline(
      err,
      ctx as unknown as ZeeContext<any, any, any, any>,
      errorHooks,
      mapResponseHooks,
      config,
      traces,
      routePath,
      method,
      res
    );
    if (!hasAfterResponse) return errOut;
    if (errOut instanceof Promise) {
      return errOut.then(() => {
        scheduleNodeAfterResponse(
          afterResponseHooks,
          ctx as unknown as ZeeContext<any, any, any, any>,
          res.statusCode,
          undefined,
          traces,
          routePath
        );
      });
    }
    scheduleNodeAfterResponse(
      afterResponseHooks,
      ctx as unknown as ZeeContext<any, any, any, any>,
      res.statusCode,
      undefined,
      traces,
      routePath
    );
    return errOut;
  };

  const runFinalize = (
    ctx: NodeZeeContext,
    rawVal: unknown,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    const out = finalizeNodeResponse(
      rawVal,
      ctx as unknown as ZeeContext<any, any, any, any>,
      mapResponseHooks,
      config.cookieDefaults,
      traces,
      routePath,
      method,
      res
    );
    if (out instanceof Promise) {
      return out.then(() => {
        if (hasAfterResponse) {
          scheduleNodeAfterResponse(
            afterResponseHooks,
            ctx as unknown as ZeeContext<any, any, any, any>,
            res.statusCode,
            rawVal,
            traces,
            routePath
          );
        }
      });
    }
    if (hasAfterResponse) {
      scheduleNodeAfterResponse(
        afterResponseHooks,
        ctx as unknown as ZeeContext<any, any, any, any>,
        res.statusCode,
        rawVal,
        traces,
        routePath
      );
    }
    return out;
  };

  const runRespVal = (
    ctx: NodeZeeContext,
    rawVal: unknown,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    if (hasResponseValidation && !(rawVal instanceof Response)) {
      if (rawVal instanceof ZeeStatusResponse) {
        const code = rawVal.code;
        if (mapResponseHooks.length === 0 && hasResponseSerializer) {
          ctx.set.status = code;
          const jsonStr = validators!.validateAndSerializeResponse(
            code,
            rawVal.response
          );
          if (jsonStr !== undefined) {
            writeNodePreSerializedJson(
              jsonStr,
              ctx.set,
              method,
              res,
              config.cookieDefaults
            );
            if (hasAfterResponse) {
              scheduleNodeAfterResponse(
                afterResponseHooks,
                ctx as unknown as ZeeContext<any, any, any, any>,
                res.statusCode,
                rawVal.response,
                traces,
                routePath
              );
            }
            return;
          }
        }
        const vRes = validators!.validateResponse(code, rawVal.response);
        if (vRes instanceof Promise) {
          return vRes.then((validated) =>
            runFinalize(ctx, new ZeeStatusResponse(code, validated), method, res)
          );
        }
        return runFinalize(ctx, new ZeeStatusResponse(code, vRes), method, res);
      }
      const currentSet = readCtxSet(ctx);
      if (mapResponseHooks.length === 0 && hasResponseSerializer) {
        const jsonStr = validators!.validateAndSerializeResponse(
          currentSet.status,
          rawVal
        );
        if (jsonStr !== undefined) {
          writeNodePreSerializedJson(
            jsonStr,
            currentSet,
            method,
            res,
            config.cookieDefaults
          );
          if (hasAfterResponse) {
            scheduleNodeAfterResponse(
              afterResponseHooks,
              ctx as unknown as ZeeContext<any, any, any, any>,
              res.statusCode,
              rawVal,
              traces,
              routePath
            );
          }
          return;
        }
      }
      const vRes = validators!.validateResponse(currentSet.status, rawVal);
      if (vRes instanceof Promise) {
        return vRes.then((validated) => runFinalize(ctx, validated, method, res));
      }
      return runFinalize(ctx, vRes, method, res);
    }
    return runFinalize(ctx, rawVal, method, res);
  };

  const runAfterFrom = (
    ctx: NodeZeeContext,
    startIdx: number,
    rawVal: unknown,
    t0: number,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    const afterCtx = ctx as unknown as ZeeContext<any, any, any, any> & {
      responseValue: unknown;
    };
    for (let i = startIdx; i < afterHandleHooks.length; i++) {
      afterCtx.responseValue = rawVal;
      const next = afterHandleHooks[i]!(afterCtx);
      if (next instanceof Promise) {
        return next.then((resolved) =>
          runAfterFrom(
            ctx,
            i + 1,
            resolved !== undefined ? resolved : rawVal,
            t0,
            method,
            res
          )
        );
      }
      if (next !== undefined) {
        rawVal = next;
      }
    }
    if (hasTrace) emitTrace(traces, 'afterHandle', routePath, performance.now() - t0);
    return runRespVal(ctx, rawVal, method, res);
  };

  const runAfter = (
    ctx: NodeZeeContext,
    rawVal: unknown,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    if (!hasAfter) return runRespVal(ctx, rawVal, method, res);
    const t0 = hasTrace ? performance.now() : 0;
    return runAfterFrom(ctx, 0, rawVal, t0, method, res);
  };

  const runHandler = (
    ctx: NodeZeeContext,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    const t0 = hasTrace ? performance.now() : 0;
    const result = isFnHandler
      ? (handler as (c: any) => MaybePromise<unknown>)(ctx)
      : handler;
    if (result instanceof Promise) {
      return result.then((val) => {
        if (hasTrace) emitTrace(traces, 'handle', routePath, performance.now() - t0);
        return runAfter(ctx, val, method, res);
      });
    }
    if (hasTrace) emitTrace(traces, 'handle', routePath, performance.now() - t0);
    return runAfter(ctx, result, method, res);
  };

  const runResolveFrom = (
    ctx: NodeZeeContext,
    startIdx: number,
    t0: number,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    for (let i = startIdx; i < resolveHooks.length; i++) {
      const r = resolveHooks[i]!(ctx);
      if (r instanceof Promise) {
        return r.then((resolved) => {
          if (resolved instanceof Response || resolved instanceof ZeeStatusResponse) {
            if (hasTrace) {
              emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
            }
            return runAfter(ctx, resolved, method, res);
          }
          if (resolved && typeof resolved === 'object') {
            Object.assign(ctx, resolved);
          }
          return runResolveFrom(ctx, i + 1, t0, method, res);
        });
      }
      if (r instanceof Response || r instanceof ZeeStatusResponse) {
        if (hasTrace) {
          emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
        }
        return runAfter(ctx, r, method, res);
      }
      if (r && typeof r === 'object') {
        Object.assign(ctx, r);
      }
    }
    if (hasTrace) {
      emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
    }
    return runHandler(ctx, method, res);
  };

  const runBeforeFrom = (
    ctx: NodeZeeContext,
    startIdx: number,
    t0: number,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    for (let i = startIdx; i < beforeHandleHooks.length; i++) {
      const b = beforeHandleHooks[i]!(ctx);
      if (b instanceof Promise) {
        return b.then((resolved) => {
          if (resolved !== undefined) {
            if (hasTrace) {
              emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
            }
            return runAfter(ctx, resolved, method, res);
          }
          return runBeforeFrom(ctx, i + 1, t0, method, res);
        });
      }
      if (b !== undefined) {
        if (hasTrace) {
          emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
        }
        return runAfter(ctx, b, method, res);
      }
    }
    if (hasResolveHooks) return runResolveFrom(ctx, 0, t0, method, res);
    if (hasTrace) {
      emitTrace(traces, 'beforeHandle', routePath, performance.now() - t0);
    }
    return runHandler(ctx, method, res);
  };

  const runBefore = (
    ctx: NodeZeeContext,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    if (!hasBefore) return runHandler(ctx, method, res);
    const t0 = hasTrace ? performance.now() : 0;
    if (hasBeforeHooks) return runBeforeFrom(ctx, 0, t0, method, res);
    return runResolveFrom(ctx, 0, t0, method, res);
  };

  const runValidate = (
    ctx: NodeZeeContext,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    if (!hasInputValidation) return runBefore(ctx, method, res);
    const vRes = validators!.validateInputs(
      ctx as unknown as ZeeContext<any, any, any, any>
    );
    if (vRes instanceof Promise) {
      return vRes.then(() => runBefore(ctx, method, res));
    }
    return runBefore(ctx, method, res);
  };

  const runDeriveFrom = (
    ctx: NodeZeeContext,
    startIdx: number,
    t0: number,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    for (let i = startIdx; i < deriveHooks.length; i++) {
      const d = deriveHooks[i]!(ctx);
      if (d instanceof Promise) {
        return d.then((derived) => {
          if (derived && typeof derived === 'object') {
            Object.assign(ctx, derived);
          }
          return runDeriveFrom(ctx, i + 1, t0, method, res);
        });
      }
      if (d && typeof d === 'object') {
        Object.assign(ctx, d);
      }
    }
    if (hasTrace) {
      emitTrace(traces, 'transform', routePath, performance.now() - t0);
    }
    return runValidate(ctx, method, res);
  };

  const runTransformFrom = (
    ctx: NodeZeeContext,
    startIdx: number,
    t0: number,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    for (let i = startIdx; i < transformHooks.length; i++) {
      const t = transformHooks[i]!(ctx);
      if (t instanceof Promise) {
        return t.then(() => runTransformFrom(ctx, i + 1, t0, method, res));
      }
    }
    if (hasDeriveHooks) return runDeriveFrom(ctx, 0, t0, method, res);
    if (hasTrace) {
      emitTrace(traces, 'transform', routePath, performance.now() - t0);
    }
    return runValidate(ctx, method, res);
  };

  const runTransform = (
    ctx: NodeZeeContext,
    method: string,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    if (!hasTransform) return runValidate(ctx, method, res);
    const t0 = hasTrace ? performance.now() : 0;
    if (hasTransformHooks) return runTransformFrom(ctx, 0, t0, method, res);
    return runDeriveFrom(ctx, 0, t0, method, res);
  };

  const runDefaultParse = (
    ctx: NodeZeeContext,
    method: string,
    t0: number,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    if (method !== 'GET' && method !== 'HEAD') {
      if (ctx._streamTaken) {
        if (
          parseMode !== 'auto' ||
          (ctx.request.body !== null && ctx.request.headers.has('content-type'))
        ) {
          const parsedRes = parseRequestBody(ctx.request, parseMode, maxBodySize);
          if (parsedRes instanceof Promise) {
            return parsedRes.then((val) => {
              ctx.body = val;
              if (hasTrace) {
                emitTrace(traces, 'parse', routePath, performance.now() - t0);
              }
              return runTransform(ctx, method, res);
            });
          }
          ctx.body = parsedRes;
        }
      } else {
        const parsedRes = parseNodeIncomingBody(
          ctx._rawReq,
          parseMode,
          maxBodySize,
          undefined,
          ctx
        );
        if (parsedRes instanceof Promise) {
          return parsedRes.then((val) => {
            ctx.body = val;
            if (hasTrace) {
              emitTrace(traces, 'parse', routePath, performance.now() - t0);
            }
            return runTransform(ctx, method, res);
          });
        }
        ctx.body = parsedRes;
      }
    }
    if (hasTrace) emitTrace(traces, 'parse', routePath, performance.now() - t0);
    return runTransform(ctx, method, res);
  };

  const runParseHooksFrom = (
    ctx: NodeZeeContext,
    startIdx: number,
    ct: string,
    method: string,
    t0: number,
    res: NodeServerResponseLike
  ): MaybePromise<void> => {
    for (let i = startIdx; i < parseHooks.length; i++) {
      const out = parseHooks[i]!(ctx, ct);
      if (out instanceof Promise) {
        return out.then((resolved) => {
          if (resolved !== undefined) {
            ctx.body = resolved;
            if (hasTrace) {
              emitTrace(traces, 'parse', routePath, performance.now() - t0);
            }
            return runTransform(ctx, method, res);
          }
          return runParseHooksFrom(ctx, i + 1, ct, method, t0, res);
        });
      }
      if (out !== undefined) {
        ctx.body = out;
        if (hasTrace) emitTrace(traces, 'parse', routePath, performance.now() - t0);
        return runTransform(ctx, method, res);
      }
    }
    return runDefaultParse(ctx, method, t0, res);
  };

  if (
    isFnHandler &&
    !hasParse &&
    !hasTransform &&
    !hasInputValidation &&
    !hasBefore &&
    !hasAfter &&
    !hasResponseValidation &&
    !hasAfterResponse &&
    !hasTrace &&
    mapResponseHooks.length === 0
  ) {
    const fnHandler = handler as (c: any) => MaybePromise<unknown>;
    const cookieDefaults = config.cookieDefaults;
    return (
      ctx: NodeZeeContext,
      res: NodeServerResponseLike,
      method: string
    ): MaybePromise<void> => {
      try {
        if (parseMode === 'none' || method === 'GET' || method === 'HEAD') {
          const val = fnHandler(ctx);
          if (val instanceof Promise) {
            return val.then(
              (resolved) =>
                writeNodeDirectResponse(
                  resolved,
                  ctx._set ?? CLEAN_SET,
                  method,
                  res,
                  cookieDefaults
                ),
              (err) => handleError(err, ctx, method, res)
            );
          }
          writeNodeDirectResponse(
            val,
            ctx._set ?? CLEAN_SET,
            method,
            res,
            cookieDefaults
          );
          return;
        }
        if (ctx._streamTaken) {
          const out = runDefaultParse(ctx, method, 0, res);
          if (out instanceof Promise) {
            return out.catch((err) => handleError(err, ctx, method, res));
          }
          return out;
        }
        const parsedRes = parseNodeIncomingBody(
          ctx._rawReq,
          parseMode,
          maxBodySize,
          undefined,
          ctx
        );
        if (parsedRes instanceof Promise) {
          return parsedRes
            .then((parsed) => {
              ctx.body = parsed;
              const val = fnHandler(ctx);
              if (val instanceof Promise) {
                return val.then((resolved) =>
                  writeNodeDirectResponse(
                    resolved,
                    ctx._set ?? CLEAN_SET,
                    method,
                    res,
                    cookieDefaults
                  )
                );
              }
              writeNodeDirectResponse(
                val,
                ctx._set ?? CLEAN_SET,
                method,
                res,
                cookieDefaults
              );
            })
            .catch((err) => handleError(err, ctx, method, res));
        }
        ctx.body = parsedRes;
        const val = fnHandler(ctx);
        if (val instanceof Promise) {
          return val.then(
            (resolved) =>
              writeNodeDirectResponse(
                resolved,
                ctx._set ?? CLEAN_SET,
                method,
                res,
                cookieDefaults
              ),
            (err) => handleError(err, ctx, method, res)
          );
        }
        writeNodeDirectResponse(
          val,
          ctx._set ?? CLEAN_SET,
          method,
          res,
          cookieDefaults
        );
        return;
      } catch (err) {
        return handleError(err, ctx, method, res);
      }
    };
  }

  return (
    ctx: NodeZeeContext,
    res: NodeServerResponseLike,
    method: string
  ): MaybePromise<void> => {
    try {
      let out: MaybePromise<void>;
      if (
        parseMode !== 'none' &&
        (hasParse || (method !== 'GET' && method !== 'HEAD'))
      ) {
        const t0 = hasTrace ? performance.now() : 0;
        if (hasParse) {
          const ctRaw = ctx._rawReq.headers['content-type'];
          const ct =
            typeof ctRaw === 'string'
              ? ctRaw
              : Array.isArray(ctRaw)
                ? (ctRaw[0] ?? '')
                : '';
          out = runParseHooksFrom(ctx, 0, ct, method, t0, res);
        } else {
          out = runDefaultParse(ctx, method, t0, res);
        }
      } else {
        out = runTransform(ctx, method, res);
      }
      if (out instanceof Promise) {
        return out.catch((err) => handleError(err, ctx, method, res));
      }
      return out;
    } catch (err) {
      return handleError(err, ctx, method, res);
    }
  };
}

function sendStaticNodeDirect(
  nd: NodeDirectPayload,
  method: string,
  res: NodeServerResponseLike
): void {
  if (res.destroyed || res.writableEnded) return;
  if (typeof res.writeHead === 'function' && nd.prebuiltHeaders !== undefined) {
    res.writeHead(nd.status, nd.prebuiltHeaders);
  } else {
    res.statusCode = nd.status;
    if (nd.contentType !== undefined) {
      res.setHeader('content-type', nd.contentType);
    }
    if (nd.headers !== undefined) {
      for (let i = 0; i < nd.headers.length; i++) {
        const pair = nd.headers[i]!;
        res.setHeader(pair[0], pair[1]);
      }
    }
    if (nd.body !== null && nd.status !== 204 && nd.status !== 304 && !nd.hasContentLengthHeader) {
      res.setHeader('content-length', nd.body.byteLength);
    }
  }
  if (method === 'HEAD' || nd.body === null || nd.status === 204 || nd.status === 304) {
    res.end();
  } else {
    res.end(nd.body);
  }
}

export function compileNodeDispatcher(
  router: HybridRouter<RouteDefinition>,
  config: PipelineCompileConfig
): NodeDispatcher {
  const requestHooks = sortByScope(config.appHooks.request);
  const errorHooks = sortByScope(config.appHooks.error).reverse();
  const mapResponseHooks = sortByScope(config.appHooks.mapResponse);
  const afterResponseHooks = sortByScope(config.appHooks.afterResponse);
  const traces = sortByScope(config.appHooks.trace);

  const hasRequestHooks = requestHooks.length > 0;
  const hasAll = router.hasMethod.has('ALL');
  const strictPath = config.strictPath ?? false;
  const staticGetMap = router.getStaticLookup('GET');
  const staticHeadMap = router.getStaticLookup('HEAD');
  const decoratorKeys = Object.keys(config.decorators);
  const matchScratch: FastRouteMatch<RouteDefinition> = {
    store: null,
    params: null,
    route: '',
  };

  const guardPromise = (
    out: MaybePromise<void>,
    res: NodeServerResponseLike
  ): void => {
    if (out instanceof Promise) {
      out.catch(() => sendNodeInternalError(res));
    }
  };

  const dispatchMatched = (
    rawReq: NodeIncomingMessageLike,
    rawRes: NodeServerResponseLike,
    rawUrl: string,
    path: string,
    queryIndex: number,
    method: string,
    isTLS: boolean,
    trustProxy: boolean,
    requestMsgMap: WeakMap<Request, unknown> | undefined,
    preReqCtx?: NodeZeeContext
  ): void => {
    let found = router.matchFast(method, path, matchScratch);

    if (!found && method === 'HEAD') {
      found = router.matchFast('GET', path, matchScratch);
    }

    if (!found && hasAll) {
      found = router.matchFast('ALL', path, matchScratch);
    }

    if (!found) {
      const ctx = createNodeContextFast(
        rawReq,
        rawUrl,
        path,
        path,
        queryIndex,
        EMPTY_PARAMS,
        config.store,
        config.decorators,
        decoratorKeys,
        config.defaultHeaders,
        config.getServer(),
        isTLS,
        trustProxy,
        requestMsgMap
      );
      const errOut = runNodeErrorPipeline(
        new NotFoundError(`Route ${method} ${path} not found`),
        ctx,
        errorHooks,
        mapResponseHooks,
        config,
        traces,
        path,
        method,
        rawRes
      );
      if (afterResponseHooks.length > 0) {
        if (errOut instanceof Promise) {
          guardPromise(
            errOut.then(() => {
              scheduleNodeAfterResponse(
                afterResponseHooks,
                ctx,
                rawRes.statusCode,
                undefined,
                traces,
                path
              );
            }),
            rawRes
          );
          return;
        }
        scheduleNodeAfterResponse(
          afterResponseHooks,
          ctx,
          rawRes.statusCode,
          undefined,
          traces,
          path
        );
        return;
      }
      guardPromise(errOut, rawRes);
      return;
    }

    const store = matchScratch.store!;
    const route = matchScratch.route;
    const params = matchScratch.params;
    matchScratch.store = null;
    matchScratch.params = null;

    if (store.nodeDirect !== undefined) {
      sendStaticNodeDirect(store.nodeDirect, method, rawRes);
      return;
    }

    if (store.directNodeNoCtx !== undefined && preReqCtx === undefined) {
      guardPromise(
        store.directNodeNoCtx(
          rawReq,
          rawRes,
          rawUrl,
          path,
          route,
          queryIndex,
          method,
          isTLS,
          trustProxy,
          requestMsgMap
        ),
        rawRes
      );
      return;
    }

    const ctx = createNodeContextFast(
      rawReq,
      rawUrl,
      path,
      route,
      queryIndex,
      params ?? {},
      config.store,
      config.decorators,
      decoratorKeys,
      config.defaultHeaders,
      config.getServer(),
      isTLS,
      trustProxy,
      requestMsgMap
    ) as unknown as NodeZeeContext;

    if (preReqCtx !== undefined && preReqCtx._req !== undefined) {
      ctx._req = preReqCtx._req;
      ctx._streamTaken = preReqCtx._streamTaken;
      ctx._rawBodyBytes = preReqCtx._rawBodyBytes;
    }

    guardPromise(store.compiledNode!(ctx, rawRes, method), rawRes);
  };

  if (!hasRequestHooks) {
    return (rawReq, rawRes, options) => {
      const rawUrl = rawReq.url || '/';
      if (rawUrl.charCodeAt(0) !== 47) return false;

      const method = rawReq.method || 'GET';
      const queryIndex = rawUrl.indexOf('?');
      const path =
        queryIndex === -1
          ? rawUrl
          : queryIndex === 0
            ? '/'
            : rawUrl.slice(0, queryIndex);

      const isTLS = options?.isTLS ?? false;
      const trustProxy = options?.trustProxy ?? false;
      const requestMsgMap = options?.requestMsgMap;

      if (method === 'GET' && staticGetMap !== undefined) {
        let hit = staticGetMap.get(path);
        let lookupPath = path;
        if (
          hit === undefined &&
          !strictPath &&
          path.length > 1 &&
          path.charCodeAt(path.length - 1) === 47
        ) {
          lookupPath = path.slice(0, -1);
          hit = staticGetMap.get(lookupPath);
        }
        if (hit !== undefined) {
          const store = hit.store;
          if (store.nodeDirect !== undefined) {
            sendStaticNodeDirect(store.nodeDirect, 'GET', rawRes);
            return true;
          }
          if (store.directNodeNoCtx !== undefined) {
            guardPromise(
              store.directNodeNoCtx(
                rawReq,
                rawRes,
                rawUrl,
                lookupPath,
                hit.route,
                queryIndex,
                'GET',
                isTLS,
                trustProxy,
                requestMsgMap
              ),
              rawRes
            );
            return true;
          }
          const ctx = createNodeContextFast(
            rawReq,
            rawUrl,
            lookupPath,
            hit.route,
            queryIndex,
            {},
            config.store,
            config.decorators,
            decoratorKeys,
            config.defaultHeaders,
            config.getServer(),
            isTLS,
            trustProxy,
            requestMsgMap
          ) as unknown as NodeZeeContext;
          guardPromise(store.compiledNode!(ctx, rawRes, 'GET'), rawRes);
          return true;
        }
      }

      if (method === 'HEAD' && staticHeadMap !== undefined) {
        let headHit = staticHeadMap.get(path);
        let lookupPath = path;
        if (
          headHit === undefined &&
          !strictPath &&
          path.length > 1 &&
          path.charCodeAt(path.length - 1) === 47
        ) {
          lookupPath = path.slice(0, -1);
          headHit = staticHeadMap.get(lookupPath);
        }
        if (headHit !== undefined) {
          const store = headHit.store;
          if (store.nodeDirect !== undefined) {
            sendStaticNodeDirect(store.nodeDirect, 'HEAD', rawRes);
            return true;
          }
          if (store.directNodeNoCtx !== undefined) {
            guardPromise(
              store.directNodeNoCtx(
                rawReq,
                rawRes,
                rawUrl,
                lookupPath,
                headHit.route,
                queryIndex,
                'HEAD',
                isTLS,
                trustProxy,
                requestMsgMap
              ),
              rawRes
            );
            return true;
          }
          const ctx = createNodeContextFast(
            rawReq,
            rawUrl,
            lookupPath,
            headHit.route,
            queryIndex,
            {},
            config.store,
            config.decorators,
            decoratorKeys,
            config.defaultHeaders,
            config.getServer(),
            isTLS,
            trustProxy,
            requestMsgMap
          ) as unknown as NodeZeeContext;
          guardPromise(store.compiledNode!(ctx, rawRes, 'HEAD'), rawRes);
          return true;
        }
      }

      dispatchMatched(
        rawReq,
        rawRes,
        rawUrl,
        path,
        queryIndex,
        method,
        isTLS,
        trustProxy,
        requestMsgMap
      );
      return true;
    };
  }

  return (rawReq, rawRes, options) => {
    const rawUrl = rawReq.url || '/';
    if (rawUrl.charCodeAt(0) !== 47) return false;

    const method = rawReq.method || 'GET';
    const queryIndex = rawUrl.indexOf('?');
    const path =
      queryIndex === -1
        ? rawUrl
        : queryIndex === 0
          ? '/'
          : rawUrl.slice(0, queryIndex);

    const isTLS = options?.isTLS ?? false;
    const trustProxy = options?.trustProxy ?? false;
    const requestMsgMap = options?.requestMsgMap;

    const preCtx = createNodeContextFast(
      rawReq,
      rawUrl,
      path,
      path,
      queryIndex,
      EMPTY_PARAMS,
      config.store,
      config.decorators,
      decoratorKeys,
      config.defaultHeaders,
      config.getServer(),
      isTLS,
      trustProxy,
      requestMsgMap
    );
    const preNodeCtx = preCtx as unknown as NodeZeeContext;

    const handleReqErr = (err: unknown): MaybePromise<void> =>
      runNodeErrorPipeline(
        err,
        preCtx,
        errorHooks,
        mapResponseHooks,
        config,
        traces,
        path,
        method,
        rawRes
      );

    const finishEarly = (resVal: unknown, t0: number): MaybePromise<void> => {
      if (traces.length > 0) {
        emitTrace(traces, 'request', path, performance.now() - t0);
      }
      const fin = finalizeNodeResponse(
        resVal,
        preCtx,
        mapResponseHooks,
        config.cookieDefaults,
        traces,
        path,
        method,
        rawRes
      );
      if (fin instanceof Promise) {
        return fin.then(() => {
          if (afterResponseHooks.length > 0) {
            scheduleNodeAfterResponse(
              afterResponseHooks,
              preCtx,
              rawRes.statusCode,
              resVal,
              traces,
              path
            );
          }
        });
      }
      if (afterResponseHooks.length > 0) {
        scheduleNodeAfterResponse(
          afterResponseHooks,
          preCtx,
          rawRes.statusCode,
          resVal,
          traces,
          path
        );
      }
      return fin;
    };

    const runReqFrom = (startIdx: number, t0: number): MaybePromise<void> => {
      for (let i = startIdx; i < requestHooks.length; i++) {
        const res = requestHooks[i]!(preCtx);
        if (res instanceof Promise) {
          return res.then((resolved) => {
            if (resolved !== undefined) {
              return finishEarly(resolved, t0);
            }
            return runReqFrom(i + 1, t0);
          });
        }
        if (res !== undefined) {
          return finishEarly(res, t0);
        }
      }
      if (traces.length > 0) {
        emitTrace(traces, 'request', path, performance.now() - t0);
      }
      dispatchMatched(
        rawReq,
        rawRes,
        rawUrl,
        path,
        queryIndex,
        method,
        isTLS,
        trustProxy,
        requestMsgMap,
        preNodeCtx
      );
    };

    try {
      const t0 = traces.length > 0 ? performance.now() : 0;
      const out = runReqFrom(0, t0);
      if (out instanceof Promise) {
        guardPromise(out.catch(handleReqErr), rawRes);
      }
    } catch (err) {
      guardPromise(handleReqErr(err), rawRes);
    }
    return true;
  };
}

function isBunLiteralResponseReusable(handler: unknown): boolean {
  let value = handler;
  if (value instanceof ZeeStatusResponse) {
    value = value.response;
  }
  if (value instanceof Response) {
    return value.body === null;
  }
  if (
    (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream) ||
    (typeof Blob !== 'undefined' && value instanceof Blob)
  ) {
    return false;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value
  ) {
    return false;
  }
  return true;
}

export function collectBunStaticRoutes(
  router: HybridRouter<RouteDefinition>,
  config: PipelineCompileConfig,
  wsRouteHistory: readonly RouteDefinition[]
): BunStaticRoutesMap | undefined {
  if (!isBunRuntime) return undefined;

  const { appHooks } = config;
  if (
    appHooks.request.length > 0 ||
    appHooks.afterResponse.length > 0 ||
    appHooks.mapResponse.length > 0 ||
    appHooks.trace.length > 0
  ) {
    return undefined;
  }

  const strictPath = config.strictPath ?? false;
  const wsPaths = new Set<string>();
  for (let i = 0; i < wsRouteHistory.length; i++) {
    const wsPath = wsRouteHistory[i]!.path;
    if (wsPath.indexOf(':') !== -1 || wsPath.indexOf('*') !== -1) {
      return undefined;
    }
    wsPaths.add(wsPath);
    if (!strictPath && wsPath !== '/') {
      wsPaths.add(wsPath + '/');
    }
  }

  const routes: BunStaticRoutesMap = {};
  let count = 0;

  const staticGetMap = router.getStaticLookup('GET');
  const scratch: FastRouteMatch<RouteDefinition> = {
    store: null,
    params: null,
    route: '',
  };

  if (staticGetMap !== undefined) {
    staticGetMap.forEach((hit, path) => {
      if (wsPaths.has(path)) return;
      const store = hit.store;
      if (store.directFetch === undefined) return;
      if (!isBunLiteralResponseReusable(store.handler)) return;

      let headResponse: Response | undefined;
      if (router.matchFast('HEAD', path, scratch)) {
        const headStore = scratch.store!;
        scratch.store = null;
        scratch.params = null;
        if (
          headStore.directFetch === undefined ||
          !isBunLiteralResponseReusable(headStore.handler)
        ) {
          return;
        }
        const hRes = headStore.directFetch();
        headResponse = new Response(null, {
          status: hRes.status,
          headers: hRes.headers,
        });
      }

      const getRes = store.directFetch();
      if (headResponse === undefined) {
        headResponse = new Response(null, {
          status: getRes.status,
          headers: getRes.headers,
        });
      }

      const entry: Record<string, Response> = {
        GET: getRes,
        HEAD: headResponse,
      };
      routes[path] = entry;
      count++;

      if (!strictPath && path !== '/') {
        const trailing = path + '/';
        if (!wsPaths.has(trailing)) {
          routes[trailing] = entry;
        }
      }
    });
  }

  const staticHeadMap = router.getStaticLookup('HEAD');
  if (staticHeadMap !== undefined) {
    staticHeadMap.forEach((hit, path) => {
      if (routes[path] !== undefined || wsPaths.has(path)) return;
      const store = hit.store;
      if (store.directFetch === undefined) return;
      if (!isBunLiteralResponseReusable(store.handler)) return;
      if (router.matchFast('GET', path, scratch)) {
        scratch.store = null;
        scratch.params = null;
        return;
      }

      const hRes = store.directFetch();
      const headRes = new Response(null, {
        status: hRes.status,
        headers: hRes.headers,
      });
      const entry: Record<string, Response> = { HEAD: headRes };
      routes[path] = entry;
      count++;

      if (!strictPath && path !== '/') {
        const trailing = path + '/';
        if (routes[trailing] === undefined && !wsPaths.has(trailing)) {
          routes[trailing] = entry;
        }
      }
    });
  }

  return count > 0 ? routes : undefined;
}

function extractPathAndQueryFast(rawUrl: string): {
  path: string;
  queryIndex: number;
} {
  let slashStart: number;
  if (rawUrl.charCodeAt(0) === 47) {
    slashStart = 0;
  } else if (
    rawUrl.charCodeAt(0) === 104 &&
    rawUrl.charCodeAt(4) === 58 &&
    rawUrl.charCodeAt(5) === 47 &&
    rawUrl.charCodeAt(6) === 47
  ) {
    slashStart = rawUrl.indexOf('/', 7);
  } else if (
    rawUrl.charCodeAt(0) === 104 &&
    rawUrl.charCodeAt(5) === 58 &&
    rawUrl.charCodeAt(6) === 47 &&
    rawUrl.charCodeAt(7) === 47
  ) {
    slashStart = rawUrl.indexOf('/', 8);
  } else {
    const schemeEnd = rawUrl.indexOf('://');
    slashStart =
      schemeEnd !== -1
        ? rawUrl.indexOf('/', schemeEnd + 3)
        : rawUrl.indexOf('/');
  }
  const queryIndex = rawUrl.indexOf('?', slashStart === -1 ? 0 : slashStart);
  let path: string;
  if (slashStart === -1) {
    path = '/';
  } else if (queryIndex === -1) {
    path = rawUrl.slice(slashStart);
  } else {
    path =
      slashStart === queryIndex ? '/' : rawUrl.slice(slashStart, queryIndex);
  }
  return { path, queryIndex };
}

function stripHeadResponseBody(
  res: MaybePromise<Response>
): MaybePromise<Response> {
  if (res instanceof Promise) {
    return res.then((r) => {
      if (r.body) void r.body.cancel().catch(() => {});
      return new Response(null, { status: r.status, headers: r.headers });
    });
  }
  if (res.body) void res.body.cancel().catch(() => {});
  return new Response(null, { status: res.status, headers: res.headers });
}

const BUN_SERVE_METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);

export function collectBunServeRoutes(
  router: HybridRouter<RouteDefinition>,
  routeHistory: readonly RouteDefinition[],
  config: PipelineCompileConfig,
  wsRouteHistory: readonly RouteDefinition[]
): BunServeRoutesMap | undefined {
  if (!isBunRuntime) return undefined;

  const { appHooks } = config;
  if (appHooks.request.length > 0 || router.hasMethod.has('ALL')) {
    return undefined;
  }

  const wsPaths = new Set<string>();
  for (let i = 0; i < wsRouteHistory.length; i++) {
    const wsPath = wsRouteHistory[i]!.path;
    if (wsPath.indexOf(':') !== -1 || wsPath.indexOf('*') !== -1) {
      return undefined;
    }
    wsPaths.add(wsPath);
  }

  let hasWildcardRoute = false;
  for (let i = 0; i < routeHistory.length; i++) {
    if (routeHistory[i]!.path.indexOf('*') !== -1) {
      hasWildcardRoute = true;
      break;
    }
  }

  const decoratorKeys = Object.keys(config.decorators);
  const routes: Record<string, Record<string, Response | BunRouteHandler>> = {};
  let count = 0;

  for (let i = 0; i < routeHistory.length; i++) {
    const def = routeHistory[i]!;
    const method = def.method;
    if (!BUN_SERVE_METHODS.has(method)) continue;
    if (def.path.indexOf('*') !== -1) continue;

    const expandedPaths =
      def.path.indexOf('?') !== -1
        ? expandOptionalParams(def.path)
        : [def.path];

    for (let pIdx = 0; pIdx < expandedPaths.length; pIdx++) {
      const path = expandedPaths[pIdx]!;
      if (method === 'GET' && wsPaths.has(path)) continue;
      if (hasWildcardRoute && path.indexOf(':') !== -1) continue;

      const existing = routes[path];
      if (
        existing !== undefined &&
        existing[method] !== undefined &&
        config.onConflict === 'ignore'
      ) {
        continue;
      }

      let entryValue: Response | BunRouteHandler;
      if (
        def.directFetch !== undefined &&
        isBunLiteralResponseReusable(def.handler) &&
        appHooks.error.length === 0 &&
        appHooks.afterResponse.length === 0 &&
        appHooks.mapResponse.length === 0 &&
        appHooks.trace.length === 0
      ) {
        const literalRes = def.directFetch();
        entryValue =
          method === 'HEAD'
            ? new Response(null, {
                status: literalRes.status,
                headers: literalRes.headers,
              })
            : literalRes;
      } else if (def.bunDirectRouteHandler !== undefined) {
        const directFn = def.bunDirectRouteHandler;
        entryValue =
          method === 'HEAD'
            ? (request, nativeServer) =>
                stripHeadResponseBody(directFn(request, nativeServer))
            : directFn;
      } else if (def.compiled !== undefined) {
        const compiled = def.compiled;
        const routePath = def.path;
        const isStaticPath = path.indexOf(':') === -1;
        const staticPath = isStaticPath ? path : undefined;
        const isHead = method === 'HEAD';
        entryValue = (request, nativeServer) => {
          const rawParams = (
            request as { params?: Record<string, string | undefined> }
          ).params;
          const params = rawParams ? { ...rawParams } : EMPTY_PARAMS;
          const ctx = createBunContextFast(
            request,
            routePath,
            staticPath,
            params,
            config.store,
            config.decorators,
            decoratorKeys,
            config.defaultHeaders,
            config.getServer,
            nativeServer
          );
          const out = compiled(ctx);
          return isHead ? stripHeadResponseBody(out) : out;
        };
      } else {
        continue;
      }

      if (existing === undefined) {
        routes[path] = { [method]: entryValue };
      } else {
        existing[method] = entryValue;
      }
      count++;
    }
  }

  return count > 0 ? routes : undefined;
}


