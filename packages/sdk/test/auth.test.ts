import { describe, expect, test } from 'bun:test';
import { createSdkAuth } from '../src/server/index.ts';
import { createAuthorizer, createWebSocketAuthorizer } from 'realtime/server';
import { defineContract } from '../src/index.ts';
import { createSdk } from '../src/vue/index.ts';

const contract = defineContract({ http: {}, events: {} });

const cookieName = 'cashflow_credential';
const users = { alice: 'secret' };

const auth = () =>
  createSdkAuth({
    cookieName,
    verifyCredentials: (username, password) =>
      users[username as keyof typeof users] === password
        ? { username }
        : null,
  });

describe('SDK-owned authentication', () => {
  test('login issues an HttpOnly cookie Credential that authorizes SSE and WebSocket', async () => {
    const sdkAuth = auth();
    const response = await sdkAuth.login(new Request('http://localhost/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'secret' }),
    }));

    expect(response.status).toBe(200);
    const setCookie = response.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${cookieName}=`);
    expect(setCookie.toLowerCase()).toContain('httponly');

    const cookieHeader = setCookie.split(';')[0]!;
    const sseAuth = createAuthorizer({ cookieName, verify: sdkAuth.verify });
    const wsAuth = createWebSocketAuthorizer({
      queryParam: 'ticket',
      cookieName,
      verify: sdkAuth.verify,
    });

    const sseResult = await sseAuth({ cookie: cookieHeader });
    const wsResult = await wsAuth({ url: 'http://localhost/ws', headers: { cookie: cookieHeader } });
    expect('principal' in sseResult && sseResult.principal).toEqual({ username: 'alice' });
    expect('principal' in wsResult && wsResult.principal).toEqual({ username: 'alice' });
  });

  test('invalid credentials are rejected without issuing a Credential', async () => {
    const response = await auth().login(new Request('http://localhost/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'wrong' }),
    }));
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  test('logout revokes the Credential and clears the cookie', async () => {
    const sdkAuth = auth();
    const login = await sdkAuth.login(new Request('http://localhost/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'secret' }),
    }));
    const cookieHeader = (login.headers.get('set-cookie') ?? '').split(';')[0]!;

    const logout = await sdkAuth.logout(new Request('http://localhost/auth/logout', {
      method: 'POST',
      headers: { cookie: cookieHeader },
    }));
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie') ?? '').toContain(`${cookieName}=;`);

    const sseAuth = createAuthorizer({ cookieName, verify: sdkAuth.verify });
    const result = await sseAuth({ cookie: cookieHeader });
    expect(result.ok).toBe(false);
  });

  test('expired Credentials are rejected across transports', async () => {
    let now = 1_000_000;
    const sdkAuth = createSdkAuth({
      cookieName,
      ttlMs: 1000,
      now: () => now,
      verifyCredentials: (username, password) =>
        username === 'alice' && password === 'secret' ? { username } : null,
    });
    const login = await sdkAuth.login(new Request('http://localhost/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'secret' }),
    }));
    const cookieHeader = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    now += 1001;

    const sseAuth = createAuthorizer({ cookieName, verify: sdkAuth.verify });
    const wsAuth = createWebSocketAuthorizer({
      queryParam: 'ticket',
      cookieName,
      verify: sdkAuth.verify,
    });
    expect((await sseAuth({ cookie: cookieHeader })).ok).toBe(false);
    expect((await wsAuth({ url: 'http://localhost/ws', headers: { cookie: cookieHeader } })).ok).toBe(false);
  });
});

describe('SDK-owned authentication HTTP middleware', () => {
  test('authorizeHttpRequest accepts cookie and Bearer Credentials and rejects query tickets', async () => {
    const sdkAuth = createSdkAuth({
      verifyCredentials: (username, password) =>
        username === 'alice' && password === 'secret' ? { username } : null,
    });
    const login = await sdkAuth.login(
      new Request('http://localhost/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'secret' }),
      })
    );
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const token = cookie.split('=')[1]!;

    expect(
      await sdkAuth.authorizeHttpRequest(new Request('http://localhost/data', { headers: { cookie } }))
    ).toEqual({ username: 'alice' });
    expect(
      await sdkAuth.authorizeHttpRequest(
        new Request('http://localhost/data', { headers: { authorization: `Bearer ${token}` } })
      )
    ).toEqual({ username: 'alice' });
    expect(
      await sdkAuth.verify({ kind: 'ticket-query', token, param: 'ticket' })
    ).toBeNull();
  });

  test('logout failure surfaces an error state', async () => {
    const { fetchFn } = (() => {
      const sdkAuth = createSdkAuth({
        verifyCredentials: (username, password) =>
          username === 'alice' && password === 'secret' ? { username } : null,
      });
      return {
        fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/auth/login')) return sdkAuth.login(new Request(url, init));
          return new Response('failed', { status: 500 });
        }) as typeof fetch,
      };
    })();
    const sdk = createSdk(contract, {
      baseUrl: 'http://localhost',
      username: 'alice',
      password: 'secret',
      fetchFn,
    });
    await sdk.login();
    await expect(sdk.logout()).rejects.toThrow(/logout failed/i);
    expect(sdk.status.value).toBe('error');
  });
});
