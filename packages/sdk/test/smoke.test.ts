import { describe, expect, test } from 'bun:test';
import { CashflowEvents } from 'realtime';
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

describe('SDK scaffold', () => {
  test('a Contract event map is accepted by realtime CashflowEvents', () => {
    const contract = defineContract({
      http: {},
      events: {
        ping: { data: stringSchema },
      },
    });

    const events = new CashflowEvents(contract.toEventMap());
    expect(events.build().ping?.type).toBe('ping');
    expect(events.build().ping?.schema).toBe(stringSchema);
  });
});
