import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Zee,
  ZeeStatusResponse,
  type HookScope,
  type TraceRecord,
} from '@zee-js/zee';

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const DEFAULT_PROM_BUCKETS_SEC = [
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

function escapeLabelValue(val: string): string {
  return val
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const [k, v] = entries[i]!;
    parts.push(`${k}="${escapeLabelValue(v)}"`);
  }
  return `{${parts.join(',')}}`;
}

function seriesKey(labels: Record<string, string>): string {
  const keys = Object.keys(labels).sort();
  let key = '';
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    key += `${k}=${labels[k]}\0`;
  }
  return key;
}

export interface CounterMetric {
  inc(labels?: Record<string, string>, value?: number): void;
}

export interface GaugeMetric {
  set(value: number, labels?: Record<string, string>): void;
  inc(labels?: Record<string, string>, value?: number): void;
  dec(labels?: Record<string, string>, value?: number): void;
}

export interface HistogramMetric {
  observe(value: number, labels?: Record<string, string>): void;
}

export interface PrometheusRegistry {
  counter(name: string, help: string): CounterMetric;
  gauge(name: string, help: string): GaugeMetric;
  histogram(name: string, help: string, buckets?: number[]): HistogramMetric;
  render(): string;
  reset(): void;
}

interface StoredCounter {
  kind: 'counter';
  name: string;
  help: string;
  series: Map<string, { labels: Record<string, string>; value: number }>;
}

interface StoredGauge {
  kind: 'gauge';
  name: string;
  help: string;
  series: Map<string, { labels: Record<string, string>; value: number }>;
}

interface StoredHistogram {
  kind: 'histogram';
  name: string;
  help: string;
  buckets: number[];
  series: Map<
    string,
    {
      labels: Record<string, string>;
      counts: number[];
      sum: number;
      total: number;
    }
  >;
}

type StoredMetric = StoredCounter | StoredGauge | StoredHistogram;

export function createMetricsRegistry(): PrometheusRegistry {
  const metrics = new Map<string, StoredMetric>();

  const assertName = (name: string) => {
    if (!METRIC_NAME_RE.test(name)) {
      throw new Error(`Invalid Prometheus metric name "${name}"`);
    }
  };

  return {
    counter(name: string, help: string): CounterMetric {
      assertName(name);
      let stored = metrics.get(name);
      if (!stored) {
        stored = { kind: 'counter', name, help, series: new Map() };
        metrics.set(name, stored);
      } else if (stored.kind !== 'counter') {
        throw new Error(`Metric "${name}" already registered as ${stored.kind}`);
      }
      const c = stored;
      return {
        inc(labels = {}, value = 1) {
          if (!Number.isFinite(value) || value < 0) return;
          const k = seriesKey(labels);
          const entry = c.series.get(k);
          if (entry) {
            entry.value += value;
          } else {
            c.series.set(k, { labels: { ...labels }, value });
          }
        },
      };
    },

    gauge(name: string, help: string): GaugeMetric {
      assertName(name);
      let stored = metrics.get(name);
      if (!stored) {
        stored = { kind: 'gauge', name, help, series: new Map() };
        metrics.set(name, stored);
      } else if (stored.kind !== 'gauge') {
        throw new Error(`Metric "${name}" already registered as ${stored.kind}`);
      }
      const g = stored;
      const getOrCreate = (labels: Record<string, string>) => {
        const k = seriesKey(labels);
        let entry = g.series.get(k);
        if (!entry) {
          entry = { labels: { ...labels }, value: 0 };
          g.series.set(k, entry);
        }
        return entry;
      };
      return {
        set(value, labels = {}) {
          if (!Number.isFinite(value)) return;
          getOrCreate(labels).value = value;
        },
        inc(labels = {}, value = 1) {
          if (!Number.isFinite(value)) return;
          getOrCreate(labels).value += value;
        },
        dec(labels = {}, value = 1) {
          if (!Number.isFinite(value)) return;
          getOrCreate(labels).value -= value;
        },
      };
    },

    histogram(
      name: string,
      help: string,
      buckets = DEFAULT_PROM_BUCKETS_SEC
    ): HistogramMetric {
      assertName(name);
      const sortedBuckets = [...buckets].sort((a, b) => a - b);
      let stored = metrics.get(name);
      if (!stored) {
        stored = {
          kind: 'histogram',
          name,
          help,
          buckets: sortedBuckets,
          series: new Map(),
        };
        metrics.set(name, stored);
      } else if (stored.kind !== 'histogram') {
        throw new Error(`Metric "${name}" already registered as ${stored.kind}`);
      }
      const h = stored;
      return {
        observe(value, labels = {}) {
          if (!Number.isFinite(value)) return;
          const k = seriesKey(labels);
          let entry = h.series.get(k);
          if (!entry) {
            entry = {
              labels: { ...labels },
              counts: new Array(h.buckets.length).fill(0),
              sum: 0,
              total: 0,
            };
            h.series.set(k, entry);
          }
          entry.total++;
          entry.sum += value;
          for (let i = 0; i < h.buckets.length; i++) {
            if (value <= h.buckets[i]!) {
              entry.counts[i]!++;
            }
          }
        },
      };
    },

    render(): string {
      const lines: string[] = [];
      for (const m of metrics.values()) {
        lines.push(`# HELP ${m.name} ${m.help}`);
        lines.push(`# TYPE ${m.name} ${m.kind}`);
        if (m.kind === 'counter' || m.kind === 'gauge') {
          for (const s of m.series.values()) {
            lines.push(`${m.name}${formatLabels(s.labels)} ${s.value}`);
          }
        } else {
          for (const s of m.series.values()) {
            for (let i = 0; i < m.buckets.length; i++) {
              lines.push(
                `${m.name}_bucket${formatLabels({ ...s.labels, le: String(m.buckets[i]!) })} ${s.counts[i]!}`
              );
            }
            lines.push(
              `${m.name}_bucket${formatLabels({ ...s.labels, le: '+Inf' })} ${s.total}`
            );
            lines.push(
              `${m.name}_sum${formatLabels(s.labels)} ${Number(s.sum.toFixed(6))}`
            );
            lines.push(`${m.name}_count${formatLabels(s.labels)} ${s.total}`);
          }
        }
      }
      return lines.join('\n') + (lines.length > 0 ? '\n' : '');
    },

    reset(): void {
      for (const m of metrics.values()) {
        m.series.clear();
      }
    },
  };
}

