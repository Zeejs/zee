import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RouteConflictError } from '../src/core/error.ts';
import {
  HybridRouter,
  expandOptionalParams,
} from '../src/core/router.ts';

describe('HybridRouter', () => {
  it('matches static routes in O(1) and handles loose trailing slash', () => {
    const router = new HybridRouter<string>();
    router.add('GET', '/', 'root');
    router.add('GET', '/users', 'users-list');
    router.add('POST', '/users', 'users-create');

    assert.equal(router.find('GET', '/')?.store, 'root');
    assert.equal(router.find('GET', '/users')?.store, 'users-list');
    assert.equal(router.find('GET', '/users/')?.store, 'users-list');
    assert.equal(router.find('POST', '/users')?.store, 'users-create');
    assert.equal(router.find('DELETE', '/users'), null);
  });

  it('respects strictPath when enabled', () => {
    const router = new HybridRouter<string>({ strictPath: true });
    router.add('GET', '/users', 'users');

    assert.equal(router.find('GET', '/users')?.store, 'users');
    assert.equal(router.find('GET', '/users/'), null);
  });

  it('matches parameterized routes and decodes percent-encoded segments', () => {
    const router = new HybridRouter<string>();
    router.add('GET', '/orgs/:org/repos/:repo', 'repo');

    const match = router.find('GET', '/orgs/zee%20org/repos/core');
    if (!match) throw new Error('Expected route match');
    assert.equal(match.store, 'repo');
    assert.deepEqual(match.params, { org: 'zee org', repo: 'core' });
    assert.equal(match.route, '/orgs/:org/repos/:repo');
  });

  it('expands optional parameters cleanly', () => {
    assert.deepEqual(expandOptionalParams('/users/:id?'), ['/users', '/users/:id']);
    assert.deepEqual(expandOptionalParams('/a/:b?/c/:d?'), [
      '/a/c',
      '/a/c/:d',
      '/a/:b/c',
      '/a/:b/c/:d',
    ]);

    const router = new HybridRouter<string>();
    router.add('GET', '/users/:id?', 'user');
    assert.deepEqual(router.find('GET', '/users')?.params, {});
    assert.deepEqual(router.find('GET', '/users/42')?.params, { id: '42' });
  });

  it('enforces deterministic precedence: Static > Param > Wildcard with backtracking', () => {
    const router = new HybridRouter<string>();
    router.add('GET', '/files/*path', 'wildcard');
    router.add('GET', '/files/:id', 'param');
    router.add('GET', '/files/static', 'static');
    router.add('GET', '/files/:id/meta', 'nested-param');

    const m1 = router.find('GET', '/files/static');
    assert.equal(m1?.store, 'static');

    const m2 = router.find('GET', '/files/abc');
    assert.equal(m2?.store, 'param');
    assert.deepEqual(m2?.params, { id: 'abc' });

    const m3 = router.find('GET', '/files/a/meta');
    assert.equal(m3?.store, 'nested-param');
    assert.deepEqual(m3?.params, { id: 'a' });

    // Backtracks from :dir/meta failure onto *path wildcard
    const m4 = router.find('GET', '/files/a/b/c.txt');
    assert.equal(m4?.store, 'wildcard');
    assert.deepEqual(m4?.params, { path: 'a/b/c.txt' });

    // Empty wildcard tail
    const m5 = router.find('GET', '/files');
    assert.equal(m5?.store, 'wildcard');
    assert.deepEqual(m5?.params, { path: '' });
  });

  it('detects route conflicts eagerly', () => {
    const router = new HybridRouter<string>();
    router.add('GET', '/users/:id', 'a');

    assert.throws(() => {
      router.add('GET', '/users/:userId', 'b');
    }, RouteConflictError);

    assert.throws(() => {
      router.add('GET', '/users/:id', 'dup');
    }, RouteConflictError);

    assert.throws(() => {
      router.add('GET', '/bad/*/middle', 'bad');
    }, RouteConflictError);

    router.add('GET', '/ping', 'ping');
    assert.throws(() => {
      router.add('GET', '/ping', 'ping2');
    }, RouteConflictError);
  });
});
