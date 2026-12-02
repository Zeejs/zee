#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Zee, type RouteMetadata } from '@zee-js/zee';
import {
  createMigrationRunner,
  generateMigrationFile,
  generateSeedFile,
  openSqliteClient,
  runSeeds,
} from '@zee-js/db';
import {
  checkBunCompileCompatibility,
  formatCompileCheckReport,
} from './compile-check.ts';
import {
  diffRoutes,
  formatRouteDiff,
  inspectEntryRoutesFresh,
  startDevServer,
} from './dev.ts';

export type ProjectTemplate = 'basic' | 'modular' | 'api';

export interface RouteInspectionItem {
  method: string;
  path: string;
  summary: string;
  tags: string[];
  schemas: string[];
}

export function inspectRoutes(
  app: Zee<any, any, any, any, any>
): RouteInspectionItem[] {
  return app.routes.map((r: RouteMetadata) => {
    const schemas: string[] = [];
    if (r.schemas) {
      if (r.schemas.params) schemas.push('params');
      if (r.schemas.query) schemas.push('query');
      if (r.schemas.headers) schemas.push('headers');
      if (r.schemas.cookie) schemas.push('cookie');
      if (r.schemas.body) schemas.push('body');
      if (r.schemas.response) schemas.push('response');
    }
    const summary =
      typeof r.detail?.summary === 'string'
        ? r.detail.summary
        : typeof r.detail?.description === 'string'
          ? r.detail.description
          : '';
    const tags = Array.isArray(r.detail?.tags)
      ? r.detail.tags.filter((tag): tag is string => typeof tag === 'string')
      : [];
    return {
      method: r.method,
      path: r.path,
      summary,
      tags,
      schemas,
    };
  });
}

export function formatRoutesTable(routes: RouteInspectionItem[]): string {
  if (routes.length === 0) {
    return 'No routes registered.';
  }
  const methodWidth = Math.max(6, ...routes.map((r) => r.method.length));
  const pathWidth = Math.max(4, ...routes.map((r) => r.path.length));
  const schemaWidth = Math.max(
    7,
    ...routes.map((r) => (r.schemas.length > 0 ? r.schemas.join(',').length : 1))
  );

  const header = `${'METHOD'.padEnd(methodWidth)}  ${'PATH'.padEnd(pathWidth)}  ${'SCHEMAS'.padEnd(schemaWidth)}  SUMMARY`;
  const divider = '-'.repeat(header.length);
  const rows = routes.map((r) => {
    const schemaText = r.schemas.length > 0 ? r.schemas.join(',') : '-';
    return `${r.method.padEnd(methodWidth)}  ${r.path.padEnd(pathWidth)}  ${schemaText.padEnd(schemaWidth)}  ${r.summary}`;
  });
  return [header, divider, ...rows].join('\n');
}

function findZeeExport(mod: Record<string, unknown>): Zee<any, any, any, any, any> | null {
  if (mod.default instanceof Zee) return mod.default;
  if (mod.app instanceof Zee) return mod.app;
  for (const val of Object.values(mod)) {
    if (val instanceof Zee) return val;
  }
  if (typeof mod.createApp === 'function') {
    const created = (mod.createApp as () => unknown)();
    if (created instanceof Zee) return created;
  }
  return null;
}

export async function loadZeeApp(
  entryFile: string,
  cwd = process.cwd()
): Promise<Zee<any, any, any, any, any>> {
  const resolved = path.resolve(cwd, entryFile);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Entry file not found: ${resolved}`);
  }
  const mod = (await import(pathToFileURL(resolved).href)) as Record<string, unknown>;
  const app = findZeeExport(mod);
  if (!app) {
    throw new Error(
      `No Zee instance found in ${entryFile}. Export a Zee app as default, "app", or "createApp()".`
    );
  }
  await app.ready();
  return app;
}

const SAFE_PROJECT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export interface ScaffoldOptions {
  targetDir: string;
  name?: string;
  template?: ProjectTemplate;
  overwrite?: boolean;
}

export interface ScaffoldResult {
  directory: string;
  name: string;
  template: ProjectTemplate;
  files: string[];
}

function sanitizePackageName(raw: string): string {
  const trimmed = raw.trim();
  if (!SAFE_PROJECT_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid project name "${trimmed}". Use alphanumeric characters, ".", "_", or "-".`
    );
  }
  return trimmed.toLowerCase();
}

