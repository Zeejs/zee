import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { t, Zee } from '@zee-js/zee';
import { generateOpenAPISpec, openapi } from '@zee-js/openapi';

describe('@zee-js/openapi', () => {
  it('generates OpenAPI 3.1.0 paths, schemas, parameters, models, and XSS-safe docs HTML', async () => {
    const UserModel = t.Object({
      id: t.String(),
      email: t.String({ format: 'email' }),
    });

    const app = new Zee()
      .use(
        openapi({
          info: { title: 'Test <Script> API', version: '2.1.0' },
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          },
        })
      )
      .model({ User: UserModel })
      .get(
        '/users/:id',
        ({ params, query }) => ({ id: params.id, verbose: query.verbose ?? false }),
        {
          params: t.Object({ id: t.String() }),
          query: t.Object({ verbose: t.Optional(t.BooleanString()) }),
          response: {
            200: t.Object({ id: t.String(), verbose: t.Boolean() }),
            404: t.Object({ error: t.String() }),
          },
          detail: {
            tags: ['Users'],
            summary: 'Get user by ID',
          },
        }
      )
      .post(
        '/posts',
        ({ body }) => ({ ok: true, title: body.title }),
        {
          body: z.object({ title: z.string(), published: z.boolean().optional() }),
          detail: { summary: 'Create post' },
        }
      );

    const specRes = await app.fetch(new Request('http://localhost/openapi.json'));
    assert.equal(specRes.status, 200);
    const spec = (await specRes.json()) as ReturnType<typeof generateOpenAPISpec>;

    assert.equal(spec.openapi, '3.1.0');
    assert.equal(spec.info.title, 'Test <Script> API');
    assert.equal(spec.info.version, '2.1.0');
    assert.ok(spec.components.schemas.User);
    assert.ok(spec.components.securitySchemes?.bearerAuth);
    // Internal openapi/docs routes are hidden
    assert.equal(spec.paths['/openapi.json'], undefined);
    assert.equal(spec.paths['/docs'], undefined);

    const userOp = spec.paths['/users/{id}']?.get as Record<string, any>;
    assert.ok(userOp);
    assert.equal(userOp.summary, 'Get user by ID');
    assert.deepEqual(userOp.tags, ['Users']);
    assert.equal(userOp.parameters.length, 2);
    assert.ok(userOp.responses['200'].content['application/json'].schema);
    assert.ok(userOp.responses['404'].content['application/json'].schema);

    const postOp = spec.paths['/posts']?.post as Record<string, any>;
    const postBodySchema = postOp.requestBody.content['application/json'].schema;
    assert.equal(postBodySchema.type, 'object');
    assert.equal(postBodySchema.properties?.title?.type, 'string');
    assert.equal(postBodySchema.properties?.published?.type, 'boolean');
    assert.deepEqual(postBodySchema.required, ['title']);

    // Single enum schema response (non-status-map) works directly
    const enumSpec = generateOpenAPISpec(
      new Zee().get('/status', () => 'ok' as const, {
        response: t.Union([t.Literal('ok'), t.Literal('degraded')]),
      })
    );
    const statusOp = enumSpec.paths['/status']?.get as Record<string, any>;
    assert.ok(statusOp.responses['200'].content['application/json'].schema.anyOf);

    const docsRes = await app.fetch(new Request('http://localhost/docs'));
    assert.equal(docsRes.status, 200);
    const html = await docsRes.text();
    assert.ok(html.includes('Test &lt;Script&gt; API'));
    assert.ok(!html.includes('<Script>'));
  });
});

