import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  definePlugin,
  type AppContextScopes,
  type HookScope,
  type MaybePromise,
  type Zee,
  type ZeeContext,
  type ZeePlugin,
} from '@zee-js/zee';
import type { AppliedMigrationRecord, MigrationStatus } from './migrations.ts';

export type PostgresBindValue =
  | string
  | number
  | bigint
  | boolean
  | Date
  | Uint8Array
  | null
  | Record<string, unknown>
  | unknown[];

export interface PostgresRunResult {
  readonly rowCount: number;
}

export interface PostgresHealthStatus {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly driver: PostgresDriverName;
  readonly replicaCount?: number;
  readonly healthyReplicas?: number;
  readonly error?: string;
}

export type PostgresDriverName = 'pg' | 'postgres' | 'bun-sql' | 'custom';

export interface PostgresRetryOptions {
  /** Maximum retry attempts for transient connection/serialization errors (default: 2) */
  maxRetries?: number;
  /** Initial backoff delay in milliseconds (default: 50) */
  baseDelayMs?: number;
  /** Maximum backoff delay in milliseconds (default: 1000) */
  maxDelayMs?: number;
  /** Optional custom predicate to decide if an error should be retried */
  shouldRetry?: (err: unknown) => boolean;
}

export interface PostgresPoolConfig {
  /** Connection string, e.g. postgres://user:pass@host:5432/db */
  url?: string;
  /** Explicit driver selection when using `url` ('auto' | 'pg' | 'postgres' | 'bun-sql') */
  driver?: 'auto' | 'pg' | 'postgres' | 'bun-sql';
  /** Maximum number of pooled connections */
  maxConnections?: number;
  /** Idle connection timeout in milliseconds */
  idleTimeoutMs?: number;
  /** Connection handshake timeout in milliseconds */
  connectTimeoutMs?: number;
  /** Per-statement timeout in milliseconds (SET LOCAL / pool statement_timeout) */
  statementTimeoutMs?: number;
  /** Application name sent to PostgreSQL */
  applicationName?: string;
  /** SSL mode passed to driver */
  ssl?: boolean | 'require' | 'prefer' | Record<string, unknown>;
}

/** Duck-typed pg.Pool / pg.PoolClient interface */
export interface PgPoolLike {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
  connect?(): Promise<{
    query<T = Record<string, unknown>>(
      sql: string,
      params?: unknown[]
    ): Promise<{ rows: T[]; rowCount?: number | null }>;
    release(err?: Error | boolean): void;
  }>;
  end?(): Promise<void>;
}

/** Duck-typed postgres.js client interface */
export interface PostgresJsLike {
  unsafe<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T[] & { count?: number }>;
  begin?<T>(fn: (tx: PostgresJsLike) => Promise<T>): Promise<T>;
  end?(options?: { timeout?: number }): Promise<void>;
}

/** Duck-typed Bun.sql client interface */
export interface BunSqlLike {
  unsafe<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T[] & { count?: number }>;
  close?(options?: { timeout?: number }): Promise<void>;
}

export type PostgresRawClient = PgPoolLike | PostgresJsLike | BunSqlLike;

export interface PostgresClientOptions extends PostgresPoolConfig {
  /** Pre-configured pool or client instance (pg.Pool, postgres.js, Bun.sql, or custom) */
  client?: PostgresRawClient;
  /** Transient error retry configuration */
  retry?: PostgresRetryOptions | false;
}

export interface ZeePostgresClient {
  readonly driver: PostgresDriverName;
  query<T = Record<string, unknown>>(
    sql: string,
    params?: PostgresBindValue[]
  ): Promise<T[]>;
  get<T = Record<string, unknown>>(
    sql: string,
    params?: PostgresBindValue[]
  ): Promise<T | null>;
  run(
    sql: string,
    params?: PostgresBindValue[]
  ): Promise<PostgresRunResult>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: ZeePostgresClient) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
  healthCheck(): Promise<PostgresHealthStatus>;
  close(): Promise<void>;
}

const TRANSIENT_PG_CODES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '53300', // too_many_connections
]);

const TRANSIENT_NODE_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

