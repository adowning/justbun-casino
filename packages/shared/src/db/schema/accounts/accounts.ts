import { sql } from 'drizzle-orm';
import { boolean, index, integer, pgEnum, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import type { PgColumn } from 'drizzle-orm/pg-core';

/**
 * Identity accounts, roadmap step 4, ported from Claude `accounts`. They hold
 * the staff/player hierarchy that chain authority uses. OneBun uses serial ids
 * instead of Claude's uuids because it runs on a single database. The closure
 * semantics match. Player accounts link 1:1 to legacy `users` rows through
 * `users.account_id`.
 */
export const accountKindEnum = pgEnum('account_kind', [
  'super_admin',
  'distributor',
  'sub_distributor',
  'agent',
  'cashier',
  'player',
]);
export type AccountKind = (typeof accountKindEnum.enumValues)[number];

export const accountStatusEnum = pgEnum('account_status', [
  'pending_activation',
  'active',
  'locked',
  'frozen',
  'archived',
]);
export type AccountStatus = (typeof accountStatusEnum.enumValues)[number];

export const kycStatusEnum = pgEnum('kyc_status', ['not_required', 'pending', 'verified', 'rejected']);
export const twoFaStateEnum = pgEnum('two_fa_state', ['not_configured', 'pending', 'enabled']);

export const accounts = pgTable(
  'accounts',
  {
    id: serial('id').primaryKey(),
    kind: accountKindEnum().notNull(),
    parentId: integer('parent_id').references((): PgColumn => accounts.id),
    signInName: text('sign_in_name'),
    mobileId: text('mobile_id'),
    passwordHash: text('password_hash'),
    pinHash: text('pin_hash'),
    status: accountStatusEnum().notNull().default('pending_activation'),
    kycStatus: kycStatusEnum('kyc_status').notNull().default('not_required'),
    mustChangeSecret: boolean('must_change_secret').notNull().default(true),
    twofaState: twoFaStateEnum('two_fa_state').notNull().default('not_configured'),
    totpSecretCipher: text('totp_secret_cipher'),
    createdById: integer('created_by_id').references((): PgColumn => accounts.id),
    statusReason: text('status_reason'),
    archivedAt: timestamp('archived_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => ({
    signInNameUnique: uniqueIndex('uq_accounts_sign_in_name_lower')
      .on(sql`lower(${t.signInName})`)
      .where(sql`${t.signInName} is not null`),
    mobileIdUnique: uniqueIndex('uq_accounts_mobile_id')
      .on(t.mobileId)
      .where(sql`${t.mobileId} is not null`),
    parentIdx: index('idx_accounts_parent').on(t.parentId),
    kindStatusIdx: index('idx_accounts_kind_status').on(t.kind, t.status),
  }),
);
export type Account = typeof accounts.$inferSelect;
export type NewAccount = typeof accounts.$inferInsert;
