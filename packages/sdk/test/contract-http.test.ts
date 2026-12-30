import { describe, expect, test } from 'bun:test';
import { CashflowEmitter } from 'realtime/server';
import { defineContract, createHttpClient } from '../src/index.ts';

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

const numberSchema = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value: unknown) =>
      typeof value === 'number'
        ? { value }
        : { issues: [{ message: 'expected number' }] },
  },
} as const;

const makeContract = () =>
  defineContract({
      http: {
      greeting: {
        method: 'POST',
        path: '/greet',
        data: stringSchema,
        response: stringSchema,
      },
      counter: {
        method: 'GET',
        path: '/count',
        response: numberSchema,
      },
    },
    events: {
      ping: defineContract.event({ data: stringSchema }),
    },
  });

describe('Contract and typed HTTP client', () => {
  test('Contract compiles to an Event map accepted by CashflowEmitter', () => {
    const contract = makeContract();
    const emitter = CashflowEmitter.init(contract.toEventMap(), {
      auth: { cookieName: 'cashflow_credential', verify: () => ({ username: 'a' }) },
    });
    expect(emitter).toBeDefined();
  });

  test('typed HTTP call sends Credential cookie and validates request and response', async () => {
    const contract = makeContract();
    let seen: { url: string; method: string; body: string; credentials?: string } | undefined;
    const client = createHttpClient(contract, {
      baseUrl: 'http://localhost',
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        seen = {
          url: String(input),
          method: init?.method ?? 'GET',
          body: String(init?.body ?? ''),
          credentials: init?.credentials,
        };
        return new Response(JSON.stringify('hello'), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) ,
    });

    const result = await client.greeting('alice');
    expect(result).toBe('hello');
    expect(seen?.url).toBe('http://localhost/greet');
    expect(seen?.method).toBe('POST');
    expect(JSON.parse(seen!.body)).toBe('alice');
    expect(seen?.credentials).toBe('include');
  });

  test('invalid HTTP response fails validation instead of returning bad data', async () => {
    const contract = makeContract();
    const client = createHttpClient(contract, {
      baseUrl: 'http://localhost',
      fetchFn: (async () =>
        new Response(JSON.stringify(42), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) ,
    });
    await expect(client.greeting('alice')).rejects.toThrow(/response/i);
  });

  test('unauthorized HTTP response raises an error without retrying', async () => {
    const contract = makeContract();
    let calls = 0;
    const client = createHttpClient(contract, {
      baseUrl: 'http://localhost',
      fetchFn: (async () => {
        calls++;
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }) ,
    });
    await expect(client.counter()).rejects.toThrow(/unauthorized/i);
    expect(calls).toBe(1);
  });
});
