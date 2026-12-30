import { describe, test, expect } from 'bun:test';
import {
  extractCredentials,
  extractTicketCredential,
  parseCookieHeader,
  parseQueryParams,
  serializeCookie,
  clearCookie,
  MemoryTicketStore,
  createTicketAuth,
  createAuthorizer,
  createWebSocketAuthorizer,
  isAuthorized
} from '../src/auth';
import type { TicketClaims } from '../src/auth';

const COOKIE = { cookieName: 'session' };

describe('extractCredentials (SSE)', () => {
  test('bearer only', () => {
    expect(
      extractCredentials({ authorization: 'Bearer abc' }, COOKIE)
    ).toEqual({ kind: 'bearer', token: 'abc' });
  });

  test('scheme is case-insensitive', () => {
    expect(
      extractCredentials({ authorization: 'bearer abc' }, COOKIE)
    ).toEqual({ kind: 'bearer', token: 'abc' });
    expect(
      extractCredentials({ authorization: 'BEARER abc' }, COOKIE)
    ).toEqual({ kind: 'bearer', token: 'abc' });
  });

  test('cookie only', () => {
    expect(
      extractCredentials({ cookie: 'other=x; session=tok123' }, COOKIE)
    ).toEqual({ kind: 'cookie', token: 'tok123' });
  });

  test('both present: bearer wins', () => {
    expect(
      extractCredentials(
        { authorization: 'Bearer b', cookie: 'session=c' },
        COOKIE
      )
    ).toEqual({ kind: 'bearer', token: 'b' });
  });

  test('malformed Authorization blocks cookie fallback', () => {
    expect(
      extractCredentials(
        { authorization: 'Basic xyz', cookie: 'session=c' },
        COOKIE
      )
    ).toBeNull();
    expect(
      extractCredentials(
        { authorization: 'Bearer', cookie: 'session=c' },
        COOKIE
      )
    ).toBeNull();
    expect(
      extractCredentials(
        { authorization: 'Bearer a b', cookie: 'session=c' },
        COOKIE
      )
    ).toBeNull();
    expect(
      extractCredentials(
        { authorization: 'Bearer   ', cookie: 'session=c' },
        COOKIE
      )
    ).toBeNull();
  });

  test('neither present -> null', () => {
    expect(extractCredentials({}, COOKIE)).toBeNull();
    expect(
      extractCredentials({ cookie: 'other=x' }, COOKIE)
    ).toBeNull();
  });

  test('Headers instance input', () => {
    const h = new Headers();
    h.set('Authorization', 'Bearer tok');
    expect(extractCredentials(h, COOKIE)).toEqual({
      kind: 'bearer',
      token: 'tok'
    });
    const h2 = new Headers();
    h2.set('Cookie', 'session=ctok');
    expect(extractCredentials(h2, COOKIE)).toEqual({
      kind: 'cookie',
      token: 'ctok'
    });
  });

  test('cookie value decoding and duplicates', () => {
    expect(
      extractCredentials({ cookie: 'session=a%20b' }, COOKIE)
    ).toEqual({ kind: 'cookie', token: 'a b' });
    expect(
      extractCredentials({ cookie: 'session=first; session=second' }, COOKIE)
    ).toEqual({ kind: 'cookie', token: 'first' });
    expect(
      extractCredentials({ cookie: 'session=%E0%A4%A' }, COOKIE)
    ).toBeNull();
  });
});

describe('parseCookieHeader', () => {
  test('quoted value', () => {
    expect(parseCookieHeader('session="quoted"', 'session')).toBe('quoted');
  });
  test('missing', () => {
    expect(parseCookieHeader('a=1', 'session')).toBeUndefined();
  });
});

