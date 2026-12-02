import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Zee } from '@zee-js/zee';
import {
  backgroundJobs,
  cron,
  getNextCronDate,
  matchesCronDate,
  parseCronExpression,
} from '@zee-js/cron';

describe('@zee-js/cron', () => {
  it('parses 5-field, 6-field, aliases, named days/months, and computes next dates in UTC & timezones', () => {
    const everyFiveMin = parseCronExpression('*/5 9-17 * jan-mar mon-fri');
    assert.equal(everyFiveMin.second.values.size, 1);
    assert.ok(everyFiveMin.second.values.has(0));
    assert.ok(everyFiveMin.minute.values.has(0));
    assert.ok(everyFiveMin.minute.values.has(55));
    assert.ok(everyFiveMin.hour.values.has(9));
    assert.ok(!everyFiveMin.hour.values.has(18));
    assert.ok(everyFiveMin.month.values.has(1));
    assert.ok(everyFiveMin.month.values.has(3));
    assert.ok(!everyFiveMin.month.values.has(4));
    assert.ok(everyFiveMin.dayOfWeek.values.has(1));
    assert.ok(everyFiveMin.dayOfWeek.values.has(5));
    assert.ok(!everyFiveMin.dayOfWeek.values.has(0));

    // Friday Jan 2, 2026 08:58:10 UTC -> next match is 09:00:00 UTC
    const from = new Date(Date.UTC(2026, 0, 2, 8, 58, 10));
    const nextUtc = getNextCronDate(everyFiveMin, from, { utc: true });
    assert.equal(nextUtc.toISOString(), '2026-01-02T09:00:00.000Z');
    assert.equal(matchesCronDate(everyFiveMin, nextUtc, { utc: true }), true);

    // 6-field seconds-level cron & @daily alias
    const everyTenSec = parseCronExpression('*/10 * * * * *');
    const nextSec = getNextCronDate(
      everyTenSec,
      new Date(Date.UTC(2026, 5, 1, 12, 0, 1)),
      { utc: true }
    );
    assert.equal(nextSec.toISOString(), '2026-06-01T12:00:10.000Z');

    const daily = parseCronExpression('@daily');
    const nextDaily = getNextCronDate(
      daily,
      new Date(Date.UTC(2026, 5, 1, 12, 0, 0)),
      { timezone: 'Asia/Jakarta' }
    );
    // Midnight 2026-06-02 in Asia/Jakarta (UTC+7) is 2026-06-01T17:00:00.000Z
    assert.equal(nextDaily.toISOString(), '2026-06-01T17:00:00.000Z');

    assert.throws(() => parseCronExpression('invalid cron'));
    assert.throws(() => parseCronExpression('61 * * * *'));
  });

  it('integrates cron() with onStart/onStop, prevents overlap, retries, and aborts on timeout', async () => {
    let ticks = 0;
    let activeOverlap = 0;
    let maxObservedConcurrency = 0;
    let flakyAttempts = 0;
    let timedOutAborted = false;

    const app = new Zee()
      .state('hits', 0)
      .use(
        cron({
          name: 'fast-no-overlap',
          intervalMs: 20,
          runOnStart: true,
          preventOverlap: true,
          async run({ store }) {
            activeOverlap++;
            if (activeOverlap > maxObservedConcurrency) {
              maxObservedConcurrency = activeOverlap;
            }
            ticks++;
            (store as { hits: number }).hits++;
            await new Promise((r) => setTimeout(r, 45));
            activeOverlap--;
          },
        })
      )
      .use(
        cron({
          name: 'retry-job',
          intervalMs: 10_000,
          runOnStart: true,
          retries: 2,
          retryDelayMs: 10,
          run({ attempt }) {
            flakyAttempts++;
            if (attempt < 2) {
              throw new Error('transient error');
            }
          },
        })
      )
      .use(
        cron({
          name: 'timeout-job',
          intervalMs: 10_000,
          runOnStart: true,
          timeoutMs: 25,
          async run({ signal }) {
            await new Promise<void>((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  timedOutAborted = true;
                  resolve();
                },
                { once: true }
              );
            });
          },
        })
      )
      .get('/hits', ({ store }) => ({ hits: store.hits }));

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    try {
      await new Promise((r) => setTimeout(r, 120));
      const res = await fetch(`${srv.url.origin}/hits`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { hits: number };
      assert.ok(body.hits >= 2, `Expected >=2 hits, got ${body.hits}`);
      assert.equal(maxObservedConcurrency, 1);
      assert.equal(flakyAttempts, 2);
      assert.equal(timedOutAborted, true);
    } finally {
      await app.stop(true);
    }

    const ticksAfterStop = ticks;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(ticks, ticksAfterStop);
  });

  it('runs backgroundJobs() with typed workers, retries, dead-lettering, bounded queue, and graceful drain on app.stop()', async () => {
    const processed: string[] = [];
    const deadLetters: Array<{ name: string; error: string; attempt: number }> = [];
    let maxConcurrent = 0;
    let currentConcurrent = 0;

    const app = new Zee()
      .use(
        backgroundJobs({
          concurrency: 2,
          maxQueueSize: 4,
          defaultRetries: 1,
          retryDelayMs: 15,
          drainTimeoutMs: 2000,
          workers: {
            async email(ctx: { payload: { to: string }; attempt: number }) {
              currentConcurrent++;
              if (currentConcurrent > maxConcurrent) {
                maxConcurrent = currentConcurrent;
              }
              await new Promise((r) => setTimeout(r, 25));
              processed.push(`email:${ctx.payload.to}`);
              currentConcurrent--;
            },
            flaky(ctx: { payload: { failAlways?: boolean }; attempt: number }) {
              if (ctx.payload.failAlways || ctx.attempt === 1) {
                throw new Error(`boom-${ctx.attempt}`);
              }
              processed.push(`flaky:ok:${ctx.attempt}`);
            },
          },
          onDeadLetter(err, ctx) {
            deadLetters.push({
              name: ctx.name,
              error: err instanceof Error ? err.message : String(err),
              attempt: ctx.attempt,
            });
          },
          crons: [
            {
              name: 'cron-managed',
              intervalMs: 60_000,
              paused: true,
              run() {
                processed.push('cron:manual');
              },
            },
          ],
        })
      )
      .post('/enqueue', ({ jobs }) => {
        const j1 = jobs.enqueue('email', { to: 'a@example.com' });
        const j2 = jobs.enqueue('email', { to: 'b@example.com' });
        const j3 = jobs.enqueue('flaky', { failAlways: false });
        const j4 = jobs.enqueue('flaky', { failAlways: true });
        return { ids: [j1, j2, j3, j4] };
      });

    const srv = await app.listen({ port: 0, hostname: '127.0.0.1' });
    let stopped = false;
    try {
      const enqueueRes = await fetch(`${srv.url.origin}/enqueue`, {
        method: 'POST',
      });
      assert.equal(enqueueRes.status, 200);
      const data = (await enqueueRes.json()) as { ids: string[] };
      assert.equal(data.ids.length, 4);

      const triggered = await app.decorator.jobs.triggerCron('cron-managed');
      assert.equal(triggered, true);
      assert.equal(app.decorator.jobs.listCrons().length, 1);

      // Graceful stop waits until queued & retried jobs drain completely
      await app.stop();
      stopped = true;

      assert.ok(maxConcurrent <= 2, `Expected concurrency <= 2, got ${maxConcurrent}`);
      assert.ok(processed.includes('email:a@example.com'));
      assert.ok(processed.includes('email:b@example.com'));
      assert.ok(processed.includes('flaky:ok:2'));
      assert.ok(processed.includes('cron:manual'));
      assert.equal(deadLetters.length, 1);
      assert.equal(deadLetters[0]!.name, 'flaky');
      assert.equal(deadLetters[0]!.attempt, 2);

      const stats = app.decorator.jobs.stats();
      assert.equal(stats.stopping, true);
      assert.equal(stats.queued, 0);
      assert.equal(stats.active, 0);
      assert.equal(stats.completed, 3);
      assert.equal(stats.failed, 1);

      assert.throws(() => app.decorator.jobs.enqueue('email', { to: 'late@example.com' }));
    } finally {
      if (!stopped) {
        await app.stop(true);
      }
    }
  });
});
