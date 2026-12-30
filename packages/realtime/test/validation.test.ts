import { describe, test, expect } from 'bun:test';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { CashflowEmitter } from '../src/server/server';
import { CashflowClient } from '../src/client/client';
import { CashflowSocketAdapter } from '../src/websocket/websocket';
import {
  OutgoingValidationError,
  WebSocketClosedError
} from '../src/types/core';

/** Hand-written Standard Schema: accepts numbers only, sync or async. */
function numberSchema(async = false): StandardSchemaV1<number, number> {
  const check = (value: unknown): StandardSchemaV1.Result<number> =>
    typeof value === 'number'
      ? { value }
      : { issues: [{ message: 'expected number' }] };
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) =>
        async ? Promise.resolve(check(value)) : check(value)
    }
  };
}

const events = {
  count: { type: 'count', schema: numberSchema() },
  countAsync: { type: 'countAsync', schema: numberSchema(true) },
  plain: { type: 'plain' }
} as const;

type Principal = { id: string };

function makeEmitter() {
  return CashflowEmitter.init<typeof events, Principal>(events, {
    auth: {
      cookieName: 'session',
      verify: (cred) =>
        cred.token === 'alice-token' ? { id: 'alice' } : null
    } as never
  });
}

async function readAll(
  stream: ReadableStream<Uint8Array>,
  ms = 150
): Promise<string> {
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

describe('outgoing SSE validation', () => {
  test('sendToClient throws on invalid data and writes nothing', async () => {
    const emitter = makeEmitter();
    const a = await emitter.authorize({ authorization: 'Bearer alice-token' });
    if (!a.ok) throw new Error('auth failed');
    const stream = emitter.stream({
      authorized: a as never,
      clientId: 'c1',
      callback: () => {}
    });
    const error = await emitter
      .sendToClient('c1', 'count', { data: 'nope' } as never)
      .catch((e) => e);
    expect(error).toBeInstanceOf(OutgoingValidationError);
    expect((error as OutgoingValidationError).issues[0].message).toBe(
      'expected number'
    );
    const text = await readAll(stream);
    expect(text).not.toContain('event: count');
  });

  test('sendToClient writes valid data', async () => {
    const emitter = makeEmitter();
    const a = await emitter.authorize({ authorization: 'Bearer alice-token' });
    if (!a.ok) throw new Error('auth failed');
    const stream = emitter.stream({
      authorized: a as never,
      clientId: 'c2',
      callback: () => {}
    });
    await emitter.sendToClient('c2', 'count', { data: 7 } as never);
    const text = await readAll(stream);
    expect(text).toContain('event: count');
    expect(text).toContain('"data":7');
  });

  test('broadcast throws on invalid data even with no connected clients', async () => {
    const emitter = makeEmitter();
    await expect(
      emitter.broadcast('countAsync', { data: 'nope' } as never)
    ).rejects.toBeInstanceOf(OutgoingValidationError);
  });

  test('events without a schema are sent unchanged', async () => {
    const emitter = makeEmitter();
    await expect(
      emitter.broadcast('plain', { data: 'anything' } as never)
    ).resolves.toBeUndefined();
  });
});

describe('outgoing WebSocket validation', () => {
  test('send rejects on invalid data and sends nothing', async () => {
    const adapter = new CashflowSocketAdapter(events);
    const sent: string[] = [];
    const error = await adapter
      .send('count', 'nope' as never, (m) => sent.push(m))
      .catch((e) => e);
    expect(error).toBeInstanceOf(OutgoingValidationError);
    expect(sent).toEqual([]);
  });

  test('send with valid data sends the schema output', async () => {
    const adapter = new CashflowSocketAdapter(events);
    const sent: string[] = [];
    expect(await adapter.send('count', 3, (m) => sent.push(m))).toBe(true);
    expect(JSON.parse(sent[0])).toEqual({ type: 'count', data: 3 });
  });

  test('request rejects on invalid data and sends nothing', async () => {
    const adapter = new CashflowSocketAdapter(events);
    const sent: string[] = [];
    await expect(
      adapter.request('countAsync', 'nope' as never, (m) => sent.push(m), 100)
    ).rejects.toBeInstanceOf(OutgoingValidationError);
    expect(sent).toEqual([]);
  });

  test('request settled while validation is pending sends nothing', async () => {
    const adapter = new CashflowSocketAdapter(events);
    const sent: string[] = [];
    const pending = adapter.request(
      'countAsync',
      5,
      (m) => sent.push(m),
      5000
    );
    adapter.clearPendingRequests();
    await expect(pending).rejects.toBeInstanceOf(WebSocketClosedError);
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual([]);
  });
});

describe('inbound validation', () => {
  test('WebSocket: invalid typed message goes to onInvalid, not to handlers', () => {
    const invalid: Array<{ type: string; raw: unknown }> = [];
    const adapter = new CashflowSocketAdapter(events, {
      onInvalid: (type, _issues, raw) => invalid.push({ type, raw })
    });
    let handled = 0;
    adapter.on('count', () => {
      handled++;
    });
    const raw = JSON.stringify({ type: 'count', data: 'nope' });
    adapter.handleMessage(raw);
    expect(handled).toBe(0);
    expect(invalid).toEqual([{ type: 'count', raw }]);
  });

  test('WebSocket: valid typed message is dispatched', () => {
    const adapter = new CashflowSocketAdapter(events);
    const seen: unknown[] = [];
    adapter.on('count', (d) => seen.push(d));
    adapter.handleMessage(JSON.stringify({ type: 'count', data: 9 }));
    expect(seen).toEqual([9]);
  });

  test('SSE: malformed JSON is reported to onInvalid', () => {
    const invalid: Array<{ type: string; issues: unknown; raw: unknown }> = [];
    const client = CashflowClient.init(events, {
      onInvalid: (type, issues, raw) => invalid.push({ type, issues, raw })
    });
    // Private delivery entry point, exercised directly without a connection.
    (client as any).deliver('count', '{not json');
    expect(invalid.length).toBe(1);
    expect(invalid[0].type).toBe('count');
    expect(invalid[0].raw).toBe('{not json');
  });

  test('SSE: invalid data is reported to onInvalid and not dispatched', () => {
    const invalid: string[] = [];
    const client = CashflowClient.init(events, {
      onInvalid: (type) => invalid.push(type)
    });
    let handled = 0;
    client.on('count', () => {
      handled++;
    });
    (client as any).deliver('count', JSON.stringify({ data: 'nope' }));
    expect(handled).toBe(0);
    expect(invalid).toEqual(['count']);
  });
});
