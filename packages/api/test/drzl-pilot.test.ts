import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { sValidator } from '@hono/standard-validator';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { InsertusersSchema, SelectusersSchema } from '../../shared/src/gen/arktype/index.ts';
import { UsersParamsSchema, usersRoutes } from '../src/gen/hono/users.ts';
import { contract, events, PublicUserSchema } from '../../shared/src/gen/wire.ts';

describe('DRZL ArkType + Hono pilot', () => {
  test('generated DTO schemas and shared wire contract satisfy StandardSchemaV1', () => {
    const generated: StandardSchemaV1 = InsertusersSchema;
    const selected: StandardSchemaV1 = SelectusersSchema;
    const publicDto: StandardSchemaV1 = PublicUserSchema;
    for (const s of [generated, selected, publicDto]) {
      expect(typeof s['~standard'].validate).toBe('function');
    }

    expect(Object.keys(contract.http)).toEqual(['getUser']);
    expect(contract.http.getUser.method).toBe('GET');
    expect(contract.http.getUser.path).toBe('/api/users/:id');
    expect(contract.http.getUser.response).toBe(PublicUserSchema);
    expect(Object.keys(events)).toEqual(['user:updated']);
    expect(Object.keys(contract.toEventMap())).toEqual(['user:updated']);
  });

  test('public DTO derived from generated schema validates ISO-date JSON and rejects undeclared keys', () => {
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
      lastSeenAt: '2026-12-30T00:00:00.000Z',
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
    };
    expect('issues' in PublicUserSchema(row)).toBe(false);
    const withSecret = PublicUserSchema({ ...row, passwordHash: 'secret' });
    expect('issues' in withSecret).toBe(true);
    expect('issues' in PublicUserSchema({ ...row, bogus: 1 })).toBe(true);
    expect('issues' in PublicUserSchema({ ...row, createdAt: new Date() })).toBe(true);
  });

  test('generated insert schema enforces column bounds via Standard Schema', () => {
    const valid = InsertusersSchema['~standard'].validate({
      operatorId: 1,
      username: 'u',
      passwordHash: 'h',
      age: 42,
    });
    expect('issues' in valid).toBe(false);

    for (const age of [3000000000, 'abc']) {
      const invalid = InsertusersSchema['~standard'].validate({
        operatorId: 1,
        username: 'u',
        passwordHash: 'h',
        age,
      });
      expect('issues' in invalid).toBe(true);
    }
  });

  test('generated Hono route validates strict numeric id param', async () => {
    const app = new Hono().route('/users', usersRoutes);
    const bad = await app.request('/users/1e5');
    expect(bad.status).toBe(400);

    const badSpaces = await app.request('/users/%201');
    expect(badSpaces.status).toBe(400);

    const good = await app.request('/users/42');
    expect(good.status).toBe(200);
    expect(await good.json()).toBe(null);

    const paramValidation = UsersParamsSchema['~standard'].validate({ id: '42' });
    expect('issues' in paramValidation).toBe(false);
    expect(sValidator).toBeTypeOf('function');
  });

  test('public DTO key set matches the generated select schema, with passwordHash omitted by DRZL', () => {
    const generatedJson = SelectusersSchema.json as {
      required?: Array<{ key: string }>;
      optional?: Array<{ key: string }>;
    };
    const publicJson = PublicUserSchema.json as {
      required?: Array<{ key: string }>;
      optional?: Array<{ key: string }>;
    };
    const generatedKeys = [
      ...(generatedJson.required ?? []).map((k) => k.key),
      ...(generatedJson.optional ?? []).map((k) => k.key),
    ].sort();
    const publicKeys = [
      ...(publicJson.required ?? []).map((k) => k.key),
      ...(publicJson.optional ?? []).map((k) => k.key),
    ].sort();
    expect(generatedKeys).not.toContain('passwordHash');
    expect(publicKeys).not.toContain('passwordHash');
    expect(publicKeys).toEqual(generatedKeys);
  });
});
