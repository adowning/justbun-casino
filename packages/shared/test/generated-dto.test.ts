import { describe, expect, test } from 'bun:test';
import { getTableColumns } from 'drizzle-orm';
import { PublicUserSchema } from '../src/gen/dto';
import { users } from '../src/db/schema/users/users';

describe('generated public user DTO', () => {
  test('covers every Drizzle date column with ISO strings matching nullability', () => {
    const dtoJson = PublicUserSchema.json as {
      required?: Array<{ key: string; data?: unknown }>;
      optional?: Array<{ key: string; data?: unknown }>;
    };
    const required = new Set((dtoJson.required ?? []).map((k) => k.key));
    const optional = new Set((dtoJson.optional ?? []).map((k) => k.key));
    const dateColumns = Object.entries(getTableColumns(users)).filter(
      ([, column]) => column.dataType === 'date',
    );
    expect(dateColumns.length).toBeGreaterThan(0);
    for (const [name, column] of dateColumns) {
      expect(required.has(name) || optional.has(name)).toBe(true);
      if (column.notNull) {
        expect(required.has(name)).toBe(true);
      }
    }
  });

  test('required timestamps reject null and Date objects', () => {
    const row = {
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
      lastSeenAt: null,
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
    };
    expect('issues' in PublicUserSchema(row)).toBe(false);
    expect('issues' in PublicUserSchema({ ...row, createdAt: null })).toBe(true);
    expect('issues' in PublicUserSchema({ ...row, updatedAt: new Date() })).toBe(true);
  });
});
