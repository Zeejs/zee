import {
  definePlugin,
  type AppContextScopes,
  type HookScope,
  type MaybePromise,
  type Zee,
  type ZeePlugin,
} from '@zee-js/zee';
import type { SqlBindValue } from './index.ts';

/* -------------------------------------------------------------------------- */
/* 1. Cloudflare D1 Production Adapter & Plugin                               */
/* -------------------------------------------------------------------------- */

export interface D1Meta {
  duration?: number;
  changes?: number;
  last_row_id?: number;
  rows_read?: number;
  rows_written?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: D1Meta;
  error?: string;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatement[]
  ): Promise<Array<D1Result<T>>>;
  exec(query: string): Promise<{ count: number; duration: number }>;
}

export interface D1RunResult {
  readonly changes: number;
  readonly lastInsertRowid: number;
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly durationMs: number;
}

export interface ZeeD1Client {
  readonly raw: D1DatabaseLike;
  prepare(sql: string, ...params: SqlBindValue[]): D1PreparedStatement;
  query<T = Record<string, unknown>>(
    sql: string,
    ...params: SqlBindValue[]
  ): Promise<T[]>;
  get<T = Record<string, unknown>>(
    sql: string,
    ...params: SqlBindValue[]
  ): Promise<T | null>;
  run(sql: string, ...params: SqlBindValue[]): Promise<D1RunResult>;
  exec(sql: string): Promise<{ count: number; duration: number }>;
  batch<T = Record<string, unknown>>(
    statements: Array<{ sql: string; params?: SqlBindValue[] } | D1PreparedStatement>
  ): Promise<Array<D1Result<T>>>;
  healthCheck(): Promise<{ ok: boolean; latencyMs: number; error?: string }>;
}

function isPreparedStatement(val: unknown): val is D1PreparedStatement {
  return (
    Boolean(val) &&
    typeof val === 'object' &&
    typeof (val as D1PreparedStatement).bind === 'function' &&
    typeof (val as D1PreparedStatement).all === 'function'
  );
}

