import { Zee, definePlugin, status } from '@zee-js/zee';

export function createAuditPlugin(serviceName: string) {
  return definePlugin({
    name: 'audit-plugin',
    seed: serviceName,
    setup(app) {
      return app
        .decorate('serviceName', serviceName)
        .state('requestCount', 0)
        .derive(() => ({ tracedAt: Date.now() }), { scope: 'global' })
        .onBeforeHandle(({ store }) => {
          store.requestCount += 1;
        }, { scope: 'global' });
    },
  });
}

export const tenantGuardPlugin = new Zee({ name: 'tenant-macros' })
  .macro({
    requireTenant: {
      resolve({ headers }) {
        const tenantId = headers['x-tenant-id'];
        if (!tenantId) {
          return status(400, { error: 'Missing x-tenant-id header' });
        }
        return { tenantId };
      },
    },
  });

export function createApp() {
  const lifecycleEvents: string[] = [];

  return new Zee()
    .decorate('lifecycleEvents', lifecycleEvents)
    .use(createAuditPlugin('billing-svc'))
    .use(tenantGuardPlugin)
    .onStart(() => {
      lifecycleEvents.push('started');
    })
    .onStop(() => {
      lifecycleEvents.push('stopped');
    })
    .guard(
      {
        onBeforeHandle({ headers }) {
          if (headers['x-maintenance'] === '1') {
            return status(503, { error: 'Maintenance mode' });
          }
        },
      },
      (guarded) =>
        guarded.get(
          '/workspace',
          ({ serviceName, tenantId, store, tracedAt }) => ({
            serviceName,
            tenantId,
            requests: store.requestCount,
            tracedAt,
          }),
          { requireTenant: true }
        )
    );
}

export const app = createApp();

if ((import.meta as { main?: boolean }).main) {
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}
