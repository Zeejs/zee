#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = path.join(ROOT, 'packages');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PUBLIC_DOCS_DIR = path.join(PUBLIC_DIR, 'docs');

const CHECK_MODE = process.argv.includes('--check');

const PACKAGE_ORDER = [
  'zee',
  'client',
  'db',
  'auth',
  'cors',
  'security',
  'ws',
  'openapi',
  'static',
  'upload',
  'compression',
  'observability',
  'cron',
  'cli',
];

/**
 * Bundle & load TypeScript docsData + docMarkdown cleanly in-memory using esbuild
 * so there is a single canonical source for both React UI and static .md generation.
 */
async function loadDocsSources() {
  const { default: esbuild } = await import('esbuild');
  const entryCode = `
    export { DOCUMENTATION_DATA, DOC_CATEGORIES } from './src/docsData.ts';
    export {
      DOC_PACKAGE_MAP,
      ANTI_HALLUCINATION_RULES,
      estimateTokens,
      serializeDocToMarkdown,
      buildAgentPrompt,
    } from './src/docMarkdown.ts';
  `;
  const result = await esbuild.build({
    stdin: {
      contents: entryCode,
      resolveDir: ROOT,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node20',
  });

  const code = result.outputFiles[0].text;
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  return await import(`data:text/javascript;base64,${encoded}`);
}

/**
 * Strip string literals, template literals, and comments while preserving newlines,
 * and track top-level brace depth so exports inside template strings or nested scopes
 * are never misparsed as module exports.
 */
function maskNonCodeAndFindTopLevel(source) {
  const len = source.length;
  const topLevelFlags = new Uint8Array(len);
  const cleanChars = new Array(len);

  let i = 0;
  let braceDepth = 0;
  let lastNonWs = '';

  const canStartRegex = () => {
    if (!lastNonWs) return true;
    return '=([,:;!&|?{}\n>+-*%^~'.includes(lastNonWs);
  };

  function skipQuotedString(quote) {
    cleanChars[i] = quote;
    topLevelFlags[i] = braceDepth === 0 ? 1 : 0;
    i++;
    while (i < len) {
      const c = source[i];
      if (c === '\\' && i + 1 < len) {
        cleanChars[i] = ' ';
        cleanChars[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
        i += 2;
        continue;
      }
      if (c === quote) {
        cleanChars[i] = quote;
        i++;
        break;
      }
      cleanChars[i] = c === '\n' ? '\n' : ' ';
      i++;
    }
    lastNonWs = quote;
  }

  function skipTemplateLiteral() {
    cleanChars[i] = '`';
    topLevelFlags[i] = braceDepth === 0 ? 1 : 0;
    i++;
    while (i < len) {
      const c = source[i];
      if (c === '\\' && i + 1 < len) {
        cleanChars[i] = ' ';
        cleanChars[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
        i += 2;
        continue;
      }
      if (c === '$' && source[i + 1] === '{') {
        cleanChars[i] = ' ';
        cleanChars[i + 1] = ' ';
        i += 2;
        // Scan nested JS/TS expression inside ${ ... } until matching }
        let exprDepth = 1;
        while (i < len && exprDepth > 0) {
          const ec = source[i];
          const en = source[i + 1];
          if (ec === '/' && en === '/') {
            cleanChars[i] = ' ';
            cleanChars[i + 1] = ' ';
            i += 2;
            while (i < len && source[i] !== '\n') {
              cleanChars[i] = ' ';
              i++;
            }
            continue;
          }
          if (ec === '/' && en === '*') {
            cleanChars[i] = ' ';
            cleanChars[i + 1] = ' ';
            i += 2;
            while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
              cleanChars[i] = source[i] === '\n' ? '\n' : ' ';
              i++;
            }
            if (i < len) {
              cleanChars[i] = ' ';
              cleanChars[i + 1] = ' ';
              i += 2;
            }
            continue;
          }
          if (ec === "'" || ec === '"') {
            skipQuotedString(ec);
            continue;
          }
          if (ec === '`') {
            skipTemplateLiteral();
            continue;
          }
          if (ec === '{') {
            exprDepth++;
          } else if (ec === '}') {
            exprDepth--;
          }
          cleanChars[i] = ec === '\n' ? '\n' : ' ';
          i++;
        }
        continue;
      }
      if (c === '`') {
        cleanChars[i] = '`';
        i++;
        break;
      }
      cleanChars[i] = c === '\n' ? '\n' : ' ';
      i++;
    }
    lastNonWs = '`';
  }

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      cleanChars[i] = ' ';
      cleanChars[i + 1] = ' ';
      i += 2;
      while (i < len && source[i] !== '\n') {
        cleanChars[i] = ' ';
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      cleanChars[i] = ' ';
      cleanChars[i + 1] = ' ';
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        cleanChars[i] = source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < len) {
        cleanChars[i] = ' ';
        cleanChars[i + 1] = ' ';
        i += 2;
      }
      continue;
    }

    // Regex literal
    if (ch === '/' && next !== '/' && next !== '*' && canStartRegex()) {
      cleanChars[i] = '/';
      i++;
      let inClass = false;
      while (i < len) {
        const rc = source[i];
        cleanChars[i] = ' ';
        if (rc === '\\' && i + 1 < len) {
          i += 2;
          if (i - 1 < len) cleanChars[i - 1] = ' ';
          continue;
        }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          cleanChars[i] = '/';
          i++;
          while (i < len && /[a-z]/i.test(source[i])) {
            cleanChars[i] = source[i];
            i++;
          }
          break;
        } else if (rc === '\n') {
          break;
        }
        i++;
      }
      lastNonWs = '/';
      continue;
    }

    if (ch === "'" || ch === '"') {
      skipQuotedString(ch);
      continue;
    }

    if (ch === '`') {
      skipTemplateLiteral();
      continue;
    }

    if (ch === '{') {
      topLevelFlags[i] = braceDepth === 0 ? 1 : 0;
      cleanChars[i] = ch;
      braceDepth++;
      lastNonWs = ch;
      i++;
      continue;
    }

    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      topLevelFlags[i] = braceDepth === 0 ? 1 : 0;
      cleanChars[i] = ch;
      lastNonWs = ch;
      i++;
      continue;
    }

    topLevelFlags[i] = braceDepth === 0 ? 1 : 0;
    cleanChars[i] = ch;
    if (!/\s/.test(ch)) {
      lastNonWs = ch;
    }
    i++;
  }

  let topLevelText = '';
  for (let k = 0; k < len; k++) {
    if (topLevelFlags[k] || cleanChars[k] === '\n') {
      topLevelText += cleanChars[k];
    } else {
      topLevelText += ' ';
    }
  }

  return { topLevelText, topLevelFlags };
}

