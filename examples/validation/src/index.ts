import { Zee, status, t } from '@zee-js/zee';
import { Type } from '@sinclair/typebox';
import { z } from 'zod';

const OrderBodyTypeBox = Type.Object({
  productId: Type.String({ minLength: 3 }),
  quantity: Type.Integer({ minimum: 1, maximum: 50 }),
});

const ProfileZod = z.object({
  displayName: z.string().min(2).max(40),
  role: z.enum(['member', 'admin']),
});

export function createApp() {
  return new Zee()
    .get(
      '/search',
      ({ query }) => ({
        q: query.q,
        page: query.page ?? 1,
        includeArchived: query.archived ?? false,
      }),
      {
        query: t.Object({
          q: t.String({ minLength: 1 }),
          page: t.Optional(t.Number({ minimum: 1 })),
          archived: t.Optional(t.Boolean()),
        }),
      }
    )
    .post(
      '/orders',
      ({ body }) => status(201, { orderId: 'ord-100', ...body }),
      {
        body: OrderBodyTypeBox,
        response: {
          201: t.Object({
            orderId: t.String(),
            productId: t.String(),
            quantity: t.Number(),
          }),
        },
      }
    )
    .post(
      '/profiles',
      ({ body }) => ({ saved: true, profile: body }),
      { body: ProfileZod }
    );
}

export const app = createApp();

if ((import.meta as { main?: boolean }).main) {
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}