export function isTransientPostgresError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; cause?: unknown };
  if (typeof record.code === 'string') {
    if (TRANSIENT_PG_CODES.has(record.code) || TRANSIENT_NODE_CODES.has(record.code)) {
      return true;
    }
  }
  if (record.cause) {
    return isTransientPostgresError(record.cause);
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetry<T>(
  fn: () => Promise<T>,
  retryOpts: PostgresRetryOptions | false | undefined
): Promise<T> {
  if (retryOpts === false) return fn();
  const maxRetries = retryOpts?.maxRetries ?? 2;
  const baseDelayMs = retryOpts?.baseDelayMs ?? 50;
  const maxDelayMs = retryOpts?.maxDelayMs ?? 1000;
  const shouldRetry = retryOpts?.shouldRetry ?? isTransientPostgresError;

  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !shouldRetry(err)) {
        throw err;
      }
      const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exp * 0.25)));
      attempt += 1;
      await sleep(exp + jitter);
    }
  }
}

function isPgPoolLike(raw: PostgresRawClient): raw is PgPoolLike {
  return typeof (raw as PgPoolLike).query === 'function';
}

function isUnsafeLike(raw: PostgresRawClient): raw is PostgresJsLike | BunSqlLike {
  return typeof (raw as PostgresJsLike).unsafe === 'function';
}

async function resolveRawPostgresClient(
  options: PostgresClientOptions
): Promise<{ raw: PostgresRawClient; driver: PostgresDriverName; owned: boolean }> {
  if (options.client) {
    const raw = options.client;
    let driver: PostgresDriverName = 'custom';
    if (isPgPoolLike(raw)) driver = 'pg';
    else if (isUnsafeLike(raw)) driver = 'postgres';
    return { raw, driver, owned: false };
  }

  const url = options.url ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'createPostgresClient requires either `client`, `url`, or `process.env.DATABASE_URL`.'
    );
  }

  const preferred = options.driver ?? 'auto';
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

  if ((preferred === 'auto' || preferred === 'bun-sql') && isBun) {
    const bunGlobal = (globalThis as {
      Bun?: {
        SQL?: new (
          url: string,
          opts?: Record<string, unknown>
        ) => BunSqlLike;
      };
    }).Bun;
    if (typeof bunGlobal?.SQL === 'function') {
      const sql = new bunGlobal.SQL(url, {
        max: options.maxConnections ?? 10,
        idleTimeout: options.idleTimeoutMs
          ? Math.ceil(options.idleTimeoutMs / 1000)
          : undefined,
        connectionTimeout: options.connectTimeoutMs
          ? Math.ceil(options.connectTimeoutMs / 1000)
          : undefined,
        tls: options.ssl,
      });
      return { raw: sql, driver: 'bun-sql', owned: true };
    }
    if (preferred === 'bun-sql') {
      throw new Error('Bun.SQL is not available in this Bun version.');
    }
  }

  if (preferred === 'auto' || preferred === 'postgres') {
    try {
      const postgresModule = 'postgres';
      const mod = (await import(postgresModule)) as {
        default?: (url: string, opts?: Record<string, unknown>) => PostgresJsLike;
      };
      const factory = mod.default ?? (mod as unknown as (url: string, opts?: Record<string, unknown>) => PostgresJsLike);
      if (typeof factory === 'function') {
        const sql = factory(url, {
          max: options.maxConnections ?? 10,
          idle_timeout: options.idleTimeoutMs
            ? Math.ceil(options.idleTimeoutMs / 1000)
            : undefined,
          connect_timeout: options.connectTimeoutMs
            ? Math.ceil(options.connectTimeoutMs / 1000)
            : undefined,
          ssl: options.ssl,
          connection: options.applicationName
            ? { application_name: options.applicationName }
            : undefined,
        });
        return { raw: sql, driver: 'postgres', owned: true };
      }
    } catch {
      if (preferred === 'postgres') {
        throw new Error('Package "postgres" is not installed. Run `npm install postgres`.');
      }
    }
  }

  if (preferred === 'auto' || preferred === 'pg') {
    try {
      const pgModule = 'pg';
      const pgMod = (await import(pgModule)) as {
        Pool?: new (opts: Record<string, unknown>) => PgPoolLike;
        default?: { Pool?: new (opts: Record<string, unknown>) => PgPoolLike };
      };
      const PoolCtor = pgMod.Pool ?? pgMod.default?.Pool;
      if (typeof PoolCtor === 'function') {
        const pool = new PoolCtor({
          connectionString: url,
          max: options.maxConnections ?? 10,
          idleTimeoutMillis: options.idleTimeoutMs,
          connectionTimeoutMillis: options.connectTimeoutMs,
          statement_timeout: options.statementTimeoutMs,
          application_name: options.applicationName,
          ssl:
            options.ssl === 'require'
              ? { rejectUnauthorized: true }
              : options.ssl === 'prefer'
                ? { rejectUnauthorized: false }
                : options.ssl,
        });
        return { raw: pool, driver: 'pg', owned: true };
      }
    } catch {
      if (preferred === 'pg') {
        throw new Error('Package "pg" is not installed. Run `npm install pg`.');
      }
    }
  }

  throw new Error(
    'No PostgreSQL driver found. Install "postgres" or "pg", pass `client`, or run on Bun with Bun.SQL.'
  );
}

