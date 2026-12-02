import {
  definePlugin,
  Zee,
  type AppContextScopes,
  type HookScope,
  type MaybePromise,
  type ZeeContext,
  type ZeePlugin,
} from '@zee-js/zee';
import {
  createMigrationRunner,
  runSeeds,
  type MigrationDefinition,
  type SeedDefinition,
} from './migrations.ts';

/* -------------------------------------------------------------------------- */
/* 1. Dual-Runtime SQLite Plugin (bun:sqlite + node:sqlite)                   */
/* -------------------------------------------------------------------------- */

export type SqlBindValue = string | number | bigint | Uint8Array | null;

export interface SqlRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface ZeeSqliteClient {
  readonly runtime: 'bun' | 'node';
  readonly filename: string;
  query<T = Record<string, unknown>>(sql: string, ...params: SqlBindValue[]): T[];
  get<T = Record<string, unknown>>(sql: string, ...params: SqlBindValue[]): T | null;
  run(sql: string, ...params: SqlBindValue[]): SqlRunResult;
  exec(sql: string): void;
  transaction<T>(fn: (db: ZeeSqliteClient) => T): T;
  close(): void;
}

export interface SqlitePluginOptions<DecoratorName extends string = 'db'> {
  filename?: string;
  decoratorName?: DecoratorName;
  wal?: boolean;
  foreignKeys?: boolean;
  migrate?: (db: ZeeSqliteClient) => MaybePromise<void>;
  /** Optional ordered migration definitions executed automatically before server start */
  migrations?: MigrationDefinition[];
  /** Optional directory containing `.sql`/`.ts`/`.js` migrations executed before server start */
  migrationsDir?: string;
  /** Optional seed definitions or directory executed after migrations */
  seeds?: SeedDefinition[] | string;
  seed?: unknown;
}

interface RawBunStmt {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
}

interface RawBunDb {
  query(sql: string): RawBunStmt;
  exec(sql: string): void;
  close(): void;
}

interface RawNodeStmt {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

interface RawNodeDb {
  prepare(sql: string): RawNodeStmt;
  exec(sql: string): void;
  close(): void;
}

function makeTransactionRunner(
  raw: { exec(sql: string): void },
  getClient: () => ZeeSqliteClient
): <T>(fn: (db: ZeeSqliteClient) => T) => T {
  let txDepth = 0;
  let savepointCounter = 0;

  return function transaction<T>(fn: (db: ZeeSqliteClient) => T): T {
    const client = getClient();
    if (txDepth === 0) {
      raw.exec('BEGIN IMMEDIATE');
      txDepth = 1;
      try {
        const result = fn(client);
        raw.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          raw.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        throw err;
      } finally {
        txDepth = 0;
      }
    }

    const sp = `zee_sp_${++savepointCounter}`;
    raw.exec(`SAVEPOINT ${sp}`);
    txDepth += 1;
    try {
      const result = fn(client);
      raw.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        raw.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        raw.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // ignore savepoint rollback error
      }
      throw err;
    } finally {
      txDepth -= 1;
    }
  };
}

