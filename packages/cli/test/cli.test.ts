import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { testClient } from '@zee-js/zee/testing';
import {
  formatRoutesTable,
  inspectRoutes,
  runCli,
  scaffoldProject,
} from '../src/index.ts';
import { createApp as createBasicApp } from '../../../examples/basic-api/src/index.ts';
import { createApp as createModularApp } from '../../../examples/modular-api/src/index.ts';
import { createApp as createValidationApp } from '../../../examples/validation/src/index.ts';
import { createApp as createPluginsApp } from '../../../examples/plugins/src/index.ts';
import { createApp as createDatabaseApp } from '../../../examples/database/src/index.ts';
import { createApp as createAuthApp } from '../../../examples/authentication/src/index.ts';

describe('@zee-js/cli & Phase 8 Examples', () => {
  let tmpRoot: string;

  before(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'zee-cli-'));
  });

  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it('scaffolds basic, modular, and api projects and rejects invalid project names', async () => {
    const apiDir = path.join(tmpRoot, 'my-zee-api');
    const res = await runCli(['create', apiDir, '--template', 'api']);
    assert.equal(res.exitCode, 0);
    assert.ok(fs.existsSync(path.join(apiDir, 'package.json')));
    assert.ok(fs.existsSync(path.join(apiDir, 'src/index.ts')));
    assert.ok(fs.existsSync(path.join(apiDir, 'test/app.test.ts')));

    const pkg = JSON.parse(await fsp.readFile(path.join(apiDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'my-zee-api');
    assert.ok(pkg.dependencies['@zee-js/cors']);
    assert.ok(pkg.dependencies['@zee-js/security']);

    // create-zee bin alias directly accepts target directory
    const modularDir = path.join(tmpRoot, 'mod-svc');
    const aliasRes = await runCli([modularDir, '--template=modular'], {
      invokedAs: 'create-zee',
    });
    assert.equal(aliasRes.exitCode, 0);
    const modSrc = await fsp.readFile(path.join(modularDir, 'src/index.ts'), 'utf8');
    assert.ok(modSrc.includes('healthModule'));
    assert.ok(modSrc.includes('path.resolve(process.argv[1])'));

    const basicDir = path.join(tmpRoot, 'basic-svc');
    const basicRes = await runCli(['create', basicDir, '--template', 'basic']);
    assert.equal(basicRes.exitCode, 0);
    const basicSrc = await fsp.readFile(path.join(basicDir, 'src/index.ts'), 'utf8');
    assert.ok(basicSrc.includes('path.resolve(process.argv[1])'));

    await assert.rejects(
      () =>
        scaffoldProject({
          targetDir: path.join(tmpRoot, 'bad'),
          name: '../escape',
        }),
      /Invalid project name/
    );
  });

  it('inspects Zee routes via CLI command and programmatic API', async () => {
    const routes = inspectRoutes(createBasicApp());
    assert.ok(routes.length >= 4);
    const table = formatRoutesTable(routes);
    assert.ok(table.includes('GET'));
    assert.ok(table.includes('/todos/:id'));

    const cliOut = await runCli(['routes', 'examples/basic-api/src/index.ts'], {
      cwd: process.cwd(),
    });
    assert.equal(cliOut.exitCode, 0);
    assert.ok(cliOut.stdout.includes('/todos'));

    const infoOut = await runCli(['info']);
    assert.equal(infoOut.exitCode, 0);
    assert.ok(infoOut.stdout.includes('Zee v0.1.0'));
  });

  it('runs all 6 Phase 8 example applications cleanly on Bun and Node.js', async () => {
    // 1. basic-api
    const basic = testClient(createBasicApp());
    assert.equal((await basic.get('/')).status, 200);
    const createdTodo = await basic.post<{ id: number; title: string }>('/todos', {
      body: { title: 'Verify example' },
    });
    assert.equal(createdTodo.status, 201);
    assert.equal(createdTodo.data.title, 'Verify example');

    // 2. modular-api
    const modular = testClient(createModularApp());
    const modHealth = await modular.get<{ status: string }>('/api/v1/health');
    assert.equal(modHealth.status, 200);
    assert.equal(modHealth.data.status, 'healthy');
    assert.ok(modHealth.headers.get('x-request-id'));
    assert.ok(modHealth.headers.get('server-timing'));

    // 3. validation
    const val = testClient(createValidationApp());
    const badOrder = await val.post('/orders', {
      body: { productId: 'x', quantity: 0 },
    });
    assert.equal(badOrder.status, 422);
    const okOrder = await val.post<{ orderId: string }>('/orders', {
      body: { productId: 'SKU-101', quantity: 2 },
    });
    assert.equal(okOrder.status, 201);
    assert.equal(okOrder.data.orderId, 'ord-100');

    // 4. plugins
    const plugins = testClient(createPluginsApp());
    assert.equal((await plugins.get('/workspace')).status, 400);
    const wsOk = await plugins.get<{ serviceName: string; tenantId: string }>('/workspace', {
      headers: { 'x-tenant-id': 'acme' },
    });
    assert.equal(wsOk.status, 200);
    assert.equal(wsOk.data.serviceName, 'billing-svc');
    assert.equal(wsOk.data.tenantId, 'acme');

    // 5. database
    const dbApp = createDatabaseApp(':memory:');
    const dbClient = testClient(dbApp);
    const noteRes = await dbClient.post<{ id: number; title: string }>('/notes', {
      body: { title: 'SQLite', body: 'Works on Bun + Node' },
    });
    assert.equal(noteRes.status, 201);
    const getNote = await dbClient.get<{ cached: boolean }>(`/notes/${noteRes.data.id}`);
    assert.equal(getNote.status, 200);
    assert.equal(getNote.data.cached, true);

    // 6. authentication
    const authClient = testClient(createAuthApp());
    const tokenRes = await authClient.post<{ token: string }>('/auth/token', {
      body: { username: 'dana', role: 'user' },
    });
    assert.equal(tokenRes.status, 200);
    const meRes = await authClient.get<{ subject: string; sessionUser: string }>('/auth/me', {
      headers: { authorization: `Bearer ${tokenRes.data.token}` },
    });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.data.subject, 'dana');
    assert.equal(meRes.data.sessionUser, 'dana');

    const forbidden = await authClient.delete('/admin/users/9', {
      headers: { authorization: `Bearer ${tokenRes.data.token}` },
    });
    assert.equal(forbidden.status, 403);
  });
});
