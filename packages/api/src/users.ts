import { Hono } from 'hono';
import { sValidator } from '@hono/standard-validator';
import { eq } from 'drizzle-orm';
import { PublicUserSchema, users, type PublicUser } from '@justbun/shared/server';
import { UsersParamsSchema } from './gen/hono/users.ts';
import { db } from './db';

/** Converts a full users row to the public wire DTO: drops passwordHash, ISO-stringifies dates, validates. Returns null when the row does not conform. */
export function toPublicUser(row: typeof users.$inferSelect): PublicUser | null {
  const { passwordHash: _omitted, ...fields } = row;
  const payload = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      value instanceof Date ? value.toISOString() : value,
    ]),
  );
  const validated = PublicUserSchema(payload);
  if ('issues' in validated) return null;
  return validated;
}

export const usersHandler = new Hono()
  .get('/:id', sValidator('param', UsersParamsSchema), async (c) => {
    if (!db) return c.json({ error: 'database not configured' }, 503);
    const { id } = c.req.valid('param');
    const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!row) return c.json({ error: 'user not found' }, 404);
    const publicUser = toPublicUser(row);
    if (!publicUser) return c.json({ error: 'invalid user DTO' }, 500);
    return c.json(publicUser);
  });