describe('extractTicketCredential (WebSocket)', () => {
  const opts = { queryParam: 'ticket', cookieName: 'session' };

  test('query only', () => {
    expect(extractTicketCredential({ url: 'ws://x/?ticket=abc', ...opts })).toEqual({
      kind: 'ticket-query',
      token: 'abc',
      param: 'ticket'
    });
  });

  test('cookie only when query absent', () => {
    expect(
      extractTicketCredential({
        url: 'ws://x/',
        headers: { cookie: 'session=ctok' },
        ...opts
      })
    ).toEqual({ kind: 'ticket-cookie', token: 'ctok' });
  });

  test('query wins over cookie; rejected query does not fall back', () => {
    const cred = extractTicketCredential({
      url: 'ws://x/?ticket=qq',
      headers: { cookie: 'session=cc' },
      ...opts
    });
    expect(cred).toEqual({ kind: 'ticket-query', token: 'qq', param: 'ticket' });
  });

  test('authorization header ignored', () => {
    expect(
      extractTicketCredential({
        url: 'ws://x/',
        headers: { authorization: 'Bearer tok' },
        ...opts
      })
    ).toBeNull();
  });

  test('param names are case-sensitive', () => {
    expect(
      extractTicketCredential({ url: 'ws://x/?Ticket=abc', ...opts })
    ).toBeNull();
  });

  test('duplicate param -> first wins; empty skipped', () => {
    expect(
      extractTicketCredential({ url: 'ws://x/?ticket=a&ticket=b', ...opts })
    ).toEqual({ kind: 'ticket-query', token: 'a', param: 'ticket' });
    expect(
      extractTicketCredential({ url: 'ws://x/?ticket=%20', ...opts })
    ).toBeNull();
  });

  test('relative url (node req.url)', () => {
    expect(
      extractTicketCredential({ url: '/ws?ticket=abc', ...opts })
    ).toEqual({ kind: 'ticket-query', token: 'abc', param: 'ticket' });
  });

  test('percent decoding + extra params in query map', () => {
    const url = 'ws://x/?ticket=a%20b&room=42';
    expect(extractTicketCredential({ url, ...opts })).toEqual({
      kind: 'ticket-query',
      token: 'a b',
      param: 'ticket'
    });
    expect(parseQueryParams(url)).toEqual({ ticket: 'a b', room: '42' });
  });

  test('fragment ticket never reaches server', () => {
    expect(
      extractTicketCredential({ url: 'ws://x/#ticket=abc', ...opts })
    ).toBeNull();
  });
});

describe('serializeCookie / clearCookie', () => {
  test('secure defaults', () => {
    const s = serializeCookie('session', 'tok');
    expect(s).toContain('session=tok');
    expect(s).toContain('HttpOnly');
    expect(s).toContain('Secure');
    expect(s).toContain('SameSite=Lax');
    expect(s).toContain('Path=/');
  });

  test('value is encoded', () => {
    expect(serializeCookie('s', 'a b;c=d')).toContain('s=a%20b%3Bc%3Dd');
  });

  test('maxAge/expires/domain/path', () => {
    const s = serializeCookie('s', 'v', {
      maxAgeSeconds: 60,
      domain: 'example.com',
      path: '/api'
    });
    expect(s).toContain('Max-Age=60');
    expect(s).toContain('Domain=example.com');
    expect(s).toContain('Path=/api');
  });

  test('invalid name throws', () => {
    expect(() => serializeCookie('bad name', 'v')).toThrow();
    expect(() => serializeCookie('', 'v')).toThrow();
  });

  test('SameSite=None without Secure throws', () => {
    expect(() =>
      serializeCookie('s', 'v', { sameSite: 'None', secure: false })
    ).toThrow();
    expect(serializeCookie('s', 'v', { sameSite: 'None' })).toContain(
      'SameSite=None'
    );
  });

  test('bad maxAge throws', () => {
    expect(() => serializeCookie('s', 'v', { maxAgeSeconds: -1 })).toThrow();
    expect(() =>
      serializeCookie('s', 'v', { maxAgeSeconds: Number.NaN })
    ).toThrow();
  });

  test('clearCookie expires immediately', () => {
    const s = clearCookie('session');
    expect(s).toContain('session=');
    expect(s).toContain('Max-Age=0');
    expect(s).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  });
});

