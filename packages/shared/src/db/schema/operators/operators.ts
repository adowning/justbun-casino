import { jsonb, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

export const operators = pgTable(
  'operators',
  {
    id: serial('id').primaryKey(),
    name: text('name').unique().notNull(),
    apiKey: text('api_key').unique(),
    // Player-visible payment methods: CASH_APP and INSTORE_CASH.
    // NULL means unset. Seed backfills it.
    acceptedPayments: jsonb('accepted_payments').$type<string[]>(),
    // Daily Login Reward prizes in units (dollars).
    // NULL uses code defaults: 200 daily and 1000 on day 7.
    dailyLoginConfig: jsonb('daily_login_config').$type<OperatorDailyLoginConfig>(),
    // Catalogue slug featured as Game of the Week in the player rewards popup.
    // NULL means unset.
    gameOfWeekSlug: text('game_of_week_slug'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  () => ({}),
);

export type Operator = typeof operators.$inferSelect;

/** Per-operator Daily Login Reward prize config, stored as units (dollars). */
export type OperatorDailyLoginConfig = {
  dailyBonusUnits: number;
  day7BonusUnits: number;
};
