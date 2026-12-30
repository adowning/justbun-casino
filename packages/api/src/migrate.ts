import { migrate } from 'drizzle-orm/bun-sql/migrator';
import { db } from './db';

if (!db) throw new Error('DATABASE_URL is required for db:migrate');
await migrate(db, { migrationsFolder: `${import.meta.dir}/../../../drizzle` });
await db.$client.close();
console.log('migrations applied');
