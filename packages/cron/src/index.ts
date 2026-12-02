import { Zee, definePlugin, type MaybePromise, type ZeeServer } from '@zee-js/zee';
import {
  getNextCronDate,
  parseCronExpression,
  type CronTimeOptions,
  type ParsedCronExpression,
} from './parser.ts';

export {
  parseCronExpression,
  getNextCronDate,
  matchesCronDate,
  type ParsedCronExpression,
  type ParsedCronField,
  type CronTimeOptions,
} from './parser.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface CronRunContext<
  Store extends Record<string, unknown> = Record<string, unknown>
> {
  readonly name: string;
  readonly scheduledAt: Date;
  readonly triggeredBy: 'schedule' | 'startup' | 'manual';
  readonly attempt: number;
  readonly signal: AbortSignal;
  readonly store: Store;
  readonly server: ZeeServer | null;
}

export interface CronJobStatus {
  readonly name: string;
  readonly pattern?: string;
  readonly intervalMs?: number;
  readonly running: boolean;
  readonly paused: boolean;
  readonly activeCount: number;
  readonly runCount: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly skippedCount: number;
  readonly lastRunAt: Date | null;
  readonly lastDurationMs: number | null;
  readonly nextRunAt: Date | null;
  readonly lastError: string | null;
}

export interface CronJobOptions<
  Store extends Record<string, unknown> = Record<string, unknown>
> extends CronTimeOptions {
  /** Unique job name */
  name: string;
  /** Cron expression (5 or 6 fields, or @hourly/@daily/etc.) */
  pattern?: string;
  /** Fixed interval in milliseconds (alternative to `pattern`) */
  intervalMs?: number;
  /** Job execution callback */
  run: (ctx: CronRunContext<Store>) => MaybePromise<void>;
  /** Execute immediately once when app starts (default: false) */
  runOnStart?: boolean;
  /** Prevent overlapping executions if previous tick is still running (default: true) */
  preventOverlap?: boolean;
  /** Start paused until manually resumed (default: false) */
  paused?: boolean;
  /** Retry count on failure before recording error (default: 0) */
  retries?: number;
  /** Base delay between retries in ms (default: 250) */
  retryDelayMs?: number;
  /** Per-execution timeout in ms; aborts `ctx.signal` when exceeded */
  timeoutMs?: number;
  /** Max time to wait for in-flight jobs during `app.stop()` in ms (default: 10000) */
  gracefulTimeoutMs?: number;
  /** Allow Node/Bun timer to not block process exit when idle (default: true) */
  unref?: boolean;
  /** Custom error callback */
  onError?: (error: unknown, ctx: CronRunContext<Store>) => MaybePromise<void>;
  /** Optional deduplication seed */
  seed?: unknown;
}

export interface CronHandle {
  readonly name: string;
  start(): void;
  stop(gracefulTimeoutMs?: number): Promise<void>;
  pause(): void;
  resume(): void;
  trigger(): Promise<boolean>;
  status(): CronJobStatus;
}

