import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Zee,
  ZeeStatusResponse,
  type HookScope,
  type TraceRecord,
} from '@zee-js/zee';

const TRACEPARENT_RE =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';
const CONTROL_CHAR_RE = /[\r\n\0]/;

const DEFAULT_DURATION_BUCKETS_MS = [
  0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000,
];

export interface OtlpKeyValue {
  key: string;
  value:
    | { stringValue: string }
    | { intValue: string }
    | { doubleValue: number }
    | { boolValue: boolean };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  status: {
    code: number;
    message?: string;
  };
}

export interface OtlpExportTracePayload {
  resourceSpans: Array<{
    resource: { attributes: OtlpKeyValue[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: OtlpSpan[];
    }>;
  }>;
}

export interface OtlpMetric {
  name: string;
  description?: string;
  unit?: string;
  sum?: {
    aggregationTemporality: number;
    isMonotonic: boolean;
    dataPoints: Array<{
      attributes: OtlpKeyValue[];
      startTimeUnixNano: string;
      timeUnixNano: string;
      asInt: string;
    }>;
  };
  histogram?: {
    aggregationTemporality: number;
    dataPoints: Array<{
      attributes: OtlpKeyValue[];
      startTimeUnixNano: string;
      timeUnixNano: string;
      count: string;
      sum: number;
      bucketCounts: string[];
      explicitBounds: number[];
    }>;
  };
}

export interface OtlpExportMetricsPayload {
  resourceMetrics: Array<{
    resource: { attributes: OtlpKeyValue[] };
    scopeMetrics: Array<{
      scope: { name: string; version: string };
      metrics: OtlpMetric[];
    }>;
  }>;
}

export interface TraceContextInfo {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly traceFlags: string;
  readonly traceparent: string;
}

export interface OtelOptions<Scope extends HookScope = 'global'> {
  /** Logical service name reported in OTLP `service.name` resource attribute */
  serviceName?: string;
  /** Optional service version (`service.version`) */
  serviceVersion?: string;
  /** Base OTLP/HTTP collector URL (e.g. `http://localhost:4318`) */
  endpoint?: string;
  /** Override traces endpoint (defaults to `${endpoint}/v1/traces`) */
  tracesEndpoint?: string;
  /** Override metrics endpoint (defaults to `${endpoint}/v1/metrics`) */
  metricsEndpoint?: string;
  /** Extra headers sent with OTLP HTTP POST requests (e.g. Authorization) */
  headers?: Record<string, string>;
  /** Extra resource attributes */
  resourceAttributes?: Record<string, string | number | boolean>;
  /** Export traces (default: true) */
  exportTraces?: boolean;
  /** Export OTLP metrics (default: true) */
  exportMetrics?: boolean;
  /** Inject `traceparent` header into HTTP responses (default: true) */
  propagateTraceparent?: boolean;
  /** Periodic flush interval in ms (default: 5000, set 0 to disable timer) */
  flushIntervalMs?: number;
  /** Maximum spans per OTLP batch (default: 256) */
  maxBatchSize?: number;
  /** Bounded span queue limit to prevent memory exhaustion (default: 4096) */
  maxQueueSize?: number;
  /** HTTP timeout for collector requests in ms (default: 5000) */
  timeoutMs?: number;
  /** Paths excluded from trace/metric capture */
  ignorePaths?: string[];
  /** Custom trace batch sink/hook (invoked in addition to or instead of HTTP fetch) */
  onExportTraces?: (payload: OtlpExportTracePayload) => Promise<void> | void;
  /** Custom metrics batch sink/hook */
  onExportMetrics?: (payload: OtlpExportMetricsPayload) => Promise<void> | void;
  /** Custom fetch implementation for tests or custom transports */
  fetchImpl?: typeof fetch;
  /** Hook scope (default: 'global') */
  scope?: Scope;
  /** Optional deduplication seed */
  seed?: unknown;
}

export interface OtelExporterHandle {
  flush(): Promise<void>;
  buildTracePayload(): OtlpExportTracePayload | null;
  buildMetricsPayload(): OtlpExportMetricsPayload | null;
  stats(): {
    queuedSpans: number;
    exportedSpans: number;
    droppedSpans: number;
    exportedMetricsBatches: number;
    lastExportError: string | null;
  };
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  // Guarantee non-zero IDs per W3C Trace Context spec
  let allZero = true;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) {
      allZero = false;
      break;
    }
  }
  if (allZero) bytes[bytes.length - 1] = 1;
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function msToUnixNano(epochMs: number): string {
  const wholeMs = Math.floor(epochMs);
  const fracNs = Math.max(0, Math.round((epochMs - wholeMs) * 1_000_000));
  return String(BigInt(wholeMs) * 1_000_000n + BigInt(fracNs));
}

function validateCollectorUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid OTLP collector URL protocol "${parsed.protocol}": only http: and https: are supported`
    );
  }
  return parsed.toString();
}

function sanitizeExportHeaders(
  headers: Record<string, string> | undefined
): Record<string, string> {
  const out: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    if (CONTROL_CHAR_RE.test(k) || CONTROL_CHAR_RE.test(v)) {
      throw new Error(`Invalid control characters in OTLP header "${k}"`);
    }
    out[k.toLowerCase()] = v;
  }
  return out;
}

function toOtlpAttr(
  key: string,
  val: string | number | boolean
): OtlpKeyValue {
  if (typeof val === 'string') {
    return { key, value: { stringValue: val } };
  }
  if (typeof val === 'boolean') {
    return { key, value: { boolValue: val } };
  }
  if (Number.isInteger(val)) {
    return { key, value: { intValue: String(val) } };
  }
  return { key, value: { doubleValue: val } };
}

export function parseTraceparent(header: string | null): {
  traceId: string;
  parentSpanId: string;
  traceFlags: string;
} | null {
  if (!header) return null;
  const trimmed = header.trim();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) return null;
  const version = match[1]!.toLowerCase();
  const traceId = match[2]!.toLowerCase();
  const parentSpanId = match[3]!.toLowerCase();
  const traceFlags = match[4]!.toLowerCase();
  if (
    version === 'ff' ||
    traceId === ZERO_TRACE_ID ||
    parentSpanId === ZERO_SPAN_ID
  ) {
    return null;
  }
  return { traceId, parentSpanId, traceFlags };
}

interface ActiveRequestTrace {
  traceId: string;
  rootSpanId: string;
  parentSpanId?: string;
  traceFlags: string;
  method: string;
  path: string;
  route: string;
  startEpochMs: number;
  startPerfMs: number;
  stageCursorPerfMs: number;
  statusCode: number;
  hadError: boolean;
  errorMessage?: string;
  ignored: boolean;
  finalized: boolean;
}

interface HistogramAgg {
  attributes: OtlpKeyValue[];
  count: number;
  sum: number;
  buckets: number[];
}

export function createOtlpExporter(
  options: OtelOptions<any> = {}
): {
  handle: OtelExporterHandle;
  recordSpan: (span: OtlpSpan) => void;
  recordRequestMetric: (
    method: string,
    route: string,
    statusCode: number,
    durationMs: number
  ) => void;
  recordStageMetric: (
    stage: string,
    route: string,
    durationMs: number
  ) => void;
  startTimer: () => void;
  stopTimer: () => void;
} {
  const serviceName = options.serviceName ?? 'zee-service';
  const serviceVersion = options.serviceVersion ?? '0.2.0';
  const maxBatchSize = Math.max(1, Math.floor(options.maxBatchSize ?? 256));
  const maxQueueSize = Math.max(
    maxBatchSize,
    Math.floor(options.maxQueueSize ?? 4096)
  );
  const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? 5000));
  const flushIntervalMs = Math.max(
    0,
    Math.floor(options.flushIntervalMs ?? 5000)
  );
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const baseEndpoint = options.endpoint
    ? options.endpoint.replace(/\/+$/, '')
    : undefined;
  const tracesEndpoint = options.tracesEndpoint
    ? validateCollectorUrl(options.tracesEndpoint)
    : baseEndpoint
      ? validateCollectorUrl(`${baseEndpoint}/v1/traces`)
      : undefined;
  const metricsEndpoint = options.metricsEndpoint
    ? validateCollectorUrl(options.metricsEndpoint)
    : baseEndpoint
      ? validateCollectorUrl(`${baseEndpoint}/v1/metrics`)
      : undefined;

  const exportHeaders = sanitizeExportHeaders(options.headers);
  const resourceAttributes: OtlpKeyValue[] = [
    toOtlpAttr('service.name', serviceName),
    toOtlpAttr('service.version', serviceVersion),
    toOtlpAttr('telemetry.sdk.name', '@zee-js/observability'),
  ];
  if (options.resourceAttributes) {
    for (const [k, v] of Object.entries(options.resourceAttributes)) {
      resourceAttributes.push(toOtlpAttr(k, v));
    }
  }

  const startEpochNano = msToUnixNano(Date.now());
  const spanQueue: OtlpSpan[] = [];
  let exportedSpans = 0;
  let droppedSpans = 0;
  let exportedMetricsBatches = 0;
  let lastExportError: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const reqCounts = new Map<string, { attrs: OtlpKeyValue[]; count: number }>();
  const reqDurations = new Map<string, HistogramAgg>();
  const stageDurations = new Map<string, HistogramAgg>();

  const recordHistogram = (
    map: Map<string, HistogramAgg>,
    key: string,
    attrs: OtlpKeyValue[],
    valueMs: number
  ) => {
    let agg = map.get(key);
    if (!agg) {
      agg = {
        attributes: attrs,
        count: 0,
        sum: 0,
        buckets: new Array(DEFAULT_DURATION_BUCKETS_MS.length + 1).fill(0),
      };
      map.set(key, agg);
    }
    agg.count++;
    agg.sum += valueMs;
    for (let i = 0; i < DEFAULT_DURATION_BUCKETS_MS.length; i++) {
      if (valueMs <= DEFAULT_DURATION_BUCKETS_MS[i]!) {
        agg.buckets[i]!++;
      }
    }
    agg.buckets[DEFAULT_DURATION_BUCKETS_MS.length]!++;
  };

  const buildTracePayloadFrom = (batch: OtlpSpan[]): OtlpExportTracePayload | null => {
    if (batch.length === 0) return null;
    return {
      resourceSpans: [
        {
          resource: { attributes: resourceAttributes },
          scopeSpans: [
            {
              scope: { name: '@zee-js/observability', version: '0.2.0' },
              spans: batch,
            },
          ],
        },
      ],
    };
  };

  const buildMetricsPayload = (): OtlpExportMetricsPayload | null => {
    if (
      reqCounts.size === 0 &&
      reqDurations.size === 0 &&
      stageDurations.size === 0
    ) {
      return null;
    }
    const nowNano = msToUnixNano(Date.now());
    const metrics: OtlpMetric[] = [];

    if (reqCounts.size > 0) {
      metrics.push({
        name: 'http.server.requests.total',
        description: 'Total HTTP requests processed by Zee',
        unit: '1',
        sum: {
          aggregationTemporality: 2,
          isMonotonic: true,
          dataPoints: Array.from(reqCounts.values(), (entry) => ({
            attributes: entry.attrs,
            startTimeUnixNano: startEpochNano,
            timeUnixNano: nowNano,
            asInt: String(entry.count),
          })),
        },
      });
    }

    if (reqDurations.size > 0) {
      metrics.push({
        name: 'http.server.request.duration',
        description: 'HTTP request duration in milliseconds',
        unit: 'ms',
        histogram: {
          aggregationTemporality: 2,
          dataPoints: Array.from(reqDurations.values(), (agg) => ({
            attributes: agg.attributes,
            startTimeUnixNano: startEpochNano,
            timeUnixNano: nowNano,
            count: String(agg.count),
            sum: Number(agg.sum.toFixed(3)),
            bucketCounts: agg.buckets.map(String),
            explicitBounds: DEFAULT_DURATION_BUCKETS_MS,
          })),
        },
      });
    }

    if (stageDurations.size > 0) {
      metrics.push({
        name: 'zee.lifecycle.stage.duration',
        description: 'Zee pipeline stage execution duration from app.trace()',
        unit: 'ms',
        histogram: {
          aggregationTemporality: 2,
          dataPoints: Array.from(stageDurations.values(), (agg) => ({
            attributes: agg.attributes,
            startTimeUnixNano: startEpochNano,
            timeUnixNano: nowNano,
            count: String(agg.count),
            sum: Number(agg.sum.toFixed(3)),
            bucketCounts: agg.buckets.map(String),
            explicitBounds: DEFAULT_DURATION_BUCKETS_MS,
          })),
        },
      });
    }

    return {
      resourceMetrics: [
        {
          resource: { attributes: resourceAttributes },
          scopeMetrics: [
            {
              scope: { name: '@zee-js/observability', version: '0.2.0' },
              metrics,
            },
          ],
        },
      ],
    };
  };

  const postJson = async (url: string, body: unknown): Promise<void> => {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: exportHeaders,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`OTLP export failed with HTTP ${res.status}`);
    }
  };

  const flush = async (): Promise<void> => {
    if (options.exportTraces !== false && spanQueue.length > 0) {
      while (spanQueue.length > 0) {
        const batch = spanQueue.splice(0, maxBatchSize);
        const payload = buildTracePayloadFrom(batch);
        if (!payload) continue;
        try {
          if (options.onExportTraces) {
            await options.onExportTraces(payload);
          }
          if (tracesEndpoint) {
            await postJson(tracesEndpoint, payload);
          }
          exportedSpans += batch.length;
        } catch (err) {
          lastExportError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    if (options.exportMetrics !== false) {
      const metricsPayload = buildMetricsPayload();
      if (metricsPayload) {
        try {
          if (options.onExportMetrics) {
            await options.onExportMetrics(metricsPayload);
          }
          if (metricsEndpoint) {
            await postJson(metricsEndpoint, metricsPayload);
          }
          exportedMetricsBatches++;
        } catch (err) {
          lastExportError = err instanceof Error ? err.message : String(err);
        }
      }
    }
  };

  const startTimer = () => {
    if (timer !== null || flushIntervalMs <= 0) return;
    timer = setInterval(() => {
      void flush();
    }, flushIntervalMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
  };

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  return {
    recordSpan(span: OtlpSpan) {
      if (options.exportTraces === false) return;
      if (spanQueue.length >= maxQueueSize) {
        spanQueue.shift();
        droppedSpans++;
      }
      spanQueue.push(span);
    },
    recordRequestMetric(method, route, statusCode, durationMs) {
      if (options.exportMetrics === false) return;
      const attrs: OtlpKeyValue[] = [
        toOtlpAttr('http.request.method', method),
        toOtlpAttr('http.route', route),
        toOtlpAttr('http.response.status_code', statusCode),
      ];
      const key = `${method}\0${route}\0${statusCode}`;
      const prev = reqCounts.get(key);
      if (prev) {
        prev.count++;
      } else {
        reqCounts.set(key, { attrs, count: 1 });
      }
      recordHistogram(reqDurations, key, attrs, durationMs);
    },
    recordStageMetric(stage, route, durationMs) {
      if (options.exportMetrics === false) return;
      const attrs: OtlpKeyValue[] = [
        toOtlpAttr('zee.stage', stage),
        toOtlpAttr('http.route', route),
      ];
      recordHistogram(stageDurations, `${stage}\0${route}`, attrs, durationMs);
    },
    startTimer,
    stopTimer,
    handle: {
      flush,
      buildTracePayload: () => buildTracePayloadFrom(spanQueue.slice()),
      buildMetricsPayload,
      stats: () => ({
        queuedSpans: spanQueue.length,
        exportedSpans,
        droppedSpans,
        exportedMetricsBatches,
        lastExportError,
      }),
    },
  };
}

/**
 * OpenTelemetry (OTLP/HTTP JSON) traces & metrics plugin driven by Zee's
 * `app.trace()` stage hooks and request lifecycle.
 */
export function otel<const Scope extends HookScope = 'global'>(
  options: OtelOptions<Scope> = {}
) {
  const scope = (options.scope ?? 'global') as Scope;
  const propagateTraceparent = options.propagateTraceparent ?? true;
  const ignoreSet = new Set(options.ignorePaths ?? []);
  const exporter = createOtlpExporter(options);

  const reqTraces = new WeakMap<Request, ActiveRequestTrace>();
  const requestAls = new AsyncLocalStorage<Request>();
  let fallbackRequest: Request | null = null;

  const ensureRequestTrace = (
    request: Request,
    path: string,
    route: string
  ): ActiveRequestTrace => {
    fallbackRequest = request;
    requestAls.enterWith(request);

    let state = reqTraces.get(request);
    if (!state) {
      const parsedParent = parseTraceparent(request.headers.get('traceparent'));
      const nowPerf = performance.now();
      state = {
        traceId: parsedParent?.traceId ?? randomHex(16),
        rootSpanId: randomHex(8),
        parentSpanId: parsedParent?.parentSpanId,
        traceFlags: parsedParent?.traceFlags ?? '01',
        method: request.method,
        path,
        route,
        startEpochMs: Date.now(),
        startPerfMs: nowPerf,
        stageCursorPerfMs: nowPerf,
        statusCode: 200,
        hadError: false,
        ignored: ignoreSet.has(path),
        finalized: false,
      };
      reqTraces.set(request, state);
    } else if (route) {
      state.route = route;
    }
    return state;
  };

  const resolveStatusCode = (
    rawValue: unknown,
    fallbackStatus: number
  ): number => {
    if (rawValue instanceof Response) return rawValue.status;
    if (rawValue instanceof ZeeStatusResponse) return rawValue.code;
    return fallbackStatus;
  };

  const finalizeRootSpan = (
    request: Request,
    state: ActiveRequestTrace,
    statusCode: number
  ) => {
    if (state.finalized) return;
    state.finalized = true;
    if (fallbackRequest === request) {
      fallbackRequest = null;
    }
    if (state.ignored) return;

    state.statusCode = statusCode;
    const totalMs = Math.max(0, performance.now() - state.startPerfMs);
    const endEpochMs = state.startEpochMs + totalMs;

    const span: OtlpSpan = {
      traceId: state.traceId,
      spanId: state.rootSpanId,
      parentSpanId: state.parentSpanId,
      name: `${state.method} ${state.route || state.path}`,
      kind: 2, // SPAN_KIND_SERVER
      startTimeUnixNano: msToUnixNano(state.startEpochMs),
      endTimeUnixNano: msToUnixNano(endEpochMs),
      attributes: [
        toOtlpAttr('http.request.method', state.method),
        toOtlpAttr('url.path', state.path),
        toOtlpAttr('http.route', state.route || state.path),
        toOtlpAttr('http.response.status_code', statusCode),
      ],
      status:
        state.hadError || statusCode >= 500
          ? {
              code: 2, // STATUS_CODE_ERROR
              message: state.errorMessage ?? `HTTP ${statusCode}`,
            }
          : { code: 1 }, // STATUS_CODE_OK
    };

    exporter.recordSpan(span);
    exporter.recordRequestMetric(
      state.method,
      state.route || state.path,
      statusCode,
      totalMs
    );
  };

  return new Zee({
    name: '@zee-js/observability-otel',
    seed: options.seed ?? {
      serviceName: options.serviceName ?? 'zee-service',
      endpoint: options.endpoint ?? null,
      tracesEndpoint: options.tracesEndpoint ?? null,
      metricsEndpoint: options.metricsEndpoint ?? null,
      scope,
    },
  })
    .decorate('otel', exporter.handle)
    .onStart(() => {
      exporter.startTimer();
    })
    .onStop(async () => {
      exporter.stopTimer();
      await exporter.handle.flush();
    })
    .onRequest(
      ({ request, path }) => {
        ensureRequestTrace(request, path, path);
        return undefined;
      },
      { scope }
    )
    .derive(
      (ctx) => {
        const state = ensureRequestTrace(ctx.request, ctx.path, ctx.route);
        const traceContext: TraceContextInfo = {
          traceId: state.traceId,
          spanId: state.rootSpanId,
          parentSpanId: state.parentSpanId,
          traceFlags: state.traceFlags,
          traceparent: `00-${state.traceId}-${state.rootSpanId}-${state.traceFlags}`,
        };
        if (propagateTraceparent) {
          ctx.set.headers['traceparent'] = traceContext.traceparent;
        }
        return { traceContext };
      },
      { scope }
    )
    .onError(
      ({ request, error }) => {
        const state = reqTraces.get(request);
        if (state) {
          state.hadError = true;
          state.errorMessage =
            error instanceof Error ? error.message : String(error);
        }
        return undefined;
      },
      { scope }
    )
    .trace(
      (record: TraceRecord) => {
        const req = requestAls.getStore() ?? fallbackRequest;
        if (!req) return;
        const state = reqTraces.get(req);
        if (!state || state.ignored) return;

        const dur = Math.max(0, record.durationMs);
        const nowPerf = performance.now();
        const spanEndPerf = Math.max(state.startPerfMs, nowPerf);
        const spanStartPerf = Math.max(
          state.startPerfMs,
          spanEndPerf - dur
        );
        const startEpochMs =
          state.startEpochMs + (spanStartPerf - state.startPerfMs);
        const endEpochMs =
          state.startEpochMs + (spanEndPerf - state.startPerfMs);

        exporter.recordSpan({
          traceId: state.traceId,
          spanId: randomHex(8),
          parentSpanId: state.rootSpanId,
          name: `zee.${record.event}`,
          kind: 1, // SPAN_KIND_INTERNAL
          startTimeUnixNano: msToUnixNano(startEpochMs),
          endTimeUnixNano: msToUnixNano(endEpochMs),
          attributes: [
            toOtlpAttr('zee.stage', record.event),
            toOtlpAttr('http.route', record.route || state.route),
            toOtlpAttr('zee.duration_ms', Number(dur.toFixed(3))),
          ],
          status:
            record.event === 'error'
              ? { code: 2, message: state.errorMessage ?? 'Pipeline error' }
              : { code: 1 },
        });
        exporter.recordStageMetric(
          record.event,
          record.route || state.route,
          dur
        );
      },
      { scope }
    )
    .onMapResponse(
      (ctx) => {
        const state = ensureRequestTrace(ctx.request, ctx.path, ctx.route);
        if (propagateTraceparent && !ctx.set.headers['traceparent']) {
          ctx.set.headers['traceparent'] =
            `00-${state.traceId}-${state.rootSpanId}-${state.traceFlags}`;
        }
        const status = resolveStatusCode(
          (ctx as { responseValue?: unknown }).responseValue,
          ctx.set.status
        );
        finalizeRootSpan(ctx.request, state, status);
        return undefined;
      },
      { scope }
    )
    .onAfterResponse(
      (ctx) => {
        const state = reqTraces.get(ctx.request);
        if (state && !state.finalized) {
          finalizeRootSpan(ctx.request, state, ctx.response.status);
        }
      },
      { scope }
    );
}

/** Alias for `otel` */
export const opentelemetry = otel;