export interface PrometheusMetricsOptions<Scope extends HookScope = 'global'> {
  /** Endpoint path serving Prometheus exposition format (default: '/metrics') */
  path?: string;
  /** Optional custom registry instance */
  registry?: PrometheusRegistry;
  /** Metric name prefix applied to HTTP & Zee metrics (default: '') */
  prefix?: string;
  /** Custom histogram buckets in seconds */
  buckets?: number[];
  /** Include Node/Bun runtime memory & CPU metrics (default: true) */
  includeDefaultMetrics?: boolean;
  /** Ignore self-scrapes of `path` in HTTP counters (default: true) */
  ignoreMetricsPath?: boolean;
  /** Additional paths excluded from HTTP request metrics */
  ignorePaths?: string[];
  /** Optional authorization predicate for protecting `/metrics` */
  authorize?: (request: Request) => boolean | Promise<boolean>;
  /** Hook scope (default: 'global') */
  scope?: Scope;
  /** Optional deduplication seed */
  seed?: unknown;
}

interface PromReqState {
  startPerf: number;
  method: string;
  path: string;
  route: string;
  ignored: boolean;
  counted: boolean;
}

/**
 * Prometheus `/metrics` endpoint plugin driven by Zee lifecycle & `app.trace()` hooks.
 */
