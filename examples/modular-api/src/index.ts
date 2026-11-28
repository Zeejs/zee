import { Zee, t } from '@zee-js/zee';
import { cors } from '@zee-js/cors';
import { requestId, serverTiming } from '@zee-js/observability';

export const healthPlugin = new Zee({ name: 'example-health', prefix: '/health' })
  .use(requestId())
  .get('/', ({ requestId }) => ({
    status: 'healthy',
    requestId,
  }));

export const catalogModule = new Zee({ name: 'example-catalog', prefix: '/catalog' })
  .derive(() => ({ catalogVersion: '2026.1' }), { scope: 'local' })
  .get('/items', ({ catalogVersion }) => ({
    version: catalogVersion,
    items: [
      { sku: 'ZEE-01', name: 'Core Runtime' },
      { sku: 'ZEE-02', name: 'Edge Adapter' },
    ],
  }))
  .get(
    '/items/:sku',
    ({ params }) => ({ sku: params.sku, inStock: true }),
    { params: t.Object({ sku: t.String({ minLength: 2 }) }) }
  );

export function createApp() {
  return new Zee({ prefix: '/api/v1' })
    .use(cors({ origin: '*' }))
    .use(requestId())
    .use(serverTiming())
    .use(healthPlugin)
    .use(catalogModule);
}

export const app = createApp();

if ((import.meta as { main?: boolean }).main) {
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}
