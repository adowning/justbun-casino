import { describe, test, expect } from 'bun:test';
import { CashflowSocketAdapter } from '../src/websocket/websocket';
import {
  bunWebSocketUpgrade,
  nodeWebSocketUpgrade,
  buildWebSocketUrl,
  connectWebSocket
} from '../src/websocket/server';
import { MemoryTicketStore, createTicketAuth } from '../src/auth';

const events = {
  ping: { type: 'ping', data: { n: 0 } },
  secret: { type: 'secret', data: { level: 0 } }
} as const;

function makeServerAdapter(authExtra: Record<string, unknown> = {}) {
  const store = new MemoryTicketStore<{ id: string; role: string }>();
  const ticketAuth = createTicketAuth({
    store,
    audience: 'chat',
    queryParam: 'ticket',
    cookieName: 'ws_ticket',
    ttlMs: 60_000,
    principalKey: (p) => p.id,
    ...(authExtra as never)
  });
  const adapter = CashflowSocketAdapter.server<typeof events, { id: string; role: string }>(
    events,
    { auth: ticketAuth.asAuthOptions() }
  );
  return { store, ticketAuth, adapter };
}

describe('WebSocket server adapter gate', () => {
  test('server() without auth throws; plain constructor stays client mode', () => {
    expect(
      () => CashflowSocketAdapter.server(events, {} as never)
    ).toThrow();
    const client = new CashflowSocketAdapter(events);
    expect(client.isServerMode()).toBe(false);
    let seen = 0;
    client.on('ping', () => {
      seen++;
    });
    client.handleMessage(JSON.stringify({ type: 'ping', data: { n: 1 } }));
    expect(seen).toBe(1);
  });

  test('issues ticket -> authorizeConnection binds -> messages flow', async () => {
    const { ticketAuth, adapter } = makeServerAdapter();
    const { ticket } = await ticketAuth.issueTicket({ id: 'alice', role: 'admin' }, { ip: '10.0.0.1' });
    const socket = { close: () => {} };
    const result = await adapter.authorizeConnection(socket, {
      url: `/ws?ticket=${ticket}`,
      ip: '10.0.0.1'
    });
    expect(result.ok).toBe(true);
    expect(adapter.getPrincipal(socket)).toEqual({ id: 'alice', role: 'admin' });

    const seen: number[] = [];
    adapter.on('ping', (d: { n: number }) => seen.push(d.n));
    adapter.handleMessage(
      JSON.stringify({ type: 'ping', data: { n: 7 } }),
      socket
    );
    expect(seen).toEqual([7]);

    const sent: string[] = [];
    expect(
      await adapter.send('ping', { n: 8 }, (m) => sent.push(m), socket)
    ).toBe(true);
    expect(sent[0]).toContain('"n":8');
  });

  test('cookie ticket works when query param absent', async () => {
    const { ticketAuth, adapter } = makeServerAdapter();
    const { ticket } = await ticketAuth.issueTicket({ id: 'bob', role: 'user' });
    const result = await adapter.authorizeConnection('conn-1', {
      url: '/ws',
      headers: new Headers({ cookie: `ws_ticket=${ticket}` })
    });
    expect(result.ok).toBe(true);
    expect(adapter.getPrincipal('conn-1')).toEqual({ id: 'bob', role: 'user' });
  });

  test('reused ticket rejected; second connection unbound', async () => {
    const { ticketAuth, adapter } = makeServerAdapter();
    const { ticket } = await ticketAuth.issueTicket({ id: 'alice', role: 'admin' });
    const first = await adapter.authorizeConnection('c1', { url: `/ws?ticket=${ticket}` });
    expect(first.ok).toBe(true);
    const second = await adapter.authorizeConnection('c2', { url: `/ws?ticket=${ticket}` });
    expect(second.ok).toBe(false);
    expect(adapter.getPrincipal('c2')).toBeUndefined();
  });

  test('wrong-audience ticket rejected', async () => {
    const { store, adapter } = makeServerAdapter();
    const other = createTicketAuth({
      store,
      audience: 'admin',
      queryParam: 'ticket',
      ttlMs: 60_000
    });
    const { ticket } = await other.issueTicket({ id: 'alice', role: 'admin' });
    const result = await adapter.authorizeConnection('c1', { url: `/ws?ticket=${ticket}` });
    expect(result.ok).toBe(false);
  });

  test('rejected query ticket does not fall back to cookie', async () => {
    const { ticketAuth, adapter } = makeServerAdapter();
    const { ticket } = await ticketAuth.issueTicket({ id: 'alice', role: 'admin' });
    const result = await adapter.authorizeConnection('c1', {
      url: '/ws?ticket=bogus',
      headers: { cookie: `ws_ticket=${ticket}` }
    });
    expect(result.ok).toBe(false);
  });

  test('unbound connection: handleMessage throws, send false, request rejects', async () => {
    const { adapter } = makeServerAdapter();
    let dispatched = 0;
    adapter.on('ping', () => {
      dispatched++;
    });
    expect(() =>
      adapter.handleMessage(
        JSON.stringify({ type: 'ping', data: { n: 1 } }),
        'stranger'
      )
    ).toThrow();
    expect(dispatched).toBe(0);
    expect(await adapter.send('ping', { n: 1 }, () => {}, 'stranger')).toBe(false);
    return expect(
      adapter.request('ping', { n: 1 }, () => {}, 100, 'stranger')
    ).rejects.toThrow();
  });

  test('cross-connection isolation + disconnectByPrincipal closes 4401', async () => {
    const { ticketAuth, adapter } = makeServerAdapter();
    const t1 = await ticketAuth.issueTicket({ id: 'alice', role: 'admin' });
    const closed: Array<[number, string]> = [];
    const sockA = {
      close: (code?: number, reason?: string) => {
        closed.push([code ?? -1, reason ?? '']);
      }
    };
    const t2 = await ticketAuth.issueTicket({ id: 'alice', role: 'admin' });
    await adapter.authorizeConnection(sockA, { url: `/ws?ticket=${t1.ticket}` });
    await adapter.authorizeConnection('bob-conn', {
      url: `/ws?ticket=${(await ticketAuth.issueTicket({ id: 'bob', role: 'user' })).ticket}`
    });
    void t2;
    // alice's second binding under her id key via principalKey
    await adapter.authorizeConnection('alice-2', { url: `/ws?ticket=${t2.ticket}` });

    const seen: string[] = [];
    adapter.on('ping', (_d: { n: number }, metadata?: unknown) => {
      seen.push(String(metadata === sockA ? 'A' : metadata));
    });
    adapter.handleMessage(JSON.stringify({ type: 'ping', data: { n: 1 } }), sockA);
    expect(seen).toEqual(['A']);

    const n = adapter.disconnectByPrincipal({ id: 'alice', role: 'user' });
    expect(n).toBe(2);
    expect(closed).toEqual([[4401, 'unauthorized']]);
    expect(adapter.getPrincipal(sockA)).toBeUndefined();
    expect(adapter.getPrincipal('bob-conn')).toEqual({ id: 'bob', role: 'user' });
  });

  test('deauthorize revokes binding and rejects pending requests', async () => {
    const { ticketAuth, adapter } = makeServerAdapter();
    const { ticket } = await ticketAuth.issueTicket({ id: 'alice', role: 'admin' });
    await adapter.authorizeConnection('c1', { url: `/ws?ticket=${ticket}` });
    const pending = adapter.request('ping', { n: 1 }, () => {}, 5000, 'c1');
    expect(adapter.deauthorize('c1')).toBe(true);
    await expect(pending).rejects.toThrow();
    expect(adapter.getPrincipal('c1')).toBeUndefined();
    // Ticket was single-use already consumed; binding gone regardless.
    expect(() =>
      adapter.handleMessage(JSON.stringify({ type: 'ping', data: { n: 1 } }), 'c1')
    ).toThrow();
  });

  test('canAccessEvent ACL: inbound denied, outbound send/request denied', async () => {
    const { ticketAuth, adapter } = makeServerAdapter({
      canAccessEvent: (p: { role: string }, event: string) =>
        !(p.role === 'user' && event === 'secret')
    });
    // rebuild with ACL (makeServerAdapter applied authExtra into createTicketAuth)
    const { ticket } = await ticketAuth.issueTicket({ id: 'bob', role: 'user' });
    await adapter.authorizeConnection('c1', { url: `/ws?ticket=${ticket}` });

    let secretSeen = 0;
    let pingSeen = 0;
    adapter.on('secret', () => {
      secretSeen++;
    });
    adapter.on('ping', () => {
      pingSeen++;
    });
    adapter.handleMessage(JSON.stringify({ type: 'secret', data: { level: 1 } }), 'c1');
    adapter.handleMessage(JSON.stringify({ type: 'ping', data: { n: 1 } }), 'c1');
    expect(secretSeen).toBe(0);
    expect(pingSeen).toBe(1);
    expect(await adapter.send('secret', { level: 1 }, () => {}, 'c1')).toBe(false);
    await expect(
      adapter.request('secret', { level: 1 }, () => {}, 100, 'c1')
    ).rejects.toThrow();
  });

  test('mid-connection expiry closes socket 4401 and deauthorizes', async () => {
    const { ticketAuth, adapter } = makeServerAdapter({
      maxConnectionAgeMs: 60
    });
    const { ticket } = await ticketAuth.issueTicket({ id: 'alice', role: 'admin' });
    const closed: number[] = [];
    const sock = {
      close: (code?: number) => {
        closed.push(code ?? -1);
      }
    };
    await adapter.authorizeConnection(sock, { url: `/ws?ticket=${ticket}` });
    await Bun.sleep(250);
    expect(closed).toEqual([4401]);
    expect(adapter.getPrincipal(sock)).toBeUndefined();
  });

  test('rebinding an authorized connection throws', async () => {
    const { ticketAuth, adapter } = makeServerAdapter();
    const t1 = await ticketAuth.issueTicket({ id: 'alice', role: 'admin' });
    const t2 = await ticketAuth.issueTicket({ id: 'alice', role: 'admin' });
    await adapter.authorizeConnection('c1', { url: `/ws?ticket=${t1.ticket}` });
    await expect(
      adapter.authorizeConnection('c1', { url: `/ws?ticket=${t2.ticket}` })
    ).rejects.toThrow();
  });
});

