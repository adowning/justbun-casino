import { afterAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { PublicUserSchema, users } from '@justbun/shared/server';
import { app } from '../src/index.ts';
import { db } from '../src/db.ts';
import { contract } from '../../shared/src/gen/wire.ts';
import { operators } from '../../shared/src/db/schema/operators/operators.ts';

const insertedUserIds: number[] = [];
const insertedOperatorIds: number[] = [];

describe('GET /api/users/:id', () => {
  test('generated contract exposes the getUser shape', () => {
    const getUser = contract.http.getUser;
    expect(getUser.method).toBe('GET');
    expect(getUser.path).toBe('/api/users/:id');
    expect(getUser.response).toBe(PublicUserSchema);
  });

  test('rejects a non-numeric id before touching the database', async () => {
    const res = await app.request('/api/users/1e5');
    expect(res.status).toBe(400);
  });

  test.skipIf(!process.env.DATABASE_URL)('returns the public user row from Postgres', async () => {
    if (!db) throw new Error('DATABASE_URL required');

    const [operator] = await db
      .insert(operators)
      .values({ name: 'test-operator-' + Date.now() })
      .returning();
    insertedOperatorIds.push(operator.id);

    const username = 'test-user-' + Date.now();
    const [user] = await db
      .insert(users)
      .values({
        operatorId: operator.id,
        username,
        passwordHash: 'secret-test-hash',
        displayName: 'Real User',
      })
      .returning();
    insertedUserIds.push(user.id);

    const res = await app.request('/api/users/' + user.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    const validated = PublicUserSchema['~standard'].validate(body);
    expect('issues' in validated).toBe(false);
    expect(body.username).toBe(username);
    expect(body.displayName).toBe('Real User');
    expect(body.id).toBe(user.id);
    expect(typeof body.createdAt).toBe('string');
    expect(Number.isNaN(Date.parse(body.createdAt as string))).toBe(false);
    expect('passwordHash' in body).toBe(false);

    const missing = await app.request('/api/users/2147483647');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'user not found' });
  });

  afterAll(async () => {
    if (!db) return;
    for (const id of insertedUserIds) {
      await db.delete(users).where(eq(users.id, id));
    }
    for (const id of insertedOperatorIds) {
      await db.delete(operators).where(eq(operators.id, id));
    }
    await db.$client.close();
  });
});