export async function openSqliteClient(
  options: Pick<SqlitePluginOptions, 'filename' | 'wal' | 'foreignKeys'> = {}
): Promise<ZeeSqliteClient> {
  const filename = options.filename ?? ':memory:';
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

  let client!: ZeeSqliteClient;

  if (isBun) {
    const bunSqliteModule = 'bun:sqlite';
    const bunSqlite = (await import(bunSqliteModule)) as {
      Database: new (path: string, opts?: { create?: boolean; readwrite?: boolean }) => RawBunDb;
    };
    const raw = new bunSqlite.Database(filename, { create: true, readwrite: true });
    let closed = false;

    client = {
      runtime: 'bun',
      filename,
      query<T = Record<string, unknown>>(sql: string, ...params: SqlBindValue[]): T[] {
        return raw.query(sql).all(...params) as T[];
      },
      get<T = Record<string, unknown>>(sql: string, ...params: SqlBindValue[]): T | null {
        return (raw.query(sql).get(...params) as T | undefined) ?? null;
      },
      run(sql: string, ...params: SqlBindValue[]): SqlRunResult {
        const res = raw.query(sql).run(...params);
        return {
          changes: res.changes ?? 0,
          lastInsertRowid: res.lastInsertRowid ?? 0,
        };
      },
      exec(sql: string): void {
        raw.exec(sql);
      },
      transaction: makeTransactionRunner(raw, () => client),
      close(): void {
        if (!closed) {
          closed = true;
          raw.close();
        }
      },
    };
  } else {
    const nodeSqlite = (await import('node:sqlite')) as {
      DatabaseSync: new (path: string) => RawNodeDb;
    };
    const raw = new nodeSqlite.DatabaseSync(filename);
    let closed = false;

    client = {
      runtime: 'node',
      filename,
      query<T = Record<string, unknown>>(sql: string, ...params: SqlBindValue[]): T[] {
        return raw.prepare(sql).all(...params) as T[];
      },
      get<T = Record<string, unknown>>(sql: string, ...params: SqlBindValue[]): T | null {
        return (raw.prepare(sql).get(...params) as T | undefined) ?? null;
      },
      run(sql: string, ...params: SqlBindValue[]): SqlRunResult {
        const res = raw.prepare(sql).run(...params);
        return {
          changes: res.changes ?? 0,
          lastInsertRowid: res.lastInsertRowid ?? 0,
        };
      },
      exec(sql: string): void {
        raw.exec(sql);
      },
      transaction: makeTransactionRunner(raw, () => client),
      close(): void {
        if (!closed) {
          closed = true;
          raw.close();
        }
      },
    };
  }

  if (options.foreignKeys !== false) {
    client.exec('PRAGMA foreign_keys = ON;');
  }
  if (options.wal !== false && filename !== ':memory:') {
    client.exec('PRAGMA journal_mode = WAL;');
  }

  return client;
}

export function sqlitePlugin<const DecoratorName extends string = 'db'>(
  options: SqlitePluginOptions<DecoratorName> = {}
) {
  const decoratorName = (options.decoratorName ?? 'db') as DecoratorName;
  const filename = options.filename ?? ':memory:';

  return definePlugin({
    name: `@zee/db-sqlite:${decoratorName}`,
    seed: options.seed ?? { filename, decoratorName },
    async setup(app) {
      const client = await openSqliteClient(options);
      if (options.migrations || options.migrationsDir) {
        const runner = createMigrationRunner(client, {
          migrations: options.migrations,
          migrationsDir: options.migrationsDir,
        });
        await runner.up();
      }
      if (options.migrate) {
        await options.migrate(client);
      }
      if (options.seeds) {
        await runSeeds(client, options.seeds);
      }
      return app
        .decorate(decoratorName, client)
        .onStart(() => {
          client.get('SELECT 1 AS ok');
        })
        .onStop(() => {
          client.close();
        });
    },
  });
}

/* -------------------------------------------------------------------------- */
/* 2. Generic Database / ORM Plugin (PostgreSQL, Drizzle, Prisma, Kysely)     */
/* -------------------------------------------------------------------------- */

export interface DatabasePluginOptions<
  Client,
  DecoratorName extends string = 'db',
  Scope extends HookScope = 'global',
  Tx = Client
> {
  name?: string;
  seed?: unknown;
  decoratorName?: DecoratorName;
  scope?: Scope;
  client: Client | (() => MaybePromise<Client>);
  ping?: (client: Client) => MaybePromise<void>;
  close?: (client: Client) => MaybePromise<void>;
  beginRequest?: (
    client: Client,
    ctx: ZeeContext<any, any, any, any>
  ) => MaybePromise<Tx>;
  endRequest?: (
    tx: Tx,
    ctx: ZeeContext<any, any, any, any> & { response?: Response }
  ) => MaybePromise<void>;
}

type DbPluginScopes<
  Scope extends HookScope,
  Tx
