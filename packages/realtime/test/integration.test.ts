import { describe, test, expect, afterAll } from 'bun:test';
import { CashflowEmitter } from '../src/server/server';
import { CashflowSocketAdapter } from '../src/websocket/websocket';
import { bunWebSocketUpgrade } from '../src/websocket/server';
import { MemoryTicketStore, createTicketAuth } from '../src/auth';

const events = {
  ping: { type: 'ping', message: 'pong' },
  chat: { type: 'chat', data: { text: '' } }
} as const;

const emitter = CashflowEmitter.init<typeof events, { id: string }>(events, {
  auth: {
    cookieName: 'session',
    verify: (cred) => (cred.token === 'good' ? { id: 'u1' } : null)
  }
});

const store = new MemoryTicketStore<{ id: string }>();
const ticketAuth = createTicketAuth({
  store,
  audience: 'chat',
  queryParam: 'ticket',
  cookieName: 'ws_ticket',
  ttlMs: 60_000
});
const adapter = CashflowSocketAdapter.server<typeof events, { id: string }>(
  events,
  { auth: ticketAuth.asAuthOptions() }
);

const received: string[] = [];
adapter.on('chat', (d: { text: string }) => {
  received.push(d.text);
});

const server = Bun.serve({
  port: 0,
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === '/events') {
      const a = await emitter.authorize(req);
      if (!a.ok) return a.response;
      return new Response(
        emitter.stream({
          authorized: a,
          callback: async (emit) => {
            await emit('ping', { message: 'pong' });
          }
        }),
        { headers: emitter.headers() }
      );
    }
    if (url.pathname === '/ws-ticket') {
      const { ticket } = await ticketAuth.issueTicket({ id: 'u1' }, { ip: '127.0.0.1' });
      return Response.json({ ticket });
    }
    if (url.pathname === '/ws') {
      const refused = await bunWebSocketUpgrade(req, srv, adapter, {
        ip: '127.0.0.1'
      });
      if (refused) return refused;
      return undefined;
    }
    return new Response('not found', { status: 404 });
  },
  websocket: {
    open(ws) {
      // Move the pre-upgrade (request-ref) binding onto the socket.
      adapter.transferBinding(
        (ws.data as { __authRef?: unknown }).__authRef,
        ws
      );
    },
    message(ws, message) {
      adapter.handleMessage(String(message), ws);
    }
  }
});

const base = `http://127.0.0.1:${server.port}`;

afterAll(() => {
  server.stop(true);
});

describe('integration: SSE', () => {
  test('no credential -> 401, no SSE bytes', async () => {
    const res = await fetch(`${base}/events`);
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain('event: ping');
  });

  test('bearer -> stream opens with event', async () => {
    const res = await fetch(`${base}/events`, {
      headers: { Authorization: 'Bearer good' }
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value)).toContain('event: ping');
    await reader.cancel();
  });

  test('cookie -> stream opens', async () => {
    const res = await fetch(`${base}/events`, {
      headers: { Cookie: 'session=good' }
    });
    expect(res.status).toBe(200);
    await res.body?.cancel();
  });

  test('invalid bearer + valid cookie -> 401', async () => {
    const res = await fetch(`${base}/events`, {
      headers: { Authorization: 'Bearer bad', Cookie: 'session=good' }
    });
    expect(res.status).toBe(401);
  });
});

describe('integration: WebSocket tickets', () => {
  test('no ticket -> handshake refused (401)', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const outcome = await Promise.race([
      new Promise<string>((resolve) => {
        ws.onopen = () => resolve('open');
        ws.onerror = () => resolve('error');
        ws.onclose = (e) => resolve(`close:${e.code}`);
      }),
      Bun.sleep(1500).then(() => 'timeout')
    ]);
    ws.close();
    expect(outcome).not.toBe('open');
  });

  test('query ticket -> connects', async () => {
    const tRes = await fetch(`${base}/ws-ticket`);
    const { ticket } = (await tRes.json()) as { ticket: string };
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?ticket=${ticket}`);
    const outcome = await Promise.race([
      new Promise<string>((resolve) => {
        ws.onopen = () => resolve('open');
        ws.onerror = () => resolve('error');
      }),
      Bun.sleep(2000).then(() => 'timeout')
    ]);
    ws.close();
    expect(outcome).toBe('open');
  });
});
