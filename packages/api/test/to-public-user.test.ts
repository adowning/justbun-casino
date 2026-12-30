import { describe, expect, test } from 'bun:test';
import { users } from '@justbun/shared/server';
import { toPublicUser } from '../src/users.ts';

const row: typeof users.$inferSelect = {
  id: 1,
  operatorId: 1,
  username: 'u',
  passwordHash: 'secret-test-hash',
  accountId: null,
  email: null,
  displayName: 'Real User',
  role: 'player',
  isActive: true,
  isBot: false,
  chattiness: null,
  bannedAt: new Date('2026-01-15T12:00:00.000Z'),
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
  lastSeenAt: null,
  createdAt: new Date('2026-12-30T00:00:00.000Z'),
  updatedAt: new Date('2026-12-30T01:00:00.000Z'),
};

describe('toPublicUser', () => {
  test('strips passwordHash and ISO-stringifies dates', () => {
    const result = toPublicUser(row);
    if (!result) throw new Error('expected a public user');
    expect('passwordHash' in result).toBe(false);
    expect(result.username).toBe('u');
    expect(result.displayName).toBe('Real User');
    expect(result.createdAt).toBe('2026-12-30T00:00:00.000Z');
    expect(result.updatedAt).toBe('2026-12-30T01:00:00.000Z');
    expect(result.bannedAt).toBe('2026-01-15T12:00:00.000Z');
    expect(result.bannedUntil).toBeNull();
    expect(result.lastSeenAt).toBeNull();
  });

  test('returns null when the row does not conform', () => {
    expect(toPublicUser({ ...row, username: 42 as unknown as string })).toBeNull();
  });
});
