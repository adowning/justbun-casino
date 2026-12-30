import { describe, test, expect } from 'bun:test';
import { CashflowEmitter } from '../src/server/server';
import { CashflowClient } from '../src/client/client';
import type { CashflowClientConfig } from '../src/client/client';

const events = {
  ping: { type: 'ping', message: 'pong' },
  secret: { type: 'secret', data: { level: 0 } }
} as const;

type Principal = { id: string; role: string };

function makeEmitter(authExtra: Record<string, unknown> = {}) {
  return CashflowEmitter.init<typeof events, Principal>(events, {
    auth: {
      cookieName: 'session',
      verify: (cred) => {
        if (cred.token === 'alice-token')
          return { id: 'alice', role: 'admin' };
        if (cred.token === 'bob-token') return { id: 'bob', role: 'user' };
        return null;
      },
      ...authExtra
    } as never
  });
}

async function readAll(stream: ReadableStream<Uint8Array>, ms = 250): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = '';
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const result = (await Promise.race([
      reader.read(),
      new Promise<{ done: true }>((r) =>
        setTimeout(() => r({ done: true }), remaining)
      )
    ])) as IteratorResult<Uint8Array>;
    if (result.done) break;
    out += dec.decode(result.value);
  }
  reader.releaseLock();
  return out;
}

