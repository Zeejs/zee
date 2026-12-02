import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee, t } from '../src/index.ts';
import {
  awsLambda,
  cloudflarePages,
  cloudflareWorkers,
  createCloudflareDurableObject,
  denoHandler,
  lambdaHandler,
  serveDeno,
  vercelEdge,
  type CfDurableObjectStateLike,
  type CfWebSocketLike,
  type DenoServeInfo,
} from '../src/adapters/edge.ts';

function createMockWebSocketPair() {
  const sentToClient: Array<string | ArrayBuffer | Uint8Array> = [];
  const sentToServer: Array<string | ArrayBuffer | Uint8Array> = [];
  let attachment: unknown = undefined;
  let closed: { code?: number; reason?: string } | null = null;

  const client: CfWebSocketLike & { sent: typeof sentToServer } = {
    sent: sentToServer,
    send(data) {
      sentToServer.push(data);
    },
    close(code, reason) {
      closed = { code, reason };
    },
  };

  const server: CfWebSocketLike & {
    sent: typeof sentToClient;
    closed: { code?: number; reason?: string } | null;
  } = {
    get closed() {
      return closed;
    },
    sent: sentToClient,
    send(data) {
      sentToClient.push(data);
    },
    close(code, reason) {
      closed = { code, reason };
    },
    serializeAttachment(value) {
      attachment = structuredClone(value);
    },
    deserializeAttachment() {
      return attachment;
    },
  };

  return { client, server, sentToClient };
}

