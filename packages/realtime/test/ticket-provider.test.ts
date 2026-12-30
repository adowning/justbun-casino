import { describe, test, expect, afterAll } from 'bun:test';
import { CashflowSocketAdapter } from '../src/websocket/websocket';
import { bunWebSocketUpgrade, connectWebSocket } from '../src/websocket/server';
import { MemoryTicketStore, createTicketAuth } from '../src/auth';

const events = {
  echo: { type: 'echo', data: { text: '' } }
} as const;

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

const echoed: string[] = [];
adapter.on('echo', (d: { text: string }, _meta?: unknown) => {
  echoed.push(d.text);
});

const server = Bun.serve({
  port: 0,
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === '/ws-ticket') {
      const { ticket } = await ticketAuth.issueTicket({ id: 'u1' });
      return Response.json({ ticket });
    }
    if (url.pathname === '/ws') {
      const refused = await bunWebSocketUpgrade(req, srv, adapter);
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
    },
    close(ws) {
      adapter.clearPendingRequests(ws);
    }
  }
});

const base = `http://127.0.0.1:${server.port}`;
const wsBase = `ws://127.0.0.1:${server.port}/ws`;

afterAll(() => {
  server.stop(true);
});

async function fetchTicket(): Promise<string> {
  const res = await fetch(`${base}/ws-ticket`);
  const { ticket } = (await res.json()) as { ticket: string };
  return ticket;
}

describe('ticketProvider: fresh ticket per (re)connect', () => {
  test('provider is called on connect and again on reconnect; messages flow', async () => {
    let providerCalls = 0;
    const handle = await connectWebSocket(wsBase, {
      queryParam: 'ticket',
      ticketProvider: async () => {
        providerCalls++;
        return fetchTicket();
      },
      initialDelay: 25,
      maxDelay: 50
    });

    await handle.opened;
    expect(providerCalls).toBe(1);
    expect(handle.socket.readyState).toBe(WebSocket.OPEN);

    // The socket is gated server-side: an echo round-trips through the adapter.
    const first = handle.socket;
    first.send(JSON.stringify({ type: 'echo', data: { text: 'hello-1' } }));
    await Bun.sleep(80);
    expect(echoed).toContain('hello-1');

    // Kill the current socket server-side style: close from the client and
    // let the managed handle reconnect with a FRESH ticket.
    const closed = new Promise<void>((resolve) => {
      handle.addEventListener('close', () => resolve(), { once: true });
    });
    first.close();
    await closed;
    await Bun.sleep(200);

    expect(providerCalls).toBeGreaterThanOrEqual(2);
    expect(handle.socket).not.toBe(first);
    expect(handle.socket.readyState).toBe(WebSocket.OPEN);

    handle.socket.send(JSON.stringify({ type: 'echo', data: { text: 'hello-2' } }));
    await Bun.sleep(80);
    expect(echoed).toContain('hello-2');

    handle.close();
  });

  test('provider failure rejects opened and fires onTicketError', async () => {
    const errors: unknown[] = [];
    const handle = await connectWebSocket(wsBase, {
      queryParam: 'ticket',
      ticketProvider: async () => {
        throw new Error('issuer down');
      },
      onTicketError: (e) => errors.push(e)
    });
    await expect(handle.opened).rejects.toThrow();
    expect(errors).toHaveLength(1);
    handle.close();
  });

  test('static ticket works once; reconnect:false stops', async () => {
    const ticket = await fetchTicket();
    const handle = await connectWebSocket(wsBase, {
      ticket,
      queryParam: 'ticket',
      reconnect: false
    });
    await handle.opened;
    expect(handle.socket.readyState).toBe(WebSocket.OPEN);
    handle.close();
    await Bun.sleep(60);
    expect(handle.socket.readyState).toBe(WebSocket.CLOSED);
  });
});
