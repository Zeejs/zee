import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { RouteInspectionItem } from './index.ts';

export interface UpdatedRouteItem {
  readonly before: RouteInspectionItem;
  readonly after: RouteInspectionItem;
  readonly changes: string[];
}

export interface RouteDiff {
  readonly added: RouteInspectionItem[];
  readonly removed: RouteInspectionItem[];
  readonly updated: UpdatedRouteItem[];
  readonly unchanged: RouteInspectionItem[];
  readonly totalAfter: number;
}

function routeKey(r: RouteInspectionItem): string {
  return `${r.method} ${r.path}`;
}

function arrayEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function diffRoutes(
  previous: RouteInspectionItem[],
  next: RouteInspectionItem[]
): RouteDiff {
  const prevMap = new Map<string, RouteInspectionItem>();
  for (let i = 0; i < previous.length; i++) {
    const r = previous[i]!;
    prevMap.set(routeKey(r), r);
  }

  const nextMap = new Map<string, RouteInspectionItem>();
  for (let i = 0; i < next.length; i++) {
    const r = next[i]!;
    nextMap.set(routeKey(r), r);
  }

  const added: RouteInspectionItem[] = [];
  const removed: RouteInspectionItem[] = [];
  const updated: UpdatedRouteItem[] = [];
  const unchanged: RouteInspectionItem[] = [];

  for (const [k, after] of nextMap.entries()) {
    const before = prevMap.get(k);
    if (!before) {
      added.push(after);
      continue;
    }
    const changes: string[] = [];
    if (!arrayEqual(before.schemas, after.schemas)) {
      changes.push(
        `schemas: [${before.schemas.join(',') || '-'}] -> [${after.schemas.join(',') || '-'}]`
      );
    }
    if (before.summary !== after.summary) {
      changes.push('summary');
    }
    if (!arrayEqual(before.tags, after.tags)) {
      changes.push('tags');
    }
    if (changes.length > 0) {
      updated.push({ before, after, changes });
    } else {
      unchanged.push(after);
    }
  }

  for (const [k, before] of prevMap.entries()) {
    if (!nextMap.has(k)) {
      removed.push(before);
    }
  }

  return {
    added,
    removed,
    updated,
    unchanged,
    totalAfter: next.length,
  };
}

export function formatRouteDiff(diff: RouteDiff, isInitial = false): string {
  if (isInitial) {
    if (diff.added.length === 0) {
      return 'Routes: 0 registered.';
    }
    const lines = [`Routes ready (${diff.totalAfter} total):`];
    for (let i = 0; i < diff.added.length; i++) {
      const r = diff.added[i]!;
      const schemaTag = r.schemas.length > 0 ? ` [${r.schemas.join(',')}]` : '';
      lines.push(`  + ${r.method.padEnd(6)} ${r.path}${schemaTag}`);
    }
    return lines.join('\n');
  }

  if (
    diff.added.length === 0 &&
    diff.removed.length === 0 &&
    diff.updated.length === 0
  ) {
    return `Routes unchanged (${diff.totalAfter} total).`;
  }

  const lines: string[] = [
    `Route changes (+${diff.added.length} / -${diff.removed.length} / ~${diff.updated.length}, ${diff.totalAfter} total):`,
  ];
  for (let i = 0; i < diff.added.length; i++) {
    const r = diff.added[i]!;
    const schemaTag = r.schemas.length > 0 ? ` [${r.schemas.join(',')}]` : '';
    lines.push(`  + ${r.method.padEnd(6)} ${r.path}${schemaTag}`);
  }
  for (let i = 0; i < diff.removed.length; i++) {
    const r = diff.removed[i]!;
    lines.push(`  - ${r.method.padEnd(6)} ${r.path}`);
  }
  for (let i = 0; i < diff.updated.length; i++) {
    const u = diff.updated[i]!;
    lines.push(
      `  ~ ${u.after.method.padEnd(6)} ${u.after.path} (${u.changes.join('; ')})`
    );
  }
  return lines.join('\n');
}

function detectPreferredRuntime(explicit?: 'bun' | 'node'): 'bun' | 'node' {
  if (explicit === 'bun' || explicit === 'node') return explicit;
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
    ? 'bun'
    : 'node';
}

function resolveTsxSpecifier(): string {
  try {
    if (typeof import.meta.resolve === 'function') {
      const resolved = import.meta.resolve('tsx');
      if (resolved) return resolved;
    }
  } catch {
    // Fallback to bare specifier
  }
  return 'tsx';
}