function makeScopedPgTransactionClient(
  execQuery: <T>(sql: string, params?: PostgresBindValue[]) => Promise<{ rows: T[]; rowCount: number }>,
  driver: PostgresDriverName,
  depth: number,
  savepointCounter: { count: number }
): ZeePostgresClient {
  const client: ZeePostgresClient = {
    driver,
    async query<T = Record<string, unknown>>(
      sql: string,
      params: PostgresBindValue[] = []
    ): Promise<T[]> {
      const res = await execQuery<T>(sql, params);
      return res.rows;
    },
    async get<T = Record<string, unknown>>(
      sql: string,
      params: PostgresBindValue[] = []
    ): Promise<T | null> {
      const res = await execQuery<T>(sql, params);
      return res.rows[0] ?? null;
    },
    async run(
      sql: string,
      params: PostgresBindValue[] = []
    ): Promise<PostgresRunResult> {
      const res = await execQuery<Record<string, unknown>>(sql, params);
      return { rowCount: res.rowCount };
    },
    async exec(sql: string): Promise<void> {
      await execQuery<Record<string, unknown>>(sql, []);
    },
    async transaction<T>(fn: (tx: ZeePostgresClient) => Promise<T>): Promise<T> {
      const sp = `zee_pg_sp_${++savepointCounter.count}`;
      await execQuery(`SAVEPOINT ${sp}`, []);
      const child = makeScopedPgTransactionClient(
        execQuery,
        driver,
        depth + 1,
        savepointCounter
      );
      try {
        const out = await fn(child);
        await execQuery(`RELEASE SAVEPOINT ${sp}`, []);
        return out;
      } catch (err) {
        try {
          await execQuery(`ROLLBACK TO SAVEPOINT ${sp}`, []);
          await execQuery(`RELEASE SAVEPOINT ${sp}`, []);
        } catch {
          // ignore savepoint rollback error
        }
        throw err;
      }
    },
    async ping(): Promise<boolean> {
      await execQuery('SELECT 1 AS ok', []);
      return true;
    },
    async healthCheck(): Promise<PostgresHealthStatus> {
      const t0 = performance.now();
      try {
        await execQuery('SELECT 1 AS ok', []);
        return {
          ok: true,
          latencyMs: Math.round((performance.now() - t0) * 100) / 100,
          driver,
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Math.round((performance.now() - t0) * 100) / 100,
          driver,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async close(): Promise<void> {
      // No-op inside active transaction scope
    },
  };
  return client;
}

export async function createPostgresClient(
  options: PostgresClientOptions = {}
): Promise<ZeePostgresClient> {
  const { raw, driver, owned } = await resolveRawPostgresClient(options);
  let closed = false;

  const execRaw = async <T>(
    sql: string,
    params: PostgresBindValue[] = []
  ): Promise<{ rows: T[]; rowCount: number }> => {
    if (closed) {
      throw new Error('PostgreSQL client is closed.');
    }
    if (isPgPoolLike(raw)) {
      const res = await raw.query<T>(sql, params);
      return {
        rows: res.rows,
        rowCount: res.rowCount ?? res.rows.length,
      };
    }
    if (isUnsafeLike(raw)) {
      const res = await raw.unsafe<T>(sql, params);
      const rows = Array.isArray(res) ? res : [];
      const count = (res as { count?: number }).count ?? rows.length;
      return { rows, rowCount: count };
    }
    throw new Error('Unsupported PostgreSQL client interface.');
  };

  const client: ZeePostgresClient = {
    driver,
    async query<T = Record<string, unknown>>(
      sql: string,
      params: PostgresBindValue[] = []
    ): Promise<T[]> {
      const res = await withRetry(() => execRaw<T>(sql, params), options.retry);
      return res.rows;
    },
    async get<T = Record<string, unknown>>(
      sql: string,
      params: PostgresBindValue[] = []
    ): Promise<T | null> {
      const res = await withRetry(() => execRaw<T>(sql, params), options.retry);
      return res.rows[0] ?? null;
    },
    async run(
      sql: string,
      params: PostgresBindValue[] = []
    ): Promise<PostgresRunResult> {
      const res = await withRetry(
        () => execRaw<Record<string, unknown>>(sql, params),
        options.retry
      );
      return { rowCount: res.rowCount };
    },
    async exec(sql: string): Promise<void> {
      await withRetry(
        () => execRaw<Record<string, unknown>>(sql, []),
        options.retry
      );
    },
    async transaction<T>(fn: (tx: ZeePostgresClient) => Promise<T>): Promise<T> {
      if (closed) {
        throw new Error('PostgreSQL client is closed.');
      }

      if (isPgPoolLike(raw) && typeof raw.connect === 'function') {
        const conn = await raw.connect();
        let connErr: Error | undefined;
        const execOnConn = async <R>(
          sql: string,
          params: PostgresBindValue[] = []
        ): Promise<{ rows: R[]; rowCount: number }> => {
          const res = await conn.query<R>(sql, params);
          return {
            rows: res.rows,
            rowCount: res.rowCount ?? res.rows.length,
          };
        };

        try {
          await execOnConn('BEGIN', []);
          if (options.statementTimeoutMs && options.statementTimeoutMs > 0) {
            await execOnConn(
              `SET LOCAL statement_timeout = ${Math.floor(options.statementTimeoutMs)}`,
              []
            );
          }
          const txClient = makeScopedPgTransactionClient(
            execOnConn,
            driver,
            1,
            { count: 0 }
          );
          const result = await fn(txClient);
          await execOnConn('COMMIT', []);
          return result;
        } catch (err) {
          connErr = err instanceof Error ? err : new Error(String(err));
          try {
            await execOnConn('ROLLBACK', []);
          } catch {
            // ignore rollback error
          }
          throw err;
        } finally {
          conn.release(connErr);
        }
      }

      if (!isPgPoolLike(raw) && 'begin' in raw && typeof raw.begin === 'function') {
        return raw.begin(async (pgTx: PostgresJsLike) => {
          const execOnTx = async <R>(
            sql: string,
            params: PostgresBindValue[] = []
          ): Promise<{ rows: R[]; rowCount: number }> => {
            const res = await pgTx.unsafe<R>(sql, params);
            const rows = Array.isArray(res) ? res : [];
            return {
              rows,
              rowCount: (res as { count?: number }).count ?? rows.length,
            };
          };
          const txClient = makeScopedPgTransactionClient(
            execOnTx,
            driver,
            1,
            { count: 0 }
          );
          return fn(txClient);
        });
      }

      // Fallback for single-connection custom clients without connect()/begin()
      await execRaw('BEGIN', []);
      try {
        const txClient = makeScopedPgTransactionClient(
          execRaw,
          driver,
          1,
          { count: 0 }
        );
        const result = await fn(txClient);
        await execRaw('COMMIT', []);
        return result;
      } catch (err) {
        try {
          await execRaw('ROLLBACK', []);
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    },
    async ping(): Promise<boolean> {
      await execRaw('SELECT 1 AS ok', []);
      return true;
    },
    async healthCheck(): Promise<PostgresHealthStatus> {
      const t0 = performance.now();
      try {
        await execRaw('SELECT 1 AS ok', []);
        return {
          ok: true,
          latencyMs: Math.round((performance.now() - t0) * 100) / 100,
          driver,
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Math.round((performance.now() - t0) * 100) / 100,
          driver,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (!owned && !options.client) return;
      if (isPgPoolLike(raw) && typeof raw.end === 'function') {
        await raw.end();
      } else if (!isPgPoolLike(raw) && 'end' in raw && typeof raw.end === 'function') {
        await raw.end({ timeout: 5 });
      } else if (!isPgPoolLike(raw) && 'close' in raw && typeof raw.close === 'function') {
        await raw.close({ timeout: 5 });
      }
    },
  };

  return client;
}

/* -------------------------------------------------------------------------- */
/* Read/Write Replica Router                                                  */
/* -------------------------------------------------------------------------- */

export interface ReadReplicaClientOptions {
  primary: ZeePostgresClient;
  replicas?: ZeePostgresClient[];
  /** Fall back to primary if replica query fails with a transient error (default: true) */
  fallbackToPrimary?: boolean;
}

export interface ZeeReadReplicaClient extends ZeePostgresClient {
  readonly primary: ZeePostgresClient;
  readonly replicas: readonly ZeePostgresClient[];
  /** Force query execution against the primary node (e.g. read-after-write consistency) */
  write(): ZeePostgresClient;
}

export function createReadReplicaClient(
  options: ReadReplicaClientOptions
): ZeeReadReplicaClient {
  const { primary } = options;
  const replicas = options.replicas ?? [];
  const fallbackToPrimary = options.fallbackToPrimary ?? true;
  let rrCursor = 0;

  const pickReplica = (): ZeePostgresClient => {
    if (replicas.length === 0) return primary;
    const idx = rrCursor % replicas.length;
    rrCursor = (rrCursor + 1) >>> 0;
    return replicas[idx] ?? primary;
  };

  const withReadRouting = async <T>(
    fn: (target: ZeePostgresClient) => Promise<T>
  ): Promise<T> => {
    const target = pickReplica();
    if (target === primary || !fallbackToPrimary) {
      return fn(target);
    }
    try {
      return await fn(target);
    } catch (err) {
      if (isTransientPostgresError(err)) {
        return fn(primary);
      }
      throw err;
    }
  };

  return {
    driver: primary.driver,
    primary,
    replicas,
    write() {
      return primary;
    },
    query<T = Record<string, unknown>>(
      sql: string,
      params?: PostgresBindValue[]
    ): Promise<T[]> {
      return withReadRouting((target) => target.query<T>(sql, params));
    },
    get<T = Record<string, unknown>>(
      sql: string,
      params?: PostgresBindValue[]
    ): Promise<T | null> {
      return withReadRouting((target) => target.get<T>(sql, params));
    },
    run(sql: string, params?: PostgresBindValue[]): Promise<PostgresRunResult> {
      return primary.run(sql, params);
    },
    exec(sql: string): Promise<void> {
      return primary.exec(sql);
    },
    transaction<T>(fn: (tx: ZeePostgresClient) => Promise<T>): Promise<T> {
      return primary.transaction(fn);
    },
    ping(): Promise<boolean> {
      return primary.ping();
    },
    async healthCheck(): Promise<PostgresHealthStatus> {
      const base = await primary.healthCheck();
      if (replicas.length === 0) return base;
      const replicaResults = await Promise.all(replicas.map((r) => r.healthCheck()));
      const healthyReplicas = replicaResults.filter((r) => r.ok).length;
      return {
        ...base,
        replicaCount: replicas.length,
        healthyReplicas,
      };
    },
    async close(): Promise<void> {
      await Promise.all([
        primary.close(),
        ...replicas.map((r) => r.close()),
      ]);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* PostgreSQL Migration Runner (with pg_advisory_lock)                        */
/* -------------------------------------------------------------------------- */

export interface PostgresMigrationDefinition {
  readonly id: string;
  readonly name: string;
  readonly checksum?: string;
  up(db: ZeePostgresClient): MaybePromise<void>;
  down?(db: ZeePostgresClient): MaybePromise<void>;
}

export interface PostgresMigrationRunnerOptions {
  migrationsDir?: string;
  migrations?: PostgresMigrationDefinition[];
  tableName?: string;
  /** Numeric advisory lock key to coordinate multi-instance deployments (default: 88442211) */
  advisoryLockId?: number;
}

const SAFE_PG_TABLE_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const PG_MIGRATION_EXTS = new Set(['.sql', '.ts', '.mts', '.js', '.mjs']);

function splitPgSqlSections(sql: string): { upSql: string; downSql: string | null } {
  const upMarker = /^--\s*\+zee\s+up\b.*$/im;
  const downMarker = /^--\s*\+zee\s+down\b.*$/im;
  const downMatch = downMarker.exec(sql);
  const upMatch = upMarker.exec(sql);
  if (!upMatch && !downMatch) {
    return { upSql: sql.trim(), downSql: null };
  }
  const upStart = upMatch ? upMatch.index + upMatch[0].length : 0;
  const downStart = downMatch ? downMatch.index : sql.length;
  if (downMatch && downMatch.index < upStart) {
    throw new Error('Invalid migration SQL: "-- +zee Down" must appear after "-- +zee Up"');
  }
  const upSql = sql.slice(upStart, downStart).trim();
  const downSql = downMatch
    ? sql.slice(downMatch.index + downMatch[0].length).trim()
    : null;
  return { upSql, downSql: downSql && downSql.length > 0 ? downSql : null };
}

export async function loadPostgresMigrationsFromDir(
  migrationsDir: string
): Promise<PostgresMigrationDefinition[]> {
  const absDir = path.resolve(migrationsDir);
  if (!fs.existsSync(absDir)) return [];

  const entries = (await fsp.readdir(absDir, { withFileTypes: true }))
    .filter(
      (e) =>
        e.isFile() &&
        PG_MIGRATION_EXTS.has(path.extname(e.name).toLowerCase()) &&
        !e.name.endsWith('.d.ts')
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  const out: PostgresMigrationDefinition[] = [];
  for (let i = 0; i < entries.length; i++) {
    const fileName = entries[i]!.name;
    const fullPath = path.resolve(absDir, fileName);
    if (!fullPath.startsWith(absDir + path.sep)) {
      throw new Error(`Unsafe migration path: ${fileName}`);
    }
    const ext = path.extname(fileName).toLowerCase();
    const base = fileName.replace(/\.(sql|ts|mts|js|mjs)$/i, '');
    const sepIdx = base.indexOf('_');
    const id = base;
    const name = sepIdx > 0 ? base.slice(sepIdx + 1) || base : base;
    const rawContent = await fsp.readFile(fullPath, 'utf8');
    const checksum = createHash('sha256')
      .update(rawContent, 'utf8')
      .digest('hex')
      .slice(0, 16);

    if (ext === '.sql') {
      const { upSql, downSql } = splitPgSqlSections(rawContent);
      if (!upSql) {
        throw new Error(`Migration "${fileName}" contains empty Up SQL`);
      }
      out.push({
        id,
        name,
        checksum,
        async up(db) {
          await db.exec(upSql);
        },
        down: downSql
          ? async (db) => {
              await db.exec(downSql);
            }
          : undefined,
      });
    } else {
      const modUrl = `${pathToFileURL(fullPath).href}?t=${Date.now()}`;
      const mod = (await import(modUrl)) as Record<string, unknown>;
      const exported =
        typeof mod.up === 'function'
          ? mod
          : mod.default && typeof mod.default === 'object'
            ? (mod.default as Record<string, unknown>)
            : null;
      if (!exported || typeof exported.up !== 'function') {
        throw new Error(`Migration "${fileName}" must export an "up(db)" function`);
      }
      out.push({
        id: typeof exported.id === 'string' ? exported.id : id,
        name: typeof exported.name === 'string' ? exported.name : name,
        checksum,
        up: exported.up as (db: ZeePostgresClient) => MaybePromise<void>,
        down:
          typeof exported.down === 'function'
            ? (exported.down as (db: ZeePostgresClient) => MaybePromise<void>)
            : undefined,
      });
    }
  }
  return out;
}

export function createPostgresMigrationRunner(
  db: ZeePostgresClient,
  options: PostgresMigrationRunnerOptions = {}
) {
  const tableName = options.tableName ?? '_zee_migrations';
  if (!SAFE_PG_TABLE_RE.test(tableName)) {
    throw new Error(`Invalid PostgreSQL table name "${tableName}"`);
  }
  const lockId = Math.floor(options.advisoryLockId ?? 88442211);

  const ensureTable = async (client: ZeePostgresClient = db): Promise<void> => {
    await client.exec(`
      CREATE TABLE IF NOT EXISTS ${tableName} (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  };

  const withAdvisoryLock = async <T>(
    fn: (tx: ZeePostgresClient) => Promise<T>
  ): Promise<T> => {
    return db.transaction(async (tx) => {
      await tx.run('SELECT pg_advisory_xact_lock($1)', [lockId]);
      return fn(tx);
    });
  };

  const resolveAll = async (): Promise<PostgresMigrationDefinition[]> => {
    const list: PostgresMigrationDefinition[] = [];
    if (options.migrations) list.push(...options.migrations);
    if (options.migrationsDir) {
      list.push(...(await loadPostgresMigrationsFromDir(options.migrationsDir)));
    }
    const seen = new Set<string>();
    const deduped: PostgresMigrationDefinition[] = [];
    for (let i = 0; i < list.length; i++) {
      const m = list[i]!;
      if (seen.has(m.id)) {
        throw new Error(`Duplicate migration id "${m.id}"`);
      }
      seen.add(m.id);
      deduped.push(m);
    }
    return deduped;
  };

  const getApplied = async (
    client: ZeePostgresClient = db
  ): Promise<AppliedMigrationRecord[]> => {
    await ensureTable(client);
    return client.query<AppliedMigrationRecord>(
      `SELECT id, name, checksum, applied_at::text AS applied_at FROM ${tableName} ORDER BY id ASC`
    );
  };

  return {
    ensureTable: () => ensureTable(db),

    async status(): Promise<MigrationStatus> {
      const all = await resolveAll();
      const applied = await getApplied();
      const appliedSet = new Set(applied.map((r) => r.id));
      const pending = all
        .filter((m) => !appliedSet.has(m.id))
        .map((m) => ({ id: m.id, name: m.name }));
      return { applied, pending, total: all.length };
    },

    async up(opts: { steps?: number } = {}): Promise<{ applied: string[] }> {
      const all = await resolveAll();
      return withAdvisoryLock(async (tx) => {
        const appliedRecords = await getApplied(tx);
        const appliedSet = new Set(appliedRecords.map((r) => r.id));
        const pending = all.filter((m) => !appliedSet.has(m.id));
        const limit =
          opts.steps !== undefined && opts.steps > 0
            ? Math.floor(opts.steps)
            : pending.length;

        const executed: string[] = [];
        for (let i = 0; i < pending.length && i < limit; i++) {
          const mig = pending[i]!;
          await tx.transaction(async (innerTx) => {
            await mig.up(innerTx);
            await innerTx.run(
              `INSERT INTO ${tableName} (id, name, checksum, applied_at) VALUES ($1, $2, $3, $4)`,
              [mig.id, mig.name, mig.checksum ?? null, new Date().toISOString()]
            );
          });
          executed.push(mig.id);
        }
        return { applied: executed };
      });
    },

    async down(opts: { steps?: number } = {}): Promise<{ reverted: string[] }> {
      const all = await resolveAll();
      const byId = new Map(all.map((m) => [m.id, m]));
      const steps =
        opts.steps !== undefined && opts.steps > 0 ? Math.floor(opts.steps) : 1;

      return withAdvisoryLock(async (tx) => {
        const appliedRecords = await getApplied(tx);
        const toRevert = appliedRecords.slice().reverse().slice(0, steps);
        const reverted: string[] = [];

        for (let i = 0; i < toRevert.length; i++) {
          const rec = toRevert[i]!;
          const mig = byId.get(rec.id);
          if (!mig) {
            throw new Error(`Cannot revert migration "${rec.id}": definition not found`);
          }
          if (!mig.down) {
            throw new Error(`Migration "${rec.id}" does not define a "down" rollback handler`);
          }
          await tx.transaction(async (innerTx) => {
            await mig.down!(innerTx);
            await innerTx.run(`DELETE FROM ${tableName} WHERE id = $1`, [rec.id]);
          });
          reverted.push(rec.id);
        }
        return { reverted };
      });
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Zee PostgreSQL Plugin                                                      */
/* -------------------------------------------------------------------------- */

export interface PostgresPluginOptions<
  DecoratorName extends string = 'db',
  Scope extends HookScope = 'global'
> extends PostgresClientOptions {
  decoratorName?: DecoratorName;
  scope?: Scope;
  seed?: unknown;
  /** Optional read-replica client options or pre-built ZeePostgresClient instances */
  readReplicas?: Array<ZeePostgresClient | PostgresClientOptions>;
  /** Automatically run migrations before server startup */
  migrations?: PostgresMigrationDefinition[];
  migrationsDir?: string;
  advisoryLockId?: number;
  /** Custom async migration hook executed on setup */
  migrate?: (db: ZeePostgresClient) => MaybePromise<void>;
  /** Wrap each request in a transaction exposed as `ctx.dbTx` (commits on < 500, rolls back on error/5xx) */
  autoTransaction?: boolean;
  /** Verify database connectivity with SELECT 1 on app.listen() (default: true) */
  pingOnStart?: boolean;
}

type PgAutoTxScopes<Scope extends HookScope> = Scope extends 'global'
  ? {
      local: AppContextScopes['local'];
      scoped: AppContextScopes['scoped'];
      global: { derive: {}; resolve: { dbTx: ZeePostgresClient } };
    }
  : Scope extends 'scoped'
    ? {
        local: AppContextScopes['local'];
        scoped: { derive: {}; resolve: { dbTx: ZeePostgresClient } };
        global: AppContextScopes['global'];
      }
    : {
        local: { derive: {}; resolve: { dbTx: ZeePostgresClient } };
        scoped: AppContextScopes['scoped'];
        global: AppContextScopes['global'];
      };

export function postgresPlugin<
  const DecoratorName extends string = 'db',
  const Scope extends HookScope = 'global'
>(
  options: PostgresPluginOptions<DecoratorName, Scope> & { autoTransaction: true }
): ZeePlugin<
  Zee<
    '',
    {
      decorator: Record<DecoratorName, ZeePostgresClient>;
      store: {};
      macro: {};
    },
    PgAutoTxScopes<Scope>
  >
>;
export function postgresPlugin<
  const DecoratorName extends string = 'db',
  const Scope extends HookScope = 'global'
>(
  options?: PostgresPluginOptions<DecoratorName, Scope>
): ZeePlugin<
  Zee<
    '',
    {
      decorator: Record<DecoratorName, ZeePostgresClient>;
      store: {};
      macro: {};
    },
    AppContextScopes
  >
>;
export function postgresPlugin<
  const DecoratorName extends string = 'db',
  const Scope extends HookScope = 'global'
>(options: PostgresPluginOptions<DecoratorName, Scope> = {}): ZeePlugin<any> {
  const decoratorName = (options.decoratorName ?? 'db') as DecoratorName;
  const scope = (options.scope ?? 'global') as Scope;

  return definePlugin({
    name: `@zee/db-postgres:${decoratorName}`,
    seed: options.seed ?? { decoratorName, scope, url: options.url ?? null },
    async setup(app) {
      const primary = await createPostgresClient(options);
      let db: ZeePostgresClient = primary;

      if (options.readReplicas && options.readReplicas.length > 0) {
        const replicas = await Promise.all(
          options.readReplicas.map((r) =>
            'query' in r && typeof (r as ZeePostgresClient).transaction === 'function'
              ? Promise.resolve(r as ZeePostgresClient)
              : createPostgresClient(r as PostgresClientOptions)
          )
        );
        db = createReadReplicaClient({ primary, replicas });
      }

      if (options.migrations || options.migrationsDir) {
        const runner = createPostgresMigrationRunner(primary, {
          migrations: options.migrations,
          migrationsDir: options.migrationsDir,
          advisoryLockId: options.advisoryLockId,
        });
        await runner.up();
      }
      if (options.migrate) {
        await options.migrate(primary);
      }

      let decorated = app.decorate(decoratorName, db);
      if (options.pingOnStart !== false) {
        decorated = decorated.onStart(async () => {
          await primary.ping();
        });
      }
      decorated = decorated.onStop(async () => {
        await db.close();
      });

      if (options.autoTransaction) {
        type TxHandle = {
          tx: ZeePostgresClient;
          commit: () => void;
          rollback: () => void;
        };
        const txStates = new WeakMap<
          Request,
          {
            handle: Promise<TxHandle>;
            done: Promise<void>;
            settled: boolean;
            finish: (commit: boolean) => void;
          }
        >();

        return decorated
          .resolve(
            async (ctx: ZeeContext<any, any, any, any>) => {
              let resolveTx!: (h: TxHandle) => void;
              let rejectTx!: (err: unknown) => void;
              const handle = new Promise<TxHandle>((res, rej) => {
                resolveTx = res;
                rejectTx = rej;
              });

              let resolveDecision!: (commit: boolean) => void;
              const decision = new Promise<boolean>((res) => {
                resolveDecision = res;
              });

              const done = primary
                .transaction(async (tx) => {
                  let committedExplicitly = true;
                  resolveTx({
                    tx,
                    commit() {
                      committedExplicitly = true;
                      resolveDecision(true);
                    },
                    rollback() {
                      committedExplicitly = false;
                      resolveDecision(false);
                    },
                  });
                  const shouldCommit = await decision;
                  if (!shouldCommit || !committedExplicitly) {
                    throw new Error('__zee_pg_rollback__');
                  }
                })
                .catch((err) => {
                  if (err instanceof Error && err.message === '__zee_pg_rollback__') {
                    return;
                  }
                  rejectTx(err);
                  throw err;
                });

              const txHandle = await handle;
              txStates.set(ctx.request, {
                handle,
                done,
                settled: false,
                finish: (commit: boolean) => {
                  resolveDecision(commit);
                },
              });
              return { dbTx: txHandle.tx };
            },
            { scope }
          )
          .onAfterHandle(
            async (ctx) => {
              const state = txStates.get(ctx.request);
              if (!state || state.settled) return undefined;
              state.settled = true;
              txStates.delete(ctx.request);
              const status = ctx.set.status ?? 200;
              state.finish(status < 500);
              await state.done;
              return undefined;
            },
            { scope }
          )
          .onError(
            async (ctx) => {
              const state = txStates.get(ctx.request);
              if (!state || state.settled) return undefined;
              state.settled = true;
              txStates.delete(ctx.request);
              state.finish(false);
              await state.done;
              return undefined;
            },
            { scope }
          )
          .onAfterResponse(
            async (ctx) => {
              const state = txStates.get(ctx.request);
              if (!state || state.settled) return;
              state.settled = true;
              txStates.delete(ctx.request);
              const status = ctx.response?.status ?? ctx.set.status ?? 200;
              state.finish(status < 500);
              await state.done;
            },
            { scope }
          );
      }

      return decorated;
    },
  });
}
