#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = new Set(process.argv.slice(2));
const getArgValue = (flag) => {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
};

const STRICT = args.has('--strict');
const FORMAT_JSON = args.has('--json');
const FORMAT_MD = args.has('--markdown');
const FORCE_ALL = args.has('--all');
const WITH_CHECKS = args.has('--with-checks');
const BASE_REF = getArgValue('--base') ?? process.env.GITHUB_BASE_REF ?? 'origin/main';

const CODE_EXTS = new Set(['.ts', '.mts', '.tsx', '.js', '.mjs', '.cjs']);
const WORKFLOW_EXTS = new Set(['.yml', '.yaml']);
const IGNORE_DIRS = new Set(['node_modules', 'dist', '.git', '.wrangler', '.aistudio', 'coverage']);

const SEVERITY_ORDER = {
  CRITICAL: 0,
  HIGH: 1,
  WARN: 2,
  INFO: 3,
};

const findings = [];

function addFinding({ severity, rule, file, line = 1, message, remediation }) {
  findings.push({
    severity,
    rule,
    file: file.replace(/\\/g, '/'),
    line,
    message,
    remediation,
  });
}

function isIgnoredByComment(lines, lineIdx, rule) {
  const current = lines[lineIdx] ?? '';
  const prev = lineIdx > 0 ? lines[lineIdx - 1] ?? '' : '';
  const marker = `zee-review-ignore`;
  if (current.includes(marker) && (current.includes(rule) || current.endsWith(marker))) {
    return true;
  }
  if (prev.includes(marker) && (prev.includes(rule) || prev.trim().endsWith(marker))) {
    return true;
  }
  return false;
}

async function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (CODE_EXTS.has(ext) || WORKFLOW_EXTS.has(ext) || entry.name === 'package.json') {
        out.push(path.relative(ROOT, full).replace(/\\/g, '/'));
      }
    }
  }
  return out;
}

function tryGetChangedFiles(baseRef) {
  if (FORCE_ALL || !fs.existsSync(path.join(ROOT, '.git'))) {
    return null;
  }
  const commands = [
    ['diff', '--name-only', '--diff-filter=ACMRT', `${baseRef}...HEAD`],
    ['diff', '--name-only', '--diff-filter=ACMRT', 'HEAD'],
    ['diff', '--cached', '--name-only', '--diff-filter=ACMRT'],
  ];
  for (const cmdArgs of commands) {
    try {
      const stdout = execFileSync('git', cmdArgs, {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const files = stdout
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && fs.existsSync(path.join(ROOT, s)));
      if (files.length > 0) {
        return [...new Set(files)];
      }
    } catch {
      // try next git diff strategy
    }
  }
  return null;
}

function isPackageSrc(relPath) {
  return /^packages\/[^/]+\/src\//.test(relPath);
}

function isTestFile(relPath) {
  return (
    /\/test\//.test(relPath) ||
    /\.test\.[cm]?[jt]sx?$/.test(relPath) ||
    /\/examples\//.test(relPath) ||
    /\/benchmarks\//.test(relPath)
  );
}

function isSelfScript(relPath) {
  return relPath === 'scripts/pr-review.mjs';
}

function checkPackageInvariants() {
  const corePkgPath = path.join(ROOT, 'packages/zee/package.json');
  if (fs.existsSync(corePkgPath)) {
    const corePkg = JSON.parse(fs.readFileSync(corePkgPath, 'utf8'));
    const deps = corePkg.dependencies ? Object.keys(corePkg.dependencies) : [];
    if (deps.length > 0) {
      addFinding({
        severity: 'HIGH',
        rule: 'QUA-001',
        file: 'packages/zee/package.json',
        line: 1,
        message: `@zee-js/zee must remain dependency-free, found runtime dependencies: ${deps.join(', ')}`,
        remediation: 'Remove external runtime dependencies from packages/zee/package.json or place integrations in a separate @zee-js/* package.',
      });
    }
  }
}

function stripStringsAndRegexes(line) {
  return line
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/\/(?:\\.|[^/\\])+\/[gimsuy]*/g, '//');
}