describe('SSE server auth gate', () => {
  test('constructor without auth throws', () => {
    expect(
      () => new CashflowEmitter(events, {} as never)
    ).toThrow();
  });

  test('unauthorized -> 401 response, no SSE bytes', async () => {
    const emitter = makeEmitter();
    const a = await emitter.authorize({});
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.response.status).toBe(401);
  });

  test('stream without authorized brand throws', async () => {
    const emitter = makeEmitter();
    expect(() =>
      emitter.stream({ callback: () => {} } as never)
    ).toThrow();
    expect(() =>
      emitter.stream({
        authorized: { ok: true, principal: { id: 'x', role: 'user' }, authorizedAt: 1 } as never,
        callback: () => {}
      })
    ).toThrow();
  });

  test('authorized stream emits; callback sees principal; principal stored', async () => {
    const emitter = makeEmitter();
    const a = await emitter.authorize({ authorization: 'Bearer alice-token' });
    expect(a.ok).toBe(true);
    let seenPrincipal: Principal | undefined;
    const stream = emitter.stream({
      authorized: a as never,
      clientId: 'c1',
      callback: async (emit, _cid, _lid, principal) => {
        seenPrincipal = principal;
        await emit('ping', { message: 'pong' });
      }
    });
    const text = await readAll(stream);
    expect(text).toContain('event: ping');
    expect(seenPrincipal).toEqual({ id: 'alice', role: 'admin' });
    expect(emitter.getPrincipal('c1')).toEqual({ id: 'alice', role: 'admin' });
    expect(emitter.listConnections()).toEqual([
      { clientId: 'c1', principal: { id: 'alice', role: 'admin' } }
    ]);
    expect(emitter.headers().get('Vary')).toContain('Authorization');
  });

  test('cookie credential works', async () => {
    const emitter = makeEmitter();
    const a = await emitter.authorize({ cookie: 'session=bob-token' });
    expect(a.ok).toBe(true);
  });

  test('sendToPrincipal / broadcastTo / disconnectByPrincipal', async () => {
    const emitter = makeEmitter();
    const a1 = await emitter.authorize({ authorization: 'Bearer alice-token' });
    const a2 = await emitter.authorize({ authorization: 'Bearer bob-token' });
    const chunksA: string[] = [];
    const chunksB: string[] = [];
    const s1 = emitter.stream({
      authorized: a1 as never,
      clientId: 'a-client',
      callback: () => {}
    });
    const s2 = emitter.stream({
      authorized: a2 as never,
      clientId: 'b-client',
      callback: () => {}
    });
    const dec = new TextDecoder();
    const pump = (s: ReadableStream<Uint8Array>, sink: string[]) =>
      (async () => {
        const r = s.getReader();
        for (;;) {
          const { done, value } = await r.read();
          if (done) break;
          sink.push(dec.decode(value));
        }
      })();
    const p1 = pump(s1, chunksA);
    const p2 = pump(s2, chunksB);

    const sentAlice = await emitter.sendToPrincipal(
      { id: 'alice', role: 'admin' },
      'ping',
      { message: 'for alice' }
    );
    // No principalKey configured: identity is Object.is, so a fresh
    // principal object does NOT match the stored one…
    expect(sentAlice).toBe(0);
    // …but the stored reference itself does.
    const storedAlice = emitter.getPrincipal('a-client')!;
    const sentStored = await emitter.sendToPrincipal(storedAlice, 'ping', {
      message: 'hi'
    });
    expect(sentStored).toBe(1);

    const sentAdmins = await emitter.broadcastTo(
      (p) => p.role === 'admin',
      'ping',
      { message: 'admins only' }
    );
    expect(sentAdmins).toBe(1);

    await Bun.sleep(50);
    const textA = chunksA.join('');
    const textB = chunksB.join('');
    expect(textA).toContain('admins only');
    expect(textB).not.toContain('admins only');
    void sentAlice;

    const disconnected = await emitter.disconnectByPrincipal(storedAlice);
    expect(disconnected).toBe(1);
    expect(emitter.getConnectedClients()).toEqual(['b-client']);
    await emitter.disconnectClient('b-client');
    await Promise.race([p1, p2, Bun.sleep(200)]);
  });

  test('principalKey matches structurally distinct principals', async () => {
    const emitter = CashflowEmitter.init<typeof events, Principal>(events, {
      auth: {
        cookieName: 'session',
        verify: () => ({ id: 'alice', role: 'admin' }),
        principalKey: (p) => p.id
      }
    });
    const a = await emitter.authorize({ authorization: 'Bearer x' });
    const stream = emitter.stream({ authorized: a as never, clientId: 'k1', callback: () => {} });
    void stream;
    const sent = await emitter.sendToPrincipal(
      { id: 'alice', role: 'user' },
      'ping',
      { message: 'yo' }
    );
    expect(sent).toBe(1);
    await emitter.disconnectClient('k1');
  });

  test('canAccessEvent ACL denies outbound events', async () => {
    const emitter = makeEmitter({
      canAccessEvent: (p: Principal, event: string) =>
        !(p.role === 'user' && event === 'secret')
    });
    const aBob = await emitter.authorize({ authorization: 'Bearer bob-token' });
    const stream = emitter.stream({
      authorized: aBob as never,
      clientId: 'bob1',
      callback: async (emit) => {
        await emit('secret', { data: { level: 9 } });
        await emit('ping', { message: 'ok' });
      }
    });
    const text = await readAll(stream);
    expect(text).not.toContain('event: secret');
    expect(text).toContain('event: ping');
  });

  test('ACL hook throwing denies', async () => {
    const emitter = makeEmitter({
      canAccessEvent: () => {
        throw new Error('acl broke');
      }
    });
    const a = await emitter.authorize({ authorization: 'Bearer alice-token' });
    const stream = emitter.stream({
      authorized: a as never,
      clientId: 'acl1',
      callback: async (emit) => {
        await emit('ping', { message: 'nope' });
      }
    });
    const text = await readAll(stream, 150);
    expect(text).not.toContain('event: ping');
  });

  test('mid-connection expiry disconnects', async () => {
    const emitter = makeEmitter({ maxConnectionAgeMs: 60 });
    const a = await emitter.authorize({ authorization: 'Bearer alice-token' });
    const stream = emitter.stream({
      authorized: a as never,
      clientId: 'exp1',
      callback: () => {}
    });
    const reader = stream.getReader();
    // Stream should close once expired (cleanup closes the controller).
    const done = await Promise.race([
      (async () => {
        for (;;) {
          const r = await reader.read();
          if (r.done) return true;
        }
      })(),
      Bun.sleep(600).then(() => false)
    ]);
    expect(done).toBe(true);
    expect(emitter.getConnectedClients()).toEqual([]);
  });

  test('revalidate keeps connection alive', async () => {
    let calls = 0;
    const emitter = makeEmitter({
      maxConnectionAgeMs: 50,
      revalidate: () => {
        calls++;
        return calls < 2;
      }
    });
    const a = await emitter.authorize({ authorization: 'Bearer alice-token' });
    const stream = emitter.stream({
      authorized: a as never,
      clientId: 'rev1',
      callback: () => {}
    });
    const reader = stream.getReader();
    const done = await Promise.race([
      (async () => {
        for (;;) {
          const r = await reader.read();
          if (r.done) return true;
        }
      })(),
      Bun.sleep(800).then(() => false)
    ]);
    expect(done).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

describe('SSE client credentials + 401', () => {
  test('credentials include -> fetch path with credentials forwarded, headers sent', async () => {
    let seenInit: unknown;
    let seenHeaders: Headers | undefined;
    const client = CashflowClient.init(events, {
      fetchFn: (async (_input: unknown, init?: RequestInit) => {
        seenInit = init;
        seenHeaders = init?.headers as Headers | undefined;
        return new Response(
          'event: ping\ndata: {"message":"pong"}\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } }
        );
      }) as never,
      credentials: 'include'
    } satisfies CashflowClientConfig);
    const got: string[] = [];
    client
      .prepare('http://x/events', { method: 'GET', headers: { Authorization: 'Bearer t' } })
      .on('ping', (d: { message: string }) => got.push(d.message));
    await client.stream();
    expect((seenInit as RequestInit)?.credentials).toBe('include');
    expect(seenHeaders?.get('authorization')).toBe('Bearer t');
    expect(got).toEqual(['pong']);
  });

  test('401 -> onUnauthorized once + unauthorized event, no retry loop', async () => {
    let fetches = 0;
    let unauthorizedCalls = 0;
    let unauthorizedEvents = 0;
    const client = CashflowClient.init(events, {
      reconnect: true,
      fetchFn: (async () => {
        fetches++;
        return new Response('{"error":"unauthorized"}', { status: 401 });
      }) as never,
      onUnauthorized: async () => {
        unauthorizedCalls++;
      }
    });
    client.addEventListener('unauthorized', () => {
      unauthorizedEvents++;
    });
    client.prepare('http://x/events', { method: 'GET' });
    await client.stream();
    expect(fetches).toBe(1);
    expect(unauthorizedCalls).toBe(1);
    expect(unauthorizedEvents).toBe(1);
  });
});