describe('MemoryTicketStore + createTicketAuth (audience)', () => {
  test('issue -> consume ok; claims carry principal/audience/ip/timestamps', async () => {
    const store = new MemoryTicketStore<{ id: string }>();
    const auth = createTicketAuth({
      store,
      audience: 'chat',
      queryParam: 'ticket',
      ttlMs: 60_000
    });
    const { ticket, expiresAt } = await auth.issueTicket(
      { id: 'u1' },
      { ip: '10.0.0.1' }
    );
    expect(ticket).toBeTruthy();
    expect(expiresAt).toBeGreaterThan(Date.now());

    const claims = store.consume(ticket, { ip: '10.0.0.1', audience: 'chat' });
    expect(claims?.principal).toEqual({ id: 'u1' });
    expect(claims?.audience).toBe('chat');
    expect(claims?.ip).toBe('10.0.0.1');
    expect(claims?.issuedAt).toBeLessThanOrEqual(Date.now());
  });

  test('single-use: second consume is null', async () => {
    const store = new MemoryTicketStore<string>();
    const { ticket } = store.issue({
      principal: 'u1',
      audience: 'chat',
      ttlMs: 60_000
    });
    expect(store.consume(ticket, { audience: 'chat' })?.principal).toBe('u1');
    expect(store.consume(ticket, { audience: 'chat' })).toBeNull();
  });

  test('expired ticket is null', async () => {
    let now = 1000;
    const store = new MemoryTicketStore<string>({ now: () => now });
    const { ticket } = store.issue({
      principal: 'u1',
      audience: 'chat',
      ttlMs: 100
    });
    now = 2000;
    expect(store.consume(ticket, { audience: 'chat' })).toBeNull();
  });

  test('wrong audience consume is null (and burns the ticket)', async () => {
    const store = new MemoryTicketStore<string>();
    const { ticket } = store.issue({
      principal: 'u1',
      audience: 'chat',
      ttlMs: 60_000
    });
    expect(store.consume(ticket, { audience: 'admin' })).toBeNull();
    // Burned: even the right audience can no longer redeem it.
    expect(store.consume(ticket, { audience: 'chat' })).toBeNull();
  });

  test('audience isolation across two createTicketAuth on one store', async () => {
    const store = new MemoryTicketStore<{ id: string }>();
    const chat = createTicketAuth({
      store,
      audience: 'chat',
      queryParam: 'ticket',
      ttlMs: 60_000
    });
    const admin = createTicketAuth({
      store,
      audience: 'admin',
      queryParam: 'ticket',
      ttlMs: 60_000
    });
    const { ticket } = await chat.issueTicket({ id: 'u1' });
    const ctx = { transport: 'websocket' as const };
    expect(await admin.verifyTicket({ kind: 'ticket-query', token: ticket, param: 'ticket' }, ctx)).toBeNull();
    // Burned by the wrong-audience presentation.
    expect(await chat.verifyTicket({ kind: 'ticket-query', token: ticket, param: 'ticket' }, ctx)).toBeNull();
  });

  test('ipBinding strict rejects ip mismatch; ignore allows', async () => {
    const store = new MemoryTicketStore<string>();
    const strict = createTicketAuth({
      store,
      audience: 'chat',
      queryParam: 'ticket',
      ttlMs: 60_000,
      ipBinding: 'strict'
    });
    const lax = createTicketAuth({
      store,
      audience: 'chat',
      queryParam: 'ticket',
      ttlMs: 60_000,
      ipBinding: 'ignore'
    });
    const ctx = { transport: 'websocket' as const, ip: '1.2.3.4' };
    const t1 = await strict.issueTicket('u1', { ip: '9.9.9.9' });
    expect(
      await strict.verifyTicket(
        { kind: 'ticket-query', token: t1.ticket, param: 'ticket' },
        ctx
      )
    ).toBeNull();
    const t2 = await lax.issueTicket('u1', { ip: '9.9.9.9' });
    expect(
      await lax.verifyTicket(
        { kind: 'ticket-query', token: t2.ticket, param: 'ticket' },
        ctx
      )
    ).toBe('u1');
  });

  test('revoke makes consume null', async () => {
    const store = new MemoryTicketStore<string>();
    const { ticket } = store.issue({
      principal: 'u1',
      audience: 'chat',
      ttlMs: 60_000
    });
    store.revoke(ticket);
    expect(store.consume(ticket, { audience: 'chat' })).toBeNull();
  });

  test('verifyClaims gate', async () => {
    const store = new MemoryTicketStore<{ id: string }>();
    const auth = createTicketAuth({
      store,
      audience: 'chat',
      queryParam: 'ticket',
      ttlMs: 60_000,
      verifyClaims: (claims: TicketClaims<{ id: string }>, ctx) =>
        ctx.query?.room === '42'
    });
    const ctx = { transport: 'websocket' as const, query: { room: '42' } };
    const t1 = await auth.issueTicket({ id: 'u1' });
    expect(
      await auth.verifyTicket(
        { kind: 'ticket-query', token: t1.ticket, param: 'ticket' },
        ctx
      )
    ).toEqual({ id: 'u1' });
    const t2 = await auth.issueTicket({ id: 'u1' });
    expect(
      await auth.verifyTicket(
        { kind: 'ticket-query', token: t2.ticket, param: 'ticket' },
        { transport: 'websocket', query: { room: '99' } }
      )
    ).toBeNull();
  });

  test('config validation throws', () => {
    expect(() =>
      createTicketAuth({
        store: new MemoryTicketStore(),
        audience: '',
        queryParam: 'ticket',
        ttlMs: 1000
      })
    ).toThrow();
    expect(() =>
      createTicketAuth({
        store: new MemoryTicketStore(),
        audience: 'chat',
        queryParam: 'ticket',
        ttlMs: 0
      })
    ).toThrow();
  });

  test('ticketCookieHeader requires cookieName and sets Max-Age from ttl', async () => {
    const auth = createTicketAuth({
      store: new MemoryTicketStore<string>(),
      audience: 'chat',
      queryParam: 'ticket',
      cookieName: 'ws_ticket',
      ttlMs: 30_000
    });
    const { ticket } = await auth.issueTicket('u1');
    const header = auth.ticketCookieHeader(ticket);
    expect(header).toContain(`ws_ticket=${encodeURIComponent(ticket)}`);
    expect(header).toContain('Max-Age=30');
    expect(header).toContain('HttpOnly');
  });
});

