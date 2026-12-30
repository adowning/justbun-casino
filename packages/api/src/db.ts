import { drizzle, type BunSQLDatabase } from 'drizzle-orm/bun-sql';
import type { SQL } from 'bun';
import { users } from '@justbun/shared/server';

export const schema = { users };
export type Db = BunSQLDatabase<typeof schema> & { $client: SQL };

// Gated at import time so importing @justbun/api without DATABASE_URL (bare
// bun test, typecheck, drzl:check) never opens a connection or throws.
const databaseUrl = process.env.DATABASE_URL;
export const db: Db | null = databaseUrl ? drizzle(databaseUrl, { schema }) : null;
