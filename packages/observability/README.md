# @zee-js/observability

Observability and Kubernetes health-probe plugins for **Zee**: OpenTelemetry OTLP traces and metrics (`otel`), Prometheus exposition (`prometheusMetrics`), `/healthz` and `/readyz` probes (`healthChecks`), request IDs (`requestId`), structured logging (`logger`), and `Server-Timing` (`serverTiming`).

## Install

```bash
npm install @zee-js/observability
```

## Quick Start

```ts
import { Zee } from '@zee-js/zee';
import { sqlitePlugin } from '@zee-js/db';
import {
  requestId,
  logger,
  serverTiming,
  otel,
  prometheusMetrics,
  healthChecks,
} from '@zee-js/observability';

const app = new Zee()
  .use(sqlitePlugin({ filename: ':memory:' }))
  .use(requestId())
  .use(logger({ level: 'info' }))
  .use(serverTiming())
  .use(
    otel({
      serviceName: 'orders-api',
      endpoint: 'http://localhost:4318',
    })
  )
  .use(prometheusMetrics())
  .use(healthChecks({ drainDelayMs: 250 }))
  .get('/orders', ({ requestId, traceContext }) => ({
    ok: true,
    requestId,
    traceId: traceContext.traceId,
  }));
```

## Highlights

- **OpenTelemetry OTLP/HTTP JSON (`otel`)**: Propagates W3C `traceparent` headers, exports `app.trace()` pipeline stages (`zee.<stage>`) and histograms (`zee.lifecycle.stage.duration`), and flushes queued telemetry on `app.stop()`.
- **Prometheus `/metrics` (`prometheusMetrics`)**: Serves Prometheus `0.0.4` text metrics with request counters, latency histograms, runtime gauges, and custom metrics.
- **Drain-aware `/healthz` and `/readyz` (`healthChecks`)**: Checks connected `@zee-js/db` clients plus custom async checks and flips `/readyz` to `503` as soon as `app.stop()` begins draining.

## License

MIT