describe('upgrade helpers', () => {
  test('bunWebSocketUpgrade: failure returns 401 and never upgrades; success upgrades', async () => {
    const { ticketAuth, adapter } = makeServerAdapter();
    let upgrades = 0;
    const fakeServer = {
      upgrade: (_req: Request, _opts?: { data?: unknown }) => {
        upgrades++;
        return true;
      }
    };
    const bad = await bunWebSocketUpgrade(
      new Request('http://x/ws'),
      fakeServer,
      adapter
    );
    expect(bad?.status).toBe(401);
    expect(upgrades).toBe(0);

    const { ticket } = await ticketAuth.issueTicket({ id: 'u1', role: 'user' });
    const ok = await bunWebSocketUpgrade(
      new Request(`http://x/ws?ticket=${ticket}`),
      fakeServer,
      adapter
    );
    expect(ok).toBeNull();
    expect(upgrades).toBe(1);
  });

  test('nodeWebSocketUpgrade: failure writes 401, never handleUpgrade; success upgrades', async () => {
    const { ticketAuth, adapter } = makeServerAdapter();
    const writes: string[] = [];
    let destroyed = false;
    const sock = {
      write: (d: string) => {
        writes.push(d);
      },
      destroy: () => {
        destroyed = true;
      }
    };
    let handleCalls = 0;
    const failed = await nodeWebSocketUpgrade(
      { url: '/ws', headers: {} },
      sock,
      new Uint8Array(),
      adapter,
      {
        handleUpgrade: (_req, _s, _h, cb) => {
          handleCalls++;
          cb({} as never, { principal: { id: 'x' } } as never);
        }
      }
    );
    expect(failed).toBe(false);
    expect(handleCalls).toBe(0);
    expect(writes.join('')).toContain('401');
    expect(destroyed).toBe(true);

    const { ticket } = await ticketAuth.issueTicket({ id: 'u1', role: 'user' });
    let upgradedPrincipal: unknown;
    const ok = await nodeWebSocketUpgrade(
      { url: `/ws?ticket=${ticket}`, headers: {} },
      sock,
      new Uint8Array(),
      adapter,
      {
        handleUpgrade: (_req, _s, _h, cb) => {
          handleCalls++;
          cb({} as never, { principal: { id: 'u1', role: 'user' } } as never);
        },
        onUpgrade: (_ws, info) => {
          upgradedPrincipal = info.principal;
        }
      }
    );
    expect(ok).toBe(true);
    expect(handleCalls).toBe(1);
    expect(upgradedPrincipal).toEqual({ id: 'u1', role: 'user' });
  });
});

