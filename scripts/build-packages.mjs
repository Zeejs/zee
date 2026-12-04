import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = path.join(ROOT, 'packages');

const PACKAGE_NAMES = [
  'zee',
  'client',
  'auth',
  'cli',
  'cors',
  'db',
  'observability',
  'openapi',
  'security',
  'static',
  'ws',
  'upload',
  'compression',
  'cron',
];

async function collectFiles(dir, extFilter) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFiles(full, extFilter)));
    } else if (entry.name.endsWith(extFilter)) {
      results.push(full);
    }
  }
  return results;
}

function rewriteDtsRelativeTsImports(content) {
  // Rewrite static & dynamic relative imports in emitted .d.ts files from .ts -> .js
  // so downstream npm consumers using moduleResolution: "nodenext" or "bundler"
  // resolve compiled dist/*.d.ts cleanly without src/*.ts present in the tarball.
  return content.replace(
    /((?:from|import)\s*\(?\s*['"])(\.\.?\/[^'"]+?)\.ts(['"]\s*\)?)/g,
    '$1$2.js$3'
  );
}

async function main() {
  const cleanArg = process.argv.includes('--clean');
  const zeeDtsExists = fs.existsSync(path.join(PACKAGES_DIR, 'zee', 'dist', 'index.d.ts'));
  const hasPartialDist =
    !zeeDtsExists &&
    PACKAGE_NAMES.some((pkg) => fs.existsSync(path.join(PACKAGES_DIR, pkg, 'dist')));

  if (cleanArg || hasPartialDist) {
    for (const pkg of PACKAGE_NAMES) {
      await fsp.rm(path.join(PACKAGES_DIR, pkg, 'dist'), {
        recursive: true,
        force: true,
      });
      await fsp.rm(path.join(PACKAGES_DIR, pkg, 'tsconfig.build.tsbuildinfo'), {
        force: true,
      });
    }
  }

  const tscBin = path.join(
    ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsc.cmd' : 'tsc'
  );
  execFileSync(tscBin, ['-b', 'tsconfig.build.json'], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  const licenseSrc = path.join(ROOT, 'LICENSE');
  const licenseExists = fs.existsSync(licenseSrc);

  for (const pkg of PACKAGE_NAMES) {
    const pkgDir = path.join(PACKAGES_DIR, pkg);
    const distDir = path.join(pkgDir, 'dist');

    const dtsFiles = await collectFiles(distDir, '.d.ts');
    for (const file of dtsFiles) {
      const raw = await fsp.readFile(file, 'utf8');
      const next = rewriteDtsRelativeTsImports(raw);
      if (next !== raw) {
        await fsp.writeFile(file, next, 'utf8');
      }
    }

    if (licenseExists) {
      await fsp.copyFile(licenseSrc, path.join(pkgDir, 'LICENSE'));
    }
  }

  const cliEntry = path.join(PACKAGES_DIR, 'cli', 'dist', 'index.js');
  if (fs.existsSync(cliEntry) && process.platform !== 'win32') {
    await fsp.chmod(cliEntry, 0o755);
  }

  console.log(`Built ${PACKAGE_NAMES.length} packages cleanly into packages/*/dist/`);
}

await main();