function buildInspectorScript(): string {
  return `
import { pathToFileURL } from 'node:url';
const entryUrl = process.argv[1];
const mod = await import(pathToFileURL(entryUrl).href);
const isZeeApp = (v) =>
  Boolean(v && typeof v === 'object' && Array.isArray(v.routes) && typeof v.ready === 'function');
let app = isZeeApp(mod.default)
  ? mod.default
  : isZeeApp(mod.app)
    ? mod.app
    : isZeeApp(mod.default?.default)
      ? mod.default.default
      : isZeeApp(mod.default?.app)
        ? mod.default.app
        : null;
if (!app) {
  for (const val of Object.values(mod)) {
    if (isZeeApp(val)) {
      app = val;
      break;
    }
  }
}
if (!app && mod.default && typeof mod.default === 'object') {
  for (const val of Object.values(mod.default)) {
    if (isZeeApp(val)) {
      app = val;
      break;
    }
  }
}
if (!app && typeof mod.createApp === 'function') {
  app = await mod.createApp();
}
if (!isZeeApp(app)) {
  console.error('No Zee instance found in entry module.');
  process.exit(2);
}
await app.ready();
const routes = app.routes.map((r) => {
  const schemas = [];
  if (r.schemas) {
    if (r.schemas.params) schemas.push('params');
    if (r.schemas.query) schemas.push('query');
    if (r.schemas.headers) schemas.push('headers');
    if (r.schemas.cookie) schemas.push('cookie');
    if (r.schemas.body) schemas.push('body');
    if (r.schemas.response) schemas.push('response');
  }
  const summary = typeof r.detail?.summary === 'string'
    ? r.detail.summary
    : typeof r.detail?.description === 'string'
      ? r.detail.description
      : '';
  const tags = Array.isArray(r.detail?.tags)
    ? r.detail.tags.filter((t) => typeof t === 'string')
    : [];
  return { method: r.method, path: r.path, summary, tags, schemas };
});
if (app.server && typeof app.stop === 'function') {
  await app.stop(true);
}
process.stdout.write('__ZEE_ROUTES__' + JSON.stringify(routes));
process.exit(0);
`;
}

export async function inspectEntryRoutesFresh(
  entryFile: string,
  options: { cwd?: string; runtime?: 'bun' | 'node' } = {}
): Promise<RouteInspectionItem[]> {
  const cwd = options.cwd ?? process.cwd();
  const absEntry = path.resolve(cwd, entryFile);
  if (!fs.existsSync(absEntry)) {
    throw new Error(`Entry file not found: ${absEntry}`);
  }
  const runtime = detectPreferredRuntime(options.runtime);
  const script = buildInspectorScript();
  const cmd = runtime === 'bun' ? 'bun' : process.execPath;
  const args =
    runtime === 'bun'
      ? ['-e', script, absEntry]
      : [
          '--input-type=module',
          '--import',
          resolveTsxSpecifier(),
          '-e',
          script,
          absEntry,
        ];

  return new Promise<RouteInspectionItem[]>((resolve, reject) => {
    execFile(
      cmd,
      args,
      { cwd, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            new Error(
              stderr?.trim() ||
                err.message ||
                `Failed to inspect routes for ${entryFile}`
            )
          );
          return;
        }
        const marker = '__ZEE_ROUTES__';
        const idx = stdout.lastIndexOf(marker);
        if (idx === -1) {
          reject(
            new Error(
              `Route inspection produced no output for ${entryFile}: ${stderr?.trim() || stdout.trim()}`
            )
          );
          return;
        }
        try {
          const parsed = JSON.parse(
            stdout.slice(idx + marker.length)
          ) as RouteInspectionItem[];
          resolve(parsed);
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );
  });
}

const WATCH_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.sql',
]);

function shouldIgnoreWatchPath(fileName: string): boolean {
  const norm = fileName.replace(/\\/g, '/');
  if (
    norm.includes('node_modules/') ||
    norm.includes('/.git/') ||
    norm.startsWith('.git/') ||
    norm.includes('/dist/') ||
    norm.startsWith('dist/')
  ) {
    return true;
  }
  if (/\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(norm)) {
    return true;
  }
  const ext = path.extname(norm).toLowerCase();
  if (ext && !WATCH_EXTENSIONS.has(ext)) {
    return true;
  }
  return false;
}

