import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = path.join(ROOT, 'packages');

// Dependency-ordered package list used across build, npm publish, and GitHub Packages publish
export const RELEASE_PACKAGES = [
  'zee',
  'client',
  'cors',
  'security',
  'auth',
  'observability',
  'openapi',
  'ws',
  'static',
  'db',
  'upload',
  'compression',
  'cron',
  'cli',
];

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

async function readJson(filePath) {
  return JSON.parse(await fsp.readFile(filePath, 'utf8'));
}

async function writeJson(filePath, data) {
  await fsp.writeFile(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

async function checkReleaseConsistency() {
  const versions = new Map();
  const errors = [];

  for (const pkg of RELEASE_PACKAGES) {
    const pkgJsonPath = path.join(PACKAGES_DIR, pkg, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      errors.push(`Missing packages/${pkg}/package.json`);
      continue;
    }
    const data = await readJson(pkgJsonPath);
    if (!SEMVER_RE.test(data.version ?? '')) {
      errors.push(`Invalid SemVer in ${data.name}: "${data.version}"`);
    }
    versions.set(pkg, data.version);

    if (!data.publishConfig || data.publishConfig.access !== 'public') {
      errors.push(`packages/${pkg}/package.json missing publishConfig.access: "public"`);
    }
    if (!Array.isArray(data.files) || !data.files.includes('dist')) {
      errors.push(`packages/${pkg}/package.json must include "dist" in files`);
    }
  }

  const uniqueVersions = new Set(versions.values());
  if (uniqueVersions.size !== 1) {
    errors.push(
      `Package versions are not aligned: ${Array.from(versions.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')}`
    );
  }

  const targetVersion = versions.get('zee');
  for (const pkg of RELEASE_PACKAGES) {
    const data = await readJson(path.join(PACKAGES_DIR, pkg, 'package.json'));
    if (data.peerDependencies) {
      for (const [dep, range] of Object.entries(data.peerDependencies)) {
        if (dep.startsWith('@zee-js/') && range !== `>=${targetVersion}`) {
          errors.push(
            `packages/${pkg}/package.json peerDependencies["${dep}"] is "${range}", expected ">=${targetVersion}"`
          );
        }
      }
    }
  }

  // Verify CHANGELOG contains a dated heading for targetVersion
  const changelogPath = path.join(ROOT, 'CHANGELOG.md');
  if (fs.existsSync(changelogPath) && targetVersion) {
    const changelog = await fsp.readFile(changelogPath, 'utf8');
    const headingRe = new RegExp(`^## \\[${targetVersion.replace(/\./g, '\\.')}\\] - \\d{4}-\\d{2}-\\d{2}`, 'm');
    if (!headingRe.test(changelog)) {
      errors.push(`CHANGELOG.md is missing a dated release section "## [${targetVersion}] - YYYY-MM-DD"`);
    }
  }

  // Verify GitHub publish workflows include every release package
  for (const wf of ['publish-npm.yml', 'publish-github.yml']) {
    const wfPath = path.join(ROOT, '.github', 'workflows', wf);
    if (!fs.existsSync(wfPath)) {
      errors.push(`Missing .github/workflows/${wf}`);
      continue;
    }
    const wfText = await fsp.readFile(wfPath, 'utf8');
    for (const pkg of RELEASE_PACKAGES) {
      if (!wfText.includes(pkg)) {
        errors.push(`.github/workflows/${wf} is missing package "${pkg}"`);
      }
    }
  }

  if (errors.length > 0) {
    console.error('Release consistency check failed:\n' + errors.map((e) => `  - ${e}`).join('\n'));
    process.exit(1);
  }

  console.log(
    `Release check passed: all ${RELEASE_PACKAGES.length} packages aligned at v${targetVersion} (tag: v${targetVersion}).`
  );
}

async function bumpVersion(newVersion) {
  if (!SEMVER_RE.test(newVersion)) {
    console.error(`Invalid SemVer version "${newVersion}". Example: 0.2.0`);
    process.exit(1);
  }

  for (const pkg of RELEASE_PACKAGES) {
    const pkgJsonPath = path.join(PACKAGES_DIR, pkg, 'package.json');
    const data = await readJson(pkgJsonPath);
    data.version = newVersion;
    if (data.peerDependencies) {
      for (const dep of Object.keys(data.peerDependencies)) {
        if (dep.startsWith('@zee-js/')) {
          data.peerDependencies[dep] = `>=${newVersion}`;
        }
      }
    }
    await writeJson(pkgJsonPath, data);
  }

  console.log(`Bumped ${RELEASE_PACKAGES.length} packages and internal peerDependencies to ${newVersion}.`);
}

async function syncPeersAndRootChangelog() {
  const corePkg = await readJson(path.join(PACKAGES_DIR, 'zee', 'package.json'));
  const targetVersion = corePkg.version;
  if (!SEMVER_RE.test(targetVersion ?? '')) {
    console.error(`Invalid core @zee-js/zee version: "${targetVersion}"`);
    process.exit(1);
  }

  let updatedPeers = 0;
  for (const pkg of RELEASE_PACKAGES) {
    const pkgJsonPath = path.join(PACKAGES_DIR, pkg, 'package.json');
    const data = await readJson(pkgJsonPath);
    let dirty = false;

    if (data.version !== targetVersion) {
      data.version = targetVersion;
      dirty = true;
    }

    if (data.peerDependencies) {
      for (const dep of Object.keys(data.peerDependencies)) {
        if (dep.startsWith('@zee-js/') && data.peerDependencies[dep] !== `>=${targetVersion}`) {
          data.peerDependencies[dep] = `>=${targetVersion}`;
          dirty = true;
          updatedPeers++;
        }
      }
    }

    if (dirty) {
      await writeJson(pkgJsonPath, data);
    }
  }

  // Ensure root CHANGELOG.md has a dated heading for targetVersion if missing
  const changelogPath = path.join(ROOT, 'CHANGELOG.md');
  if (fs.existsSync(changelogPath)) {
    const changelog = await fsp.readFile(changelogPath, 'utf8');
    const escaped = targetVersion.replace(/\./g, '\\.');
    const headingRe = new RegExp(`^## \\[${escaped}\\] - \\d{4}-\\d{2}-\\d{2}`, 'm');
    if (!headingRe.test(changelog)) {
      const today = new Date().toISOString().slice(0, 10);
      const pkgSummaries = [];
      for (const pkg of RELEASE_PACKAGES) {
        const pkgChangelogPath = path.join(PACKAGES_DIR, pkg, 'CHANGELOG.md');
        if (!fs.existsSync(pkgChangelogPath)) continue;
        const pkgChangelog = await fsp.readFile(pkgChangelogPath, 'utf8');
        const sectionRe = new RegExp(`^## ${escaped}\\n([\\s\\S]*?)(?=\\n## |$)`, 'm');
        const match = pkgChangelog.match(sectionRe);
        if (match && match[1].trim()) {
          pkgSummaries.push(`- **\`@zee-js/${pkg}\`**: ${match[1].trim().replace(/\n+/g, ' ')}`);
        }
      }

      const releaseBody =
        pkgSummaries.length > 0
          ? pkgSummaries.join('\n')
          : '- Synchronized monorepo release across all 14 `@zee-js/*` packages.';
      const insertion = `## [Unreleased]\n\n## [${targetVersion}] - ${today}\n\n### Changed\n\n${releaseBody}\n`;

      if (changelog.includes('## [Unreleased]')) {
        await fsp.writeFile(
          changelogPath,
          changelog.replace(/^## \[Unreleased\]\s*/m, `${insertion}\n`),
          'utf8'
        );
      } else {
        await fsp.writeFile(changelogPath, `${changelog.trimEnd()}\n\n${insertion}`, 'utf8');
      }
    }
  }

  console.log(
    `Synchronized ${RELEASE_PACKAGES.length} packages and ${updatedPeers} internal peerDependency ranges to v${targetVersion}.`
  );
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--check')) {
    await checkReleaseConsistency();
    return;
  }
  if (args.includes('--sync-peers')) {
    await syncPeersAndRootChangelog();
    return;
  }

  const versionArg = args.find((a) => !a.startsWith('-'));
  if (!versionArg) {
    console.error('Usage: node scripts/release.mjs <version> | --check | --sync-peers');
    process.exit(1);
  }
  await bumpVersion(versionArg);
}

await main();