describe('Edge Presets (@zee-js/zee/edge)', () => {
  it('supports Cloudflare Workers fetch/scheduled, Pages Functions, and Durable Object WebSocket Hibernation API', async () => {
    const app = new Zee()
      .decorate('service', 'cf-edge')
      .get('/hello', ({ env, executionCtx, service }) => ({
        service,
        kvBinding: (env as { KV_NAME?: string })?.KV_NAME ?? null,
        hasWaitUntil:
          typeof (executionCtx as { waitUntil?: unknown })?.waitUntil === 'function',
      }));

    let scheduledRan = false;
    const worker = cloudflareWorkers(app, {
      scheduled(controller) {
        if (controller.cron === '*/5 * * * *') scheduledRan = true;
      },
    });

    const waitPromises: Promise<unknown>[] = [];
    const cfCtx = {
      waitUntil(p: Promise<unknown>) {
        waitPromises.push(p);
      },
    };

    const res = await worker.fetch(
      new Request('https://edge.example.com/hello'),
      { KV_NAME: 'PROD_KV' },
      cfCtx
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      service: 'cf-edge',
      kvBinding: 'PROD_KV',
      hasWaitUntil: true,
    });

    await worker.scheduled?.({ cron: '*/5 * * * *' }, { KV_NAME: 'PROD_KV' }, cfCtx);
    assert.equal(scheduledRan, true);

    const pagesHandler = cloudflarePages(app);
    const pagesRes = await pagesHandler({
      request: new Request('https://pages.example.com/hello'),
      env: { KV_NAME: 'PAGES_KV' },
      waitUntil() {},
    });
    assert.equal(pagesRes.status, 200);
    assert.equal(((await pagesRes.json()) as { kvBinding: string }).kvBinding, 'PAGES_KV');

    // Durable Object WebSocket Hibernation API
    const acceptedSockets = new Map<CfWebSocketLike, string[]>();
    const pairs: Array<ReturnType<typeof createMockWebSocketPair>> = [];
    const doState: CfDurableObjectStateLike = {
      acceptWebSocket(ws, tags = []) {
        acceptedSockets.set(ws, tags);
      },
      getWebSockets(tag) {
        const all = Array.from(acceptedSockets.keys());
        if (!tag) return all;
        return all.filter((ws) => acceptedSockets.get(ws)?.includes(tag));
      },
      getTags(ws) {
        return acceptedSockets.get(ws) ?? [];
      },
    };

    const closedEvents: Array<{ room: string; code: number; reason: string }> = [];
    let alarmTriggered = false;

    const ChatRoom = createCloudflareDurableObject(app, {
      createWebSocketPair() {
        const p = createMockWebSocketPair();
        pairs.push(p);
        return [p.client, p.server];
      },
      alarm() {
        alarmTriggered = true;
      },
      routes: {
        '/ws/rooms/:room': {
          beforeUpgrade({ headers }) {
            if (headers['x-auth'] !== 'valid') {
              return new Response('Unauthorized', { status: 401 });
            }
          },
          tags({ params }) {
            return [`room:${params.room}`];
          },
          attachment({ query }) {
            return { user: query.user ?? 'anon' };
          },
          open(ctx) {
            ctx.sendJson({
              type: 'welcome',
              room: ctx.params.room,
              user: ctx.getAttachment().meta?.user,
            });
          },
          message(ctx, msg) {
            const meta = ctx.getAttachment().meta as { user: string };
            ctx.broadcast(
              { type: 'chat', room: ctx.params.room, from: meta.user, text: String(msg) },
              { tag: `room:${ctx.params.room}`, excludeSelf: true }
            );
          },
          close(ctx, code, reason) {
            closedEvents.push({ room: ctx.params.room ?? '', code, reason });
          },
        },
      },
    });

    const roomDo = new ChatRoom(doState, { KV_NAME: 'DO_KV' });

    // Rejected upgrade returns 401
    const deniedUpgrade = await roomDo.fetch(
      new Request('https://do.example/ws/rooms/general?user=eve', {
        headers: { upgrade: 'websocket' },
      })
    );
    assert.equal(deniedUpgrade.status, 401);

    // Connect two users to room 'general'
    const up1 = await roomDo.fetch(
      new Request('https://do.example/ws/rooms/general?user=alice', {
        headers: { upgrade: 'websocket', 'x-auth': 'valid' },
      })
    );
    assert.equal(up1.status, 101);
    const up2 = await roomDo.fetch(
      new Request('https://do.example/ws/rooms/general?user=bob', {
        headers: { upgrade: 'websocket', 'x-auth': 'valid' },
      })
    );
    assert.equal(up2.status, 101);

    assert.equal(pairs.length, 2);
    assert.deepEqual(JSON.parse(String(pairs[0]!.sentToClient[0])), {
      type: 'welcome',
      room: 'general',
      user: 'alice',
    });

    // Wake up from hibernation on message from Alice -> broadcasts to Bob only
    await roomDo.webSocketMessage(pairs[0]!.server, 'hello bob');
    assert.equal(pairs[0]!.sentToClient.length, 1);
    assert.equal(pairs[1]!.sentToClient.length, 2);
    assert.deepEqual(JSON.parse(String(pairs[1]!.sentToClient[1])), {
      type: 'chat',
      room: 'general',
      from: 'alice',
      text: 'hello bob',
    });

    await roomDo.webSocketClose(pairs[0]!.server, 1000, 'bye', true);
    assert.deepEqual(closedEvents, [{ room: 'general', code: 1000, reason: 'bye' }]);
    await roomDo.alarm();
    assert.equal(alarmTriggered, true);

    // Non-upgrade HTTP requests route cleanly through Zee inside the same DO
    const httpRes = await roomDo.fetch(new Request('https://do.example/hello'));
    assert.equal(httpRes.status, 200);
    assert.equal(((await httpRes.json()) as { kvBinding: string }).kvBinding, 'DO_KV');
  });

  it('supports Deno denoHandler & serveDeno lifecycle integration', async () => {
    let started = false;
    let stopped = false;
    let shutdownCalled = false;

    const app = new Zee()
      .onStart(() => {
        started = true;
      })
      .onStop(() => {
        stopped = true;
      })
      .get('/deno', ({ env, request, server }) => ({
        runtime: (env as { runtime: string }).runtime,
        remoteAddress: (env as { remoteAddress: string | null }).remoteAddress,
        ip: server?.requestIP(request) ?? null,
      }));

    const handler = denoHandler(app, { trustProxy: true });
    const directRes = await handler(
      new Request('http://localhost/deno', {
        headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
      }),
      { remoteAddr: { hostname: '127.0.0.1', port: 54321 } }
    );
    assert.equal(directRes.status, 200);
    assert.deepEqual(await directRes.json(), {
      runtime: 'deno',
      remoteAddress: '203.0.113.9',
      ip: null,
    });

    let capturedServeHandler:
      | ((req: Request, info: DenoServeInfo) => unknown)
      | null = null;
    const srv = await serveDeno(app, {
      port: 4100,
      hostname: '127.0.0.1',
      serveFn(opts, fn) {
        capturedServeHandler = fn;
        (opts.onListen as ((addr: { port: number; hostname: string }) => void) | undefined)?.({
          port: 4100,
          hostname: '127.0.0.1',
        });
        return {
          addr: { port: 4100, hostname: '127.0.0.1' },
          async shutdown() {
            shutdownCalled = true;
          },
        };
      },
    });

    assert.equal(started, true);
    assert.equal(srv.port, 4100);
    const liveRes = (await capturedServeHandler!(
      new Request('http://127.0.0.1:4100/deno'),
      { remoteAddr: { hostname: '198.51.100.7', port: 9000 } }
    )) as Response;
    assert.equal(liveRes.status, 200);
    assert.deepEqual(await liveRes.json(), {
      runtime: 'deno',
      remoteAddress: '198.51.100.7',
      ip: '198.51.100.7',
    });

    await srv.stop();
    assert.equal(stopped, true);
    assert.equal(shutdownCalled, true);
  });

  it('supports AWS Lambda APIGW v2, v1/ALB, binary base64, and Vercel Edge presets', async () => {
    const app = new Zee()
      .post(
        '/items/:id',
        ({ params, query, body, cookie, set, env }) => {
          set.status = 201;
          set.cookie.sid = { value: 's_123', httpOnly: true, path: '/' };
          set.cookie.prefs = { value: 'dark', path: '/' };
          return {
            id: params.id,
            tag: query.tag ?? null,
            cookieA: cookie.a?.value ?? null,
            body,
            requestId: (env as { requestContext?: unknown }) ? 'lambda' : null,
          };
        },
        {
          params: t.Object({ id: t.Numeric() }),
        }
      )
      .get('/bin', () => {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { 'content-type': 'image/png' },
        });
      })
      .get('/geo', ({ env }) => env);

    const lambda = awsLambda(app);

    // 1. API Gateway v2 event with cookies & JSON body
    const v2Res = await lambda({
      version: '2.0',
      rawPath: '/items/42',
      rawQueryString: 'tag=edge',
      cookies: ['a=hello'],
      headers: {
        host: 'api.example.com',
        'content-type': 'application/json',
      },
      requestContext: { http: { method: 'POST', path: '/items/42' } },
      body: JSON.stringify({ name: 'widget' }),
      isBase64Encoded: false,
    });
    assert.equal(v2Res.statusCode, 201);
    assert.equal(v2Res.isBase64Encoded, false);
    assert.equal(v2Res.cookies?.length, 2);
    assert.deepEqual(JSON.parse(v2Res.body), {
      id: 42,
      tag: 'edge',
      cookieA: 'hello',
      body: { name: 'widget' },
      requestId: 'lambda',
    });

    // 2. API Gateway v1 binary response
    const v1Bin = await lambdaHandler(app, { format: 'v1' })({
      httpMethod: 'GET',
      path: '/bin',
      headers: { host: 'alb.example.com' },
    });
    assert.equal(v1Bin.statusCode, 200);
    assert.equal(v1Bin.isBase64Encoded, true);
    assert.deepEqual(
      Array.from(Buffer.from(v1Bin.body, 'base64')),
      [137, 80, 78, 71]
    );

    // 3. Vercel Edge preset extracts geo, ip, waitUntil
    let waited = false;
    const vercelHandler = vercelEdge(app);
    const vRes = await vercelHandler(
      new Request('https://my-app.vercel.app/geo', {
        headers: {
          'x-real-ip': '203.0.113.55',
          'x-vercel-ip-country': 'ID',
          'x-vercel-ip-city': 'Jakarta',
          'x-vercel-ip-country-region': 'JK',
        },
      }),
      {
        waitUntil() {
          waited = true;
        },
      }
    );
    assert.equal(vRes.status, 200);
    const vBody = (await vRes.json()) as {
      runtime: string;
      ip: string;
      geo: { country: string; city: string; region: string };
    };
    assert.equal(vBody.runtime, 'vercel-edge');
    assert.equal(vBody.ip, '203.0.113.55');
    assert.deepEqual(vBody.geo, {
      country: 'ID',
      city: 'Jakarta',
      region: 'JK',
    });
    assert.equal(waited, false);
  });
});
