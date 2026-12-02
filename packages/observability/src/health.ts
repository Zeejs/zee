import { Zee, type MaybePromise, type ZeeLifecyclePhase } from '@zee-js/zee';

export type ProbeStatus = 'ok' | 'ready' | 'unhealthy' | 'shutting_down';

export interface ProbeCheckResult {
  readonly status: 'up' | 'down';
  readonly latencyMs: number;
  readonly error?: string;
}

export interface HealthCheckContext {
  readonly request: Request;
  readonly decorators: Record<string, unknown>;
  readonly store: Record<string, unknown>;
  readonly phase: ZeeLifecyclePhase;
}

export type HealthCheckFn = (
  ctx: HealthCheckContext
) => MaybePromise<boolean | void>;

export interface HealthChecksOptions {
  /** Path for Kubernetes/HTTP liveness probe (default: '/healthz') */
  healthzPath?: string;
  /** Path for Kubernetes/HTTP readiness probe (default: '/readyz') */
  readyzPath?: string;
  /** Automatically check `@zee-js/db` client decorated under `dbDecoratorName` on `/readyz` (default: true) */
  checkDb?: boolean;
  /** Decorator name used by `@zee-js/db` (default: 'db') */
  dbDecoratorName?: string;
  /** Custom checks run on BOTH `/healthz` and `/readyz` */
  checks?: Record<string, HealthCheckFn>;
  /** Custom checks run ONLY on `/healthz` */
  livenessChecks?: Record<string, HealthCheckFn>;
  /** Custom checks run ONLY on `/readyz` */
  readinessChecks?: Record<string, HealthCheckFn>;
  /** Per-check execution timeout in ms (default: 2000) */
  timeoutMs?: number;
  /** Return 503 on `/healthz` as well during `app.stop()` (default: false; `/readyz` always returns 503) */
  failHealthzOnStop?: boolean;
  /** Optional grace delay in ms inside `onStop` while `/readyz` already serves 503 (default: 0) */
  drainDelayMs?: number;
  /** Include per-check breakdown and error details in probe JSON body (default: true) */
  includeDetails?: boolean;
  /** Optional deduplication seed */
  seed?: unknown;
}

export interface ProbePayload {
  status: ProbeStatus;
  phase: ZeeLifecyclePhase;
  uptimeSeconds: number;
  timestamp: string;
  checks?: Record<string, ProbeCheckResult>;
}

interface SqliteLikeClient {
  get?(sql: string, ...params: unknown[]): unknown;
  query?(sql: string, ...params: unknown[]): unknown;
  ping?(): MaybePromise<unknown>;
  $queryRawUnsafe?(sql: string): MaybePromise<unknown>;
}

function defaultDbPing(client: unknown): MaybePromise<void> {
  if (!client || typeof client !== 'object') {
    throw new Error('Database client is not initialized');
  }
  const c = client as SqliteLikeClient;
  if (typeof c.ping === 'function') {
    return Promise.resolve(c.ping()).then(() => undefined);
  }
  if (typeof c.get === 'function') {
    c.get('SELECT 1 AS ok');
    return;
  }
  if (typeof c.query === 'function') {
    return Promise.resolve(c.query('SELECT 1')).then(() => undefined);
  }
  if (typeof c.$queryRawUnsafe === 'function') {
    return Promise.resolve(c.$queryRawUnsafe('SELECT 1')).then(() => undefined);
  }
  throw new Error(
    'Database client does not expose a recognized ping/get/query method'
  );
}