function buildTemplateFiles(
  projectName: string,
  template: ProjectTemplate
): Record<string, string> {
  const dependencies: Record<string, string> = {
    '@zee-js/zee': '^0.2.0',
  };
  if (template === 'api') {
    dependencies['@zee-js/cors'] = '^0.2.0';
    dependencies['@zee-js/security'] = '^0.2.0';
    dependencies['@zee-js/observability'] = '^0.2.0';
  }

  const pkgJson = JSON.stringify(
    {
      name: projectName,
      version: '0.2.0',
      private: true,
      type: 'module',
      scripts: {
        dev: 'tsx watch src/index.ts',
        start: 'tsx src/index.ts',
        typecheck: 'tsc --noEmit',
        'test:bun': 'bun test test/',
        'test:node': 'node --import tsx --test test/*.test.ts',
      },
      dependencies,
      devDependencies: {
        '@types/node': '^22.14.0',
        tsx: '^4.21.0',
        typescript: '^5.8.0',
      },
    },
    null,
    2
  );

  const tsconfig = JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        noEmit: true,
      },
      include: ['src/**/*.ts', 'test/**/*.ts'],
    },
    null,
    2
  );

  let entryCode: string;
  if (template === 'modular') {
    entryCode = `import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Zee, t } from '@zee-js/zee';

export const healthModule = new Zee({ name: 'health', prefix: '/health' })
  .get('/', () => ({ status: 'ok', runtime: typeof Bun !== 'undefined' ? 'bun' : 'node' }));

export const usersModule = new Zee({ name: 'users', prefix: '/users' })
  .get(
    '/:id',
    ({ params, query }) => ({ id: params.id, fields: query.fields ?? 'all' }),
    {
      params: t.Object({ id: t.String({ minLength: 1 }) }),
      query: t.Object({ fields: t.Optional(t.String()) }),
    }
  );

export function createApp() {
  return new Zee({ prefix: '/api' })
    .use(healthModule)
    .use(usersModule);
}

export const app = createApp();

if (
  import.meta.main ||
  (process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
) {
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}
`;
  } else if (template === 'api') {
    entryCode = `import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Zee, t } from '@zee-js/zee';
import { cors } from '@zee-js/cors';
import { securityHeaders, rateLimit } from '@zee-js/security';
import { requestId, logger } from '@zee-js/observability';

export function createApp() {
  return new Zee({ production: process.env.NODE_ENV === 'production' })
    .use(cors())
    .use(securityHeaders())
    .use(requestId())
    .use(logger({ level: 'info' }))
    .use(rateLimit({ max: 100, windowMs: 60_000 }))
    .get('/health', ({ requestId }) => ({ ok: true, requestId }))
    .post(
      '/items',
      ({ body }) => ({ created: true, item: body }),
      {
        body: t.Object({
          name: t.String({ minLength: 1 }),
          qty: t.Number({ minimum: 1 }),
        }),
      }
    );
}

export const app = createApp();

if (
  import.meta.main ||
  (process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
) {
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}
`;
  } else {
    entryCode = `import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Zee, t } from '@zee-js/zee';

export function createApp() {
  return new Zee()
    .get('/', () => ({ framework: 'zee', message: 'Hello from Zee!' }))
    .get(
      '/greet/:name',
      ({ params }) => ({ greeting: \`Hello, \${params.name}!\` }),
      { params: t.Object({ name: t.String({ minLength: 1 }) }) }
    );
}

export const app = createApp();

if (
  import.meta.main ||
  (process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
) {
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}
`;
  }

  const testCode = `import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { testClient } from '@zee-js/zee/testing';
import { createApp } from '../src/index.ts';

describe('${projectName}', () => {
  it('responds successfully', async () => {
    const client = testClient(createApp());
    const target = ${template === 'modular' ? "'/api/health'" : template === 'api' ? "'/health'" : "'/'"};
    const res = await client.get(target);
    assert.equal(res.status, 200);
  });
});
`;

  return {
    'package.json': `${pkgJson}\n`,
    'tsconfig.json': `${tsconfig}\n`,
    '.env.example': 'PORT=3000\nNODE_ENV=development\n',
    '.gitignore': 'node_modules/\ndist/\n.env\n',
    'src/index.ts': entryCode,
    'test/app.test.ts': testCode,
  };
}

