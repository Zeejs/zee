import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { MaybePromise } from '@zee-js/zee';
import type { ZeeSqliteClient } from './index.ts';

const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_SQL_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const MIGRATION_FILE_EXTS = new Set(['.sql', '.ts', '.mts', '.js', '.mjs']);

export interface MigrationDefinition {
  readonly id: string;
  readonly name: string;
  readonly checksum?: string;
  up(db: ZeeSqliteClient): MaybePromise<void>;
  down?(db: ZeeSqliteClient): MaybePromise<void>;
}

export interface SeedDefinition {
  readonly name: string;
  run(db: ZeeSqliteClient): MaybePromise<void>;
}

export interface AppliedMigrationRecord {
  readonly id: string;
  readonly name: string;
  readonly checksum: string | null;
  readonly applied_at: string;
}

export interface MigrationStatus {
  readonly applied: AppliedMigrationRecord[];
  readonly pending: Array<{ id: string; name: string }>;
  readonly total: number;
}

export interface MigrationRunnerOptions {
  /** Directory containing `.sql` / `.ts` / `.js` migration files */
  migrationsDir?: string;
  /** In-memory or statically bundled migration definitions */
  migrations?: MigrationDefinition[];
  /** Metadata table name (default: '_zee_migrations') */
  tableName?: string;
}

export interface GenerateFileOptions {
  /** Destination directory for generated file */
  dir: string;
  /** Descriptive name (e.g. 'create_users_table' or 'initial_users') */
  name: string;
  /** Output format (default: 'ts') */
  format?: 'ts' | 'sql';
  /** Optional table name hint for starter DDL/INSERT scaffolding */
  table?: string;
  /** Optional explicit timestamp prefix (defaults to current UTC YYYYMMDDHHMMSS) */
  timestamp?: string;
  /** Allow overwriting an existing file (default: false) */
  overwrite?: boolean;
}

export interface GeneratedFileResult {
  readonly filePath: string;
  readonly fileName: string;
  readonly format: 'ts' | 'sql';
}