> = Scope extends 'global'
  ? {
      local: AppContextScopes['local'];
      scoped: AppContextScopes['scoped'];
      global: { derive: {}; resolve: { dbSession: Tx } };
    }
  : Scope extends 'scoped'
    ? {
        local: AppContextScopes['local'];
        scoped: { derive: {}; resolve: { dbSession: Tx } };
        global: AppContextScopes['global'];
      }
    : {
        local: { derive: {}; resolve: { dbSession: Tx } };
        scoped: AppContextScopes['scoped'];
        global: AppContextScopes['global'];
      };

export function databasePlugin<
  Client,
  const DecoratorName extends string = 'db',
  const Scope extends HookScope = 'global',
  Tx = Client
>(
  options: DatabasePluginOptions<Client, DecoratorName, Scope, Tx> & {
    beginRequest: (
      client: Client,
      ctx: ZeeContext<any, any, any, any>
    ) => MaybePromise<Tx>;
  }
): ZeePlugin<
  Zee<
    '',
    {
      decorator: Record<DecoratorName, Client>;
      store: {};
      macro: {};
    },
    DbPluginScopes<Scope, Tx>
  >
>;
export function databasePlugin<
  Client,
  const DecoratorName extends string = 'db',
  const Scope extends HookScope = 'global',
  Tx = Client
>(
  options: DatabasePluginOptions<Client, DecoratorName, Scope, Tx>
): ZeePlugin<
  Zee<
    '',
    {
      decorator: Record<DecoratorName, Client>;
      store: {};
      macro: {};
    },
    AppContextScopes
  >
>;
export function databasePlugin<
  Client,
  const DecoratorName extends string = 'db',
  const Scope extends HookScope = 'global',
  Tx = Client
>(options: DatabasePluginOptions<Client, DecoratorName, Scope, Tx>): ZeePlugin<any> {
  const decoratorName = (options.decoratorName ?? 'db') as DecoratorName;
  const scope = (options.scope ?? 'global') as Scope;
  const txMap = new WeakMap<Request, Tx>();

  return definePlugin({
    name: options.name ?? `@zee/db:${decoratorName}`,
    seed: options.seed ?? { decoratorName, scope },
    async setup(app) {
      const client =
        typeof options.client === 'function'
          ? await (options.client as () => MaybePromise<Client>)()
          : options.client;

      const decorated = app.decorate(decoratorName, client);

      if (options.ping) {
        const pingFn = options.ping;
        decorated.onStart(async () => {
          await pingFn(client);
        });
      }

      if (options.close) {
        const closeFn = options.close;
        decorated.onStop(async () => {
          await closeFn(client);
        });
      }

      if (options.beginRequest) {
        const beginFn = options.beginRequest;
        const endFn = options.endRequest;
        const withResolve = decorated.resolve(
          async (ctx) => {
            const tx = await beginFn(client, ctx);
            txMap.set(ctx.request, tx);
            return { dbSession: tx } as { dbSession: Tx };
          },
          { scope }
        );
        if (endFn) {
          withResolve.onAfterResponse(
            async (ctx) => {
              const tx = txMap.get(ctx.request);
              if (tx !== undefined) {
                txMap.delete(ctx.request);
                await endFn(tx, ctx);
              }
            },
            { scope }
          );
        }
        return withResolve as Zee<any, any, any, any, any>;
      }

      return decorated as Zee<any, any, any, any, any>;
    },
  });
}

/* -------------------------------------------------------------------------- */
/* 3. Cache Plugin (MemoryStore + Redis Adapter)                              */
/* -------------------------------------------------------------------------- */

export interface CacheStore {
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string, ttlMs?: number): Promise<void> | void;
  delete(key: string): Promise<void> | void;
  dispose?(): Promise<void> | void;
}

