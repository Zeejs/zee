# @zee-js/cron

Cron scheduler (`cron`) and in-process background job queue (`backgroundJobs`) bound to **Zee**'s server lifecycle (`onStart` / `onStop`).

## Install

```bash
npm install @zee-js/cron
```

## Quick Start

```ts
import { Zee } from '@zee-js/zee';
import { cron, backgroundJobs } from '@zee-js/cron';

const app = new Zee()
  .use(
    cron({
      name: 'cleanup-sessions',
      pattern: '*/15 * * * *',
      timezone: 'Asia/Jakarta',
      preventOverlap: true,
      async run({ signal }) {
        // Respect signal.aborted on timeout or shutdown
      },
    })
  )
  .use(
    backgroundJobs({
      concurrency: 4,
      workers: {
        sendEmail: async ({ payload }) => {
          console.log('Sending email to', payload);
        },
      },
    })
  )
  .post('/invite', ({ jobs }) => {
    const jobId = jobs.enqueue('sendEmail', { email: 'user@example.com' });
    return { queued: true, jobId };
  });
```

## Highlights

- **Zero-dependency cron parser**: Supports 5-field and 6-field expressions, `@hourly`/`@daily`/`@weekly`/`@monthly`/`@yearly` aliases, named months and weekdays, ranges, steps, and `Intl.DateTimeFormat` timezones.
- **Controlled execution**: Prevents overlapping runs (`preventOverlap`), retries failed jobs with backoff, cancels overdue tasks via `AbortSignal` (`timeoutMs`), and supports `pause()`, `resume()`, and manual `trigger()`.
- **Graceful shutdown**: Both scheduled tasks and queued worker jobs start on `app.listen()` and drain in-flight work when `app.stop()` runs.

## License

MIT
