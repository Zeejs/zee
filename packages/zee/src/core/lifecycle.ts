import type { ZeeServer } from '../adapters/types.ts';
import { compileRouteValidators } from '../validation/validator.ts';
import { createContextFast } from './context.ts';
import {
  formatDefaultErrorResponse,
  getErrorCode,
  NotFoundError,
  ZeeStatusResponse,
} from './error.ts';
import { parseRequestBody } from './parse.ts';
import { makeStaticJsonResponse, mapResponseValue } from './response.ts';
import type { FastRouteMatch, HybridRouter } from './router.ts';
import type {
  AfterResponseHook,
  BodyParseMode,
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
}

export interface RouteDefinition {
  method: string;
  path: string;
  handler: unknown;
  hooks: Partial<LifeCycleStore>;
  options: InternalRouteOptions;
  pluginKey?: string;
  compiled?: (ctx: ZeeContext<any, any, any, any>) => MaybePromise<Response>;
  directFetch?: () => Response;
  nodeDirect?: NodeDirectPayload;
}

export interface PipelineCompileConfig {
  store: Record<string, unknown>;
  decorators: Record<string, unknown>;
  defaultHeaders?: Record<string, string>;
  cookieDefaults?: CookieOptions;
  maxBodySize: number;
  isProduction: boolean;
  customErrors: Map<Function, string>;
  appHooks: LifeCycleStore;
  getServer: () => ZeeServer | null;
}

const SHARED_CLEAN_SET: SetContext = {
  status: 200,
  headers: {},
  cookie: {},
};

const EMPTY_PARAMS: Record<string, string | undefined> = {};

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
    const res = mapResponseValue(rawValue, ctx.set, cookieDefaults);
    if (traces.length > 0) {
      emitTrace(traces, 'mapResponse', routePath, performance.now() - start);
    }
    return res;
  }

  const mapCtx = ctx as unknown as ZeeContext<any, any, any, any> & {
    responseValue: unknown;
  };
  mapCtx.responseValue = rawValue;

  let i = 0;
  const step = (): MaybePromise<Response> => {
    while (i < mapResponseHooks.length) {
      const res = mapResponseHooks[i++]!(mapCtx);
      if (res instanceof Promise) {
        return res.then((resolved) => {
          if (resolved instanceof Response) {
            if (traces.length > 0) {
              emitTrace(traces, 'mapResponse', routePath, performance.now() - start);
            }
            return resolved;
          }
          return step();
        });
      }
      if (res instanceof Response) {
        if (traces.length > 0) {
          emitTrace(traces, 'mapResponse', routePath, performance.now() - start);
        }
        return res;
      }
    }
    const finalRes = mapResponseValue(rawValue, ctx.set, cookieDefaults);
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
  if (config.defaultHeaders) {
    const entries = Object.entries(config.defaultHeaders);
    if (entries.length > 0) headers = entries;
  }

  return { status, body, contentType, headers };
}

function createStaticLiteralBuilder(
  handler: unknown,
  config: PipelineCompileConfig
): () => Response {
  // On Bun, prebuilt.clone() executes in ~3.2M rps natively.
  // On Node/Undici, Response.clone() tees a stream; constructing fresh Response with cached Headers is 2x faster.
  if (!isBunRuntime && !config.defaultHeaders) {
    if (typeof handler === 'string') {
      return () => mapResponseValue(handler, SHARED_CLEAN_SET, config.cookieDefaults);
    }
    if (handler === null || handler === undefined) {
      return () => mapResponseValue(null, SHARED_CLEAN_SET, config.cookieDefaults);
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
    return (ctx) => {
      try {
        const result = isFnHandler
          ? (handler as (c: typeof ctx) => MaybePromise<unknown>)(ctx)
          : handler;
        if (result instanceof Promise) {
          return result.then(
            (val) => mapResponseValue(val, ctx.set, config.cookieDefaults),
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
        return mapResponseValue(result, ctx.set, config.cookieDefaults);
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
                ? r.then((v) => mapResponseValue(v, ctx.set, config.cookieDefaults))
                : mapResponseValue(r, ctx.set, config.cookieDefaults);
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
            (v) => mapResponseValue(v, ctx.set, config.cookieDefaults),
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
        return mapResponseValue(r, ctx.set, config.cookieDefaults);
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
        const vRes = validators!.validateResponse(code, rawVal.response);
        if (vRes instanceof Promise) {
          return vRes.then((validated) =>
            runFinalize(ctx, new ZeeStatusResponse(code, validated))
          );
        }
        return runFinalize(ctx, new ZeeStatusResponse(code, vRes));
      }
      const vRes = validators!.validateResponse(ctx.set.status, rawVal);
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
      (parseMode !== 'auto' ||
        (ctx.request.body !== null && ctx.request.headers.has('content-type')))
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
): (request: Request) => MaybePromise<Response> {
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
    queryIndex: number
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
          config.getServer()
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
        config.getServer()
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
      config.getServer()
    );

    return store.compiled!(ctx);
  };

  if (!hasRequestHooks) {
    return (request: Request): MaybePromise<Response> => {
      const rawUrl = request.url;
      const schemeEnd = rawUrl.indexOf('://');
      const slashStart =
        schemeEnd !== -1
          ? rawUrl.indexOf('/', schemeEnd + 3)
          : rawUrl.indexOf('/');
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
            config.getServer()
          );
          return store.compiled!(ctx);
        }
      }

      return dispatchMatched(request, path, queryIndex);
    };
  }

  return (request: Request): MaybePromise<Response> => {
    const rawUrl = request.url;
    const schemeEnd = rawUrl.indexOf('://');
    const slashStart =
      schemeEnd !== -1
        ? rawUrl.indexOf('/', schemeEnd + 3)
        : rawUrl.indexOf('/');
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
      config.getServer()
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
      return dispatchMatched(request, path, queryIndex);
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