export class MemoryCacheStore implements CacheStore {
  private readonly items = new Map<string, { value: string; expiresAt: number | null }>();
  private readonly maxEntries: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: { maxEntries?: number; sweepIntervalMs?: number } = {}) {
    this.maxEntries = options.maxEntries ?? 10_000;
    const sweepMs = options.sweepIntervalMs ?? 60_000;
    if (sweepMs > 0) {
      this.timer = setInterval(() => this.sweep(), sweepMs);
      if (typeof (this.timer as { unref?: () => void }).unref === 'function') {
        (this.timer as { unref: () => void }).unref();
      }
    }
  }

  get(key: string): string | null {
    const entry = this.items.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.items.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key: string, value: string, ttlMs?: number): void {
    const now = Date.now();
    if (!this.items.has(key) && this.items.size >= this.maxEntries) {
      this.sweep(now);
      if (this.items.size >= this.maxEntries) {
        const oldest = this.items.keys().next().value;
        if (oldest !== undefined) this.items.delete(oldest);
      }
    }
    const expiresAt = ttlMs !== undefined && ttlMs > 0 ? now + ttlMs : null;
    this.items.set(key, { value, expiresAt });
  }

  delete(key: string): void {
    this.items.delete(key);
  }

  private sweep(now = Date.now()): void {
    for (const [k, v] of this.items.entries()) {
      if (v.expiresAt !== null && v.expiresAt <= now) {
        this.items.delete(k);
      }
    }
  }

  dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.items.clear();
  }
}

export interface RedisLikeClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  del(key: string): Promise<unknown>;
  quit?(): Promise<unknown>;
}

export function createRedisCacheAdapter(
  redis: RedisLikeClient,
  options: { keyPrefix?: string } = {}
): CacheStore {
  const prefix = options.keyPrefix ?? 'zee:';
  return {
    get(key) {
      return redis.get(`${prefix}${key}`);
    },
    async set(key, value, ttlMs) {
      const fullKey = `${prefix}${key}`;
      if (ttlMs !== undefined && ttlMs > 0) {
        await redis.set(fullKey, value, 'PX', Math.max(1, Math.floor(ttlMs)));
      } else {
        await redis.set(fullKey, value);
      }
    },
    async delete(key) {
      await redis.del(`${prefix}${key}`);
    },
    async dispose() {
      await redis.quit?.();
    },
  };
}

export interface ZeeCacheService {
  get<T = unknown>(key: string): Promise<T | null>;
  set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void>;
  delete(key: string): Promise<void>;
  remember<T>(
    key: string,
    ttlMs: number,
    loader: () => MaybePromise<T>
  ): Promise<T>;
}

export interface CachePluginOptions<DecoratorName extends string = 'cache'> {
  store?: CacheStore;
  decoratorName?: DecoratorName;
  defaultTtlMs?: number;
  maxEntries?: number;
  seed?: unknown;
}

export function cachePlugin<const DecoratorName extends string = 'cache'>(
  options: CachePluginOptions<DecoratorName> = {}
) {
  const decoratorName = (options.decoratorName ?? 'cache') as DecoratorName;
  const ownStore = !options.store;
  const store =
    options.store ??
    new MemoryCacheStore({ maxEntries: options.maxEntries ?? 10_000 });
  const defaultTtlMs = options.defaultTtlMs;

  const service: ZeeCacheService = {
    async get<T = unknown>(key: string): Promise<T | null> {
      const raw = await store.get(key);
      if (raw === null) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },
    async set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void> {
      const ttl = ttlMs ?? defaultTtlMs;
      await store.set(key, JSON.stringify(value), ttl);
    },
    async delete(key: string): Promise<void> {
      await store.delete(key);
    },
    async remember<T>(
      key: string,
      ttlMs: number,
      loader: () => MaybePromise<T>
    ): Promise<T> {
      const cached = await service.get<T>(key);
      if (cached !== null) return cached;
      const loaded = await loader();
      await service.set(key, loaded, ttlMs);
      return loaded;
    },
  };

  return new Zee({
    name: `@zee/db-cache:${decoratorName}`,
    seed: options.seed ?? { decoratorName, defaultTtlMs },
  })
    .decorate(decoratorName, service)
    .onStop(async () => {
      if (ownStore) {
        await store.dispose?.();
      }
    });
}

export * from './migrations.ts';