function assertSafeName(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!SAFE_IDENTIFIER_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${label} "${raw}". Use alphanumeric characters, "_" or "-".`
    );
  }
  return trimmed;
}

function assertSafeTableName(raw: string): string {
  if (!SAFE_SQL_IDENT_RE.test(raw)) {
    throw new Error(`Invalid SQL table name "${raw}"`);
  }
  return raw;
}

function formatUtcTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    String(date.getUTCFullYear()) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds())
  );
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 16);
}

function splitSqlSections(sql: string): { upSql: string; downSql: string | null } {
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

function deriveMigrationIdAndName(fileName: string): { id: string; name: string } {
  const base = fileName.replace(/\.(sql|ts|mts|js|mjs)$/i, '');
  const idx = base.indexOf('_');
  if (idx > 0) {
    return {
      id: base,
      name: base.slice(idx + 1) || base,
    };
  }
  return { id: base, name: base };
}

async function runAtomically(
  db: ZeeSqliteClient,
  fn: (client: ZeeSqliteClient) => MaybePromise<void>
): Promise<void> {
  db.exec('BEGIN IMMEDIATE');
  try {
    await fn(db);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}

export async function loadMigrationsFromDir(
  migrationsDir: string
): Promise<MigrationDefinition[]> {
  const absDir = path.resolve(migrationsDir);
  if (!fs.existsSync(absDir)) {
    return [];
  }

  const entries = (await fsp.readdir(absDir, { withFileTypes: true }))
    .filter(
      (e) =>
        e.isFile() &&
        MIGRATION_FILE_EXTS.has(path.extname(e.name).toLowerCase()) &&
        !e.name.endsWith('.d.ts')
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  const out: MigrationDefinition[] = [];
  for (let i = 0; i < entries.length; i++) {
    const fileName = entries[i]!.name;
    const fullPath = path.resolve(absDir, fileName);
    if (!fullPath.startsWith(absDir + path.sep)) {
      throw new Error(`Unsafe migration path: ${fileName}`);
    }

    const ext = path.extname(fileName).toLowerCase();
    const { id, name } = deriveMigrationIdAndName(fileName);
    const rawContent = await fsp.readFile(fullPath, 'utf8');
    const checksum = sha256Hex(rawContent);

    if (ext === '.sql') {
      const { upSql, downSql } = splitSqlSections(rawContent);
      if (!upSql) {
        throw new Error(`Migration "${fileName}" contains empty Up SQL`);
      }
      out.push({
        id,
        name,
        checksum,
        up(db) {
          db.exec(upSql);
        },
        down: downSql
          ? (db) => {
              db.exec(downSql);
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
        throw new Error(
          `Migration "${fileName}" must export an "up(db)" function`
        );
      }
      const upFn = exported.up as (db: ZeeSqliteClient) => MaybePromise<void>;
      const downFn =
        typeof exported.down === 'function'
          ? (exported.down as (db: ZeeSqliteClient) => MaybePromise<void>)
          : undefined;
      out.push({
        id: typeof exported.id === 'string' ? exported.id : id,
        name: typeof exported.name === 'string' ? exported.name : name,
        checksum,
        up: upFn,
        down: downFn,
      });
    }
  }

  return out;
}

export async function loadSeedsFromDir(seedsDir: string): Promise<SeedDefinition[]> {
  const absDir = path.resolve(seedsDir);
  if (!fs.existsSync(absDir)) {
    return [];
  }

  const entries = (await fsp.readdir(absDir, { withFileTypes: true }))
    .filter(
      (e) =>
        e.isFile() &&
        MIGRATION_FILE_EXTS.has(path.extname(e.name).toLowerCase()) &&
        !e.name.endsWith('.d.ts')
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  const out: SeedDefinition[] = [];
  for (let i = 0; i < entries.length; i++) {
    const fileName = entries[i]!.name;
    const fullPath = path.resolve(absDir, fileName);
    if (!fullPath.startsWith(absDir + path.sep)) {
      throw new Error(`Unsafe seed path: ${fileName}`);
    }

    const ext = path.extname(fileName).toLowerCase();
    const seedName = fileName.replace(/\.(seed\.)?(sql|ts|mts|js|mjs)$/i, '');
    if (ext === '.sql') {
      const rawSql = (await fsp.readFile(fullPath, 'utf8')).trim();
      if (!rawSql) continue;
      out.push({
        name: seedName,
        run(db) {
          db.exec(rawSql);
        },
      });
    } else {
      const modUrl = `${pathToFileURL(fullPath).href}?t=${Date.now()}`;
      const mod = (await import(modUrl)) as Record<string, unknown>;
      const runner =
        typeof mod.seed === 'function'
          ? (mod.seed as (db: ZeeSqliteClient) => MaybePromise<void>)
          : typeof mod.run === 'function'
            ? (mod.run as (db: ZeeSqliteClient) => MaybePromise<void>)
            : typeof mod.default === 'function'
              ? (mod.default as (db: ZeeSqliteClient) => MaybePromise<void>)
              : null;
      if (!runner) {
        throw new Error(
          `Seed file "${fileName}" must export "seed(db)", "run(db)", or default function`
        );
      }
      out.push({ name: seedName, run: runner });
    }
  }

  return out;
}

export function createMigrationRunner(
  db: ZeeSqliteClient,
  options: MigrationRunnerOptions = {}
) {
  const tableName = assertSafeTableName(options.tableName ?? '_zee_migrations');

  const ensureTable = () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${tableName} (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT,
        applied_at TEXT NOT NULL
      );
    `);
  };

  const resolveAll = async (): Promise<MigrationDefinition[]> => {
    const list: MigrationDefinition[] = [];
    if (options.migrations) {
      list.push(...options.migrations);
    }
    if (options.migrationsDir) {
      list.push(...(await loadMigrationsFromDir(options.migrationsDir)));
    }
    const seen = new Set<string>();
    const deduped: MigrationDefinition[] = [];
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

  const getApplied = (): AppliedMigrationRecord[] => {
    ensureTable();
    return db.query<AppliedMigrationRecord>(
      `SELECT id, name, checksum, applied_at FROM ${tableName} ORDER BY id ASC`
    );
  };

  return {
    ensureTable,

    async status(): Promise<MigrationStatus> {
      const all = await resolveAll();
      const applied = getApplied();
      const appliedSet = new Set(applied.map((r) => r.id));
      const pending = all
        .filter((m) => !appliedSet.has(m.id))
        .map((m) => ({ id: m.id, name: m.name }));
      return {
        applied,
        pending,
        total: all.length,
      };
    },

    async up(opts: { steps?: number } = {}): Promise<{ applied: string[] }> {
      const all = await resolveAll();
      const appliedRecords = getApplied();
      const appliedSet = new Set(appliedRecords.map((r) => r.id));
      const pending = all.filter((m) => !appliedSet.has(m.id));
      const limit =
        opts.steps !== undefined && opts.steps > 0
          ? Math.floor(opts.steps)
          : pending.length;

      const executed: string[] = [];
      for (let i = 0; i < pending.length && i < limit; i++) {
        const mig = pending[i]!;
        await runAtomically(db, async (client) => {
          await mig.up(client);
          client.run(
            `INSERT INTO ${tableName} (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)`,
            mig.id,
            mig.name,
            mig.checksum ?? null,
            new Date().toISOString()
          );
        });
        executed.push(mig.id);
      }

      return { applied: executed };
    },

    async down(opts: { steps?: number } = {}): Promise<{ reverted: string[] }> {
      const all = await resolveAll();
      const byId = new Map(all.map((m) => [m.id, m]));
      const appliedRecords = getApplied();
      const steps =
        opts.steps !== undefined && opts.steps > 0 ? Math.floor(opts.steps) : 1;

      const reverted: string[] = [];
      const toRevert = appliedRecords.slice().reverse().slice(0, steps);

      for (let i = 0; i < toRevert.length; i++) {
        const rec = toRevert[i]!;
        const mig = byId.get(rec.id);
        if (!mig) {
          throw new Error(
            `Cannot revert migration "${rec.id}": definition not found`
          );
        }
        if (!mig.down) {
          throw new Error(
            `Migration "${rec.id}" does not define a "down" rollback handler`
          );
        }
        await runAtomically(db, async (client) => {
          await mig.down!(client);
          client.run(`DELETE FROM ${tableName} WHERE id = ?`, rec.id);
        });
        reverted.push(rec.id);
      }

      return { reverted };
    },
  };
}