export function createD1Client(d1: D1DatabaseLike): ZeeD1Client {
  return {
    raw: d1,
    prepare(sql: string, ...params: SqlBindValue[]): D1PreparedStatement {
      const stmt = d1.prepare(sql);
      return params.length > 0 ? stmt.bind(...params) : stmt;
    },
    async query<T = Record<string, unknown>>(
      sql: string,
      ...params: SqlBindValue[]
    ): Promise<T[]> {
      const stmt = d1.prepare(sql);
      const bound = params.length > 0 ? stmt.bind(...params) : stmt;
      const res = await bound.all<T>();
      if (res.success === false) {
        throw new Error(res.error ?? 'Cloudflare D1 query failed');
      }
      return res.results ?? [];
    },
    async get<T = Record<string, unknown>>(
      sql: string,
      ...params: SqlBindValue[]
    ): Promise<T | null> {
      const stmt = d1.prepare(sql);
      const bound = params.length > 0 ? stmt.bind(...params) : stmt;
      return bound.first<T>();
    },
    async run(sql: string, ...params: SqlBindValue[]): Promise<D1RunResult> {
      const stmt = d1.prepare(sql);
      const bound = params.length > 0 ? stmt.bind(...params) : stmt;
      const res = await bound.run();
      if (res.success === false) {
        throw new Error(res.error ?? 'Cloudflare D1 run failed');
      }
      return {
        changes: res.meta?.changes ?? 0,
        lastInsertRowid: res.meta?.last_row_id ?? 0,
        rowsRead: res.meta?.rows_read ?? 0,
        rowsWritten: res.meta?.rows_written ?? 0,
        durationMs: res.meta?.duration ?? 0,
      };
    },
    exec(sql: string) {
      return d1.exec(sql);
    },
    async batch<T = Record<string, unknown>>(
      statements: Array<
        { sql: string; params?: SqlBindValue[] } | D1PreparedStatement
      >
    ): Promise<Array<D1Result<T>>> {
      const prepared = statements.map((item) => {
        if (isPreparedStatement(item)) return item;
        const stmt = d1.prepare(item.sql);
        return item.params && item.params.length > 0
          ? stmt.bind(...item.params)
          : stmt;
      });
      return d1.batch<T>(prepared);
    },
    async healthCheck() {
      const t0 = performance.now();
      try {
        await d1.prepare('SELECT 1 AS ok').first();
        return {
          ok: true,
          latencyMs: Math.round((performance.now() - t0) * 100) / 100,
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Math.round((performance.now() - t0) * 100) / 100,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

export interface D1PluginOptions<
  DecoratorName extends string = 'd1',
  Scope extends HookScope = 'global'
> {
  /** Cloudflare Workers env binding name (default: 'DB') */
  binding?: string;
  /** Optional explicit D1Database instance (e.g. local tests or pre-bound env) */
  database?: D1DatabaseLike;
  decoratorName?: DecoratorName;
  scope?: Scope;
  seed?: unknown;
}

export function d1Plugin<
  const DecoratorName extends string = 'd1',
  const Scope extends HookScope = 'global'
>(
  options: D1PluginOptions<DecoratorName, Scope> = {}
): ZeePlugin<
  Zee<
    '',
    { decorator: {}; store: {}; macro: {} },
    Scope extends 'global'
      ? {
          local: AppContextScopes['local'];
          scoped: AppContextScopes['scoped'];
          global: { derive: Record<DecoratorName, ZeeD1Client>; resolve: {} };
        }
      : Scope extends 'scoped'
        ? {
            local: AppContextScopes['local'];
            scoped: { derive: Record<DecoratorName, ZeeD1Client>; resolve: {} };
            global: AppContextScopes['global'];
          }
        : {
            local: { derive: Record<DecoratorName, ZeeD1Client>; resolve: {} };
            scoped: AppContextScopes['scoped'];
            global: AppContextScopes['global'];
          }
  >
> {
  const decoratorName = (options.decoratorName ?? 'd1') as DecoratorName;
  const binding = options.binding ?? 'DB';
  const scope = (options.scope ?? 'global') as Scope;
  const staticClient = options.database ? createD1Client(options.database) : null;
  const cacheByRaw = new WeakMap<object, ZeeD1Client>();

  return definePlugin({
    name: `@zee/db-d1:${decoratorName}`,
    seed: options.seed ?? { decoratorName, binding, scope },
    setup(app) {
      return app.derive(
        (ctx) => {
          if (staticClient) {
            return { [decoratorName]: staticClient } as Record<DecoratorName, ZeeD1Client>;
          }
          const env = ctx.env as Record<string, unknown> | undefined;
          const raw = env?.[binding] as D1DatabaseLike | undefined;
          if (!raw || typeof raw.prepare !== 'function') {
            throw new Error(
              `Cloudflare D1 binding "${binding}" not found on ctx.env.`
            );
          }
          let wrapped = cacheByRaw.get(raw);
          if (!wrapped) {
            wrapped = createD1Client(raw);
            cacheByRaw.set(raw, wrapped);
          }
          return { [decoratorName]: wrapped } as Record<DecoratorName, ZeeD1Client>;
        },
        { scope }
      ) as Zee<any, any, any, any, any>;
    },
  }) as ZeePlugin<any>;
}

/* -------------------------------------------------------------------------- */
/* 2. First-Class ORM Adapters (Drizzle ORM & Kysely)                         */
/* -------------------------------------------------------------------------- */

export interface DrizzleLike {
  execute?(query: unknown): Promise<unknown>;
  $client?: {
    query?(sql: string): Promise<unknown>;
    end?(): Promise<unknown>;
    close?(): Promise<unknown> | void;
  };
  transaction?<T>(fn: (tx: any) => Promise<T>): Promise<T>;
}

export interface DrizzlePluginOptions<
  TDatabase extends DrizzleLike,
  DecoratorName extends string = 'db'
> {
  name?: string;
  seed?: unknown;
  decoratorName?: DecoratorName;
  /** Drizzle ORM instance (e.g. drizzle(pool, { schema })) or async factory */
  db: TDatabase | (() => MaybePromise<TDatabase>);
  /** Optional custom ping check executed on app.listen() */
  ping?: (db: TDatabase) => MaybePromise<void>;
  /** Optional custom shutdown handler executed on app.stop() */
  close?: (db: TDatabase) => MaybePromise<void>;
}

export function drizzlePlugin<
  TDatabase extends DrizzleLike,
  const DecoratorName extends string = 'db'
>(options: DrizzlePluginOptions<TDatabase, DecoratorName>) {
  const decoratorName = (options.decoratorName ?? 'db') as DecoratorName;

  return definePlugin({
    name: options.name ?? `@zee/db-drizzle:${decoratorName}`,
    seed: options.seed ?? { decoratorName },
    async setup(app) {
      const orm =
        typeof options.db === 'function'
          ? await (options.db as () => MaybePromise<TDatabase>)()
          : options.db;

      let next = app.decorate(decoratorName, orm);

      next = next.onStart(async () => {
        if (options.ping) {
          await options.ping(orm);
          return;
        }
        if (typeof orm.$client?.query === 'function') {
          await orm.$client.query('SELECT 1');
        }
      });

      next = next.onStop(async () => {
        if (options.close) {
          await options.close(orm);
          return;
        }
        if (typeof orm.$client?.end === 'function') {
          await orm.$client.end();
        } else if (typeof orm.$client?.close === 'function') {
          await orm.$client.close();
        }
      });

      return next;
    },
  });
}

export interface KyselyLike {
  destroy(): Promise<void>;
}

export interface KyselyPluginOptions<
  TKysely extends KyselyLike,
  DecoratorName extends string = 'db'
> {
  name?: string;
  seed?: unknown;
  decoratorName?: DecoratorName;
  db: TKysely | (() => MaybePromise<TKysely>);
  ping?: (db: TKysely) => MaybePromise<void>;
  close?: (db: TKysely) => MaybePromise<void>;
}

export function kyselyPlugin<
  TKysely extends KyselyLike,
  const DecoratorName extends string = 'db'
>(options: KyselyPluginOptions<TKysely, DecoratorName>) {
  const decoratorName = (options.decoratorName ?? 'db') as DecoratorName;

  return definePlugin({
    name: options.name ?? `@zee/db-kysely:${decoratorName}`,
    seed: options.seed ?? { decoratorName },
    async setup(app) {
      const kysely =
        typeof options.db === 'function'
          ? await (options.db as () => MaybePromise<TKysely>)()
          : options.db;

      let next = app.decorate(decoratorName, kysely);
      if (options.ping) {
        const pingFn = options.ping;
        next = next.onStart(async () => {
          await pingFn(kysely);
        });
      }
      next = next.onStop(async () => {
        if (options.close) {
          await options.close(kysely);
        } else {
          await kysely.destroy();
        }
      });
      return next;
    },
  });
}