export interface ZeeDevOptions {
  entryFile: string;
  cwd?: string;
  watchDir?: string;
  port?: number;
  runtime?: 'bun' | 'node';
  debounceMs?: number;
  spawnWorker?: boolean;
  onLog?: (message: string) => void;
  onReload?: (info: {
    reason: string;
    diff: RouteDiff;
    routes: RouteInspectionItem[];
  }) => void;
}

export interface ZeeDevHandle {
  readonly entryFile: string;
  readonly watchDir: string;
  reload(reason?: string): Promise<RouteDiff>;
  stop(): Promise<void>;
  getCurrentRoutes(): RouteInspectionItem[];
}

async function stopChildProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) return;
  await new Promise<void>((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      resolve();
    };
    child.once('exit', done);
    child.kill('SIGTERM');
    const forceTimer = setTimeout(() => {
      if (!finished && child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }
    }, 2000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
  });
}

/**
 * Starts the Zee auto-reload dev runner:
 * watches source files, diffs route registrations on every change, prints
 * added/removed/updated routes, and restarts the server process cleanly.
 */
export async function startDevServer(
  options: ZeeDevOptions
): Promise<ZeeDevHandle> {
  const cwd = options.cwd ?? process.cwd();
  const absEntry = path.resolve(cwd, options.entryFile);
  if (!fs.existsSync(absEntry)) {
    throw new Error(`Entry file not found: ${absEntry}`);
  }
  const watchDir = path.resolve(
    cwd,
    options.watchDir ?? path.dirname(absEntry)
  );
  const runtime = detectPreferredRuntime(options.runtime);
  const debounceMs = Math.max(25, Math.floor(options.debounceMs ?? 120));
  const shouldSpawn = options.spawnWorker ?? true;
  const log =
    options.onLog ?? ((msg: string) => process.stdout.write(`${msg}\n`));

  let currentRoutes: RouteInspectionItem[] = [];
  let child: ChildProcess | null = null;
  let stopped = false;
  let reloading: Promise<RouteDiff> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let watcher: fs.FSWatcher | null = null;

  const launchWorker = () => {
    if (!shouldSpawn || stopped) return;
    const cmd = runtime === 'bun' ? 'bun' : process.execPath;
    const args =
      runtime === 'bun'
        ? ['run', absEntry]
        : ['--import', resolveTsxSpecifier(), absEntry];
    const env = { ...process.env };
    if (options.port !== undefined) {
      env.PORT = String(options.port);
    }
    child = spawn(cmd, args, {
      cwd,
      env,
      stdio: 'inherit',
    });
  };

  const performReload = async (
    reason: string,
    isInitial = false
  ): Promise<RouteDiff> => {
    if (reloading) return reloading;
    reloading = (async () => {
      try {
        if (!isInitial) {
          log(`[zee dev] Change detected (${reason}), reloading...`);
        }
        await stopChildProcess(child);
        child = null;

        let nextRoutes = currentRoutes;
        try {
          nextRoutes = await inspectEntryRoutesFresh(absEntry, {
            cwd,
            runtime,
          });
        } catch (err) {
          log(
            `[zee dev] Route inspection warning: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }

        const diff = diffRoutes(currentRoutes, nextRoutes);
        currentRoutes = nextRoutes;
        log(formatRouteDiff(diff, isInitial));
        options.onReload?.({ reason, diff, routes: nextRoutes });

        if (!stopped) {
          launchWorker();
        }
        return diff;
      } finally {
        reloading = null;
      }
    })();
    return reloading;
  };

  await performReload('startup', true);

  if (fs.existsSync(watchDir)) {
    try {
      watcher = fs.watch(
        watchDir,
        { recursive: true },
        (_eventType, fileName) => {
          if (stopped) return;
          if (fileName && shouldIgnoreWatchPath(String(fileName))) return;
          if (debounceTimer !== null) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void performReload(fileName ? String(fileName) : 'file update');
          }, debounceMs);
        }
      );
    } catch {
      // Fallback: watch entry file directly if recursive fs.watch is unsupported
      watcher = fs.watch(absEntry, () => {
        if (stopped) return;
        if (debounceTimer !== null) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void performReload(path.basename(absEntry));
        }, debounceMs);
      });
    }
  }

  return {
    entryFile: absEntry,
    watchDir,
    reload(reason = 'manual') {
      return performReload(reason, false);
    },
    async stop() {
      stopped = true;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      watcher?.close();
      watcher = null;
      await stopChildProcess(child);
      child = null;
    },
    getCurrentRoutes() {
      return currentRoutes.slice();
    },
  };
}
