import { Zee, ZeeError, status } from '@zee-js/zee';

interface TodoItem {
  id: number;
  title: string;
  done: boolean;
}

export function createApp() {
  const todos: TodoItem[] = [
    { id: 1, title: 'Explore Zee core engine', done: true },
    { id: 2, title: 'Run on Bun and Node.js', done: false },
  ];
  let nextId = 3;

  return new Zee()
    .get('/', () => ({
      name: 'zee-basic-api',
      status: 'ok',
      runtime: typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' ? 'bun' : 'node',
    }))
    .get('/todos', ({ query }) => {
      if (query.done === 'true') return todos.filter((item) => item.done);
      if (query.done === 'false') return todos.filter((item) => !item.done);
      return todos;
    })
    .get('/todos/:id', ({ params }) => {
      const id = Number(params.id);
      const found = todos.find((item) => item.id === id);
      if (!found) {
        throw new ZeeError('Todo not found', { status: 404, code: 'TODO_NOT_FOUND', expose: true });
      }
      return found;
    })
    .post('/todos', ({ body }) => {
      const payload = (body ?? {}) as { title?: string };
      if (!payload.title || typeof payload.title !== 'string') {
        throw new ZeeError('Title is required', {
          status: 400,
          code: 'BAD_REQUEST',
          expose: true,
        });
      }
      const created: TodoItem = { id: nextId++, title: payload.title.trim(), done: false };
      todos.push(created);
      return status(201, created);
    });
}

export const app = createApp();

if ((import.meta as { main?: boolean }).main) {
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}