function scanCodeFile(relPath, content) {
  if (isSelfScript(relPath)) return;

  const lines = content.split('\n');
  const pkgSrc = isPackageSrc(relPath);
  const testOrExample = isTestFile(relPath);
  const isCliSrc = relPath.startsWith('packages/cli/src/');
  const isObservabilitySrc = relPath.startsWith('packages/observability/src/');
  const importsChildProcess = /['"](?:node:)?child_process['"]/.test(content);

  const secretPatterns = [
    { re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/, label: 'Private key material' },
    { re: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{30,}\b/, label: 'GitHub token' },
    { re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/, label: 'GitHub fine-grained PAT' },
    { re: /\bnpm_[A-Za-z0-9]{30,}\b/, label: 'npm access token' },
    { re: /\bAIza[0-9A-Za-z_-]{30,}\b/, label: 'Google API key' },
    { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'AWS access key ID' },
    { re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/, label: 'Slack token' },
    { re: /\bsk_live_[0-9a-zA-Z]{20,}\b/, label: 'Stripe live key' },
  ];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const lineNo = i + 1;
    const trimmed = line.trim();

    if (isIgnoredByComment(lines, i, 'SEC-') || isIgnoredByComment(lines, i, 'QUA-')) {
      continue;
    }

    // SEC-001: Hardcoded secrets
    for (const pat of secretPatterns) {
      if (pat.re.test(line) && !isIgnoredByComment(lines, i, 'SEC-001')) {
        addFinding({
          severity: 'CRITICAL',
          rule: 'SEC-001',
          file: relPath,
          line: lineNo,
          message: `Potential hardcoded secret detected (${pat.label}).`,
          remediation: 'Move credentials to environment variables or GitHub Secrets.',
        });
      }
    }

    // Skip comment lines for remaining syntax/AST-like heuristics
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
      if (pkgSrc && /@ts-(?:ignore|nocheck)\b/.test(line) && !isIgnoredByComment(lines, i, 'QUA-004')) {
        addFinding({
          severity: 'WARN',
          rule: 'QUA-004',
          file: relPath,
          line: lineNo,
          message: 'Unjustified TypeScript suppression (@ts-ignore / @ts-nocheck) in package source.',
          remediation: 'Fix the underlying type or use @ts-expect-error with an explanation.',
        });
      }
      continue;
    }

    const codeOnly = stripStringsAndRegexes(line);

    // SEC-002: Dynamic code generation (CSP / eval safety)
    if (!testOrExample && (pkgSrc || relPath.startsWith('scripts/'))) {
      if (
        (/\beval\s*\(/.test(codeOnly) || /\bnew\s+Function\s*\(/.test(codeOnly) || /\bvm\.runIn/.test(codeOnly)) &&
        !isIgnoredByComment(lines, i, 'SEC-002')
      ) {
        addFinding({
          severity: 'CRITICAL',
          rule: 'SEC-002',
          file: relPath,
          line: lineNo,
          message: 'Dynamic code execution (`eval` / `new Function` / `vm.runIn*`) violates Zee CSP-safe design.',
          remediation: 'Replace dynamic code generation with plain closures or static helpers.',
        });
      }
    }

    // SEC-003: Shell execution with interpolated command strings
    if (!testOrExample && importsChildProcess && (pkgSrc || relPath.startsWith('scripts/'))) {
      if (
        /(?:^|[^\w.])(?:exec|execSync)\s*\(\s*`[^`]*\$\{/.test(line) &&
        !isIgnoredByComment(lines, i, 'SEC-003')
      ) {
        addFinding({
          severity: 'HIGH',
          rule: 'SEC-003',
          file: relPath,
          line: lineNo,
          message: 'Shell command string interpolation with exec()/execSync() risks command injection.',
          remediation: 'Use execFile() / execFileSync() with a fixed executable and argument array.',
        });
      }
    }

    // SEC-004: Unsafe SQL template interpolation in DML queries
    if (pkgSrc && !testOrExample) {
      if (
        /`\s*(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{[^}]+\}/i.test(line) &&
        !/\$\{tableName\}/.test(line) &&
        !isIgnoredByComment(lines, i, 'SEC-004')
      ) {
        addFinding({
          severity: 'HIGH',
          rule: 'SEC-004',
          file: relPath,
          line: lineNo,
          message: 'Potential SQL string interpolation detected inside query template literal.',
          remediation: 'Use parameterized bindings (? or $1) for values, and validate SQL identifiers with a strict allowlist.',
        });
      }
    }

    // SEC-005: Raw HTML injection sinks in library or web app code
    if (
      (/\bdangerouslySetInnerHTML\b/.test(codeOnly) || /\.innerHTML\s*=/.test(codeOnly)) &&
      !isIgnoredByComment(lines, i, 'SEC-005')
    ) {
      addFinding({
        severity: 'HIGH',
        rule: 'SEC-005',
        file: relPath,
        line: lineNo,
        message: 'Raw HTML sink (`innerHTML` / `dangerouslySetInnerHTML`) may expose XSS vulnerabilities.',
        remediation: 'Use safe JSX/textContent bindings or sanitize untrusted HTML strictly.',
      });
    }

    // QUA-002: Relative imports in packages/*/src/ must use .ts extension for tsc -b
    if (pkgSrc) {
      const jsImportMatch = /(?:import|export)\s+[^'"]*from\s+['"](\.\.?\/[^'"]+\.js)['"]/.exec(line);
      if (jsImportMatch && !isIgnoredByComment(lines, i, 'QUA-002')) {
        addFinding({
          severity: 'HIGH',
          rule: 'QUA-002',
          file: relPath,
          line: lineNo,
          message: `Relative import "${jsImportMatch[1]}" uses ".js" instead of ".ts" inside packages/*/src/.`,
          remediation: 'Use `.ts` extension for relative imports in src/; `tsc -b` rewrites `.ts` -> `.js` on emit.',
        });
      }

      // QUA-003: debugger or stray console.log in library source
      if (/\bdebugger\b/.test(codeOnly) && !isIgnoredByComment(lines, i, 'QUA-003')) {
        addFinding({
          severity: 'HIGH',
          rule: 'QUA-003',
          file: relPath,
          line: lineNo,
          message: 'Stray `debugger` statement left in package source.',
          remediation: 'Remove `debugger` before merging.',
        });
      } else if (
        !isCliSrc &&
        !isObservabilitySrc &&
        /\bconsole\.log\s*\(/.test(codeOnly) &&
        !isIgnoredByComment(lines, i, 'QUA-003')
      ) {
        addFinding({
          severity: 'WARN',
          rule: 'QUA-003',
          file: relPath,
          line: lineNo,
          message: 'Stray `console.log()` in non-CLI library source.',
          remediation: 'Remove debug logging or route logs through `@zee-js/observability` logger.',
        });
      }
    }
  }

  // QUA-005: Large source file check
  if (pkgSrc && lines.length > 1500) {
    addFinding({
      severity: 'INFO',
      rule: 'QUA-005',
      file: relPath,
      line: 1,
      message: `Large source module (${lines.length} lines). Consider splitting cohesive concerns if expanding further.`,
      remediation: 'Evaluate modularizing new subsystems into dedicated files.',
    });
  }
}

function scanWorkflowFile(relPath, content) {
  const lines = content.split('\n');
  const dangerousExpr = /\$\{\{\s*github\.event\.(?:pull_request|issue|comment|review|head_repository)\.[^}]*(?:title|body|name|label|ref|email)|github\.head_ref\s*\}\}/;

  let inRunBlock = false;
  let runIndent = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const lineNo = i + 1;
    const indent = line.search(/\S/);
    if (indent === -1) continue;

    if (/^\s*(?:-\s*)?run:\s*/.test(line)) {
      inRunBlock = true;
      runIndent = indent;
    } else if (inRunBlock && indent <= runIndent && !/^\s*$/.test(line)) {
      inRunBlock = false;
    }

    if (inRunBlock && dangerousExpr.test(line) && !isIgnoredByComment(lines, i, 'SEC-006')) {
      addFinding({
        severity: 'HIGH',
        rule: 'SEC-006',
        file: relPath,
        line: lineNo,
        message: 'Untrusted GitHub event expression interpolated directly inside workflow `run:` script.',
        remediation: 'Assign `${{ ... }}` to an `env:` variable and reference `"$ENV_VAR"` in bash.',
      });
    }
  }
}

function checkTestCoverageForChangedSrc(changedFiles) {
  if (!changedFiles) return;
  const touchedPkgs = new Set();
  for (const file of changedFiles) {
    const m = /^packages\/([^/]+)\/src\//.exec(file);
    if (m && m[1]) touchedPkgs.add(m[1]);
  }
  for (const pkg of touchedPkgs) {
    const testDir = path.join(ROOT, 'packages', pkg, 'test');
    const hasTests =
      fs.existsSync(testDir) &&
      fs.readdirSync(testDir).some((f) => f.endsWith('.test.ts'));
    if (!hasTests) {
      addFinding({
        severity: 'WARN',
        rule: 'QUA-006',
        file: `packages/${pkg}`,
        line: 1,
        message: `Source files changed in "@zee-js/${pkg}" without any test file under packages/${pkg}/test/.`,
        remediation: `Add dual-runtime tests under packages/${pkg}/test/*.test.ts.`,
      });
    }
  }
}

function runOptionalVerificationChecks() {
  const steps = [
    ['typecheck:packages', ['run', 'typecheck:packages']],
    ['build:packages', ['run', 'build:packages']],
    ['test:node', ['run', 'test:node']],
    ['test:bun', ['run', 'test:bun']],
    ['verify:dist', ['run', 'verify:dist']],
  ];
  for (const [label, npmArgs] of steps) {
    console.log(`\n==> Running ${label}...`);
    execFileSync('npm', npmArgs, { cwd: ROOT, stdio: 'inherit' });
  }
}

function formatMarkdownReport(scannedCount, modeLabel) {
  const counts = { CRITICAL: 0, HIGH: 0, WARN: 0, INFO: 0 };
  for (const f of findings) {
    counts[f.severity] = (counts[f.severity] ?? 0) + 1;
  }

  const statusEmoji = counts.CRITICAL + counts.HIGH === 0 ? '✅' : '❌';
  const lines = [
    `## ${statusEmoji} Zee PR Quality & Security Review`,
    '',
    `- **Scope**: ${modeLabel} (${scannedCount} file(s) scanned)`,
    `- **Summary**: \`${counts.CRITICAL}\` Critical · \`${counts.HIGH}\` High · \`${counts.WARN}\` Warning · \`${counts.INFO}\` Info`,
    '',
  ];

  if (findings.length === 0) {
    lines.push('No security vulnerabilities or architectural invariant violations found.');
    return lines.join('\n');
  }

  lines.push('| Severity | Rule | Location | Finding |');
  lines.push('|---|---|---|---|');
  for (const f of findings) {
    lines.push(`| **${f.severity}** | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`);
  }
  lines.push('');
  lines.push('### Remediation Hints');
  const seenRules = new Set();
  for (const f of findings) {
    if (seenRules.has(f.rule)) continue;
    seenRules.add(f.rule);
    lines.push(`- **\`${f.rule}\`**: ${f.remediation}`);
  }
  return lines.join('\n');
}

async function main() {
  const changed = tryGetChangedFiles(BASE_REF);
  let targetFiles;
  let modeLabel;

  if (changed && changed.length > 0) {
    targetFiles = changed.filter((f) => {
      const ext = path.extname(f).toLowerCase();
      return CODE_EXTS.has(ext) || WORKFLOW_EXTS.has(ext) || f === 'package.json';
    });
    modeLabel = `git diff (${BASE_REF})`;
  } else {
    targetFiles = [];
    for (const dir of ['packages', 'scripts', 'examples', '.github', 'src']) {
      await walkFiles(path.join(ROOT, dir), targetFiles);
    }
    modeLabel = 'full repository';
  }

  checkPackageInvariants();
  checkTestCoverageForChangedSrc(changed);

  for (const relPath of targetFiles) {
    const absPath = path.join(ROOT, relPath);
    if (!fs.existsSync(absPath)) continue;
    const content = await fsp.readFile(absPath, 'utf8');
    const ext = path.extname(relPath).toLowerCase();
    if (WORKFLOW_EXTS.has(ext) && relPath.startsWith('.github/workflows/')) {
      scanWorkflowFile(relPath, content);
    } else if (CODE_EXTS.has(ext)) {
      scanCodeFile(relPath, content);
    }
  }

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

  const blockingCount = findings.filter(
    (f) => f.severity === 'CRITICAL' || f.severity === 'HIGH'
  ).length;

  if (FORMAT_JSON) {
    console.log(
      JSON.stringify(
        {
          scope: modeLabel,
          scannedFiles: targetFiles.length,
          blockingCount,
          findings,
        },
        null,
        2
      )
    );
  } else if (FORMAT_MD) {
    const md = formatMarkdownReport(targetFiles.length, modeLabel);
    console.log(md);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n', 'utf8');
    }
  } else {
    console.log(
      `Zee PR Review (${modeLabel}): scanned ${targetFiles.length} file(s), ${findings.length} finding(s) (${blockingCount} blocking)`
    );
    for (const f of findings) {
      console.log(
        `  [${f.severity}] ${f.rule} ${f.file}:${f.line} — ${f.message}`
      );
    }
    if (findings.length === 0) {
      console.log('  PASS: No security or code quality issues detected.');
    }
  }

  if (WITH_CHECKS) {
    runOptionalVerificationChecks();
  }

  if (STRICT && blockingCount > 0) {
    process.exitCode = 1;
  }
}

await main();
