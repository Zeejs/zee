import { AsyncLocalStorage } from 'node:async_hooks';
import { Zee, type HookScope, type TraceRecord } from '@zee-js/zee';

/* -------------------------------------------------------------------------- */
/* 1. Request ID Plugin                                                        */
/* -------------------------------------------------------------------------- */

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface RequestIdOptions<Scope extends HookScope = 'global'> {
  headerName?: string;
  generator?: () => string;
  trustIncoming?: boolean;
  scope?: Scope;
  seed?: unknown;
}

export function requestId<const Scope extends HookScope = 'global'>(
  options: RequestIdOptions<Scope> = {}
) {
  const headerName = (options.headerName ?? 'x-request-id').toLowerCase();
  const generate = options.generator ?? (() => globalThis.crypto.randomUUID());
  const trustIncoming = options.trustIncoming ?? true;
  const scope = (options.scope ?? 'global') as Scope;
  const idMap = new WeakMap<Request, string>();

  const getOrCreateId = (request: Request): string => {
    let id = idMap.get(request);
    if (id !== undefined) return id;
    if (trustIncoming) {
      const incoming = request.headers.get(headerName);
      if (incoming && SAFE_REQUEST_ID_RE.test(incoming)) {
        id = incoming;
      }
    }
    if (!id) {
      id = generate();
    }
    idMap.set(request, id);
    return id;
  };

  return new Zee({
    name: '@zee-js/observability-request-id',
    seed: options.seed ?? { headerName, trustIncoming, scope },
  })
    .derive(
      (ctx) => {
        const id = getOrCreateId(ctx.request);
        ctx.set.headers[headerName] = id;
        return { requestId: id };
      },
      { scope }
    )
    .onMapResponse(
      (ctx) => {
        if (ctx.set.headers[headerName] === undefined) {
          ctx.set.headers[headerName] = getOrCreateId(ctx.request);
        }
        return undefined;
      },
      { scope }
    );
}

/* -------------------------------------------------------------------------- */
/* 2. Structured Logger Plugin                                                 */
/* -------------------------------------------------------------------------- */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface LogEntry {
  timestamp: string;
  level: Exclude<LogLevel, 'silent'>;
  method: string;
  path: string;
  route: string;
  status: number;
  durationMs: number;
  requestId?: string;
  headers?: Record<string, string>;
  error?: string;
}

export interface LoggerOptions {
  level?: LogLevel;
  includeHeaders?: boolean;
  redactHeaders?: string[];
  sink?: (entry: LogEntry) => void;
  scope?: HookScope;
  seed?: unknown;
}

const DEFAULT_REDACTED = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'proxy-authorization',
]);

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export function redactHeaders(
  headers: Headers,
  sensitive: Set<string>
): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    out[lower] = sensitive.has(lower) ? '[REDACTED]' : value;
  });
  return out;
}

