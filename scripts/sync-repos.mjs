#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PUBLIC_SYNC_DIRS = ['packages', 'examples', 'docs', 'scripts', '.changeset', 'skills'];
const PUBLIC_SYNC_FILES = [
  'README.md',
  'SKILL.md',
  'LICENSE',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'SUPPORT.md',
  '.gitignore',
  'tsconfig.build.base.json',
  'tsconfig.build.json',
  'tsconfig.packages.json',
];
const PUBLIC_GITHUB_DIRS = ['.github/ISSUE_TEMPLATE'];
const PUBLIC_GITHUB_FILES = ['.github/PULL_REQUEST_TEMPLATE.md', '.github/dependabot.yml'];
const PUBLIC_WORKFLOWS = [
  'ci.yml',
  'pr-review.yml',
  'publish-npm.yml',
  'publish-github.yml',
  'release-changeset.yml',
  'sync-to-private.yml',
];

const SKIP_COPY_NAMES = new Set([
  'node_modules',
  'dist',
  '.git',
  '.wrangler',
  '.aistudio',
  'coverage',
  'tsconfig.build.tsbuildinfo',
]);

function getFlag(name, fallback = null) {
  const idx = process.argv.indexOf(name);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function normalizeRepoSlug(raw, fallbackSlug) {
  const val = (raw || fallbackSlug || '').trim();
  return val
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
}

async function withAskPass(token, fn) {
  if (!token) {
    return await fn(process.env);
  }
  const tmpScript = path.join(
    os.tmpdir(),
    `zee-git-askpass-${process.pid}-${Date.now()}.sh`
  );
  // Read token via environment variable rather than embedding secret literal on disk
  const scriptContent = [
    '#!/bin/sh',
    'case "$1" in',
    '  *Username*) printf "%s\\n" "x-access-token" ;;',
    '  *Password*) printf "%s\\n" "$ZEE_GIT_TOKEN" ;;',
    '  *) printf "\\n" ;;',
    'esac',
  ].join('\n');

  await fsp.writeFile(tmpScript, scriptContent, { mode: 0o700 });
  try {
    return await fn({
      ...process.env,
      ZEE_GIT_TOKEN: token,
      GIT_ASKPASS: tmpScript,
      GIT_TERMINAL_PROMPT: '0',
    });
  } finally {
    await fsp.rm(tmpScript, { force: true });
  }
}

function runGit(args, cwd, env = process.env) {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function runGitInherit(args, cwd, env = process.env) {
  execFileSync('git', args, {
    cwd,
    env,
    stdio: 'inherit',
  });
}

async function copyFilteredDir(srcDir, dstDir) {
  await fsp.mkdir(dstDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_COPY_NAMES.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyFilteredDir(srcPath, dstPath);
    } else if (entry.isFile()) {
      await fsp.mkdir(path.dirname(dstPath), { recursive: true });
      await fsp.copyFile(srcPath, dstPath);
    }
  }
}

async function replaceSyncedDir(srcRoot, dstRoot, relDir) {
  const srcDir = path.join(srcRoot, relDir);
  const dstDir = path.join(dstRoot, relDir);
  if (!fs.existsSync(srcDir)) return;
  await fsp.rm(dstDir, { recursive: true, force: true });
  await copyFilteredDir(srcDir, dstDir);
}

function buildPublicPackageJson(sourceRoot) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'));
  const zeePkg = JSON.parse(
    fs.readFileSync(path.join(sourceRoot, 'packages', 'zee', 'package.json'), 'utf8')
  );

  const allowedScripts = {};
  for (const key of [
    'docs:check',
    'build:packages',
    'typecheck:packages',
    'test:bun',
    'test:node',
    'verify:dist',
    'review:pr',
    'changeset',
    'changeset:status',
    'changeset:version',
    'release:check',
    'release:bump',
  ]) {
    if (rootPkg.scripts?.[key]) {
      allowedScripts[key] = rootPkg.scripts[key];
    }
  }

  const allowedDevDeps = {};
  for (const dep of [
    '@changesets/cli',
    '@sinclair/typebox',
    '@types/node',
    'tsx',
    'typescript',
    'zod',
  ]) {
    if (rootPkg.devDependencies?.[dep]) {
      allowedDevDeps[dep] = rootPkg.devDependencies[dep];
    }
  }

  return {
    name: 'zee-monorepo',
    private: true,
    version: zeePkg.version,
    type: 'module',
    workspaces: rootPkg.workspaces ?? ['packages/*'],
    scripts: allowedScripts,
    devDependencies: allowedDevDeps,
  };
}