export async function scaffoldProject(
  options: ScaffoldOptions
): Promise<ScaffoldResult> {
  if (options.targetDir.indexOf('\0') !== -1) {
    throw new Error('Invalid target directory');
  }
  const absDir = path.resolve(options.targetDir);
  const projectName = sanitizePackageName(options.name ?? path.basename(absDir));
  const template: ProjectTemplate = options.template ?? 'basic';
  if (!['basic', 'modular', 'api'].includes(template)) {
    throw new Error(`Unsupported template "${template}". Use basic, modular, or api.`);
  }

  if (fs.existsSync(absDir) && !options.overwrite) {
    const existing = await fsp.readdir(absDir);
    if (existing.length > 0) {
      throw new Error(`Target directory "${absDir}" is not empty.`);
    }
  }

  const filesMap = buildTemplateFiles(projectName, template);
  const written: string[] = [];

  await fsp.mkdir(absDir, { recursive: true });
  for (const [relPath, content] of Object.entries(filesMap)) {
    const fullPath = path.resolve(absDir, relPath);
    if (!fullPath.startsWith(absDir + path.sep)) {
      throw new Error(`Unsafe template file path: ${relPath}`);
    }
    await fsp.mkdir(path.dirname(fullPath), { recursive: true });
    await fsp.writeFile(fullPath, content, 'utf8');
    written.push(relPath);
  }

  return {
    directory: absDir,
    name: projectName,
    template,
    files: written,
  };
}

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const HELP_TEXT = `Zee CLI v0.2.0

Usage:
  zee create <dir> [--template basic|modular|api]          Scaffold a new Zee project
  zee dev <entry> [--port 3000] [--watch dir] [--once]     Auto-reload server with route diff summary
  zee routes <entry-file>                                  Inspect registered routes
  zee db migrate:create <name> [--dir ./migrations]        Generate a SQLite migration (.ts/.sql)
  zee db migrate:up [--db ./app.db] [--dir ./migrations]   Apply pending migrations
  zee db migrate:down [--db ./app.db] [--dir ./migrations] Revert applied migrations
  zee db migrate:status [--db ./app.db] [--dir ./migrations]
  zee db seed:create <name> [--dir ./seeds]                Generate a seed script (.ts/.sql)
  zee db seed:run [--db ./app.db] [--dir ./seeds]          Execute seed scripts
  zee check-compile <entry> [--no-build] [--outfile path]  Verify Bun standalone binary compatibility
  zee info                                                 Show runtime & Zee environment info
  zee --help                                               Show this help message
`;

function parseFlagValue(args: string[], startIdx: number, flagName: string): {
  value: string | undefined;
  nextIdx: number;
} {
  const token = args[startIdx]!;
  if (token.startsWith(`${flagName}=`)) {
    return { value: token.slice(flagName.length + 1), nextIdx: startIdx };
  }
  if (token === flagName) {
    return { value: args[startIdx + 1], nextIdx: startIdx + 1 };
  }
  return { value: undefined, nextIdx: startIdx };
}

