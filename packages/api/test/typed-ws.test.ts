import { describe, expect, test } from 'bun:test';
import { CashflowSocketAdapter } from 'realtime/websocket';
import { contract, events, PublicUserSchema } from '../../shared/src/gen/wire.ts';

const publicUser = {
  id: 1,
  operatorId: 1,
  username: 'u',
  accountId: null,
  email: null,
  displayName: null,
  role: 'player',
  isActive: true,
  isBot: false,
  chattiness: null,
  bannedAt: null,
  bannedUntil: null,
  banReason: null,
  favorites: null,
  avatar: null,
  referredById: null,
  cashtag: null,
  cashtagName: null,
  location: null,
  gender: null,
  age: null,
  isIncogninja: false,
  lastSeenAt: '2026-12-30T00:00:00.000Z',
  createdAt: '2026-12-30T00:00:00.000Z',
  updatedAt: '2026-12-30T00:00:00.000Z',
};

describe('typed WS from generated wire contract', () => {
  test('adapter.on handler data is inferred from the generated event contract', () => {
    const adapter = new CashflowSocketAdapter(contract.toEventMap());
    adapter.on('user:updated', (user) => {
      const name: string = user.username;
      const created: string = user.createdAt;
      expect(typeof name).toBe('string');
      expect(typeof created).toBe('string');
    });

    // @ts-expect-error unknown event names are compile errors
    adapter.on('user:nonexistent', () => {});
  });

  test('event map exposes the generated event type and DTO schema', () => {
    const eventMap = contract.toEventMap();
    expect(eventMap['user:updated']?.type).toBe('user:updated');
    expect(events['user:updated'].data).toBe(PublicUserSchema);
    expect(eventMap['user:updated']?.schema).toBe(PublicUserSchema);
  });

  test('generated event schema validates public user JSON and rejects secrets or null dates', () => {
    const validate = events['user:updated'].data?.['~standard'].validate;
    expect(typeof validate).toBe('function');
    if (!validate) throw new Error('missing generated event schema');

    const valid = validate(publicUser);
    expect('issues' in valid).toBe(false);

    const withPasswordHash = validate({ ...publicUser, passwordHash: 'secret' });
    expect('issues' in withPasswordHash).toBe(true);

    const withNullCreatedAt = validate({ ...publicUser, createdAt: null });
    expect('issues' in withNullCreatedAt).toBe(true);
  });
});