async function runSingleCheck(
  fn: HealthCheckFn,
  ctx: HealthCheckContext,
  timeoutMs: number
): Promise<ProbeCheckResult> {
  const start = performance.now();
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    const exec = Promise.resolve(fn(ctx));
    const result =
      timeoutMs > 0
        ? await Promise.race([
            exec,
            new Promise<never>((_, reject) => {
              timeoutId = setTimeout(() => {
                reject(new Error(`Check timed out after ${timeoutMs}ms`));
              }, timeoutMs);
              if (
                typeof (timeoutId as { unref?: () => void }).unref ===
                'function'
              ) {
                (timeoutId as { unref: () => void }).unref();
              }
            }),
          ])
        : await exec;

    const latencyMs = Number((performance.now() - start).toFixed(3));
    if (result === false) {
      return { status: 'down', latencyMs, error: 'Check returned false' };
    }
    return { status: 'up', latencyMs };
  } catch (err) {
    const latencyMs = Number((performance.now() - start).toFixed(3));
    return {
      status: 'down',
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

/**
 * Kubernetes / Cloud Run `/healthz` (liveness) and `/readyz` (readiness) probe plugin.
 *
 * Automatically checks `@zee-js/db` client connectivity on `/readyz` and tracks
 * `app.lifecyclePhase` during graceful shutdown (`app.stop()`), immediately returning
 * `503 Service Unavailable` when shutting down.
 */
export function healthChecks(options: HealthChecksOptions = {}) {
  const healthzPath = options.healthzPath ?? '/healthz';
  const readyzPath = options.readyzPath ?? '/readyz';
  const checkDb = options.checkDb ?? true;
  const dbDecoratorName = options.dbDecoratorName ?? 'db';
  const timeoutMs = Math.max(50, Math.floor(options.timeoutMs ?? 2000));
  const failHealthzOnStop = options.failHealthzOnStop ?? false;
  const drainDelayMs = Math.max(0, Math.floor(options.drainDelayMs ?? 0));
  const includeDetails = options.includeDetails ?? true;

  let hostRef: Zee<any, any, any, any, any, any> | null = null;
  let hostDecorators: Record<string, unknown> = {};
  let localPhase: ZeeLifecyclePhase = 'created';

  const getCurrentPhase = (): ZeeLifecyclePhase => {
    const hostPhase = hostRef?.lifecyclePhase;
    if (hostPhase === 'stopping' || hostPhase === 'stopped') {
      return hostPhase;
    }
    if (localPhase === 'stopping' || localPhase === 'stopped') {
      return localPhase;
    }
    return hostPhase ?? localPhase;
  };

  const evaluateChecks = async (
    request: Request,
    store: Record<string, unknown>,
    phase: ZeeLifecyclePhase,
    checkEntries: Array<[string, HealthCheckFn]>
  ): Promise<{ allUp: boolean; results: Record<string, ProbeCheckResult> }> => {
    const ctx: HealthCheckContext = {
      request,
      decorators: hostDecorators,
      store,
      phase,
    };
    const results: Record<string, ProbeCheckResult> = {};
    let allUp = true;

    const settled = await Promise.all(
      checkEntries.map(async ([name, fn]) => {
        const res = await runSingleCheck(fn, ctx, timeoutMs);
        return [name, res] as const;
      })
    );

    for (let i = 0; i < settled.length; i++) {
      const [name, res] = settled[i]!;
      if (res.status === 'down') allUp = false;
      results[name] = includeDetails
        ? res
        : { status: res.status, latencyMs: res.latencyMs };
    }

    return { allUp, results };
  };

  return new Zee({
    name: '@zee-js/observability-health',
    seed: options.seed ?? {
      healthzPath,
      readyzPath,
      checkDb,
      dbDecoratorName,
      failHealthzOnStop,
    },
  })
    .onMount((host) => {
      hostRef = host;
      hostDecorators = (host.decorator as Record<string, unknown>) ?? {};
    })
    .onStart(() => {
      localPhase = 'running';
    })
    .onStop(async () => {
      localPhase = 'stopping';
      if (drainDelayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, drainDelayMs));
      }
    })
    .get(healthzPath, async ({ request, store }) => {
      const phase = getCurrentPhase();
      const isStopping = phase === 'stopping' || phase === 'stopped';
      const checkEntries: Array<[string, HealthCheckFn]> = [
        ...Object.entries(options.checks ?? {}),
        ...Object.entries(options.livenessChecks ?? {}),
      ];

      const { allUp, results } =
        checkEntries.length > 0
          ? await evaluateChecks(request, store, phase, checkEntries)
          : { allUp: true, results: {} };

      const healthy = !(failHealthzOnStop && isStopping) && allUp;
      const status: ProbeStatus =
        failHealthzOnStop && isStopping
          ? 'shutting_down'
          : healthy
            ? 'ok'
            : 'unhealthy';

      const payload: ProbePayload = {
        status,
        phase,
        uptimeSeconds: Number(process.uptime().toFixed(3)),
        timestamp: new Date().toISOString(),
      };
      if (includeDetails && checkEntries.length > 0) {
        payload.checks = results;
      }

      return Response.json(payload, {
        status: healthy ? 200 : 503,
        headers: { 'cache-control': 'no-store' },
      });
    })
    .get(readyzPath, async ({ request, store }) => {
      const phase = getCurrentPhase();
      const isStopping = phase === 'stopping' || phase === 'stopped';

      const checkEntries: Array<[string, HealthCheckFn]> = [
        ...Object.entries(options.checks ?? {}),
        ...Object.entries(options.readinessChecks ?? {}),
      ];

      if (checkDb && dbDecoratorName in hostDecorators) {
        const hasExplicitDb = checkEntries.some(
          ([name]) => name === dbDecoratorName || name === 'database'
        );
        if (!hasExplicitDb) {
          checkEntries.push([
            dbDecoratorName,
            () => defaultDbPing(hostDecorators[dbDecoratorName]),
          ]);
        }
      }

      if (isStopping) {
        const checks: Record<string, ProbeCheckResult> = {};
        for (const [name] of checkEntries) {
          checks[name] = {
            status: 'down',
            latencyMs: 0,
            error: 'Application is shutting down',
          };
        }
        const payload: ProbePayload = {
          status: 'shutting_down',
          phase,
          uptimeSeconds: Number(process.uptime().toFixed(3)),
          timestamp: new Date().toISOString(),
        };
        if (includeDetails && Object.keys(checks).length > 0) {
          payload.checks = checks;
        }
        return Response.json(payload, {
          status: 503,
          headers: { 'cache-control': 'no-store' },
        });
      }

      const { allUp, results } =
        checkEntries.length > 0
          ? await evaluateChecks(request, store, phase, checkEntries)
          : { allUp: true, results: {} };

      const payload: ProbePayload = {
        status: allUp ? 'ready' : 'unhealthy',
        phase,
        uptimeSeconds: Number(process.uptime().toFixed(3)),
        timestamp: new Date().toISOString(),
      };
      if (includeDetails && checkEntries.length > 0) {
        payload.checks = results;
      }

      return Response.json(payload, {
        status: allUp ? 200 : 503,
        headers: { 'cache-control': 'no-store' },
      });
    });
}

/** Alias for `healthChecks` */
export const health = healthChecks;