export async function runCli(
  argv: string[],
  options: { cwd?: string; invokedAs?: string } = {}
): Promise<CliResult> {
  const cwd = options.cwd ?? process.cwd();
  const args = [...argv];

  if (
    options.invokedAs?.includes('create-zee') &&
    args[0] &&
    !args[0].startsWith('-') &&
    args[0] !== 'create'
  ) {
    args.unshift('create');
  }

  const cmd = args[0];

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    return { exitCode: 0, stdout: HELP_TEXT, stderr: '' };
  }

  if (cmd === '--version' || cmd === '-v') {
    return { exitCode: 0, stdout: 'zee v0.2.0\n', stderr: '' };
  }

  if (cmd === 'info') {
    const bunVer = (globalThis as { Bun?: { version?: string } }).Bun?.version;
    const runtime = bunVer ? `Bun ${bunVer}` : `Node.js ${process.version}`;
    return {
      exitCode: 0,
      stdout: `Zee v0.2.0\nRuntime: ${runtime}\nPlatform: ${process.platform} ${process.arch}\n`,
      stderr: '',
    };
  }

  if (cmd === 'routes') {
    const entry = args[1];
    if (!entry) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'Missing entry file. Usage: zee routes <entry-file>\n',
      };
    }
    try {
      const app = await loadZeeApp(entry, cwd);
      const table = formatRoutesTable(inspectRoutes(app));
      return { exitCode: 0, stdout: `${table}\n`, stderr: '' };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${err instanceof Error ? err.message : String(err)}\n`,
      };
    }
  }

  if (cmd === 'create') {
    const dir = args[1];
    if (!dir || dir.startsWith('-')) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'Missing project directory. Usage: zee create <dir> [--template basic|modular|api]\n',
      };
    }
    let template: ProjectTemplate = 'basic';
    let overwrite = false;
    for (let i = 2; i < args.length; i++) {
      const flag = args[i]!;
      if (flag === '--template' || flag === '-t') {
        const val = args[i + 1];
        if (!val) {
          return { exitCode: 1, stdout: '', stderr: 'Missing value for --template\n' };
        }
        template = val as ProjectTemplate;
        i++;
      } else if (flag.startsWith('--template=')) {
        template = flag.slice('--template='.length) as ProjectTemplate;
      } else if (flag === '--overwrite') {
        overwrite = true;
      }
    }

    try {
      const result = await scaffoldProject({
        targetDir: path.resolve(cwd, dir),
        template,
        overwrite,
      });
      return {
        exitCode: 0,
        stdout: `Scaffolded Zee project "${result.name}" (${result.template}) in ${result.directory}\nFiles:\n${result.files.map((f) => `  - ${f}`).join('\n')}\n`,
        stderr: '',
      };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${err instanceof Error ? err.message : String(err)}\n`,
      };
    }
  }

  if (cmd === 'dev') {
    const entry = args[1];
    if (!entry || entry.startsWith('-')) {
      return {
        exitCode: 1,
        stdout: '',
        stderr:
          'Missing entry file. Usage: zee dev <entry-file> [--port 3000] [--watch <dir>] [--runtime bun|node] [--once]\n',
      };
    }

    let port: number | undefined;
    let watchDir: string | undefined;
    let runtime: 'bun' | 'node' | undefined;
    let once = false;

    for (let i = 2; i < args.length; i++) {
      const flag = args[i]!;
      if (flag === '--once') {
        once = true;
      } else if (flag === '--port' || flag === '-p' || flag.startsWith('--port=')) {
        const res = flag.startsWith('-p')
          ? { value: args[i + 1], nextIdx: i + 1 }
          : parseFlagValue(args, i, '--port');
        if (!res.value || !/^\d+$/.test(res.value)) {
          return { exitCode: 1, stdout: '', stderr: 'Invalid value for --port\n' };
        }
        port = Number(res.value);
        i = res.nextIdx;
      } else if (flag === '--watch' || flag.startsWith('--watch=')) {
        const res = parseFlagValue(args, i, '--watch');
        if (!res.value) {
          return { exitCode: 1, stdout: '', stderr: 'Missing value for --watch\n' };
        }
        watchDir = res.value;
        i = res.nextIdx;
      } else if (flag === '--runtime' || flag.startsWith('--runtime=')) {
        const res = parseFlagValue(args, i, '--runtime');
        if (res.value !== 'bun' && res.value !== 'node') {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'Invalid --runtime value. Use "bun" or "node".\n',
          };
        }
        runtime = res.value;
        i = res.nextIdx;
      }
    }

    try {
      if (once) {
        const routes = await inspectEntryRoutesFresh(entry, { cwd, runtime });
        const diff = diffRoutes([], routes);
        return {
          exitCode: 0,
          stdout: `${formatRouteDiff(diff, true)}\n`,
          stderr: '',
        };
      }

      const handle = await startDevServer({
        entryFile: entry,
        cwd,
        watchDir,
        port,
        runtime,
      });

      await new Promise<void>((resolve) => {
        const shutdown = async () => {
          process.off('SIGINT', onSigInt);
          process.off('SIGTERM', onSigTerm);
          await handle.stop();
          resolve();
        };
        const onSigInt = () => void shutdown();
        const onSigTerm = () => void shutdown();
        process.on('SIGINT', onSigInt);
        process.on('SIGTERM', onSigTerm);
      });

      return { exitCode: 0, stdout: '', stderr: '' };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${err instanceof Error ? err.message : String(err)}\n`,
      };
    }
  }

  if (cmd === 'db') {
    const action = args[1];
    if (!action) {
      return {
        exitCode: 1,
        stdout: '',
        stderr:
          'Missing db action. Use migrate:create, migrate:up, migrate:down, migrate:status, seed:create, or seed:run.\n',
      };
    }

    let targetName: string | undefined;
    let dbFile = path.resolve(cwd, 'app.db');
    let dir: string | undefined;
    let format: 'ts' | 'sql' = 'ts';
    let table: string | undefined;
    let steps: number | undefined;
    let timestamp: string | undefined;

    for (let i = 2; i < args.length; i++) {
      const token = args[i]!;
      if (!token.startsWith('-') && !targetName) {
        targetName = token;
        continue;
      }
      if (token === '--db' || token.startsWith('--db=')) {
        const res = parseFlagValue(args, i, '--db');
        if (!res.value) return { exitCode: 1, stdout: '', stderr: 'Missing value for --db\n' };
        dbFile = res.value === ':memory:' ? ':memory:' : path.resolve(cwd, res.value);
        i = res.nextIdx;
      } else if (token === '--dir' || token.startsWith('--dir=')) {
        const res = parseFlagValue(args, i, '--dir');
        if (!res.value) return { exitCode: 1, stdout: '', stderr: 'Missing value for --dir\n' };
        dir = path.resolve(cwd, res.value);
        i = res.nextIdx;
      } else if (token === '--format' || token.startsWith('--format=')) {
        const res = parseFlagValue(args, i, '--format');
        if (res.value !== 'ts' && res.value !== 'sql') {
          return { exitCode: 1, stdout: '', stderr: 'Invalid --format. Use "ts" or "sql".\n' };
        }
        format = res.value;
        i = res.nextIdx;
      } else if (token === '--table' || token.startsWith('--table=')) {
        const res = parseFlagValue(args, i, '--table');
        if (!res.value) return { exitCode: 1, stdout: '', stderr: 'Missing value for --table\n' };
        table = res.value;
        i = res.nextIdx;
      } else if (token === '--steps' || token.startsWith('--steps=')) {
        const res = parseFlagValue(args, i, '--steps');
        if (!res.value || !/^\d+$/.test(res.value)) {
          return { exitCode: 1, stdout: '', stderr: 'Invalid --steps value\n' };
        }
        steps = Number(res.value);
        i = res.nextIdx;
      } else if (token === '--timestamp' || token.startsWith('--timestamp=')) {
        const res = parseFlagValue(args, i, '--timestamp');
        if (!res.value) return { exitCode: 1, stdout: '', stderr: 'Missing value for --timestamp\n' };
        timestamp = res.value;
        i = res.nextIdx;
      }
    }

    try {
      if (action === 'migrate:create') {
        if (!targetName) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'Missing migration name. Usage: zee db migrate:create <name>\n',
          };
        }
        const generated = await generateMigrationFile({
          dir: dir ?? path.resolve(cwd, 'migrations'),
          name: targetName,
          format,
          table,
          timestamp,
        });
        return {
          exitCode: 0,
          stdout: `Created migration: ${generated.filePath}\n`,
          stderr: '',
        };
      }

      if (action === 'seed:create') {
        if (!targetName) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'Missing seed name. Usage: zee db seed:create <name>\n',
          };
        }
        const generated = await generateSeedFile({
          dir: dir ?? path.resolve(cwd, 'seeds'),
          name: targetName,
          format,
          table,
          timestamp,
        });
        return {
          exitCode: 0,
          stdout: `Created seed: ${generated.filePath}\n`,
          stderr: '',
        };
      }

      if (
        action === 'migrate:up' ||
        action === 'migrate:down' ||
        action === 'migrate:status'
      ) {
        const db = await openSqliteClient({ filename: dbFile });
        try {
          const runner = createMigrationRunner(db, {
            migrationsDir: dir ?? path.resolve(cwd, 'migrations'),
          });
          if (action === 'migrate:status') {
            const st = await runner.status();
            const lines = [
              `Migrations (${st.applied.length} applied, ${st.pending.length} pending, ${st.total} total):`,
              ...st.applied.map((a) => `  [x] ${a.id} (${a.applied_at})`),
              ...st.pending.map((p) => `  [ ] ${p.id}`),
            ];
            return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
          }
          if (action === 'migrate:up') {
            const res = await runner.up({ steps });
            const msg =
              res.applied.length > 0
                ? `Applied ${res.applied.length} migration(s):\n${res.applied.map((id) => `  + ${id}`).join('\n')}\n`
                : 'Database is already up to date (0 pending migrations).\n';
            return { exitCode: 0, stdout: msg, stderr: '' };
          }
          const res = await runner.down({ steps });
          const msg =
            res.reverted.length > 0
              ? `Reverted ${res.reverted.length} migration(s):\n${res.reverted.map((id) => `  - ${id}`).join('\n')}\n`
              : 'No migrations to revert.\n';
          return { exitCode: 0, stdout: msg, stderr: '' };
        } finally {
          db.close();
        }
      }

      if (action === 'seed:run') {
        const db = await openSqliteClient({ filename: dbFile });
        try {
          const res = await runSeeds(db, dir ?? path.resolve(cwd, 'seeds'));
          const msg =
            res.executed.length > 0
              ? `Executed ${res.executed.length} seed(s):\n${res.executed.map((s) => `  * ${s}`).join('\n')}\n`
              : 'No seed files found.\n';
          return { exitCode: 0, stdout: msg, stderr: '' };
        } finally {
          db.close();
        }
      }

      return {
        exitCode: 1,
        stdout: '',
        stderr: `Unknown db action "${action}". Use migrate:create, migrate:up, migrate:down, migrate:status, seed:create, or seed:run.\n`,
      };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${err instanceof Error ? err.message : String(err)}\n`,
      };
    }
  }

  if (cmd === 'check-compile') {
    const entry = args[1];
    if (!entry || entry.startsWith('-')) {
      return {
        exitCode: 1,
        stdout: '',
        stderr:
          'Missing entry file. Usage: zee check-compile <entry-file> [--no-build] [--outfile <path>] [--target <target>]\n',
      };
    }
    let compile = true;
    let outfile: string | undefined;
    let target: string | undefined;
    for (let i = 2; i < args.length; i++) {
      const flag = args[i]!;
      if (flag === '--no-build' || flag === '--static-only') {
        compile = false;
      } else if (flag === '--outfile' || flag.startsWith('--outfile=')) {
        const res = parseFlagValue(args, i, '--outfile');
        if (!res.value) return { exitCode: 1, stdout: '', stderr: 'Missing value for --outfile\n' };
        outfile = res.value;
        i = res.nextIdx;
      } else if (flag === '--target' || flag.startsWith('--target=')) {
        const res = parseFlagValue(args, i, '--target');
        if (!res.value) return { exitCode: 1, stdout: '', stderr: 'Missing value for --target\n' };
        target = res.value;
        i = res.nextIdx;
      }
    }

    try {
      const result = await checkBunCompileCompatibility(entry, {
        cwd,
        compile,
        outfile,
        target,
      });
      return {
        exitCode: result.compatible ? 0 : 1,
        stdout: `${formatCompileCheckReport(result)}\n`,
        stderr: '',
      };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${err instanceof Error ? err.message : String(err)}\n`,
      };
    }
  }

  return {
    exitCode: 1,
    stdout: '',
    stderr: `Unknown command "${cmd}". Run "zee --help" for usage.\n`,
  };
}

export * from './dev.ts';
export * from './compile-check.ts';

function isDirectCliInvocation(): boolean {
  const mainFlag = (import.meta as { main?: boolean }).main;
  if (mainFlag === true) return true;
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  const invokedAs = path.basename(process.argv[1] ?? 'zee');
  const res = await runCli(process.argv.slice(2), { invokedAs });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.exitCode;
}
