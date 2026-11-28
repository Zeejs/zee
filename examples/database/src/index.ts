import { Zee, ZeeError, status, t } from '@zee-js/zee';
import { cachePlugin, sqlitePlugin } from '@zee-js/db';

interface NoteRow {
  id: number;
  title: string;
  body: string;
  created_at: string;
}

export function createApp(dbFilename = ':memory:') {
  return new Zee()
    .use(
      sqlitePlugin({
        filename: dbFilename,
        migrate(db) {
          db.exec(`
            CREATE TABLE IF NOT EXISTS notes (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              title TEXT NOT NULL,
              body TEXT NOT NULL,
              created_at TEXT NOT NULL
            )
          `);
        },
      })
    )
    .use(cachePlugin({ defaultTtlMs: 30_000 }))
    .get('/notes', ({ db }) =>
      db.query<NoteRow>('SELECT id, title, body, created_at FROM notes ORDER BY id ASC')
    )
    .get(
      '/notes/:id',
      async ({ params, db, cache }) => {
        const id = Number(params.id);
        const cached = await cache.get<NoteRow>(`note:${id}`);
        if (cached) return { ...cached, cached: true };

        const row = db.get<NoteRow>(
          'SELECT id, title, body, created_at FROM notes WHERE id = ?',
          id
        );
        if (!row) {
          throw new ZeeError('Note not found', { status: 404, code: 'NOTE_NOT_FOUND', expose: true });
        }
        await cache.set(`note:${id}`, row);
        return { ...row, cached: false };
      },
      { params: t.Object({ id: t.String({ pattern: '^[0-9]+$' }) }) }
    )
    .post(
      '/notes',
      async ({ body, db, cache }) => {
        const createdAt = new Date().toISOString();
        const result = db.transaction((tx) => {
          const info = tx.run(
            'INSERT INTO notes (title, body, created_at) VALUES (?, ?, ?)',
            body.title,
            body.body,
            createdAt
          );
          return tx.get<NoteRow>(
            'SELECT id, title, body, created_at FROM notes WHERE id = ?',
            Number(info.lastInsertRowid)
          );
        });
        if (result) {
          await cache.set(`note:${result.id}`, result);
        }
        return status(201, result);
      },
      {
        body: t.Object({
          title: t.String({ minLength: 1, maxLength: 120 }),
          body: t.String({ minLength: 1, maxLength: 2000 }),
        }),
      }
    );
}

export const app = createApp();

if ((import.meta as { main?: boolean }).main) {
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}
