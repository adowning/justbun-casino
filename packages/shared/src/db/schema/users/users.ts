import type { PgColumn } from 'drizzle-orm/pg-core';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { pgEnum } from 'drizzle-orm/pg-core';

export const userRoleEnum = pgEnum('user_role', ['player', 'admin', 'operator', 'cashier']);

import { accounts } from '../accounts/accounts';
import { operators } from '../operators/operators';

// ─── Users ───────────────────────────────────────────────────────────────────
// Balance is the ONLY hot-path field on the user row. It stays authoritative
// in memory during a game session, and PersistenceQueue flushes it instead of
// writing on every play. Everything else here is identity and aggregate stats.

export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    operatorId: integer('operator_id')
      .notNull()
      .references(() => operators.id),
    username: text('username').notNull(),
    /** Linked identity account, roadmap step 4. Player users carry the
     * `player` account row that chain/payments authority reads. NULL for
     * legacy users, who predate accounts. */
    accountId: integer('account_id').references((): PgColumn => accounts.id),
    email: text('email'),
    passwordHash: text('password_hash').notNull(),
    displayName: text('display_name'),
    // P4. No balance column. `wallets.balance_cents` holds the balance of
    // record, and display readers call `UserRepository.getWalletBalanceCents`.
    role: userRoleEnum().default('player').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    isBot: boolean('is_bot').notNull().default(false),
    // Seed-bot chattiness on a 0..1 scale. Higher values make chat posts more
    // likely. NULL for real players. Only seed and analytics code reads it.
    chattiness: real('chattiness'),
    bannedAt: timestamp('banned_at'),
    bannedUntil: timestamp('banned_until', { withTimezone: true }),
    banReason: text('ban_reason'),
    favorites: jsonb('favorites'), // string[]
    avatar: text('avatar'),
    referredById: integer('referred_by_id').references((): PgColumn => users.id),
    cashtag: text('cashtag'),
    cashtagName: text('cashtag_name'),
    // Self-declared profile extras, editable by players through
    // `PATCH /api/users/me`. Every field is nullable and optional. A player
    // who skips the editor keeps NULL instead of receiving a placeholder.
    // `age` is declared, not verified. Nothing in this repo gates on it, and
    // it must not be read as a jurisdiction check. See
    // docs/standards/compliance.md; no compliance subsystem is implemented.
    location: text('location'),
    gender: text('gender'),
    age: integer('age'),
    // Incogninja. When true, `displayUsername`, which is derived and never
    // stored, shows a generated alias and the UI hides the real name. The
    // flag is the only stored state. The alias is recomputed on each read so
    // it cannot drift from the name it was generated from.
    isIncogninja: boolean('is_incogninja').notNull().default(false),
    // Canonical player activity marker. Authenticated requests and socket
    // connects update it. It differs from auth_sessions.last_seen_at, which
    // records session telemetry. This column is the per-user "last seen" used
    // for daily-login roll and the presence signal behind a referral row's
    // online dot.
    lastSeenAt: timestamp('last_seen_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => ({
    operatorUsernameUnique: uniqueIndex('uq_users_operator_username').on(t.operatorId, t.username),
    // Postgres treats NULL values as distinct in a unique index, so multiple
    // NULL cashtags are allowed.
    cashtagUnique: uniqueIndex('uq_users_cashtag').on(t.cashtag),
    // Referral presence filters on last_seen_at for the referred ids. Without
    // this index, the IN(...) query runs a sequential scan on a hot table.
    lastSeenIdx: index('idx_users_last_seen').on(t.lastSeenAt),
  }),
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