function mergePackageJsonIntoPrivate(publicRoot, privateRoot) {
  const pubPkgPath = path.join(publicRoot, 'package.json');
  const privPkgPath = path.join(privateRoot, 'package.json');
  if (!fs.existsSync(pubPkgPath) || !fs.existsSync(privPkgPath)) return;

  const pubPkg = JSON.parse(fs.readFileSync(pubPkgPath, 'utf8'));
  const privPkg = JSON.parse(fs.readFileSync(privPkgPath, 'utf8'));

  // Sync monorepo scripts from public without removing private web/docs/deploy scripts
  privPkg.scripts = privPkg.scripts ?? {};
  for (const [key, val] of Object.entries(pubPkg.scripts ?? {})) {
    privPkg.scripts[key] = val;
  }

  // Sync shared tooling devDependencies without removing web-app devDependencies
  privPkg.devDependencies = privPkg.devDependencies ?? {};
  for (const [dep, ver] of Object.entries(pubPkg.devDependencies ?? {})) {
    privPkg.devDependencies[dep] = ver;
  }

  fs.writeFileSync(privPkgPath, JSON.stringify(privPkg, null, 2) + '\n', 'utf8');
}

async function githubApi(repoSlug, token, endpoint, method = 'GET', body = null) {
  const res = await fetch(`https://api.github.com/repos/${repoSlug}${endpoint}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }

  if (!res.ok) {
    throw new Error(`GitHub API ${method} ${endpoint} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json;
}

async function upsertSyncPr({
  repoSlug,
  token,
  headBranch,
  baseBranch,
  title,
  body,
  autoMerge = false,
}) {
  const existing = await githubApi(
    repoSlug,
    token,
    `/pulls?state=open&head=${encodeURIComponent(`${repoSlug.split('/')[0]}:${headBranch}`)}&base=${encodeURIComponent(baseBranch)}`
  );

  let pr;
  if (Array.isArray(existing) && existing.length > 0) {
    pr = await githubApi(repoSlug, token, `/pulls/${existing[0].number}`, 'PATCH', {
      title,
      body,
    });
    console.log(`Updated existing private sync PR #${pr.number}: ${pr.html_url}`);
  } else {
    pr = await githubApi(repoSlug, token, '/pulls', 'POST', {
      title,
      head: headBranch,
      base: baseBranch,
      body,
    });
    console.log(`Created private sync PR #${pr.number}: ${pr.html_url}`);
  }

  if (autoMerge && pr?.number) {
    try {
      await githubApi(repoSlug, token, `/pulls/${pr.number}/merge`, 'PUT', {
        merge_method: 'squash',
        commit_title: `${title} [skip sync]`,
      });
      console.log(`Auto-merged private sync PR #${pr.number}.`);
    } catch (err) {
      console.warn(`Note: could not auto-merge private PR #${pr.number}: ${err.message}`);
    }
  }

  return pr;
}

async function syncToPublic() {
  const token = process.env.PUBLIC_REPO_PAT || process.env.GH_PAT || '';
  const publicRepo = normalizeRepoSlug(
    getFlag('--public-repo', process.env.PUBLIC_REPO_SLUG || process.env.PUBLIC_REPO_URL),
    'Zeejs/zee'
  );
  const branch = getFlag('--branch', 'main');
  const dryRun = hasFlag('--dry-run');
  const forcePush = hasFlag('--force');

  if (!token && !dryRun) {
    throw new Error('PUBLIC_REPO_PAT environment variable is required to sync to public repo.');
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zee-sync-public-'));
  try {
    await withAskPass(token, async (env) => {
      const repoUrl = `https://github.com/${publicRepo}.git`;
      console.log(`Cloning ${publicRepo} (${branch}) for incremental public sync...`);
      runGitInherit(['clone', '--depth', '20', '--branch', branch, repoUrl, tmpDir], ROOT, env);

      runGit(['config', 'user.name', 'Zee Release Bot'], tmpDir, env);
      runGit(['config', 'user.email', 'bot@zee.framework'], tmpDir, env);

      // Copy public directories and files cleanly (without breaking git history)
      for (const dir of PUBLIC_SYNC_DIRS) {
        await replaceSyncedDir(ROOT, tmpDir, dir);
      }
      for (const file of PUBLIC_SYNC_FILES) {
        const src = path.join(ROOT, file);
        if (fs.existsSync(src)) {
          await fsp.copyFile(src, path.join(tmpDir, file));
        }
      }
      for (const dir of PUBLIC_GITHUB_DIRS) {
        await replaceSyncedDir(ROOT, tmpDir, dir);
      }
      for (const file of PUBLIC_GITHUB_FILES) {
        const src = path.join(ROOT, file);
        if (fs.existsSync(src)) {
          await fsp.mkdir(path.dirname(path.join(tmpDir, file)), { recursive: true });
          await fsp.copyFile(src, path.join(tmpDir, file));
        }
      }

      // Sync public workflows safely
      const dstWorkflows = path.join(tmpDir, '.github', 'workflows');
      await fsp.mkdir(dstWorkflows, { recursive: true });
      for (const wf of PUBLIC_WORKFLOWS) {
        const srcWf = path.join(ROOT, '.github', 'workflows', wf);
        if (fs.existsSync(srcWf)) {
          await fsp.copyFile(srcWf, path.join(dstWorkflows, wf));
        }
      }

      // Write sanitized public package.json and tsconfig.json
      const publicPkg = buildPublicPackageJson(ROOT);
      await fsp.writeFile(
        path.join(tmpDir, 'package.json'),
        JSON.stringify(publicPkg, null, 2) + '\n',
        'utf8'
      );
      await fsp.writeFile(
        path.join(tmpDir, 'tsconfig.json'),
        JSON.stringify({ extends: './tsconfig.packages.json' }, null, 2) + '\n',
        'utf8'
      );

      // Regenerate bun.lock matching the sanitized public package.json
      await fsp.rm(path.join(tmpDir, 'bun.lock'), { force: true });
      try {
        execFileSync('bun', ['install', '--lockfile-only', '--network-concurrency', '8'], {
          cwd: tmpDir,
          stdio: 'inherit',
        });
      } catch (err) {
        console.warn(`Warning: bun --lockfile-only skipped or failed (${err.message}); copying root bun.lock.`);
        if (fs.existsSync(path.join(ROOT, 'bun.lock'))) {
          await fsp.copyFile(path.join(ROOT, 'bun.lock'), path.join(tmpDir, 'bun.lock'));
        }
      }

      const status = runGit(['status', '--porcelain'], tmpDir, env);
      if (!status) {
        console.log('Public repository is already up-to-date. Nothing to push.');
        return;
      }

      console.log(`Changed paths in public repo:\n${status}`);
      if (dryRun) {
        console.log('[dry-run] Skipping git commit and push to public repo.');
        return;
      }

      runGitInherit(['add', '-A'], tmpDir, env);
      runGitInherit(
        ['commit', '-m', 'chore(sync): sync public release artifacts from private repo [skip sync]'],
        tmpDir,
        env
      );

      if (forcePush) {
        runGitInherit(['push', 'origin', branch, '--force-with-lease'], tmpDir, env);
      } else {
        runGitInherit(['push', 'origin', branch], tmpDir, env);
      }
      console.log(`Successfully synced incremental updates to ${publicRepo} (${branch}).`);
    });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

async function syncToPrivate() {
  const token = process.env.PRIVATE_REPO_PAT || process.env.GH_PAT || '';
  const privateRepo = normalizeRepoSlug(
    getFlag('--private-repo', process.env.PRIVATE_REPO_SLUG || process.env.PRIVATE_REPO_URL),
    ''
  );
  const publicRepo = normalizeRepoSlug(
    getFlag('--public-repo', process.env.PUBLIC_REPO_SLUG || process.env.GITHUB_REPOSITORY),
    'Zeejs/zee'
  );
  const baseBranch = getFlag('--base', 'main');
  const prNumber = getFlag('--pr', '');
  const sourceRef = getFlag('--source-ref', prNumber ? `refs/pull/${prNumber}/head` : 'refs/heads/main');
  const isMerged = hasFlag('--merged') || getFlag('--merged', 'false') === 'true';
  const allowWorkflowSync = hasFlag('--sync-workflows') || isMerged;
  const autoMerge = hasFlag('--auto-merge') || process.env.SYNC_AUTO_MERGE === 'true';
  const directPush = hasFlag('--direct');
  const dryRun = hasFlag('--dry-run');

  if (!privateRepo && !dryRun) {
    throw new Error('PRIVATE_REPO_SLUG (owner/repo) and PRIVATE_REPO_PAT are required to sync to private repo.');
  }
  if (!token && !dryRun) {
    throw new Error('PRIVATE_REPO_PAT environment variable is required to sync to private repo.');
  }

  const targetBranch = directPush
    ? baseBranch
    : prNumber
      ? `sync/public-pr-${prNumber}`
      : 'sync/public-main';

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zee-sync-private-'));
  const pubStageDir = path.join(tmpDir, 'public-source');
  const privWorkDir = path.join(tmpDir, 'private-work');

  try {
    await withAskPass(token, async (env) => {
      // 1. Fetch clean snapshot of target PR/branch from public repo without executing untrusted code
      await fsp.mkdir(pubStageDir, { recursive: true });
      runGit(['init'], pubStageDir, env);
      const publicUrl = `https://github.com/${publicRepo}.git`;
      console.log(`Fetching ${sourceRef} from ${publicRepo}...`);
      runGitInherit(['fetch', '--depth', '1', publicUrl, sourceRef], pubStageDir, env);
      runGitInherit(['checkout', '--force', 'FETCH_HEAD'], pubStageDir, env);

      // 2. Clone private repo (base branch)
      const privateUrl = `https://github.com/${privateRepo}.git`;
      console.log(`Cloning private repo ${privateRepo} (${baseBranch})...`);
      runGitInherit(['clone', '--depth', '20', '--branch', baseBranch, privateUrl, privWorkDir], tmpDir, env);
      runGit(['config', 'user.name', 'Zee Sync Bot'], privWorkDir, env);
      runGit(['config', 'user.email', 'bot@zee.framework'], privWorkDir, env);

      if (targetBranch !== baseBranch) {
        runGitInherit(['checkout', '-B', targetBranch], privWorkDir, env);
      }

      // 3. Apply ONLY allowlisted public directories & files (preserving private src/, public/, wrangler.*, etc.)
      for (const dir of PUBLIC_SYNC_DIRS) {
        await replaceSyncedDir(pubStageDir, privWorkDir, dir);
      }
      for (const file of PUBLIC_SYNC_FILES) {
        const src = path.join(pubStageDir, file);
        if (fs.existsSync(src)) {
          await fsp.copyFile(src, path.join(privWorkDir, file));
        }
      }
      for (const dir of PUBLIC_GITHUB_DIRS) {
        await replaceSyncedDir(pubStageDir, privWorkDir, dir);
      }
      for (const file of PUBLIC_GITHUB_FILES) {
        const src = path.join(pubStageDir, file);
        if (fs.existsSync(src)) {
          await fsp.mkdir(path.dirname(path.join(privWorkDir, file)), { recursive: true });
          await fsp.copyFile(src, path.join(privWorkDir, file));
        }
      }

      // Sync public workflows only when already merged (or explicitly enabled) for fork safety
      if (allowWorkflowSync) {
        const dstWorkflows = path.join(privWorkDir, '.github', 'workflows');
        await fsp.mkdir(dstWorkflows, { recursive: true });
        for (const wf of PUBLIC_WORKFLOWS) {
          const srcWf = path.join(pubStageDir, '.github', 'workflows', wf);
          if (fs.existsSync(srcWf)) {
            await fsp.copyFile(srcWf, path.join(dstWorkflows, wf));
          }
        }
      }

      // Merge monorepo scripts/devDeps cleanly without wiping web-app packages
      mergePackageJsonIntoPrivate(pubStageDir, privWorkDir);

      // Regenerate bun.lock cleanly in private repo without executing lifecycle scripts
      try {
        execFileSync(
          'bun',
          ['install', '--lockfile-only', '--ignore-scripts', '--network-concurrency', '8'],
          {
            cwd: privWorkDir,
            stdio: 'inherit',
          }
        );
      } catch {
        // Fallback silently if bun unavailable
      }

      const status = runGit(['status', '--porcelain'], privWorkDir, env);
      if (!status) {
        console.log('Private repository already matches public changes. No PR/commit needed.');
        return;
      }

      console.log(`Changed paths to sync into ${privateRepo}:\n${status}`);
      if (dryRun) {
        console.log('[dry-run] Skipping private push and PR creation.');
        return;
      }

      const commitMsg = prNumber
        ? `chore(sync): mirror approved public PR #${prNumber} from ${publicRepo} [skip sync]`
        : `chore(sync): sync public main from ${publicRepo} [skip sync]`;

      runGitInherit(['add', '-A'], privWorkDir, env);
      runGitInherit(['commit', '-m', commitMsg], privWorkDir, env);
      runGitInherit(['push', '--force-with-lease', 'origin', targetBranch], privWorkDir, env);

      if (!directPush) {
        const prUrl = `https://github.com/${publicRepo}${prNumber ? `/pull/${prNumber}` : ''}`;
        const prTitle = prNumber
          ? `chore(sync): Sync public PR #${prNumber} into private repo [skip sync]`
          : `chore(sync): Sync public main updates into private repo [skip sync]`;
        const prBody = [
          `Automated 2-way sync triggered by ${prNumber ? `approved/merged public PR #${prNumber}` : 'public `main` update'} in ${prUrl}.`,
          '',
          '### Scope Guard',
          '- Synced only public monorepo paths (`packages/`, `examples/`, `docs/`, `scripts/`, `.changeset/`, community files).',
          '- Private website source (`src/`, `public/`, `vite.config.ts`, `wrangler.*`) and web dependencies were preserved.',
          ...(allowWorkflowSync
            ? []
            : ['- Note: `.github/workflows/*` changes are excluded until the public PR is merged for fork security.']),
        ].join('\n');

        await upsertSyncPr({
          repoSlug: privateRepo,
          token,
          headBranch: targetBranch,
          baseBranch,
          title: prTitle,
          body: prBody,
          autoMerge: autoMerge && isMerged,
        });
      }
    });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'to-public') {
    await syncToPublic();
    return;
  }
  if (mode === 'to-private' || mode === 'from-public') {
    await syncToPrivate();
    return;
  }

  console.error(
    'Usage:\n' +
      '  node scripts/sync-repos.mjs to-public [--public-repo owner/repo] [--dry-run] [--force]\n' +
      '  node scripts/sync-repos.mjs to-private [--private-repo owner/repo] [--pr <num>] [--merged] [--auto-merge] [--dry-run]'
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