function collapseWs(str) {
  return str.replace(/\s+/g, ' ').trim();
}

function extractBalancedParen(text, startIdx) {
  let depth = 0;
  let i = startIdx;
  while (i < text.length) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) {
        return { content: text.slice(startIdx + 1, i), endIdx: i };
      }
    }
    i++;
  }
  return null;
}

function extractZeeClassMethods(source) {
  const classIdx = source.indexOf('export class Zee');
  if (classIdx === -1) return [];
  const braceStart = source.indexOf('{', classIdx);
  if (braceStart === -1) return [];

  let depth = 0;
  let i = braceStart;
  while (i < source.length) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) break;
    }
    i++;
  }
  const classBody = source.slice(braceStart + 1, i);
  const { topLevelText } = maskNonCodeAndFindTopLevel(classBody);
  const methods = new Set();

  const methodRegex = /(?:^|\n)\s*(?:public\s+)?(?:async\s+)?([a-zA-Z_$][a-zA-Z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/g;
  let match;
  while ((match = methodRegex.exec(topLevelText)) !== null) {
    const name = match[1];
    if (
      name === 'constructor' ||
      name === 'if' ||
      name === 'for' ||
      name === 'while' ||
      name === 'switch' ||
      name === 'catch' ||
      name.startsWith('#') ||
      name.startsWith('_')
    ) {
      continue;
    }
    methods.add(name);
  }
  return Array.from(methods);
}

function parseModuleExportsSync(filePath, cache = new Map(), visiting = new Set()) {
  const absPath = path.resolve(filePath);
  if (cache.has(absPath)) return cache.get(absPath);
  if (visiting.has(absPath) || !fs.existsSync(absPath)) {
    return { classes: [], functions: [], values: [], types: [], signatures: {} };
  }
  visiting.add(absPath);

  const source = fs.readFileSync(absPath, 'utf8');
  const { topLevelText, topLevelFlags } = maskNonCodeAndFindTopLevel(source);

  const classes = new Set();
  const functions = new Set();
  const values = new Set();
  const types = new Set();
  const signatures = {};

  // 1. Direct export class Name
  for (const m of topLevelText.matchAll(/(?:^|\n)\s*export\s+(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g)) {
    classes.add(m[1]);
    values.add(m[1]);
    types.add(m[1]);
    if (m[1] === 'Zee') {
      const methods = extractZeeClassMethods(source);
      if (methods.length > 0) {
        signatures['Zee'] = `class Zee (methods: ${methods.join(', ')})`;
      }
    }
  }

  // 2. Direct export function name(...)
  const fnRegex = /(?:^|\n)\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^({]*>)?\s*\(/g;
  for (const m of topLevelText.matchAll(fnRegex)) {
    const fnName = m[1];
    functions.add(fnName);
    values.add(fnName);
    const openParenIdx = m.index + m[0].length - 1;
    const balanced = extractBalancedParen(source, openParenIdx);
    if (balanced && !signatures[fnName]) {
      const paramsClean = collapseWs(balanced.content);
      const compactParams = paramsClean.length > 96 ? `${paramsClean.slice(0, 93)}...` : paramsClean;
      signatures[fnName] = `${fnName}(${compactParams})`;
    }
  }

  // 3. Direct export const / let / enum
  for (const m of topLevelText.matchAll(/(?:^|\n)\s*export\s+(?:const|let|var|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    values.add(m[1]);
    if (/export\s+enum\s+/.test(m[0])) {
      types.add(m[1]);
    }
  }

  // 4. Direct export interface / type
  for (const m of topLevelText.matchAll(/(?:^|\n)\s*export\s+(?:interface|type)\s+([A-Za-z_$][\w$]*)/g)) {
    types.add(m[1]);
  }

  // 5. Re-export & grouped exports: export [type] { ... } [from '...']
  const exportGroupRegex = /(?:^|\n)\s*export\s+(type\s+)?\{([^}]*)\}(?:\s*from\s*(['"][^'"]+['"]))?/g;
  for (const m of source.matchAll(exportGroupRegex)) {
    const exportOffset = m.index + m[0].indexOf('export');
    if (!topLevelFlags[exportOffset]) continue;

    const isGroupTypeOnly = Boolean(m[1]);
    const specList = m[2];
    const fromSpec = m[3] ? m[3].slice(1, -1) : null;

    let subExports = null;
    if (fromSpec && fromSpec.startsWith('.')) {
      const targetPath = resolveRelativeTs(path.dirname(absPath), fromSpec);
      if (targetPath) {
        subExports = parseModuleExportsSync(targetPath, cache, visiting);
      }
    }

    for (const rawItem of specList.split(',')) {
      const trimmed = rawItem.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
      if (!trimmed) continue;
      let item = trimmed;
      let itemTypeOnly = isGroupTypeOnly;
      if (item.startsWith('type ')) {
        itemTypeOnly = true;
        item = item.slice(5).trim();
      }
      const asParts = item.split(/\s+as\s+/);
      const origName = asParts[0].trim();
      const exportedName = (asParts[1] ?? asParts[0]).trim();
      if (!exportedName || !/^[A-Za-z_$][\w$]*$/.test(exportedName)) continue;

      if (itemTypeOnly) {
        types.add(exportedName);
      } else {
        values.add(exportedName);
        if (subExports) {
          if (subExports.classes.includes(origName)) {
            classes.add(exportedName);
            types.add(exportedName);
          }
          if (subExports.functions.includes(origName)) {
            functions.add(exportedName);
          }
          if (subExports.types.includes(origName)) {
            types.add(exportedName);
          }
          if (subExports.signatures[origName]) {
            signatures[exportedName] = subExports.signatures[origName];
          }
        }
      }
    }
  }

  // 6. Wildcard re-exports: export [type] * from './...'
  const starRegex = /(?:^|\n)\s*export\s+(type\s+)?\*\s+from\s*(['"][^'"]+['"])/g;
  for (const m of source.matchAll(starRegex)) {
    const exportOffset = m.index + m[0].indexOf('export');
    if (!topLevelFlags[exportOffset]) continue;

    const isTypeStar = Boolean(m[1]);
    const rawRel = m[2].slice(1, -1);
    if (!rawRel || !rawRel.startsWith('.')) continue;
    const targetPath = resolveRelativeTs(path.dirname(absPath), rawRel);
    if (!targetPath) continue;
    const subExports = parseModuleExportsSync(targetPath, cache, visiting);
    for (const t of subExports.types) types.add(t);
    if (!isTypeStar) {
      for (const c of subExports.classes) classes.add(c);
      for (const f of subExports.functions) functions.add(f);
      for (const v of subExports.values) values.add(v);
      for (const [k, v] of Object.entries(subExports.signatures)) {
        if (!signatures[k]) signatures[k] = v;
      }
    }
  }

  // 7. Default export
  if (/(?:^|\n)\s*export\s+default\b/.test(topLevelText)) {
    values.add('default');
  }

  const result = {
    classes: Array.from(classes).sort(),
    functions: Array.from(functions).sort(),
    values: Array.from(values).sort(),
    types: Array.from(types).sort(),
    signatures,
  };
  cache.set(absPath, result);
  return result;
}

function resolveRelativeTs(baseDir, spec) {
  const withoutExt = spec.replace(/\.(js|mjs|cjs|ts|mts)$/, '');
  const candidates = [
    path.resolve(baseDir, spec),
    path.resolve(baseDir, `${withoutExt}.ts`),
    path.resolve(baseDir, withoutExt, 'index.ts'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return c;
    }
  }
  return null;
}

function mapDistExportToSource(pkgDir, target) {
  const importTarget =
    typeof target === 'string'
      ? target
      : target && typeof target === 'object'
        ? target.import ?? target.default ?? target.types
        : null;
  if (!importTarget || typeof importTarget !== 'string') return null;

  const relFromDist = importTarget
    .replace(/^\.\/dist\//, './src/')
    .replace(/\.(d\.ts|js|mjs)$/, '.ts');

  const exact = path.resolve(pkgDir, relFromDist);
  if (fs.existsSync(exact)) return exact;
  return null;
}

async function buildApiManifest() {
  const astCache = new Map();
  const packages = [];
  const subpathExportIndex = new Map();
  let coreVersion = '0.2.0';

  for (const pkgFolder of PACKAGE_ORDER) {
    const pkgDir = path.join(PACKAGES_DIR, pkgFolder);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;

    const pkgJson = JSON.parse(await fsp.readFile(pkgJsonPath, 'utf8'));
    if (pkgJson.name === '@zee-js/zee') {
      coreVersion = pkgJson.version;
    }

    const exportsMap = pkgJson.exports ?? { '.': pkgJson.main };
    const subpaths = [];

    for (const [subpathKey, target] of Object.entries(exportsMap)) {
      const importPath =
        subpathKey === '.' ? pkgJson.name : `${pkgJson.name}/${subpathKey.replace(/^\.\//, '')}`;
      const srcFile = mapDistExportToSource(pkgDir, target);
      const parsed = srcFile
        ? parseModuleExportsSync(srcFile, astCache)
        : { classes: [], functions: [], values: [], types: [], signatures: {} };

      const entry = {
        subpath: subpathKey,
        importPath,
        sourceFile: srcFile ? path.relative(ROOT, srcFile).replace(/\\/g, '/') : null,
        classes: parsed.classes,
        functions: parsed.functions,
        values: parsed.values,
        types: parsed.types,
        signatures: parsed.signatures,
      };
      subpaths.push(entry);
      subpathExportIndex.set(importPath, entry);
    }

    packages.push({
      name: pkgJson.name,
      version: pkgJson.version,
      description: pkgJson.description ?? '',
      subpaths,
    });
  }

  const manifest = {
    schemaVersion: '1.0.0',
    framework: 'zee',
    version: coreVersion,
    generatedFrom: 'packages/*/package.json + TypeScript AST sources',
    antiHallucination: {
      forbiddenImports: [
        'elysia',
        'zee',
        '@elysiajs/eden',
        '@elysiajs/node',
        '@zee-js/zee/postgres',
        '@zee-js/zee/db',
        '@zee-js/auth/jwt',
      ],
      wrongToRight: [
        { wrong: "import { Elysia } from 'elysia'", right: "import { Zee, t } from '@zee-js/zee'" },
        { wrong: "import { postgresPlugin } from '@zee-js/zee'", right: "import { postgresPlugin } from '@zee-js/db/postgres'" },
        { wrong: "onMapResponse(({ response }) => ...)", right: "onMapResponse(({ responseValue, set }) => mapResponseValue(responseValue, set))" },
        { wrong: "params: t.Object({ id: t.Number() })", right: "params: t.Object({ id: t.Numeric() })" },
        { wrong: "import { csrfProtection } from '@zee-js/security'", right: "import { csrf } from '@zee-js/security'" },
        { wrong: "import { authPlugin } from '@zee-js/auth'", right: "import { jwt, session, apiKey, rbac } from '@zee-js/auth'" },
      ],
    },
    packages,
  };

  return { manifest, subpathExportIndex };
}

function verifyDocsCodeBlocks(docs, subpathExportIndex) {
  const errors = [];

  for (const doc of docs) {
    for (let idx = 0; idx < doc.content.length; idx++) {
      const block = doc.content[idx];
      if (block.type !== 'code' || !block.code) continue;
      const lang = (block.lang ?? '').toLowerCase();
      if (lang && !['ts', 'typescript', 'js', 'javascript'].includes(lang)) continue;

      const importRegex = /import\s+(type\s+)?\{([^}]+)\}\s+from\s+['"](@zee-js\/[^'"]+)['"]/g;
      for (const m of block.code.matchAll(importRegex)) {
        const importPath = m[3];
        const entry = subpathExportIndex.get(importPath);
        if (!entry) {
          errors.push(
            `Doc "${doc.id}" block #${idx}: invalid package/subpath import "${importPath}". Valid subpaths: ${Array.from(subpathExportIndex.keys()).join(', ')}`
          );
          continue;
        }

        const specifiers = m[2].split(',');
        const allowed = new Set([...entry.values, ...entry.types]);
        for (const rawSpec of specifiers) {
          const cleaned = rawSpec.trim().replace(/^type\s+/, '').trim();
          if (!cleaned) continue;
          const origName = cleaned.split(/\s+as\s+/)[0].trim();
          if (!allowed.has(origName)) {
            errors.push(
              `Doc "${doc.id}" block #${idx}: symbol "${origName}" is not exported by "${importPath}".`
            );
          }
        }
      }
    }
  }

  // Also verify fenced TS/JS code blocks inside canonical skills/zee/SKILL.md
  const skillPath = path.join(ROOT, 'skills', 'zee', 'SKILL.md');
  if (fs.existsSync(skillPath)) {
    const skillRaw = fs.readFileSync(skillPath, 'utf8');
    const fenceRe = /```(?:ts|typescript|js|javascript)\n([\s\S]*?)```/g;
    for (const fence of skillRaw.matchAll(fenceRe)) {
      const code = fence[1];
      const importRegex = /import\s+(type\s+)?\{([^}]+)\}\s+from\s+['"](@zee-js\/[^'"]+)['"]/g;
      for (const m of code.matchAll(importRegex)) {
        const importPath = m[3];
        const entry = subpathExportIndex.get(importPath);
        if (!entry) {
          errors.push(`skills/zee/SKILL.md: invalid package/subpath import "${importPath}".`);
          continue;
        }
        const allowed = new Set([...entry.values, ...entry.types]);
        for (const rawSpec of m[2].split(',')) {
          const cleaned = rawSpec.trim().replace(/^type\s+/, '').trim();
          if (!cleaned) continue;
          const origName = cleaned.split(/\s+as\s+/)[0].trim();
          if (!allowed.has(origName)) {
            errors.push(`skills/zee/SKILL.md: symbol "${origName}" is not exported by "${importPath}".`);
          }
        }
      }
    }
  }

  return errors;
}

function renderAgentRulesMarkdown(manifest, estimateTokens) {
  const rankSymbol = (sym) => {
    if (sym === 'Zee' || sym === 't') return 0;
    if (sym.endsWith('Error') || sym === 'ZeeStatusResponse') return 3;
    if (/^[a-z]/.test(sym)) return 1;
    return 2;
  };

  const allSubpaths = manifest.packages.flatMap((pkg) =>
    pkg.subpaths.map((sp) => {
      const combined = Array.from(new Set([...sp.classes, ...sp.functions, ...sp.values]))
        .filter((s) => s !== 'default' && !s.startsWith('StatusMap'))
        .sort((a, b) => rankSymbol(a) - rankSymbol(b) || a.localeCompare(b));
      const keySymbols = combined.slice(0, 10);
      return `- \`${sp.importPath}\`: ${keySymbols.map((s) => `\`${s}\``).join(', ') || '(types)'}`;
    })
  );

  const rawBody = [
    '# Zee Framework — AI Coding Agent Rules',
    '',
    '> Drop-in grounding instructions for `.cursorrules`, `CLAUDE.md`, `AGENTS.md`, or system prompts. Generated directly from package exports.',
    '',
    '## 1. Core Identity & Zero-Hallucination Constraints',
    '- Zee (`@zee-js/zee`) is an independent, zero-dependency TypeScript backend framework inspired by ElysiaJS with unified Bun, Node.js, and Edge execution.',
    '- NEVER import from `elysia`, `@elysiajs/*`, `hono`, `express`, or bare `zee`.',
    '- NEVER use `eval()`, `new Function()`, or raw string SQL interpolation.',
    '- Validate route `params` numbers with `t.Numeric()` and query booleans with `t.BooleanString()` (never bare `t.Number()` / `t.Boolean()` on raw URL strings).',
    '- In `.onMapResponse(...)`, read `ctx.responseValue` (NOT `ctx.response`) and emit responses via `mapResponseValue(ctx.responseValue, ctx.set)` or return a `Response`.',
    '- For shared SQLite apps targeting both Bun and Node.js, use `@zee-js/db` (`sqlitePlugin`) — NEVER raw `bun:sqlite`.',
    '',
    '## 2. Verified Subpath Allowlist (Do Not Invent Subpaths)',
    ...allSubpaths,
    '',
    '## 3. Lifecycle Order (Sync-First 9-Stage Pipeline)',
    '`onRequest` -> `onParse` -> `onTransform` / `derive` -> schema validation (`params`, `query`, `headers`, `body`) -> `onBeforeHandle` / `resolve` -> route `handler` -> `onAfterHandle` -> `onMapResponse` -> `onAfterResponse` (with `onError` intercepting exceptions).',
    '',
    '## 4. Machine-Readable Discovery & Verification Commands',
    '- Fetch specific topic docs instead of full docs to save tokens: `/docs/<topic>.md` (listed in `/llms.txt`).',
    '- Verify exact parameter signatures and exported types in `/api-manifest.json`.',
    '- Before completing changes, verify compilation and parity checks (`tsc --noEmit`, `bun test` / `node --test`, and `npm run review:pr -- --strict` in monorepo workspaces).',
    '',
  ].join('\n');

  const tokens = estimateTokens(rawBody);
  return rawBody.replace(
    '> Drop-in grounding instructions',
    `> Approximate size: ~${tokens} tokens. Drop-in grounding instructions`
  );
}

function renderLlmsTxt(docs, docsWithSizes, manifestTokens, rulesTokens, skillTokens, fullTokens) {
  const byCategory = new Map();
  for (const doc of docs) {
    if (!byCategory.has(doc.category)) byCategory.set(doc.category, []);
    byCategory.get(doc.category).push(doc);
  }

  const tokenMap = new Map(docsWithSizes.map((d) => [d.id, d.tokens]));

  const lines = [
    '# Zee',
    '',
    '> Zee is a high-performance, ElysiaJS-inspired TypeScript backend framework with zero core runtime dependencies, 100% dual-runtime parity across Bun and Node.js, first-class Edge platform presets, CSP-safe closure pipelines (no `eval` or `new Function()`), Standard Schema V1 validation, and a zero-codegen end-to-end type-safe RPC client.',
    '',
    '> Web Fetch Guidance: Every documentation link below points directly to a static Markdown (`.md`) or JSON (`.json`) resource rather than client-side SPA HTML. Fetch `/SKILL.md` (or `/agent-rules.md`) + the single `/docs/<topic>.md` needed for your task to minimize token usage, and verify exact symbols against `/api-manifest.json`.',
    '',
    '## Agent Discovery & Guardrails (Start Here)',
    '',
    `- [Zee Agent Skill (/SKILL.md)](/SKILL.md): ~${skillTokens} tokens. Official Agent Skills specification (SKILL.md) with verified subpaths, lifecycle, DB/cache, Edge, and testing patterns.`,
    `- [AI Agent Grounding Rules (/agent-rules.md)](/agent-rules.md): ~${rulesTokens} tokens. Drop-in system instructions and exact package subpath allowlist.`,
    `- [Anti-Hallucination Guide (/docs/anti-hallucination.md)](/docs/anti-hallucination.md): ~${tokenMap.get('anti-hallucination') ?? 900} tokens. Zee vs Elysia/Express trap map, verified imports, and hook contracts.`,
    `- [Machine-Readable API Manifest (/api-manifest.json)](/api-manifest.json): ~${manifestTokens} tokens. Auto-extracted TypeScript exports, signatures, and subpaths across all 14 packages.`,
    `- [Complete Single-File Reference (/llms-full.txt)](/llms-full.txt): ~${fullTokens} tokens. Concatenated reference across all packages and guides (fetch only when multi-package context is needed).`,
    '',
  ];

  for (const [category, items] of byCategory.entries()) {
    lines.push(`## ${category}`, '');
    for (const item of items) {
      if (item.id === 'anti-hallucination') continue; // Already featured in Agent Discovery section
      const tk = tokenMap.get(item.id) ?? 500;
      lines.push(
        `- [${item.title} (/docs/${item.id}.md)](/docs/${item.id}.md): ~${tk} tokens. ${item.description}`
      );
    }
    lines.push('');
  }

  lines.push(
    '## Optional Human Web Views',
    '',
    '- [Interactive Playground & Benchmarks](/?tab=benchmarks): Browser-based live route execution and Node/Bun benchmark comparisons.',
    ''
  );

  return lines.join('\n');
}

function renderSitemapXml(docs) {
  const today = '2026-12-03';
  const urls = [
    { loc: '/', changefreq: 'weekly', priority: '1.0' },
    { loc: '/SKILL.md', changefreq: 'weekly', priority: '0.9' },
    { loc: '/llms.txt', changefreq: 'weekly', priority: '0.9' },
    { loc: '/llms-full.txt', changefreq: 'weekly', priority: '0.8' },
    { loc: '/agent-rules.md', changefreq: 'weekly', priority: '0.9' },
    { loc: '/api-manifest.json', changefreq: 'weekly', priority: '0.9' },
    ...docs.map((d) => ({
      loc: `/docs/${d.id}.md`,
      changefreq: 'weekly',
      priority: d.id === 'getting-started' || d.id === 'anti-hallucination' ? '0.9' : '0.8',
    })),
    { loc: '/?tab=benchmarks', changefreq: 'weekly', priority: '0.7' },
    { loc: '/?tab=packages', changefreq: 'weekly', priority: '0.7' },
    { loc: '/?tab=playground', changefreq: 'weekly', priority: '0.6' },
  ];

  const entries = urls
    .map(
      (u) =>
        `  <url>\n    <loc>${u.loc}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
}

async function main() {
  const hasWebDocsSource = fs.existsSync(path.join(ROOT, 'src', 'docsData.ts'));
  const { manifest, subpathExportIndex } = await buildApiManifest();

  if (!hasWebDocsSource) {
    // Sanitized public monorepo mode (no src/docsData.ts or public/ web bundle)
    const driftErrors = verifyDocsCodeBlocks([], subpathExportIndex);
    if (driftErrors.length > 0) {
      console.error('SKILL.md API drift / hallucination check failed:');
      for (const err of driftErrors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }

    const canonicalSkillPath = path.join(ROOT, 'skills', 'zee', 'SKILL.md');
    const rootSkillPath = path.join(ROOT, 'SKILL.md');
    if (fs.existsSync(canonicalSkillPath)) {
      const canonical = await fsp.readFile(canonicalSkillPath, 'utf8');
      if (!fs.existsSync(rootSkillPath) || (await fsp.readFile(rootSkillPath, 'utf8')) !== canonical) {
        if (CHECK_MODE) {
          console.error('SKILL.md is out of sync with skills/zee/SKILL.md.');
          process.exit(1);
        }
        await fsp.writeFile(rootSkillPath, canonical, 'utf8');
      }
    }

    console.log(
      `Public monorepo agent docs check passed: SKILL.md verified against ${subpathExportIndex.size} TypeScript subpaths across ${manifest.packages.length} packages.`
    );
    return;
  }

  const { DOCUMENTATION_DATA, DOC_PACKAGE_MAP, estimateTokens, serializeDocToMarkdown } =
    await loadDocsSources();

  // Cross-verify doc code imports against real TypeScript AST exports
  const driftErrors = verifyDocsCodeBlocks(DOCUMENTATION_DATA, subpathExportIndex);
  if (driftErrors.length > 0) {
    console.error('Documentation API drift / hallucination check failed:');
    for (const err of driftErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  const desiredFiles = new Map();

  // 1. /public/api-manifest.json
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  const manifestTokens = estimateTokens(manifestJson);
  desiredFiles.set(path.join(PUBLIC_DIR, 'api-manifest.json'), manifestJson);

  // 2. /public/agent-rules.md
  const agentRulesMd = renderAgentRulesMarkdown(manifest, estimateTokens);
  const rulesTokens = estimateTokens(agentRulesMd);
  desiredFiles.set(path.join(PUBLIC_DIR, 'agent-rules.md'), agentRulesMd);

  // 2b. Canonical /skills/zee/SKILL.md -> /SKILL.md & /public/SKILL.md
  const canonicalSkillPath = path.join(ROOT, 'skills', 'zee', 'SKILL.md');
  let skillTokens = 0;
  if (fs.existsSync(canonicalSkillPath)) {
    const skillMd = await fsp.readFile(canonicalSkillPath, 'utf8');
    skillTokens = estimateTokens(skillMd);
    desiredFiles.set(path.join(ROOT, 'SKILL.md'), skillMd);
    desiredFiles.set(path.join(PUBLIC_DIR, 'SKILL.md'), skillMd);
  }

  // 3. /public/docs/<id>.md
  const docsWithSizes = [];
  for (const doc of DOCUMENTATION_DATA) {
    const mappedPkgs = DOC_PACKAGE_MAP[doc.id] ?? ['@zee-js/zee'];
    const verifiedExports = [];
    for (const pkgImport of mappedPkgs) {
      const entry = subpathExportIndex.get(pkgImport);
      if (entry) {
        verifiedExports.push(...entry.classes, ...entry.functions);
      }
    }
    const uniqueVerified = Array.from(new Set(verifiedExports));
    const md = serializeDocToMarkdown(doc, {
      packages: mappedPkgs,
      verifiedExports: uniqueVerified,
    });
    const tokens = estimateTokens(md);
    docsWithSizes.push({ id: doc.id, bytes: Buffer.byteLength(md, 'utf8'), tokens, md });
    desiredFiles.set(path.join(PUBLIC_DOCS_DIR, `${doc.id}.md`), md);
  }

  // 4. /public/llms-full.txt
  const llmsFullHeader = [
    `# Zee Framework v${manifest.version} — Complete Reference Manual (llms-full.txt)`,
    '',
    '> Token-saving tip: Prefer fetching `/SKILL.md`, `/agent-rules.md`, `/api-manifest.json`, and individual `/docs/<id>.md` endpoints listed in `/llms.txt` unless you require multi-package context across the entire framework.',
    '',
    agentRulesMd.trim(),
    '',
    '---',
    '',
  ].join('\n');
  const llmsFullBody = docsWithSizes.map((d) => d.md.trim()).join('\n\n---\n\n');
  const llmsFullTxt = `${llmsFullHeader}\n${llmsFullBody}\n`;
  const fullTokens = estimateTokens(llmsFullTxt);
  desiredFiles.set(path.join(PUBLIC_DIR, 'llms-full.txt'), llmsFullTxt);

  // 5. /public/llms.txt
  const llmsTxt = renderLlmsTxt(DOCUMENTATION_DATA, docsWithSizes, manifestTokens, rulesTokens, skillTokens, fullTokens);
  desiredFiles.set(path.join(PUBLIC_DIR, 'llms.txt'), llmsTxt);

  // 6. /public/sitemap.xml
  const sitemapXml = renderSitemapXml(DOCUMENTATION_DATA);
  desiredFiles.set(path.join(PUBLIC_DIR, 'sitemap.xml'), sitemapXml);

  if (CHECK_MODE) {
    const stale = [];
    for (const [absPath, expected] of desiredFiles.entries()) {
      if (!fs.existsSync(absPath)) {
        stale.push(`${path.relative(ROOT, absPath)} (missing)`);
        continue;
      }
      const actual = await fsp.readFile(absPath, 'utf8');
      if (actual !== expected) {
        stale.push(`${path.relative(ROOT, absPath)} (out of sync)`);
      }
    }
    if (stale.length > 0) {
      console.error('Generated agent docs are out of sync. Run: npm run docs:generate');
      for (const s of stale) console.error(`  - ${s}`);
      process.exit(1);
    }
    console.log(
      `Agent docs check passed: ${docsWithSizes.length} topic .md files, api-manifest.json (~${manifestTokens}t), agent-rules.md (~${rulesTokens}t), llms.txt, llms-full.txt (~${fullTokens}t).`
    );
    return;
  }

  await fsp.mkdir(PUBLIC_DOCS_DIR, { recursive: true });
  for (const [absPath, content] of desiredFiles.entries()) {
    await fsp.writeFile(absPath, content, 'utf8');
  }

  // Clean up orphaned .md files in public/docs/ not in current DOCUMENTATION_DATA
  const expectedDocFiles = new Set(docsWithSizes.map((d) => `${d.id}.md`));
  for (const entry of await fsp.readdir(PUBLIC_DOCS_DIR)) {
    if (entry.endsWith('.md') && !expectedDocFiles.has(entry)) {
      await fsp.rm(path.join(PUBLIC_DOCS_DIR, entry), { force: true });
    }
  }

  console.log(
    `Generated ${docsWithSizes.length} /docs/*.md files + api-manifest.json (~${manifestTokens}t) + agent-rules.md (~${rulesTokens}t) + llms.txt + llms-full.txt (~${fullTokens}t).`
  );
  console.log('Top endpoints by token budget:');
  for (const d of docsWithSizes.slice(0, 8)) {
    console.log(`  /docs/${d.id}.md  | ${d.bytes} B | ~${d.tokens} tokens`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