/**
 * Executes seed definitions or all seed files in a directory sequentially inside transactions.
 */
export async function runSeeds(
  db: ZeeSqliteClient,
  seedsOrDir: string | SeedDefinition[]
): Promise<{ executed: string[] }> {
  const seeds =
    typeof seedsOrDir === 'string'
      ? await loadSeedsFromDir(seedsOrDir)
      : seedsOrDir;
  const executed: string[] = [];

  for (let i = 0; i < seeds.length; i++) {
    const s = seeds[i]!;
    await runAtomically(db, async (client) => {
      await s.run(client);
    });
    executed.push(s.name);
  }

  return { executed };
}

/**
 * Generates a timestamped migration file (`.ts` or `.sql`) inside `options.dir`.
 */
export async function generateMigrationFile(
  options: GenerateFileOptions
): Promise<GeneratedFileResult> {
  if (options.dir.includes('\0')) {
    throw new Error('Invalid migrations directory');
  }
  const safeName = assertSafeName(options.name, 'migration name');
  const format = options.format ?? 'ts';
  if (format !== 'ts' && format !== 'sql') {
    throw new Error(`Unsupported migration format "${format}". Use "ts" or "sql".`);
  }

  const absDir = path.resolve(options.dir);
  const stamp = options.timestamp ?? formatUtcTimestamp();
  const slug = safeName.toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
  const tableHint = options.table
    ? assertSafeTableName(options.table)
    : slug.replace(/^create_/, '').replace(/_table$/, '') || 'items';

  const fileName = `${stamp}_${slug}.${format}`;
  const fullPath = path.resolve(absDir, fileName);
  if (!fullPath.startsWith(absDir + path.sep)) {
    throw new Error(`Unsafe migration path "${fileName}"`);
  }

  const content =
    format === 'sql'
      ? `-- +zee Up
CREATE TABLE IF NOT EXISTS ${tableHint} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- +zee Down
DROP TABLE IF EXISTS ${tableHint};
`
      : `import type { ZeeSqliteClient } from '@zee-js/db';

export async function up(db: ZeeSqliteClient): Promise<void> {
  db.exec(\`
    CREATE TABLE IF NOT EXISTS ${tableHint} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  \`);
}

export async function down(db: ZeeSqliteClient): Promise<void> {
  db.exec('DROP TABLE IF EXISTS ${tableHint};');
}
`;

  await fsp.mkdir(absDir, { recursive: true });
  await fsp.writeFile(fullPath, content, {
    encoding: 'utf8',
    flag: options.overwrite ? 'w' : 'wx',
  });

  return {
    filePath: fullPath,
    fileName,
    format,
  };
}

/**
 * Generates a timestamped idempotent seed file (`.ts` or `.sql`) inside `options.dir`.
 */
export async function generateSeedFile(
  options: GenerateFileOptions
): Promise<GeneratedFileResult> {
  if (options.dir.includes('\0')) {
    throw new Error('Invalid seeds directory');
  }
  const safeName = assertSafeName(options.name, 'seed name');
  const format = options.format ?? 'ts';
  if (format !== 'ts' && format !== 'sql') {
    throw new Error(`Unsupported seed format "${format}". Use "ts" or "sql".`);
  }

  const absDir = path.resolve(options.dir);
  const stamp = options.timestamp ?? formatUtcTimestamp();
  const slug = safeName.toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
  const tableHint = options.table
    ? assertSafeTableName(options.table)
    : slug.replace(/^seed_/, '') || 'items';

  const fileName = `${stamp}_${slug}.seed.${format}`;
  const fullPath = path.resolve(absDir, fileName);
  if (!fullPath.startsWith(absDir + path.sep)) {
    throw new Error(`Unsafe seed path "${fileName}"`);
  }

  const content =
    format === 'sql'
      ? `-- Seed script for ${tableHint}
-- INSERT OR IGNORE INTO ${tableHint} (id) VALUES (1);
`
      : `import type { ZeeSqliteClient } from '@zee-js/db';

export async function seed(db: ZeeSqliteClient): Promise<void> {
  // Example: insert idempotent initial records
  db.get('SELECT 1 AS ok');
  // db.run('INSERT OR IGNORE INTO ${tableHint} (name) VALUES (?)', 'default');
}
`;

  await fsp.mkdir(absDir, { recursive: true });
  await fsp.writeFile(fullPath, content, {
    encoding: 'utf8',
    flag: options.overwrite ? 'w' : 'wx',
  });

  return {
    filePath: fullPath,
    fileName,
    format,
  };
}
