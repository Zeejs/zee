import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface CompileCompatibilityIssue {
  readonly severity: 'error' | 'warning';
  readonly code: string;
  readonly file: string;
  readonly line?: number;
  readonly message: string;
  readonly suggestion?: string;
}

export interface CompileCheckOptions {
  cwd?: string;
  /** Also invoke `bun build --compile` when `bun` is installed (default: true) */
  compile?: boolean;
  /** Optional output binary path (default: temp file deleted after check) */
  outfile?: string;
  /** Target platform for `bun build --compile --target=...` */
  target?: string;
}

export interface CompileCheckResult {
  readonly compatible: boolean;
  readonly entryFile: string;
  readonly bunAvailable: boolean;
  readonly bunVersion: string | null;
  readonly binaryCompiled: boolean;
  readonly binarySizeBytes?: number;
  readonly compileTimeMs?: number;
  readonly bundleModules?: number;
  readonly scannedFiles: string[];
  readonly issues: CompileCompatibilityIssue[];
  readonly compileError?: string;
}

const IMPORT_RE =
  /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*([^)'"`][^)]*)\)/g;
const DYNAMIC_REQUIRE_RE = /\brequire\s*\(\s*([^)'"`][^)]*)\)/g;
const EVAL_OR_NEW_FN_RE = /\b(?:eval|Function)\s*\(/;
const NEW_FUNCTION_RE = /\bnew\s+Function\s*\(/;
const DIRECT_NODE_SQLITE_RE = /['"]node:sqlite['"]/;
const CWD_ASSET_RE =
  /(?:staticPlugin|readFile|createReadStream)\s*\(\s*\{?[^)]*process\.cwd\s*\(/;

const RESOLVE_EXTS = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.js'];

function resolveRelativeImport(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const baseDir = path.dirname(fromFile);
  for (let i = 0; i < RESOLVE_EXTS.length; i++) {
    const candidate = path.resolve(baseDir, specifier + RESOLVE_EXTS[i]!);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

async function scanSourceGraph(entryPath: string): Promise<{
  files: string[];
  issues: CompileCompatibilityIssue[];
}> {
  const queue = [entryPath];
  const visited = new Set<string>();
  const issues: CompileCompatibilityIssue[] = [];

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);

    const content = await fsp.readFile(file, 'utf8');
    const lines = content.split('\n');

    // Follow static relative imports
    IMPORT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IMPORT_RE.exec(content)) !== null) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;
      const resolved = resolveRelativeImport(file, spec);
      if (resolved && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const lineNo = i + 1;
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

      DYNAMIC_IMPORT_RE.lastIndex = 0;
      if (DYNAMIC_IMPORT_RE.test(line)) {
        issues.push({
          severity: 'warning',
          code: 'DYNAMIC_IMPORT',
          file,
          line: lineNo,
          message:
            'Non-literal dynamic import() detected; Bun bundler cannot trace computed module paths at compile time.',
          suggestion:
            'Replace computed import() paths with static string literal imports or conditional literal branches.',
        });
      }

      DYNAMIC_REQUIRE_RE.lastIndex = 0;
      if (DYNAMIC_REQUIRE_RE.test(line)) {
        issues.push({
          severity: 'warning',
          code: 'DYNAMIC_REQUIRE',
          file,
          line: lineNo,
          message:
            'Non-literal require() detected; external dynamic dependencies may fail inside a compiled standalone binary.',
          suggestion: 'Use static ES module imports.',
        });
      }

      if (NEW_FUNCTION_RE.test(line) || /\beval\s*\(/.test(line)) {
        issues.push({
          severity: 'error',
          code: 'CODEGEN_EVAL',
          file,
          line: lineNo,
          message:
            'eval() or new Function() is incompatible with strict CSP and standalone bundle optimization.',
          suggestion: 'Use static closures instead of runtime string evaluation.',
        });
      }

      if (
        DIRECT_NODE_SQLITE_RE.test(line) &&
        !file.includes(`${path.sep}packages${path.sep}db${path.sep}`)
      ) {
        issues.push({
          severity: 'warning',
          code: 'DIRECT_NODE_SQLITE',
          file,
          line: lineNo,
          message:
            'Direct "node:sqlite" import may fail in Bun standalone binaries.',
          suggestion:
            'Use "@zee-js/db" (sqlitePlugin / openSqliteClient) which switches to bun:sqlite automatically on Bun.',
        });
      }

      if (CWD_ASSET_RE.test(line)) {
        issues.push({
          severity: 'warning',
          code: 'CWD_ASSET_PATH',
          file,
          line: lineNo,
          message:
            'process.cwd()-relative asset loading depends on the working directory where the compiled binary is executed.',
          suggestion:
            'Resolve assets relative to path.dirname(process.execPath) or bundle static files.',
        });
      }
    }
  }

  // Silence unused check while keeping helper readable
  void EVAL_OR_NEW_FN_RE;

  return { files: Array.from(visited), issues };
}

function runExecFile(
  cmd: string,
  args: string[],
  cwd: string,
  timeout = 60_000
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout }, (err, stdout, stderr) => {
      if (err) {
        const code =
          typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : 1;
        resolve({
          code,
          stdout: stdout ?? '',
          stderr: stderr || err.message,
        });
        return;
      }
      resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

/**
 * Checks whether a Zee entry file is compatible with `bun build --compile`
 * standalone binaries via static source graph analysis plus optional live Bun compilation.
 */
export async function checkBunCompileCompatibility(
  entryFile: string,
  options: CompileCheckOptions = {}
): Promise<CompileCheckResult> {
  const cwd = options.cwd ?? process.cwd();
  const absEntry = path.resolve(cwd, entryFile);
  if (!fs.existsSync(absEntry)) {
    throw new Error(`Entry file not found: ${absEntry}`);
  }

  const { files, issues } = await scanSourceGraph(absEntry);

  const bunVerRes = await runExecFile('bun', ['--version'], cwd, 5_000);
  const bunAvailable = bunVerRes.code === 0 && bunVerRes.stdout.trim().length > 0;
  const bunVersion = bunAvailable ? bunVerRes.stdout.trim() : null;

  let binaryCompiled = false;
  let binarySizeBytes: number | undefined;
  let compileTimeMs: number | undefined;
  let bundleModules: number | undefined;
  let compileError: string | undefined;

  const hasStaticErrors = issues.some((i) => i.severity === 'error');

  if (options.compile !== false && bunAvailable) {
    let tmpDir: string | null = null;
    try {
      const targetOut = options.outfile
        ? path.resolve(cwd, options.outfile)
        : path.join(
            (tmpDir = await fsp.mkdtemp(
              path.join(os.tmpdir(), 'zee-compile-check-')
            )),
            process.platform === 'win32' ? 'app.exe' : 'app-bin'
          );

      const args = ['build', '--compile', absEntry, '--outfile', targetOut];
      if (options.target) {
        args.push(`--target=${options.target}`);
      }

      const start = performance.now();
      const buildRes = await runExecFile('bun', args, cwd, 60_000);
      compileTimeMs = Number((performance.now() - start).toFixed(1));

      if (buildRes.code === 0 && fs.existsSync(targetOut)) {
        binaryCompiled = true;
        binarySizeBytes = fs.statSync(targetOut).size;
        const modMatch = /bundle\s+(\d+)\s+modules/i.exec(
          buildRes.stdout + '\n' + buildRes.stderr
        );
        if (modMatch) {
          bundleModules = Number(modMatch[1]);
        }
      } else {
        compileError =
          buildRes.stderr.trim() ||
          buildRes.stdout.trim() ||
          `bun build --compile exited with code ${buildRes.code}`;
        issues.push({
          severity: 'error',
          code: 'BUN_COMPILE_FAILED',
          file: absEntry,
          message: compileError,
        });
      }
    } finally {
      if (tmpDir) {
        await fsp.rm(tmpDir, { recursive: true, force: true });
      }
    }
  }

  const compatible =
    !hasStaticErrors &&
    issues.every((i) => i.severity !== 'error') &&
    (options.compile === false || !bunAvailable || binaryCompiled);

  return {
    compatible,
    entryFile: absEntry,
    bunAvailable,
    bunVersion,
    binaryCompiled,
    binarySizeBytes,
    compileTimeMs,
    bundleModules,
    scannedFiles: files,
    issues,
    compileError,
  };
}

export function formatCompileCheckReport(result: CompileCheckResult): string {
  const lines: string[] = [];
  lines.push(
    `Bun Standalone Binary Compatibility Check: ${result.compatible ? 'PASS' : 'FAIL'}`
  );
  lines.push(`Entry: ${result.entryFile}`);
  lines.push(`Scanned files: ${result.scannedFiles.length}`);
  lines.push(
    `Bun runtime: ${result.bunAvailable ? `Bun ${result.bunVersion}` : 'not detected on PATH (static checks only)'}`
  );
  if (result.binaryCompiled) {
    const mb =
      result.binarySizeBytes !== undefined
        ? `${(result.binarySizeBytes / (1024 * 1024)).toFixed(2)} MiB`
        : 'unknown size';
    const mods =
      result.bundleModules !== undefined ? `, ${result.bundleModules} modules` : '';
    lines.push(
      `bun build --compile: OK (${mb}${mods}, ${result.compileTimeMs ?? 0}ms)`
    );
  } else if (result.compileError) {
    lines.push(`bun build --compile: FAILED (${result.compileError})`);
  }

  if (result.issues.length > 0) {
    lines.push('');
    lines.push(`Findings (${result.issues.length}):`);
    for (let i = 0; i < result.issues.length; i++) {
      const item = result.issues[i]!;
      const loc = item.line ? `:${item.line}` : '';
      lines.push(
        `  [${item.severity.toUpperCase()}] ${item.code} (${path.basename(item.file)}${loc}): ${item.message}`
      );
      if (item.suggestion) {
        lines.push(`    -> ${item.suggestion}`);
      }
    }
  } else {
    lines.push('No compatibility issues found.');
  }

  return lines.join('\n');
}