describe('client url helpers', () => {
  test('buildWebSocketUrl places ticket + variable params, preserves others', () => {
    const url = buildWebSocketUrl('wss://x/ws?room=1', {
      ticket: 'abc123',
      queryParam: 'ticket',
      params: { room: 42, mode: 'fast' }
    });
    const parsed = new URL(url);
    expect(parsed.searchParams.get('ticket')).toBe('abc123');
    expect(parsed.searchParams.get('room')).toBe('42');
    expect(parsed.searchParams.get('mode')).toBe('fast');
  });

  test('buildWebSocketUrl throws on empty ticket', () => {
    expect(() =>
      buildWebSocketUrl('wss://x/ws', { ticket: '  ', queryParam: 'ticket' })
    ).toThrow();
    expect(() =>
      buildWebSocketUrl('wss://x/ws', { queryParam: 'ticket' })
    ).toThrow();
  });

  test('connectWebSocket rejects before connecting without ticket', async () => {
    await expect(
      connectWebSocket('ws://x/ws', { queryParam: 'ticket' })
    ).rejects.toThrow();
  });

  test('connectWebSocket with static ticket + reconnect rejects (single-use)', async () => {
    await expect(
      connectWebSocket('ws://x/ws', {
        ticket: 'abc',
        queryParam: 'ticket',
        reconnect: true
      })
    ).rejects.toThrow();
  });
});