interface InternalAppBindings {
  store: Record<string, unknown>;
  getServer: () => ZeeServer | null;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  return new Promise<boolean>((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.min(ms, MAX_TIMEOUT_MS));
    unrefTimer(timer);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createCronJob(
  options: CronJobOptions<any>,
  bindings: InternalAppBindings
): CronHandle {
  if (!options.name || DANGEROUS_KEYS.has(options.name)) {
    throw new Error(`Invalid cron job name "${options.name}"`);
  }
  if (!options.pattern && (options.intervalMs === undefined || options.intervalMs <= 0)) {
    throw new Error(
      `Cron job "${options.name}" requires either a valid "pattern" or positive "intervalMs"`
    );
  }
  if (options.pattern && options.intervalMs !== undefined) {
    throw new Error(
      `Cron job "${options.name}" cannot specify both "pattern" and "intervalMs"`
    );
  }

  const parsedExpr: ParsedCronExpression | null = options.pattern
    ? parseCronExpression(options.pattern)
    : null;
  const intervalMs = options.intervalMs;
  const preventOverlap = options.preventOverlap ?? true;
  const retries = Math.max(0, Math.floor(options.retries ?? 0));
  const retryDelayMs = Math.max(0, Math.floor(options.retryDelayMs ?? 250));
  const defaultGracefulMs = Math.max(
    0,
    Math.floor(options.gracefulTimeoutMs ?? 10_000)
  );
  const shouldUnref = options.unref ?? true;

  let started = false;
  let stopping = false;
  let paused = options.paused ?? false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeExecutions = 0;
  let runCount = 0;
  let successCount = 0;
  let failureCount = 0;
  let skippedCount = 0;
  let lastRunAt: Date | null = null;
  let lastDurationMs: number | null = null;
  let nextRunAt: Date | null = null;
  let lastError: string | null = null;

  const inFlight = new Set<Promise<void>>();
  const activeControllers = new Set<AbortController>();
  let shutdownSignal = new AbortController();

  const clearScheduledTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const executeRun = async (
    triggeredBy: 'schedule' | 'startup' | 'manual',
    scheduledAt: Date
  ): Promise<boolean> => {
    if (stopping) return false;
    if (preventOverlap && activeExecutions > 0) {
      skippedCount++;
      return false;
    }

    activeExecutions++;
    runCount++;
    lastRunAt = new Date();
    const startPerf = performance.now();

    const execPromise = (async () => {
      const controller = new AbortController();
      activeControllers.add(controller);

      const onShutdownAbort = () => controller.abort();
      shutdownSignal.signal.addEventListener('abort', onShutdownAbort, {
        once: true,
      });

      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          controller.abort();
        }, options.timeoutMs);
        unrefTimer(timeoutTimer);
      }

      try {
        for (let attempt = 1; attempt <= retries + 1; attempt++) {
          const ctx: CronRunContext = {
            name: options.name,
            scheduledAt,
            triggeredBy,
            attempt,
            signal: controller.signal,
            store: bindings.store,
            server: bindings.getServer(),
          };

          try {
            await options.run(ctx);
            successCount++;
            lastError = null;
            return;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            lastError = msg;
            if (options.onError) {
              try {
                await options.onError(err, ctx);
              } catch {
                // Ignore secondary error handler failures
              }
            }
            if (attempt <= retries && !stopping && !controller.signal.aborted) {
              const waitOk = await sleepWithAbort(
                retryDelayMs * attempt,
                controller.signal
              );
              if (waitOk && !stopping) continue;
            }
            failureCount++;
            return;
          }
        }
      } finally {
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        shutdownSignal.signal.removeEventListener('abort', onShutdownAbort);
        activeControllers.delete(controller);
        lastDurationMs = Number((performance.now() - startPerf).toFixed(3));
        activeExecutions--;
      }
    })();

    inFlight.add(execPromise);
    execPromise.finally(() => {
      inFlight.delete(execPromise);
    });