export function prometheusMetrics<const Scope extends HookScope = 'global'>(
  options: PrometheusMetricsOptions<Scope> = {}
) {
  const endpointPath = options.path ?? '/metrics';
  const scope = (options.scope ?? 'global') as Scope;
  const registry = options.registry ?? createMetricsRegistry();
  const prefix = options.prefix ?? '';
  const buckets = options.buckets ?? DEFAULT_PROM_BUCKETS_SEC;
  const includeDefault = options.includeDefaultMetrics ?? true;
  const ignoreMetricsPath = options.ignoreMetricsPath ?? true;
  const ignoreSet = new Set(options.ignorePaths ?? []);
  if (ignoreMetricsPath) ignoreSet.add(endpointPath);

  const reqCounter = registry.counter(
    `${prefix}http_requests_total`,
    'Total number of HTTP requests handled'
  );
  const reqDuration = registry.histogram(
    `${prefix}http_request_duration_seconds`,
    'HTTP request latency in seconds',
    buckets
  );
  const inFlightGauge = registry.gauge(
    `${prefix}http_requests_in_flight`,
    'Number of HTTP requests currently in flight'
  );
  const stageDuration = registry.histogram(
    `${prefix}zee_lifecycle_stage_duration_seconds`,
    'Execution duration of Zee lifecycle stages recorded via app.trace()',
    buckets
  );

  const memRss = includeDefault
    ? registry.gauge(
        `${prefix}process_resident_memory_bytes`,
        'Resident set size memory in bytes'
      )
    : null;
  const heapUsed = includeDefault
    ? registry.gauge(
        `${prefix}nodejs_heap_size_used_bytes`,
        'Process heap memory used in bytes'
      )
    : null;
  const heapTotal = includeDefault
    ? registry.gauge(
        `${prefix}nodejs_heap_size_total_bytes`,
        'Process heap memory total in bytes'
      )
    : null;
  const uptimeSec = includeDefault
    ? registry.gauge(
        `${prefix}process_uptime_seconds`,
        'Process uptime in seconds'
      )
    : null;
  const cpuUserSec = includeDefault
    ? registry.gauge(
        `${prefix}process_cpu_user_seconds_total`,
        'Total user CPU time spent in seconds'
      )
    : null;
  const cpuSysSec = includeDefault
    ? registry.gauge(
        `${prefix}process_cpu_system_seconds_total`,
        'Total system CPU time spent in seconds'
      )
    : null;

  const collectRuntimeMetrics = () => {
    if (!includeDefault) return;
    if (typeof process.memoryUsage === 'function') {
      const m = process.memoryUsage();
      memRss?.set(m.rss);
      heapUsed?.set(m.heapUsed);
      heapTotal?.set(m.heapTotal);
    }
    if (typeof process.uptime === 'function') {
      uptimeSec?.set(Number(process.uptime().toFixed(3)));
    }
    if (typeof process.cpuUsage === 'function') {
      const cpu = process.cpuUsage();
      cpuUserSec?.set(Number((cpu.user / 1_000_000).toFixed(6)));
      cpuSysSec?.set(Number((cpu.system / 1_000_000).toFixed(6)));
    }
  };

  const reqStates = new WeakMap<Request, PromReqState>();
  const requestAls = new AsyncLocalStorage<Request>();
  let fallbackRequest: Request | null = null;

  const ensureState = (
    request: Request,
    path: string,
    route: string
  ): PromReqState => {
    fallbackRequest = request;
    requestAls.enterWith(request);
    let st = reqStates.get(request);
    if (!st) {
      const ignored = ignoreSet.has(path);
      st = {
        startPerf: performance.now(),
        method: request.method,
        path,
        route,
        ignored,
        counted: false,
      };
      reqStates.set(request, st);
      if (!ignored) {
        inFlightGauge.inc();
      }
    } else if (route) {
      st.route = route;
    }
    return st;
  };

  const finalizeRequestMetric = (
    request: Request,
    st: PromReqState,
    status: number
  ) => {
    if (st.counted) return;
    st.counted = true;
    if (fallbackRequest === request) {
      fallbackRequest = null;
    }
    if (st.ignored) return;
    inFlightGauge.dec();
    const durationSec = Math.max(0, (performance.now() - st.startPerf) / 1000);
    const routeLabel = st.route || st.path;
    reqCounter.inc({
      method: st.method,
      route: routeLabel,
      status: String(status),
    });
    reqDuration.observe(durationSec, {
      method: st.method,
      route: routeLabel,
    });
  };

  const resolveStatus = (rawValue: unknown, fallback: number): number => {
    if (rawValue instanceof Response) return rawValue.status;
    if (rawValue instanceof ZeeStatusResponse) return rawValue.code;
    return fallback;
  };

  return new Zee({
    name: '@zee-js/observability-prometheus',
    seed: options.seed ?? { path: endpointPath, prefix, includeDefault, scope },
  })
    .decorate('metrics', registry)
    .onRequest(
      ({ request, path }) => {
        ensureState(request, path, path);
        return undefined;
      },
      { scope }
    )
    .onTransform(
      (ctx) => {
        if (requestAls.getStore() !== ctx.request) {
          ensureState(ctx.request, ctx.path, ctx.route);
        }
      },
      { scope }
    )
    .trace(
      (record: TraceRecord) => {
        const req = requestAls.getStore() ?? fallbackRequest;
        if (!req) return;
        const st = reqStates.get(req);
        if (st?.ignored) return;
        const route = record.route || st?.route || st?.path || 'unknown';
        stageDuration.observe(Math.max(0, record.durationMs / 1000), {
          stage: record.event,
          route,
        });
      },
      { scope }
    )
    .onMapResponse(
      (ctx) => {
        const st = ensureState(ctx.request, ctx.path, ctx.route);
        const status = resolveStatus(
          (ctx as { responseValue?: unknown }).responseValue,
          ctx.set.status
        );
        finalizeRequestMetric(ctx.request, st, status);
        return undefined;
      },
      { scope }
    )
    .onAfterResponse(
      (ctx) => {
        const st = reqStates.get(ctx.request);
        if (st && !st.counted) {
          finalizeRequestMetric(ctx.request, st, ctx.response.status);
        }
      },
      { scope }
    )
    .get(endpointPath, async ({ request }) => {
      if (options.authorize) {
        const allowed = await options.authorize(request);
        if (!allowed) {
          return new Response('Unauthorized', { status: 401 });
        }
      }
      collectRuntimeMetrics();
      const body = registry.render();
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    });
}

/** Alias for `prometheusMetrics` */
export const metrics = prometheusMetrics;
