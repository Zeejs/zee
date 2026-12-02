import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Type } from '@sinclair/typebox';
import { z } from 'zod';
import { status, t, Zee, type InferSchema } from '../src/index.ts';

/**
 * Compile-time type assertion helper checked by `tsc --noEmit`.
 */
function expectType<T>(_value: T): void {}

describe('Phase 4: Type System & Validation', () => {
  it('validates Zee built-in t schemas (strings, numbers, booleans, arrays, objects, unions, enums, records, nullable)', async () => {
    enum Role {
      Admin = 'admin',
      User = 'user',
    }

    const app = new Zee().post(
      '/users',
      ({ body }) => {
        expectType<{
          email: string;
          id: string;
          website?: string;
          createdAt?: string;
          age: number;
          score?: number;
          active: boolean;
          role: Role;
          kind: 'member';
          tags: string[];
          meta?: Record<string, number>;
          nickname: string | null;
        }>(body);
        return body;
      },
      {
        body: t.Object({
          email: t.String({ format: 'email' }),
          id: t.String({ format: 'uuid' }),
          website: t.Optional(t.String({ format: 'url' })),
          createdAt: t.Optional(t.String({ format: 'date-time' })),
          age: t.Integer({ minimum: 18, maximum: 120 }),
          score: t.Optional(t.Number({ exclusiveMinimum: 0, multipleOf: 0.5 })),
          active: t.Boolean({ default: true }),
          role: t.Enum(Role),
          kind: t.Literal('member'),
          tags: t.Array(t.String({ minLength: 2, maxLength: 10 }), {
            minItems: 1,
            maxItems: 5,
          }),
          meta: t.Optional(t.Record(t.Number())),
          nickname: t.Nullable(t.String()),
        }),
      }
    );

    const validPayload = {
      email: 'alice@example.com',
      id: '550e8400-e29b-41d4-a716-446655440000',
      website: 'https://zee.dev',
      createdAt: '2026-01-15T12:30:00Z',
      age: 29,
      score: 4.5,
      role: 'admin',
      kind: 'member',
      tags: ['ts', 'bun'],
      meta: { level: 3 },
      nickname: null,
    };

    const okRes = await app.fetch(
      new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validPayload),
      })
    );
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.active, true); // default applied
    assert.equal(okJson.email, 'alice@example.com');

    // Rejects invalid email, integer violation, unexpected property
    const badRes = await app.fetch(
      new Request('http://localhost/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...validPayload,
          email: 'not-an-email',
          age: 29.5,
          extraField: 'should-fail',
        }),
      })
    );
    assert.equal(badRes.status, 422);
    const badJson = await badRes.json();
    assert.equal(badJson.code, 'VALIDATION_ERROR');
    assert.equal(badJson.target, 'body');
    assert.ok(
      badJson.issues.some((i: { path: string }) => i.path === '/email')
    );
    assert.ok(badJson.issues.some((i: { path: string }) => i.path === '/age'));
    assert.ok(
      badJson.issues.some((i: { path: string }) => i.path === '/extraField')
    );
  });

  it('supports standalone t.Optional and t.Union schemas', async () => {
    const optNum = t.Optional(t.Numeric());
    const unionSchema = t.Union([t.Literal('auto'), t.Integer({ minimum: 1 })]);

    const r1 = await optNum['~standard'].validate(undefined);
    assert.equal(r1.issues, undefined);
    assert.equal((r1 as { value: unknown }).value, undefined);

    const r2 = await unionSchema['~standard'].validate('auto');
    assert.equal((r2 as { value: unknown }).value, 'auto');

    const r3 = await unionSchema['~standard'].validate(0);
    assert.ok(r3.issues && r3.issues.length > 0);
  });

  it('coerces query, params, headers, and validates cookies with full type inference', async () => {
    const app = new Zee().get(
      '/items/:id',
      ({ params, query, headers, cookie }) => {
        expectType<{ id: number }>(params);
        expectType<{ page: number; active: boolean; tags?: string[] }>(query);
        expectType<{ 'x-api-version': number }>(headers);
        expectType<string | undefined>(cookie.session.value);

        return {
          id: params.id,
          page: query.page,
          active: query.active,
          tags: query.tags ?? [],
          apiVersion: headers['x-api-version'],
          session: cookie.session.value,
        };
      },
      {
        params: t.Object({ id: t.Numeric() }),
        query: t.Object({
          page: t.Numeric(),
          active: t.BooleanString(),
          tags: t.Optional(t.Array(t.String())),
        }),
        headers: t.Object(
          { 'x-api-version': t.Numeric() },
          { additionalProperties: true }
        ),
        cookie: t.Object({
          session: t.String({ minLength: 3 }),
        }),
      }
    );

    const okRes = await app.fetch(
      new Request('http://localhost/items/42?page=3&active=true&tags=fast', {
        headers: {
          'x-api-version': '2',
          cookie: 'session=abc123',
        },
      })
    );
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), {
      id: 42,
      page: 3,
      active: true,
      tags: ['fast'],
      apiVersion: 2,
      session: 'abc123',
    });

    // Invalid numeric param -> 422 on params
    const badParam = await app.fetch(
      new Request('http://localhost/items/notanumber?page=1&active=false', {
        headers: {
          'x-api-version': '1',
          cookie: 'session=abc123',
        },
      })
    );
    assert.equal(badParam.status, 422);
    const badParamJson = await badParam.json();
    assert.equal(badParamJson.target, 'params');

    // Invalid cookie -> 422 on cookie
    const badCookie = await app.fetch(
      new Request('http://localhost/items/10?page=1&active=false', {
        headers: {
          'x-api-version': '1',
          cookie: 'session=no',
        },
      })
    );
    assert.equal(badCookie.status, 422);
    const badCookieJson = await badCookie.json();
    assert.equal(badCookieJson.target, 'cookie');
  });

  it('validates outgoing responses, strips extra fields, supports status maps, and rejects invalid handler output with 500', async () => {
    const UserResponse = t.Object({
      id: t.Number(),
      name: t.String(),
    });
    const ErrorResponse = t.Object({
      error: t.String(),
    });

    const app = new Zee()
      .get(
        '/user/:id',
        ({ params, status: setStatus }) => {
          if (params.id === '0') {
            return setStatus(404, {
              error: 'User not found',
              internalSecret: 'leak',
            } as unknown as { error: string });
          }
          // Intentional extra property at runtime to test response stripping
          return {
            id: Number(params.id),
            name: 'Alice',
            passwordHash: 'secret-hash',
          } as unknown as { id: number; name: string };
        },
        {
          response: {
            200: UserResponse,
            404: ErrorResponse,
          },
        }
      )
      .get(
        '/broken',
        () => ({ id: 'wrong-type' }) as unknown as { id: number; name: string },
        {
          response: UserResponse,
        }
      );

    const res200 = await app.fetch(new Request('http://localhost/user/7'));
    assert.equal(res200.status, 200);
    assert.deepEqual(await res200.json(), { id: 7, name: 'Alice' });

    const res404 = await app.fetch(new Request('http://localhost/user/0'));
    assert.equal(res404.status, 404);
    assert.deepEqual(await res404.json(), { error: 'User not found' });

    const resBroken = await app.fetch(new Request('http://localhost/broken'));
    assert.equal(resBroken.status, 500);
    const brokenJson = await resBroken.json();
    assert.equal(brokenJson.code, 'VALIDATION_ERROR');
    assert.equal(brokenJson.target, 'response');

    // In production mode, response validation failures are redacted
    const prodApp = new Zee({ production: true }).get(
      '/broken',
      () => ({ id: 'wrong' }) as unknown as { id: number },
      { response: t.Object({ id: t.Number() }) }
    );
    const prodRes = await prodApp.fetch(new Request('http://localhost/broken'));
    assert.equal(prodRes.status, 500);
    const prodJson = await prodRes.json();
    assert.equal(prodJson.error, 'Internal Server Error');
    assert.equal(prodJson.issues, undefined);
  });

  it('integrates seamlessly with @sinclair/typebox schemas', async () => {
    const CreateTaskBody = Type.Object(
      {
        title: Type.String({ minLength: 2 }),
        priority: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
      },
      { additionalProperties: false }
    );
    const TaskQuery = Type.Object({
      dryRun: Type.Boolean(),
    });
    const TaskRes = Type.Object({
      ok: Type.Boolean(),
      title: Type.String(),
      priority: Type.Number(),
    });

    expectType<{ title: string; priority?: number }>(
      {} as InferSchema<typeof CreateTaskBody>
    );

    const app = new Zee().post(
      '/tasks',
      ({ body, query }) => {
        expectType<{ title: string; priority?: number }>(body);
        expectType<{ dryRun: boolean }>(query);
        return {
          ok: !query.dryRun,
          title: body.title,
          priority: body.priority ?? 3,
          hidden: 'stripped',
        };
      },
      {
        body: CreateTaskBody,
        query: TaskQuery,
        response: TaskRes,
      }
    );

    const ok = await app.fetch(
      new Request('http://localhost/tasks?dryRun=false', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Ship Phase 4', priority: 5 }),
      })
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {
      ok: true,
      title: 'Ship Phase 4',
      priority: 5,
    });

    const bad = await app.fetch(
      new Request('http://localhost/tasks?dryRun=false', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'X', extra: true }),
      })
    );
    assert.equal(bad.status, 422);
    const badJson = await bad.json();
    assert.equal(badJson.target, 'body');
  });

  it('integrates seamlessly with Zod via Standard Schema V1 (sync and async)', async () => {
    const UserBody = z.object({
      user: z.object({
        email: z.string().email(),
      }),
      role: z.enum(['admin', 'member']).refine(async (val) => val === 'admin', {
        message: 'Only admin allowed here',
      }),
    });

    const SearchQuery = z.object({
      limit: z.coerce.number().int().min(1).max(50),
    });

    expectType<{ user: { email: string }; role: 'admin' | 'member' }>(
      {} as InferSchema<typeof UserBody>
    );

    const app = new Zee().post(
      '/zod-check',
      ({ body, query }) => {
        expectType<{ user: { email: string }; role: 'admin' | 'member' }>(body);
        expectType<{ limit: number }>(query);
        return { email: body.user.email, limit: query.limit };
      },
      {
        body: UserBody,
        query: SearchQuery,
      }
    );

    const ok = await app.fetch(
      new Request('http://localhost/zod-check?limit=15', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          user: { email: 'dev@zee.build' },
          role: 'admin',
        }),
      })
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {
      email: 'dev@zee.build',
      limit: 15,
    });

    const bad = await app.fetch(
      new Request('http://localhost/zod-check?limit=15', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          user: { email: 'bad' },
          role: 'member',
        }),
      })
    );
    assert.equal(bad.status, 422);
    const badJson = await bad.json();
    assert.equal(badJson.target, 'body');
    assert.ok(
      badJson.issues.some((i: { path: string }) => i.path === '/user/email')
    );
    assert.ok(badJson.issues.some((i: { path: string }) => i.path === '/role'));
  });

  it('propagates guard() schemas both at compile time and runtime', async () => {
    const app = new Zee()
      .model({
        tenantHeader: t.Object(
          { 'x-tenant': t.String({ minLength: 2 }) },
          { additionalProperties: true }
        ),
      })
      .guard(
        {
          headers: t.Object(
            { 'x-tenant': t.String({ minLength: 2 }) },
            { additionalProperties: true }
          ),
          response: t.Object({ tenant: t.String(), item: t.String() }),
        },
        (guarded) =>
          guarded.get(
            '/guarded',
            ({ headers, query }) => {
              expectType<{ 'x-tenant': string }>(headers);
              expectType<{ item: string }>(query);
              return { tenant: headers['x-tenant'], item: query.item };
            },
            {
              query: t.Object({ item: t.String() }),
            }
          )
      );

    const failHeaders = await app.fetch(
      new Request('http://localhost/guarded?item=book')
    );
    assert.equal(failHeaders.status, 422);
    const failJson = await failHeaders.json();
    assert.equal(failJson.target, 'headers');

    const ok = await app.fetch(
      new Request('http://localhost/guarded?item=book', {
        headers: { 'x-tenant': 'acme' },
      })
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { tenant: 'acme', item: 'book' });
  });

  it('protects against prototype pollution during validation and coercion', async () => {
    const app = new Zee().post(
      '/proto',
      ({ body }) => {
        return {
          hasOwnName: Object.prototype.hasOwnProperty.call(body, 'name'),
          polluted: ({} as { polluted?: unknown }).polluted ?? null,
        };
      },
      {
        body: t.Object({ name: t.String() }, { additionalProperties: true }),
      }
    );

    const res = await app.fetch(
      new Request('http://localhost/proto', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"name":"safe","__proto__":{"polluted":"yes"}}',
      })
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      hasOwnName: true,
      polluted: null,
    });
  });

  it('validates numeric TS enums accurately and rejects reverse-mapped keys', async () => {
    enum Priority {
      Low = 0,
      High = 1,
    }

    const app = new Zee().post(
      '/priority',
      ({ body }) => {
        expectType<Priority>(body.priority);
        return { priority: body.priority };
      },
      {
        body: t.Object({ priority: t.Enum(Priority) }),
        response: t.Union([
          t.Object({ priority: t.Literal(0) }),
          t.Object({ priority: t.Literal(1) }),
        ]),
      }
    );

    const ok = await app.fetch(
      new Request('http://localhost/priority', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ priority: 1 }),
      })
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { priority: 1 });

    // Reverse-mapped string key 'High' must NOT be accepted for a numeric enum
    const bad = await app.fetch(
      new Request('http://localhost/priority', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ priority: 'High' }),
      })
    );
    assert.equal(bad.status, 422);
  });

  it('enforces maxBodySize on streamed/chunked multipart/form-data requests without content-length', async () => {
    const app = new Zee({ maxBodySize: 128 }).post('/upload', ({ body }) => body);

    const form = new FormData();
    form.append('file', new Blob(['x'.repeat(512)], { type: 'text/plain' }), 'big.txt');
    const serialized = await new Response(form).arrayBuffer();
    const ct = new Response(form).headers.get('content-type')!;
    const bytes = new Uint8Array(serialized);

    // Stream without content-length header (simulating chunked transfer encoding)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 64));
        controller.enqueue(bytes.subarray(64));
        controller.close();
      },
    });

    const req = new Request('http://localhost/upload', {
      method: 'POST',
      headers: { 'content-type': ct },
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });

    const res = await app.fetch(req);
    assert.equal(res.status, 413);
  });
});