    await execPromise;
    return true;
  };

  const scheduleNext = () => {
    clearScheduledTimer();
    if (!started || stopping || paused) {
      nextRunAt = null;
      return;
    }

    const now = new Date();
    let targetDate: Date;
    if (parsedExpr) {
      targetDate = getNextCronDate(parsedExpr, now, {
        utc: options.utc,
        timezone: options.timezone,
      });
    } else {
      targetDate = new Date(now.getTime() + intervalMs!);
    }
    nextRunAt = targetDate;

    const armTimer = () => {
      if (!started || stopping || paused) return;
      const remaining = targetDate.getTime() - Date.now();
      if (remaining > MAX_TIMEOUT_MS) {
        timer = setTimeout(armTimer, MAX_TIMEOUT_MS);
        if (shouldUnref) unrefTimer(timer);
        return;
      }
      const delay = Math.max(1, remaining);
      timer = setTimeout(() => {
        timer = null;
        if (!started || stopping || paused) return;
        void executeRun('schedule', targetDate);
        scheduleNext();
      }, delay);
      if (shouldUnref) unrefTimer(timer);
    };

    armTimer();
  };

  return {
    name: options.name,
    start() {
      if (started && !stopping) return;
      stopping = false;
      started = true;
      shutdownSignal = new AbortController();
      if (options.runOnStart && !paused) {
        void executeRun('startup', new Date());
      }
      scheduleNext();
    },
    async stop(gracefulTimeoutMs = defaultGracefulMs) {
      stopping = true;
      started = false;
      nextRunAt = null;
      clearScheduledTimer();

      if (inFlight.size === 0) return;

      const waitAll = Promise.allSettled(Array.from(inFlight));
      if (gracefulTimeoutMs <= 0) {
        shutdownSignal.abort();
        await waitAll;
        return;
      }

      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const timedOut = await Promise.race([
        waitAll.then(() => false),
        new Promise<boolean>((resolve) => {
          timeoutHandle = setTimeout(() => resolve(true), gracefulTimeoutMs);
          unrefTimer(timeoutHandle);
        }),
      ]);

      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
      if (timedOut) {
        shutdownSignal.abort();
        for (const ctrl of activeControllers) {
          ctrl.abort();
        }
        await waitAll;
      }
    },
    pause() {
      paused = true;
      nextRunAt = null;
      clearScheduledTimer();
    },
    resume() {
      if (!paused) return;
      paused = false;
      if (started && !stopping) {
        scheduleNext();
      }
    },
    trigger() {
      return executeRun('manual', new Date());
    },
    status(): CronJobStatus {
      return {
        name: options.name,
        pattern: options.pattern,
        intervalMs,
        running: started && !stopping,
        paused,
        activeCount: activeExecutions,
        runCount,
        successCount,
        failureCount,
        skippedCount,
        lastRunAt,
        lastDurationMs,
        nextRunAt,
        lastError,
      };
    },
  };
}

/**
 * Registers a single lifecycle-integrated cron or interval job on a Zee app.
 *
 * Starts automatically on `app.listen()` (`onStart`) and stops scheduling +
 * drains in-flight executions gracefully on `app.stop()` (`onStop`).
 */
export function cron<
  Store extends Record<string, unknown> = Record<string, unknown>
