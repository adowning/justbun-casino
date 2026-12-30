import { describe, expect, test } from 'bun:test';
import { effectScope } from 'vue';
import { createSdk, useHttp, useSse, useWebSocket } from '../src/vue/index.ts';
import { createSdkAuth } from '../src/server/index.ts';
import { defineContract } from '../src/index.ts';

const stringSchema = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value: unknown) =>
      typeof value === 'string'
        ? { value }
        : { issues: [{ message: 'expected string' }] },
  },
} as const;

const contract = defineContract({
  http: {
    greeting: defineContract.http({
      method: 'GET',
      path: '/greet',
      response: stringSchema,
    }),
  },
  events: {
    ping: defineContract.event({ data: stringSchema }),
  },
});

const createFixture = () => {
  const sdkAuth = createSdkAuth({
    cookieName: 'cashflow_credential',
    secureCookie: false,
    verifyCredentials: (username, password) =>
      username === 'alice' && password === 'secret' ? { username } : null,
  });
  let cookie = '';
  const requests: string[] = [];
  const fetchFn: typeof fetch = (async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith('/auth/login')) {
      const response = await sdkAuth.login(
        new Request(url, init as RequestInit)
      );
      cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      return response;
    }
    if (url.endsWith('/auth/logout')) {
      return sdkAuth.logout(new Request(url, init as RequestInit));
    }
    if (url.endsWith('/greet')) {
      const header = (init?.headers as Record<string, string> | undefined)?.cookie ?? cookie;
      const result = await sdkAuth.verify({ kind: 'cookie', token: header.split('=')[1] ?? '' });
      if (!result) return new Response('unauthorized', { status: 401 });
      return new Response(JSON.stringify('hello'), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/sse')) {
      const authorized = await sdkAuth.sseAuth.verify(
        { kind: 'cookie', token: cookie.split('=')[1] ?? '' },
        {} as never
      );
      if (!authorized) return new Response('unauthorized', { status: 401 });
      return new Response(
        `event: ping\ndata: "pong"\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { sdkAuth, fetchFn, requests, getCookie: () => cookie };
};

describe('Vue 3 Vapor SDK composables', () => {
  test('createSdk logs in once and useHttp calls authenticated endpoints', async () => {
    const { fetchFn, requests } = createFixture();
    const sdk = createSdk(contract, {
      baseUrl: 'http://localhost',
      username: 'alice',
      password: 'secret',
      fetchFn,
    });
    await sdk.login();
    expect(sdk.status.value).toBe('authenticated');

    const scope = effectScope();
    const http = scope.run(() => useHttp())!;
    const value = await http.call('greeting');
    expect(value).toBe('hello');
    expect(http.status.value).toBe('authenticated');
    expect(requests).toContain('http://localhost/auth/login');
    expect(requests).toContain('http://localhost/greet');
    scope.stop();
  });

  test('unauthorized HTTP surfaces reactive error without silent retries', async () => {
    const { fetchFn } = createFixture();
    const sdk = createSdk(contract, {
      baseUrl: 'http://localhost',
      username: 'alice',
      password: 'wrong',
      fetchFn,
    });
    await expect(sdk.login()).rejects.toThrow(/unauthorized/i);
    expect(sdk.status.value).toBe('unauthorized');

    const scope = effectScope();
    const http = scope.run(() => useHttp())!;
    await expect(http.call('greeting')).rejects.toThrow(/unauthorized/i);
    expect(http.status.value).toBe('unauthorized');
    expect(http.error.value).toBeTruthy();
    scope.stop();
  });

  test('useSse exposes reactive status and unauthorized state without retry loops', async () => {
    const { fetchFn } = createFixture();
    createSdk(contract, {
      baseUrl: 'http://localhost/sse',
      username: 'alice',
      password: 'wrong',
      fetchFn,
    });
    const scope = effectScope();
    const sse = scope.run(() => useSse())!;
    await sse.start();
    expect(sse.status.value).toBe('unauthorized');
    scope.stop();
  });

  test('useWebSocket emits and receives typed Contract events via realtime adapter', async () => {
    const { fetchFn } = createFixture();
    const sdk = createSdk(contract, {
      baseUrl: 'http://localhost',
      username: 'alice',
      password: 'secret',
      fetchFn,
    });
    await sdk.login();
    const scope = effectScope();
    const ws = scope.run(() => useWebSocket())!;
    const received: string[] = [];
    ws.on('ping', (data) => received.push(String(data)));

    const created: FakeWebSocket[] = [];
    class FakeWebSocket {
      constructor() { created.push(this); }
      sent: string[] = [];
      listeners: Record<string, ((event: any) => void)[]> = {};
      addEventListener(type: string, listener: (event: any) => void) {
        (this.listeners[type] ??= []).push(listener);
      }
      send(message: string) { this.sent.push(message); }
      open() { for (const listener of this.listeners['open'] ?? []) listener({}); }
      close() {}
    }
    const globalAny = globalThis as any;
    const original = globalAny.WebSocket;
    globalAny.WebSocket = FakeWebSocket;
    try {
      const connecting = ws.connect('ws://localhost/ws');
      created[0]!.open();
      await connecting;
      const fake = created[0]!;
      const sent = await ws.emit('ping', 'hello');
      expect(sent).toBe(true);
      expect(created.length).toBe(1);
      expect(fake.sent).toEqual([JSON.stringify({ type: 'ping', data: 'hello' })]);
      for (const listener of fake.listeners['message'] ?? []) {
        listener({ data: JSON.stringify({ type: 'ping', data: 'pong' }) });
      }
      expect(received).toEqual(['pong']);
    } finally {
      globalAny.WebSocket = original;
      ws.disconnect();
      scope.stop();
    }
  });
});