export function logger<const Scope extends HookScope = 'global'>(
  options: LoggerOptions & { scope?: Scope } = {}
) {
  const minLevel = options.level ?? 'info';
  const minWeight = LEVEL_WEIGHT[minLevel];
  const scope = (options.scope ?? 'global') as Scope;
  const includeHeaders = options.includeHeaders ?? false;
  const sensitive = new Set(DEFAULT_REDACTED);
  if (options.redactHeaders) {
    for (const h of options.redactHeaders) sensitive.add(h.toLowerCase());
  }
  const sink =
    options.sink ??
    ((entry: LogEntry) => {
      console.log(JSON.stringify(entry));
    });

  const startTimes = new WeakMap<Request, number>();
  const errorMessages = new WeakMap<Request, string>();

  const emit = (
    level: Exclude<LogLevel, 'silent'>,
    entry: LogEntry
  ) => {
    if (LEVEL_WEIGHT[level] < minWeight) return;
    sink(entry);
  };

  return new Zee({
    name: '@zee-js/observability-logger',
    seed: options.seed ?? { level: minLevel, includeHeaders, scope },
  })
    .onRequest(
      ({ request }) => {
        startTimes.set(request, performance.now());
        return undefined;
      },
      { scope }
    )
    .onError(
      ({ request, error }) => {
        errorMessages.set(
          request,
          error instanceof Error ? error.message : String(error)
        );
        return undefined;
      },
      { scope }
    )
    .onAfterResponse(
      (ctx) => {
        const started = startTimes.get(ctx.request);
        const durationMs =
          started !== undefined
            ? Number((performance.now() - started).toFixed(3))
            : 0;
        const status = ctx.response.status;
        const errMsg = errorMessages.get(ctx.request);
        const level: Exclude<LogLevel, 'silent'> =
          status >= 500 || errMsg !== undefined
            ? 'error'
            : status >= 400
              ? 'warn'
              : 'info';

        const recId =
          (ctx as Record<string, unknown>).requestId as string | undefined ??
          ctx.response.headers.get('x-request-id') ??
          undefined;

        const entry: LogEntry = {
          timestamp: new Date().toISOString(),
          level,
          method: ctx.request.method,
          path: ctx.path,
          route: ctx.route,
          status,
          durationMs,
        };
        if (recId !== undefined) entry.requestId = recId;
        if (includeHeaders) {
          entry.headers = redactHeaders(ctx.request.headers, sensitive);
        }
        if (errMsg !== undefined) entry.error = errMsg;

        emit(level, entry);
      },
      { scope }
    );
}

/* -------------------------------------------------------------------------- */
/* 3. Server-Timing Header Plugin (app.trace() Integration)                    */
/* -------------------------------------------------------------------------- */

export interface ServerTimingOptions<Scope extends HookScope = 'global'> {
  includeTotal?: boolean;
  scope?: Scope;
  seed?: unknown;
}

export function serverTiming<const Scope extends HookScope = 'global'>(
  options: ServerTimingOptions<Scope> = {}
) {
  const scope = (options.scope ?? 'global') as Scope;
  const includeTotal = options.includeTotal ?? true;
  const reqTimings = new WeakMap<Request, Array<{ name: string; dur: number }>>();
  const reqStarts = new WeakMap<Request, number>();
  const requestAls = new AsyncLocalStorage<Request>();
  let fallbackRequest: Request | null = null;

  const initRequestTiming = (request: Request) => {
    fallbackRequest = request;
    requestAls.enterWith(request);
    if (!reqStarts.has(request)) {
      reqStarts.set(request, performance.now());
      reqTimings.set(request, []);
    }
  };

  return new Zee({
    name: '@zee-js/observability-server-timing',
    seed: options.seed ?? { includeTotal, scope },
  })
    .onRequest(
      ({ request }) => {
        initRequestTiming(request);
        return undefined;
      },
      { scope }
    )
    .onTransform(
      (ctx) => {
        if (requestAls.getStore() !== ctx.request) {
          initRequestTiming(ctx.request);
        }
      },
      { scope }
    )
    .trace(
      (record: TraceRecord) => {
        const req = requestAls.getStore() ?? fallbackRequest;
        if (!req) return;
        const list = reqTimings.get(req);
        if (list) {
          list.push({
            name: record.event,
            dur: Number(record.durationMs.toFixed(2)),
          });
        }
      },
      { scope }
    )
    .onMapResponse(
      (ctx) => {
        const list = reqTimings.get(ctx.request);
        const start = reqStarts.get(ctx.request);
        const parts: string[] = [];
        if (list) {
          for (let i = 0; i < list.length; i++) {
            const item = list[i]!;
            parts.push(`${item.name};dur=${item.dur}`);
          }
        }
        if (includeTotal && start !== undefined) {
          parts.push(`total;dur=${(performance.now() - start).toFixed(2)}`);
        }
        if (parts.length > 0) {
          ctx.set.headers['server-timing'] = parts.join(', ');
        }
        if (fallbackRequest === ctx.request) {
          fallbackRequest = null;
        }
        return undefined;
      },
      { scope }
    );
}

export * from './otel.ts';
export * from './prometheus.ts';
export * from './health.ts';