>(options: CronJobOptions<Store>) {
  let hostServer: ZeeServer | null = null;
  let hostStore: Record<string, unknown> = {};
  const job = createCronJob(options, {
    get store() {
      return hostStore;
    },
    getServer: () => hostServer,
  });

  return definePlugin({
    name: `@zee-js/cron:${options.name}`,
    seed: options.seed ?? {
      name: options.name,
      pattern: options.pattern ?? null,
      intervalMs: options.intervalMs ?? null,
    },
    setup(app) {
      return app
        .onMount((host) => {
          hostStore = host.store as Record<string, unknown>;
        })
        .onStart(({ server, store }) => {
          hostServer = server;
          hostStore = store;
          job.start();
        })
        .onStop(async () => {
          await job.stop();
          hostServer = null;
        });
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Background Job Queue & Multi-Cron Scheduler (@zee-js/cron)                 */
/* -------------------------------------------------------------------------- */

export interface EnqueueOptions {
  /** Delay before first execution in ms (default: 0) */
  delayMs?: number;
  /** Maximum attempts including initial run (default: queue defaultRetries + 1) */
  maxAttempts?: number;
  /** Timeout per attempt in ms */
  timeoutMs?: number;
}

export interface BackgroundJobContext<
  Payload = unknown,
  Store extends Record<string, unknown> = Record<string, unknown>
> {
  readonly id: string;
  readonly name: string;
  readonly payload: Payload;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly enqueuedAt: Date;
  readonly signal: AbortSignal;
  readonly store: Store;
  readonly server: ZeeServer | null;
}

export type BackgroundWorker<
  Payload = any,
  Store extends Record<string, unknown> = Record<string, unknown>
> = (ctx: BackgroundJobContext<Payload, Store>) => MaybePromise<void>;

export interface BackgroundQueueStats {
  readonly running: boolean;
  readonly stopping: boolean;
  readonly queued: number;
  readonly delayed: number;
  readonly active: number;
  readonly completed: number;
  readonly failed: number;
  readonly concurrency: number;
  readonly maxQueueSize: number;
}

export interface BackgroundJobsHandle<
  Workers extends Record<string, BackgroundWorker<any, any>> = Record<
    string,
    BackgroundWorker<any, any>
  >
> {
  enqueue<K extends keyof Workers & string>(
    name: K,
    payload: Workers[K] extends BackgroundWorker<infer P, any> ? P : unknown,
    options?: EnqueueOptions
  ): string;
  enqueue(name: string, payload?: unknown, options?: EnqueueOptions): string;
  register(name: string, worker: BackgroundWorker<any, any>): void;
  triggerCron(name: string): Promise<boolean>;
  pauseCron(name: string): boolean;
  resumeCron(name: string): boolean;
  listCrons(): CronJobStatus[];
  stats(): BackgroundQueueStats;
  drain(timeoutMs?: number): Promise<boolean>;
}

export interface BackgroundJobsOptions<
  Workers extends Record<string, BackgroundWorker<any, any>> = Record<
    string,
    BackgroundWorker<any, any>
  >,
  DecoratorName extends string = 'jobs'
> {
  /** Named background worker handlers */
  workers?: Workers;
  /** Lifecycle-integrated cron jobs managed by the same scheduler */
  crons?: CronJobOptions<any>[];
  /** Decorator property exposed on route context (default: 'jobs') */
  decoratorName?: DecoratorName;
  /** Maximum concurrent background job executions (default: 4) */
  concurrency?: number;
  /** Maximum buffered + delayed jobs allowed in memory (default: 10000) */
  maxQueueSize?: number;
  /** Default retry count for queued jobs (default: 0) */
  defaultRetries?: number;
  /** Base retry backoff in ms (default: 250) */
  retryDelayMs?: number;
  /** Default per-job execution timeout in ms */
  defaultTimeoutMs?: number;
  /** Max time to wait for queued & active jobs on `app.stop()` (default: 10000) */
  drainTimeoutMs?: number;
  /** Run enqueued jobs immediately even before `app.listen()` (default: true) */
  autoProcess?: boolean;
  /** Dead-letter callback invoked when a job exhausts all attempts */
  onDeadLetter?: (
    error: unknown,
    ctx: BackgroundJobContext<any, any>
  ) => MaybePromise<void>;
  /** Error callback invoked on every failed attempt */
  onError?: (
    error: unknown,
    ctx: BackgroundJobContext<any, any>
  ) => MaybePromise<void>;
  /** Optional deduplication seed */
  seed?: unknown;
}

interface InternalQueuedTask {
  id: string;
  name: string;
  payload: unknown;
  attempt: number;
  maxAttempts: number;
  timeoutMs?: number;
  enqueuedAt: Date;
}

export function backgroundJobs<
  Workers extends Record<string, BackgroundWorker<any, any>> = Record<
    string,
    BackgroundWorker<any, any>
  >,
  const DecoratorName extends string = 'jobs'
>(options: BackgroundJobsOptions<Workers, DecoratorName> = {}) {
  const decoratorName = (options.decoratorName ?? 'jobs') as DecoratorName;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 4));
  const maxQueueSize = Math.max(1, Math.floor(options.maxQueueSize ?? 10_000));
  const defaultRetries = Math.max(0, Math.floor(options.defaultRetries ?? 0));
  const retryDelayMs = Math.max(0, Math.floor(options.retryDelayMs ?? 250));
  const defaultDrainTimeoutMs = Math.max(
    0,
    Math.floor(options.drainTimeoutMs ?? 10_000)
  );
  const autoProcess = options.autoProcess ?? true;

  let hostServer: ZeeServer | null = null;
  let hostStore: Record<string, unknown> = {};
  let running = autoProcess;
  let stopping = false;
  let forceStopped = false;
  let completed = 0;
  let failed = 0;
  let active = 0;

  const workers = new Map<string, BackgroundWorker<any, any>>();
  if (options.workers) {
    for (const [name, fn] of Object.entries(options.workers)) {
      if (!DANGEROUS_KEYS.has(name) && typeof fn === 'function') {
        workers.set(name, fn);
      }
    }
  }

  const queue: InternalQueuedTask[] = [];
  const delayTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeControllers = new Set<AbortController>();
  const drainWaiters: Array<() => void> = [];
  let seq = 0;

  const notifyIfDrained = () => {
    if (queue.length === 0 && delayTimers.size === 0 && active === 0) {
      while (drainWaiters.length > 0) {
        drainWaiters.shift()!();
      }
    }
  };

  const pump = () => {
    if (!running) return;
    while (active < concurrency && queue.length > 0) {
      const task = queue.shift()!;
      void runTask(task);
    }
    notifyIfDrained();
  };

  const scheduleDelayedTask = (task: InternalQueuedTask, delayMs: number) => {
    const t = setTimeout(() => {
      delayTimers.delete(t);
      if (forceStopped) {
        notifyIfDrained();
        return;
      }
      queue.push(task);
      pump();
    }, Math.max(0, delayMs));
    unrefTimer(t);
    delayTimers.add(t);
  };

  const runTask = async (task: InternalQueuedTask): Promise<void> => {
    active++;
    const controller = new AbortController();
    activeControllers.add(controller);

    const effectiveTimeout = task.timeoutMs ?? options.defaultTimeoutMs;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    if (effectiveTimeout !== undefined && effectiveTimeout > 0) {
      timeoutTimer = setTimeout(() => controller.abort(), effectiveTimeout);
      unrefTimer(timeoutTimer);
    }

    const ctx: BackgroundJobContext = {
      id: task.id,
      name: task.name,
      payload: task.payload,
      attempt: task.attempt,
      maxAttempts: task.maxAttempts,
      enqueuedAt: task.enqueuedAt,
      signal: controller.signal,
      store: hostStore,
      server: hostServer,
    };

    try {
      const worker = workers.get(task.name);
      if (!worker) {
        throw new Error(`No background worker registered for job "${task.name}"`);
      }
      await worker(ctx);
      completed++;
    } catch (err) {
      if (options.onError) {
        try {
          await options.onError(err, ctx);
        } catch {
          // ignore secondary callback error
        }
      }

      if (
        task.attempt < task.maxAttempts &&
        !forceStopped &&
        !controller.signal.aborted
      ) {
        const nextTask: InternalQueuedTask = {
          ...task,
          attempt: task.attempt + 1,
        };
        scheduleDelayedTask(nextTask, retryDelayMs * task.attempt);
      } else {
        failed++;
        if (options.onDeadLetter) {
          try {
            await options.onDeadLetter(err, ctx);
          } catch {
            // ignore dead-letter callback error
          }
        }
      }
    } finally {
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      activeControllers.delete(controller);
      active--;
      pump();
    }
  };

  const cronMap = new Map<string, CronHandle>();
  if (options.crons) {
    for (let i = 0; i < options.crons.length; i++) {
      const cfg = options.crons[i]!;
      const handle = createCronJob(cfg, {
        get store() {
          return hostStore;
        },
        getServer: () => hostServer,
      });
      cronMap.set(cfg.name, handle);
    }
  }

  const drain = async (timeoutMs = defaultDrainTimeoutMs): Promise<boolean> => {
    if (queue.length === 0 && delayTimers.size === 0 && active === 0) {
      return true;
    }

    const waitEmpty = new Promise<boolean>((resolve) => {
      drainWaiters.push(() => resolve(true));
    });

    if (timeoutMs <= 0) {
      return false;
    }

    let t: ReturnType<typeof setTimeout> | null = null;
    const ok = await Promise.race([
      waitEmpty,
      new Promise<boolean>((resolve) => {
        t = setTimeout(() => resolve(false), timeoutMs);
        unrefTimer(t);
      }),
    ]);
    if (t !== null) clearTimeout(t);
    return ok;
  };

  const api: BackgroundJobsHandle<Workers> = {
    enqueue(name: string, payload?: unknown, enqueueOpts?: EnqueueOptions): string {
      if (stopping) {
        throw new Error(
          `Cannot enqueue background job "${name}" while application is shutting down`
        );
      }
      if (!workers.has(name)) {
        throw new Error(`Unknown background job worker "${name}"`);
      }
      if (queue.length + delayTimers.size >= maxQueueSize) {
        throw new Error(
          `Background job queue reached maxQueueSize (${maxQueueSize})`
        );
      }

      const id = `job_${++seq}_${Date.now().toString(36)}`;
      const task: InternalQueuedTask = {
        id,
        name,
        payload,
        attempt: 1,
        maxAttempts: Math.max(
          1,
          Math.floor(enqueueOpts?.maxAttempts ?? defaultRetries + 1)
        ),
        timeoutMs: enqueueOpts?.timeoutMs,
        enqueuedAt: new Date(),
      };

      const delay = enqueueOpts?.delayMs ?? 0;
      if (delay > 0) {
        scheduleDelayedTask(task, delay);
      } else {
        queue.push(task);
        pump();
      }
      return id;
    },
    register(name: string, worker: BackgroundWorker<any, any>) {
      if (!name || DANGEROUS_KEYS.has(name)) {
        throw new Error(`Invalid worker name "${name}"`);
      }
      workers.set(name, worker);
    },
    triggerCron(name: string) {
      const h = cronMap.get(name);
      return h ? h.trigger() : Promise.resolve(false);
    },
    pauseCron(name: string) {
      const h = cronMap.get(name);
      if (!h) return false;
      h.pause();
      return true;
    },
    resumeCron(name: string) {
      const h = cronMap.get(name);
      if (!h) return false;
      h.resume();
      return true;
    },
    listCrons() {
      return Array.from(cronMap.values(), (h) => h.status());
    },
    stats(): BackgroundQueueStats {
      return {
        running,
        stopping,
        queued: queue.length,
        delayed: delayTimers.size,
        active,
        completed,
        failed,
        concurrency,
        maxQueueSize,
      };
    },
    drain,
  };

  return definePlugin({
    name: `@zee-js/cron-jobs:${decoratorName}`,
    seed: options.seed ?? {
      decoratorName,
      concurrency,
      maxQueueSize,
      crons: options.crons?.map((c) => c.name) ?? [],
    },
    setup(app) {
      return app
        .decorate(decoratorName, api)
        .onMount((host) => {
          hostStore = host.store as Record<string, unknown>;
        })
        .onStart(({ server, store }) => {
          hostServer = server;
          hostStore = store;
          stopping = false;
          forceStopped = false;
          running = true;
          pump();
          for (const handle of cronMap.values()) {
            handle.start();
          }
        })
        .onStop(async () => {
          stopping = true;

          // Stop crons first and await in-flight cron ticks
          await Promise.all(
            Array.from(cronMap.values(), (h) =>
              h.stop(defaultDrainTimeoutMs)
            )
          );

          // Drain queued & active background jobs cleanly
          const drained = await drain(defaultDrainTimeoutMs);
          if (!drained) {
            forceStopped = true;
            for (const timer of delayTimers) {
              clearTimeout(timer);
            }
            delayTimers.clear();
            for (const ctrl of activeControllers) {
              ctrl.abort();
            }
            queue.length = 0;
            await drain(500);
          }

          running = false;
          hostServer = null;
        });
    },
  });
}

/** Alias for `backgroundJobs` */
export const jobs = backgroundJobs;
