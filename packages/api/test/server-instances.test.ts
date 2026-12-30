import { afterAll, describe, expect, test } from 'bun:test';
import { createServer } from '../src/index.ts';

const servers: Bun.Server<undefined>[] = [];

const start = (path: string, body: string): Bun.Server<undefined> => {
  const server = createServer({
    port: 0,
    routes: [
      {
        method: 'GET',
        path,
        handler: () => new Response(body),
      },
    ],
  });
  servers.push(server);
  return server;
};

afterAll(() => {
  for (const server of servers) server.stop(true);
});

describe('createServer instances', () => {
  test('routes from one instance do not leak into another', async () => {
    const one = start('/only-one', 'one');
    const two = start('/only-two', 'two');
    const baseOne = `http://localhost:${one.port}`;
    const baseTwo = `http://localhost:${two.port}`;

    expect(await (await fetch(`${baseOne}/only-one`)).text()).toBe('one');
    expect(await (await fetch(`${baseTwo}/only-two`)).text()).toBe('two');
    expect((await fetch(`${baseOne}/only-two`)).status).toBe(404);
    expect((await fetch(`${baseTwo}/only-one`)).status).toBe(404);
  });
});