describe('authorizers', () => {
  test('SSE: ok mints branded Authorized with principal', async () => {
    const authorize = createAuthorizer<{ id: string }>({
      cookieName: 'session',
      verify: (cred) =>
        cred.token === 'good' ? { id: 'u1' } : null
    });
    const res = await authorize({ authorization: 'Bearer good' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.principal).toEqual({ id: 'u1' });
      expect(isAuthorized(res)).toBe(true);
    }
    // Hand-forged lookalike is not accepted.
    expect(
      isAuthorized({ ok: true, principal: { id: 'u1' }, authorizedAt: 1 })
    ).toBe(false);
  });

  test('SSE: 401 shape, verify not called without credential', async () => {
    let calls = 0;
    const authorize = createAuthorizer({
      cookieName: 'session',
      verify: () => {
        calls++;
        return { id: 'x' };
      }
    });
    const noCred = await authorize({});
    expect(noCred.ok).toBe(false);
    expect(calls).toBe(0);
    if (!noCred.ok) {
      expect(noCred.status).toBe(401);
      expect(noCred.wwwAuthenticate).toBe('Bearer');
      expect(noCred.cacheControl).toBe('no-store');
      expect(noCred.response.status).toBe(401);
      expect(noCred.response.headers.get('WWW-Authenticate')).toBe('Bearer');
    }
  });

  test('SSE: verifier throw -> generic 401, no leak', async () => {
    const authorize = createAuthorizer({
      cookieName: 'session',
      verify: () => {
        throw new Error('db exploded for token abc');
      }
    });
    const res = await authorize({ authorization: 'Bearer abc' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const body = await res.response.text();
      expect(body).toBe('{"error":"unauthorized"}');
      expect(body).not.toContain('abc');
      expect(body).not.toContain('db exploded');
    }
  });

  test('SSE: falsy principals rejected', async () => {
    for (const principal of [null, undefined, false, 0, ''] as never[]) {
      const authorize = createAuthorizer({
        cookieName: 'session',
        verify: () => principal
      });
      const res = await authorize({ authorization: 'Bearer t' });
      expect(res.ok).toBe(false);
    }
  });

  test('WebSocket: cookie ticket when query absent; extra params in ctx', async () => {
    let seenQuery: Record<string, string> | undefined;
    const authorize = createWebSocketAuthorizer<string>({
      queryParam: 'ticket',
      cookieName: 'ws_ticket',
      audience: 'chat',
      verify: (cred, ctx) => {
        seenQuery = ctx.query;
        return cred.token === 'good' ? 'u1' : null;
      }
    });
    const ok = await authorize({
      url: 'ws://x/?room=42',
      headers: { cookie: 'ws_ticket=good' }
    });
    expect(ok.ok).toBe(true);
    expect(seenQuery).toEqual({ room: '42' });
    const bad = await authorize({
      url: '/ws',
      headers: { authorization: 'Bearer good' }
    });
    expect(bad.ok).toBe(false);
  });
});
