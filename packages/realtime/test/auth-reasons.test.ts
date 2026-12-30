import { describe, test, expect } from 'bun:test';
import {
  MemoryTicketStore,
  createTicketAuth,
  createAuthorizer,
  type AuthFailureInfo
} from '../src/auth';
import { CashflowSocketAdapter } from '../src/websocket/websocket';

const events = {
  ping: { type: 'ping', data: { n: 0 } }
} as const;

describe('ticket consume reasons (MemoryTicketStore.consumeDetailed)', () => {
  test('reused: second presentation reports reused', async () => {
    const store = new MemoryTicketStore<string>();
    const { ticket } = store.issue({ principal: 'u1', audience: 'chat', ttlMs: 60_000 });
    expect(store.consumeDetailed(ticket, { audience: 'chat' }).ok).toBe(true);
    const second = store.consumeDetailed(ticket, { audience: 'chat' });
    expect(second).toEqual({ ok: false, reason: 'reused' });
  });

  test('expired: past TTL reports expired', async () => {
    let now = 1000;
    const store = new MemoryTicketStore<string>({ now: () => now });
    const { ticket } = store.issue({ principal: 'u1', audience: 'chat', ttlMs: 100 });
    now = 5000;
    expect(store.consumeDetailed(ticket, { audience: 'chat' })).toEqual({
      ok: false,
      reason: 'expired'
    });
  });

  test('audience_mismatch and ip_mismatch', async () => {
    const store = new MemoryTicketStore<string>();
    const t1 = store.issue({ principal: 'u1', audience: 'chat', ip: '10.0.0.1', ttlMs: 60_000 });
    expect(store.consumeDetailed(t1.ticket, { audience: 'admin' })).toEqual({
      ok: false,
      reason: 'audience_mismatch'
    });
    const t2 = store.issue({ principal: 'u1', audience: 'chat', ip: '10.0.0.1', ttlMs: 60_000 });
    expect(store.consumeDetailed(t2.ticket, { audience: 'chat', ip: '1.2.3.4' })).toEqual({
      ok: false,
      reason: 'ip_mismatch'
    });
    const t3 = store.issue({ principal: 'u1', audience: 'chat', ip: '10.0.0.1', ttlMs: 60_000 });
    expect(store.consumeDetailed(t3.ticket, { audience: 'chat', ip: '10.0.0.1' }).ok).toBe(true);
  });

  test('never-issued ticket reports reused (indistinguishable from replay)', async () => {
    const store = new MemoryTicketStore<string>();
    expect(store.consumeDetailed('nope', { audience: 'chat' })).toEqual({
      ok: false,
      reason: 'reused'
    });
  });

  test('redeemTicket surfaces reasons', async () => {
    const store = new MemoryTicketStore<{ id: string }>();
    const auth = createTicketAuth({
      store,
      audience: 'chat',
      queryParam: 'ticket',
      ttlMs: 60_000
    });
    const ctx = { transport: 'websocket' as const };
    const { ticket } = await auth.issueTicket({ id: 'u1' });
    const bad = { kind: 'ticket-query' as const, token: ticket, param: 'ticket' };
    expect(await auth.redeemTicket(bad, ctx)).toEqual({
      ok: true,
      principal: { id: 'u1' }
    });
    expect(await auth.redeemTicket(bad, ctx)).toEqual({
      ok: false,
      reason: 'reused'
    });
    const wrongKind = await auth.redeemTicket(
      { kind: 'bearer', token: 'x' },
      ctx
    );
    expect(wrongKind).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('Unauthorized.reason + onAuthFailure/onAuthSuccess hooks', () => {
  test('SSE: missing / malformed / invalid / verifier_error reasons', async () => {
    const failures: AuthFailureInfo[] = [];
    const successes: unknown[] = [];
    const authorize = createAuthorizer<{ id: string }>({
      cookieName: 'session',
      verify: (cred) => {
        if (cred.token === 'boom') throw new Error('provider down');
        return cred.token === 'good' ? { id: 'u1' } : null;
      },
      onAuthFailure: (info) => failures.push(info),
      onAuthSuccess: (info) => successes.push(info)
    });

    const missing = await authorize({});
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('missing');

    const malformed = await authorize({ authorization: 'Basic abc' });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.reason).toBe('malformed');

    const invalid = await authorize({ authorization: 'Bearer nope' });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reason).toBe('invalid');

    const boom = await authorize({ authorization: 'Bearer boom' });
    expect(boom.ok).toBe(false);
    if (!boom.ok) expect(boom.reason).toBe('verifier_error');

    const ok = await authorize({ authorization: 'Bearer good' });
    expect(ok.ok).toBe(true);

    expect(failures.map((f) => f.reason)).toEqual([
      'missing',
      'malformed',
      'invalid',
      'verifier_error'
    ]);
    expect(failures.map((f) => f.transport)).toEqual([
      'sse',
      'sse',
      'sse',
      'sse'
    ]);
    const errorInfo = failures[3]!;
    expect(errorInfo.error).toBeInstanceOf(Error);
    expect(successes).toHaveLength(1);
    expect(successes[0]).toMatchObject({ transport: 'sse', kind: 'bearer' });
    // No token ever reaches the hooks.
    expect(JSON.stringify(failures)).not.toContain('boom');
    expect(JSON.stringify(successes)).not.toContain('good');
  });

  test('WebSocket: ticket reasons flow through authorizeConnection', async () => {
    const store = new MemoryTicketStore<{ id: string }>();
    const failures: AuthFailureInfo<{ id: string }>[] = [];
    const successes: unknown[] = [];
    const ticketAuth = createTicketAuth({
      store,
      audience: 'chat',
      queryParam: 'ticket',
      ttlMs: 60_000,
      ipBinding: 'strict',
      onAuthFailure: (info) => failures.push(info),
      onAuthSuccess: (info) => successes.push(info)
    });
    const adapter = CashflowSocketAdapter.server<typeof events, { id: string }>(
      events,
      { auth: ticketAuth.asAuthOptions() }
    );

    const missing = await adapter.authorizeConnection('c0', { url: '/ws' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('missing');

    const { ticket } = await ticketAuth.issueTicket({ id: 'u1' }, { ip: '10.0.0.1' });
    const wrongIp = await adapter.authorizeConnection('c1', {
      url: `/ws?ticket=${ticket}`,
      ip: '9.9.9.9'
    });
    expect(wrongIp.ok).toBe(false);
    if (!wrongIp.ok) expect(wrongIp.reason).toBe('ip_mismatch');

    // Burned by the failed presentation above (single-use): replay -> reused.
    const replay = await adapter.authorizeConnection('c2', {
      url: `/ws?ticket=${ticket}`,
      ip: '10.0.0.1'
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.reason).toBe('reused');

    const t2 = await ticketAuth.issueTicket({ id: 'u1' }, { ip: '10.0.0.1' });
    const ok = await adapter.authorizeConnection('c3', {
      url: `/ws?ticket=${t2.ticket}`,
      ip: '10.0.0.1'
    });
    expect(ok.ok).toBe(true);

    expect(failures.map((f) => f.reason)).toEqual(['missing', 'ip_mismatch', 'reused']);
    expect(successes).toHaveLength(1);
    // The 401 body stays generic regardless of reason.
    if (!replay.ok) {
      expect(await replay.response.text()).toBe('{"error":"unauthorized"}');
    }
  });

  test('throwing hooks are logged and ignored (auth still resolves)', async () => {
    const authorize = createAuthorizer({
      cookieName: 'session',
      verify: (cred) => (cred.token === 'good' ? { id: 'u1' } : null),
      onAuthFailure: () => {
        throw new Error('hook broke');
      },
      onAuthSuccess: () => {
        throw new Error('hook broke');
      }
    });
    const bad = await authorize({});
    expect(bad.ok).toBe(false);
    const good = await authorize({ authorization: 'Bearer good' });
    expect(good.ok).toBe(true);
  });
});

describe('bindConnection / transferBinding', () => {
  test('bind then transfer moves principal without re-verify; rebinding throws', async () => {
    const store = new MemoryTicketStore<{ id: string }>();
    const ticketAuth = createTicketAuth({
      store,
      audience: 'chat',
      queryParam: 'ticket',
      ttlMs: 60_000
    });
    const adapter = CashflowSocketAdapter.server<typeof events, { id: string }>(
      events,
      { auth: ticketAuth.asAuthOptions() }
    );
    const { ticket } = await ticketAuth.issueTicket({ id: 'u1' });
    const auth = await adapter.authorizeConnection('req-ref', {
      url: `/ws?ticket=${ticket}`
    });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;

    // Target bound already -> transfer throws.
    const t2 = await ticketAuth.issueTicket({ id: 'u2' });
    await adapter.authorizeConnection('taken', { url: `/ws?ticket=${t2.ticket}` });
    expect(() => adapter.transferBinding('req-ref', 'taken')).toThrow();

    const socket = { close: () => {} };
    expect(adapter.transferBinding('req-ref', socket)).toBe(true);
    expect(adapter.getPrincipal('req-ref')).toBeUndefined();
    expect(adapter.getPrincipal(socket)).toEqual({ id: 'u1' });

    // Messages flow on the socket; the old ref is refused.
    const seen: string[] = [];
    adapter.on('ping', (d: { n: number }) => seen.push(String(d.n)));
    adapter.handleMessage(JSON.stringify({ type: 'ping', data: { n: 3 } }), socket);
    expect(seen).toEqual(['3']);
    expect(() =>
      adapter.handleMessage(JSON.stringify({ type: 'ping', data: { n: 4 } }), 'req-ref')
    ).toThrow();

    // bindConnection with a forged (unbranded) object throws.
    expect(() =>
      adapter.bindConnection('x', { ok: true, principal: { id: 'evil' }, authorizedAt: 1 } as never)
    ).toThrow();
    // …but a real Authorized binds cleanly to a fresh reference, and
    // binding an already-bound reference throws.
    const t3 = await ticketAuth.issueTicket({ id: 'u3' });
    const auth3 = await adapter.authorizeConnection('tmp', { url: `/ws?ticket=${t3.ticket}` });
    adapter.deauthorize('tmp');
    if (auth3.ok) {
      expect(() => adapter.bindConnection(socket, auth3)).toThrow();
      adapter.bindConnection('fresh-ref', auth3);
      expect(adapter.getPrincipal('fresh-ref')).toEqual({ id: 'u3' });
    }
  });
});
