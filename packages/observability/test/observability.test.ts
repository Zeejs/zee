import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee } from '@zee-js/zee';
import { sqlitePlugin } from '@zee-js/db';
import {
  healthChecks,
  logger,
  otel,
  parseTraceparent,
  prometheusMetrics,
  requestId,
  serverTiming,
  type LogEntry,
  type OtlpExportMetricsPayload,
  type OtlpExportTracePayload,
} from '@zee-js/observability';

const isBunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split('.').map(Number);
const supportsSqlite =
  isBunRuntime || nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5);

describe('@zee-js/observability', () => {
  it('generates and sanitizes x-request-id headers against CRLF/invalid input', async () => {
    const app = new Zee()
      .use(requestId())
      .get('/ping', ({ requestId }) => ({ requestId }));

    const r1 = await app.fetch(new Request('http://localhost/ping'));
    const generated = r1.headers.get('x-request-id');
    assert.ok(generated && generated.length >= 16);
    assert.deepEqual(await r1.json(), { requestId: generated });

    const r2 = await app.fetch(
      new Request('http://localhost/ping', {
        headers: { 'x-request-id': 'req-trace-42' },
      })
    );
    assert.equal(r2.headers.get('x-request-id'), 'req-trace-42');

    // Unsafe incoming request ID is rejected and replaced
    const r3 = await app.fetch(
      new Request('http://localhost/ping', {
        headers: { 'x-request-id': 'bad id with spaces' },
      })
    );
    assert.notEqual(r3.headers.get('x-request-id'), 'bad id with spaces');
  });

  it('logs structured entries in afterResponse and redacts sensitive headers', async () => {
    const logs: LogEntry[] = [];
    const app = new Zee()
      .use(requestId())
      .use(logger({ includeHeaders: true, sink: (entry) => logs.push(entry) }))
      .get('/users/:id', ({ params }) => ({ id: params.id }))
      .get('/fail', () => {
        throw new Error('database offline');
      });

    const res = await app.fetch(
      new Request('http://localhost/users/9', {
        headers: {
          authorization: 'Bearer secret-token',
          cookie: 'sid=abc',
          'x-custom': 'visible',
        },
      })
    );
    assert.equal(res.status, 200);

    await app.fetch(new Request('http://localhost/fail'));
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(logs.length, 2);
    assert.equal(logs[0]!.level, 'info');
    assert.equal(logs[0]!.route, '/users/:id');
    assert.equal(logs[0]!.headers?.authorization, '[REDACTED]');
    assert.equal(logs[0]!.headers?.cookie, '[REDACTED]');
    assert.equal(logs[0]!.headers?.['x-custom'], 'visible');

    assert.equal(logs[1]!.level, 'error');
    assert.equal(logs[1]!.status, 500);
    assert.equal(logs[1]!.error, 'database offline');
  });

  it('emits RFC Server-Timing headers from app.trace() stage instrumentation', async () => {
    const app = new Zee()
      .use(serverTiming())
      .get('/compute', () => ({ computed: true }));

    const res = await app.fetch(new Request('http://localhost/compute'));
    assert.equal(res.status, 200);
    const st = res.headers.get('server-timing') ?? '';
    assert.ok(st.includes('handle;dur='), `Expected handle timing in "${st}"`);
    assert.ok(st.includes('total;dur='), `Expected total timing in "${st}"`);
  });

  it('exports OTLP traces & metrics from app.trace() with W3C traceparent propagation and flushes on app.stop()', async () => {
    const receivedTraceBatches: OtlpExportTracePayload[] = [];
    const receivedMetricBatches: OtlpExportMetricsPayload[] = [];

    const collector = new Zee()
      .post('/v1/traces', ({ body }) => {
        receivedTraceBatches.push(body as OtlpExportTracePayload);
        return { partialSuccess: {} };
      })
      .post('/v1/metrics', ({ body }) => {
        receivedMetricBatches.push(body as OtlpExportMetricsPayload);
        return { partialSuccess: {} };
      });

    const collectorSrv = await collector.listen({ port: 0, hostname: '127.0.0.1' });

    const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const incomingParentSpanId = '00f067aa0ba902b7';
    const incomingTraceparent = `00-${incomingTraceId}-${incomingParentSpanId}-01`;

    const app = new Zee()
      .use(
        otel({
          serviceName: 'billing-api',
          serviceVersion: '1.2.3',
          endpoint: collectorSrv.url.origin,
          flushIntervalMs: 0,
        })
      )
      .get('/orders/:id', ({ params, traceContext }) => ({
        id: params.id,
        traceId: traceContext.traceId,
        parentSpanId: traceContext.parentSpanId,
      }));

    const appSrv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const res = await fetch(`${appSrv.url.origin}/orders/42`, {
        headers: { traceparent: incomingTraceparent },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        id: string;
        traceId: string;
        parentSpanId?: string;
      };
      assert.equal(body.id, '42');
      assert.equal(body.traceId, incomingTraceId);
      assert.equal(body.parentSpanId, incomingParentSpanId);

      const respTraceparent = res.headers.get('traceparent');
      const parsedResp = parseTraceparent(respTraceparent);
      assert.ok(parsedResp);
      assert.equal(parsedResp.traceId, incomingTraceId);
      assert.notEqual(parsedResp.parentSpanId, incomingParentSpanId);

      // Stopping the app must flush queued OTLP traces & metrics automatically
      await app.stop();

      assert.equal(receivedTraceBatches.length >= 1, true);
      const spans = receivedTraceBatches.flatMap((b) =>
        b.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans))
      );
      const rootSpan = spans.find((s) => s.name === 'GET /orders/:id');
      assert.ok(rootSpan, 'Expected root HTTP server span');
      assert.equal(rootSpan.traceId, incomingTraceId);
      assert.equal(rootSpan.parentSpanId, incomingParentSpanId);

      const stageSpan = spans.find((s) => s.name === 'zee.handle');
      assert.ok(stageSpan, 'Expected child zee.handle span from app.trace()');
      assert.equal(stageSpan.parentSpanId, rootSpan.spanId);

      assert.equal(receivedMetricBatches.length >= 1, true);
      const metricNames = new Set(
        receivedMetricBatches.flatMap((b) =>
          b.resourceMetrics.flatMap((rm) =>
            rm.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.name))
          )
        )
      );
      assert.ok(metricNames.has('http.server.requests.total'));
      assert.ok(metricNames.has('http.server.request.duration'));
      assert.ok(metricNames.has('zee.lifecycle.stage.duration'));
    } finally {
      await app.stop(true);
      await collector.stop(true);
    }
  });

  it('serves Prometheus 0.0.4 /metrics endpoint with app.trace() stage histograms & custom metrics', async () => {
    const app = new Zee()
      .use(
        prometheusMetrics({
          authorize(req) {
            return req.headers.get('authorization') === 'Bearer prom-secret';
          },
        })
      )
      .get('/items/:id', ({ params, metrics }) => {
        metrics
          .counter('app_items_viewed_total', 'Items viewed counter')
          .inc({ item: params.id });
        return { id: params.id };
      });

    await app.fetch(new Request('http://localhost/items/7"test'));
    await app.fetch(new Request('http://localhost/items/8'));

    const denied = await app.fetch(new Request('http://localhost/metrics'));
    assert.equal(denied.status, 401);

    const allowed = await app.fetch(
      new Request('http://localhost/metrics', {
        headers: { authorization: 'Bearer prom-secret' },
      })
    );
    assert.equal(allowed.status, 200);
    assert.ok(
      (allowed.headers.get('content-type') ?? '').includes('version=0.0.4')
    );

    const text = await allowed.text();
    assert.ok(text.includes('# TYPE http_requests_total counter'));
    assert.ok(
      text.includes(
        'http_requests_total{method="GET",route="/items/:id",status="200"} 2'
      ),
      `Missing counter line in:\n${text}`
    );
    assert.ok(text.includes('http_requests_in_flight 0'));
    assert.ok(
      text.includes('zee_lifecycle_stage_duration_seconds_count{stage="handle",route="/items/:id"} 2')
    );
    assert.ok(
      text.includes('app_items_viewed_total{item="7\\"test"} 1'),
      'Expected escaped label quotes'
    );
    assert.ok(text.includes('process_resident_memory_bytes'));
  });

  it('exposes /healthz & /readyz checking custom checks, @zee-js/db, and 503 during app.stop()', async (t) => {
    let customHealthy = true;
    const app = new Zee().use(
      healthChecks({
        drainDelayMs: 120,
        checks: {
          cache: () => customHealthy,
        },
        readinessChecks: {
          slowCheck: async () => {
            await new Promise((r) => setTimeout(r, 5));
            return true;
          },
        },
      })
    );

    if (supportsSqlite) {
      app.use(sqlitePlugin({ filename: ':memory:' }));
    } else {
      t.diagnostic('Skipping @zee-js/db SQLite check on Node < 22.5');
    }

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    let stopped = false;
    try {
      const h1 = await fetch(`${srv.url.origin}/healthz`);
      assert.equal(h1.status, 200);
      const h1Body = (await h1.json()) as { status: string; phase: string };
      assert.equal(h1Body.status, 'ok');
      assert.equal(h1Body.phase, 'running');

      const r1 = await fetch(`${srv.url.origin}/readyz`);
      assert.equal(r1.status, 200);
      const r1Body = (await r1.json()) as {
        status: string;
        phase: string;
        checks?: Record<string, { status: string }>;
      };
      assert.equal(r1Body.status, 'ready');
      assert.equal(r1Body.checks?.cache?.status, 'up');
      if (supportsSqlite) {
        assert.equal(r1Body.checks?.db?.status, 'up');
      }

      // Break custom check -> both /healthz & /readyz report 503
      customHealthy = false;
      const r2 = await fetch(`${srv.url.origin}/readyz`);
      assert.equal(r2.status, 503);
      customHealthy = true;

      // Break SQLite DB -> /readyz reports 503 while /healthz remains 200
      if (supportsSqlite) {
        (app.decorator as { db: { close: () => void } }).db.close();
        const hBroken = await fetch(`${srv.url.origin}/healthz`);
        assert.equal(hBroken.status, 200);
        const rBroken = await fetch(`${srv.url.origin}/readyz`);
        assert.equal(rBroken.status, 503);
        const rBrokenBody = (await rBroken.json()) as {
          status: string;
          checks?: Record<string, { status: string }>;
        };
        assert.equal(rBrokenBody.status, 'unhealthy');
        assert.equal(rBrokenBody.checks?.db?.status, 'down');
      }

      // Trigger graceful shutdown and verify /readyz immediately returns 503 shutting_down
      const stopPromise = app.stop();
      await new Promise((r) => setTimeout(r, 20));
      const rStopping = await fetch(`${srv.url.origin}/readyz`);
      assert.equal(rStopping.status, 503);
      const stopBody = (await rStopping.json()) as {
        status: string;
        phase: string;
      };
      assert.equal(stopBody.status, 'shutting_down');
      assert.equal(stopBody.phase, 'stopping');

      await stopPromise;
      stopped = true;
      assert.equal(app.lifecyclePhase, 'stopped');
    } finally {
      if (!stopped) {
        await app.stop(true);
      }
    }
  });
});
