CREATE TYPE "public"."user_role" AS ENUM('player', 'admin', 'operator', 'cashier');--> statement-breakpoint
CREATE TYPE "public"."account_kind" AS ENUM('super_admin', 'distributor', 'sub_distributor', 'agent', 'cashier', 'player');--> statement-breakpoint
CREATE TYPE "public"."account_status" AS ENUM('pending_activation', 'active', 'locked', 'frozen', 'archived');--> statement-breakpoint
CREATE TYPE "public"."kyc_status" AS ENUM('not_required', 'pending', 'verified', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."two_fa_state" AS ENUM('not_configured', 'pending', 'enabled');--> statement-breakpoint
CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"operator_id" integer NOT NULL,
	"username" text NOT NULL,
	"account_id" integer,
	"email" text,
	"password_hash" text NOT NULL,
	"display_name" text,
	"role" "user_role" DEFAULT 'player' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"is_bot" boolean DEFAULT false NOT NULL,
	"chattiness" real,
	"banned_at" timestamp,
	"banned_until" timestamp with time zone,
	"ban_reason" text,
	"favorites" jsonb,
	"avatar" text,
	"referred_by_id" integer,
	"cashtag" text,
	"cashtag_name" text,
	"location" text,
	"gender" text,
	"age" integer,
	"is_incogninja" boolean DEFAULT false NOT NULL,
	"last_seen_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" serial PRIMARY KEY NOT NULL,
	"kind" "account_kind" NOT NULL,
	"parent_id" integer,
	"sign_in_name" text,
	"mobile_id" text,
	"password_hash" text,
	"pin_hash" text,
	"status" "account_status" DEFAULT 'pending_activation' NOT NULL,
	"kyc_status" "kyc_status" DEFAULT 'not_required' NOT NULL,
	"must_change_secret" boolean DEFAULT true NOT NULL,
	"two_fa_state" "two_fa_state" DEFAULT 'not_configured' NOT NULL,
	"totp_secret_cipher" text,
	"created_by_id" integer,
	"status_reason" text,
	"archived_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operators" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"api_key" text,
	"accepted_payments" jsonb,
	"daily_login_config" jsonb,
	"game_of_week_slug" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "operators_name_unique" UNIQUE("name"),
	CONSTRAINT "operators_api_key_unique" UNIQUE("api_key")
);
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_referred_by_id_users_id_fk" FOREIGN KEY ("referred_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_parent_id_accounts_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_created_by_id_accounts_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_users_operator_username" ON "users" USING btree ("operator_id","username");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_users_cashtag" ON "users" USING btree ("cashtag");--> statement-breakpoint
CREATE INDEX "idx_users_last_seen" ON "users" USING btree ("last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_accounts_sign_in_name_lower" ON "accounts" USING btree (lower("sign_in_name")) WHERE "accounts"."sign_in_name" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_accounts_mobile_id" ON "accounts" USING btree ("mobile_id") WHERE "accounts"."mobile_id" is not null;--> statement-breakpoint
CREATE INDEX "idx_accounts_parent" ON "accounts" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "idx_accounts_kind_status" ON "accounts" USING btree ("kind","status");