# Executable SSOT chain: real `GET /api/users/:id`

## Context

The chain `users` table → DRZL-generated ArkType → generated DTO → generated events/contract → typed WS is compile- and test-proven, but no runtime data flows through it: `usersRoutes`/`UserService` in `packages/api/src/gen/` are unmounted DRZL stubs and there is no DB connection or migration. This adds a DATABASE_URL-gated Drizzle Postgres connection + initial migration, extends the DTO generator with an `httpPolicy` that emits the `getUser` contract entry in generated `events.ts`, and mounts a hand-written Hono handler outside `src/gen/` returning `PublicUserSchema`-validated JSON. Zero hand-written schema/contract files; generated DRZL output stays untouched so `drzl:check` remains green. Auth and `CashflowSocketAdapter.server` remain deferred.

## Approach

### 1. Prepare an isolated real Postgres database and add Drizzle dependencies

Use the already-running local Postgres 17 container `onebun-casino-postgres-1` (confirmed healthy on `127.0.0.1:5432`, user/db `cashflow`, TCP 5432 reachable from host). Create a **separate database** `justbun_casino` so nothing touches that project's tables (`cashflow` already has `users`/`accounts`/`operators` with incompatible schemas). Never print or hardcode the password: source it from the container's env.

Run from the repo root (`/home/ash/Documents/justbun-casino`):

```bash
PG_PASS=$(docker inspect onebun-casino-postgres-1 --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^POSTGRES_PASSWORD=//p')
test -n "$PG_PASS"
docker exec -e PGPASSWORD="$PG_PASS" onebun-casino-postgres-1 psql -U cashflow -d cashflow -Atc "SELECT 1 FROM pg_database WHERE datname='justbun_casino'" | grep -q 1 \
  || docker exec -e PGPASSWORD="$PG_PASS" onebun-casino-postgres-1 psql -U cashflow -d cashflow -c "CREATE DATABASE justbun_casino"
printf 'DATABASE_URL=postgresql://cashflow:%s@127.0.0.1:5432/justbun_casino\n' "$PG_PASS" > .env
```

`.env` is already gitignored; never print it. Shell env does **not** persist between bash calls, so every later command needing Postgres starts (from the repo root) with:

```bash
export DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | cut -d= -f2-)" && test -n "$DATABASE_URL"
```

Install dependencies (Bun-native driver — `drizzle-orm/bun-sql` uses built-in `Bun.SQL`, so no `pg`/`postgres` driver package is added). Pin `drizzle-kit` to `0.31.11` to match `drizzle-orm@0.45.4` (unpinned latest may change the config API):

- Root `package.json` `devDependencies`: add `"drizzle-kit": "0.31.11"`.
- `packages/api/package.json` `dependencies`: add `"@justbun/shared": "workspace:*"` and `"drizzle-orm": "0.45.4"`.
- Run `bun install` from the repo root.

Create root `drizzle.config.ts`:

```ts
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: 'packages/shared/src/db/schema/index.ts',
  out: 'drizzle',
  dialect: 'postgresql',
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
});
```

`packages/shared/src/db/schema/index.ts` is the existing drizzle-kit-only barrel exporting `users`, `accounts`, `operators`; application code never imports it. Add root `package.json` scripts `"db:generate": "drizzle-kit generate"` and `"db:migrate": "bun packages/api/src/migrate.ts"`.

### 2. DATABASE_URL-gated connection and initial migration

Create `packages/api/src/db.ts`:

```ts
import { drizzle, type BunSQLDatabase } from 'drizzle-orm/bun-sql';
import { users } from '@justbun/shared/server';

export const schema = { users };
export type Db = BunSQLDatabase<typeof schema>;

// Gated at import time so importing @justbun/api without DATABASE_URL (bare
// bun test, typecheck, drzl:check) never opens a connection or throws.
const databaseUrl = process.env.DATABASE_URL;
export const db: Db | null = databaseUrl ? drizzle(databaseUrl, { schema }) : null;
```

Create `packages/api/src/migrate.ts`:

```ts
import { migrate } from 'drizzle-orm/bun-sql/migrator';
import { db } from './db';

if (!db) throw new Error('DATABASE_URL is required for db:migrate');
await migrate(db, { migrationsFolder: `${import.meta.dir}/../../../drizzle` });
await db.$client.close();
console.log('migrations applied');
```

Run from the repo root with `DATABASE_URL` loaded via the step 1 snippet:

```bash
bun run db:generate
```

Review the emitted `drizzle/0000_*.sql` (exact filename is chosen by drizzle-kit — read it, do not assume a hash): confirm it creates enum types `user_role`, `account_kind`, `account_status`, `kyc_status`, `two_fa_state`; tables `operators`, `accounts`, `users`; FKs `users.operator_id → operators.id`, `users.account_id → accounts.id`, `users.referred_by_id → users.id`, `accounts.parent_id/created_by_id → accounts.id`; and the unique/index declarations from the leaf schemas. Then apply:

```bash
bun run db:migrate
```

Reuse `migrate()` from `drizzle-orm/bun-sql/migrator` (already in `drizzle-orm@0.45.4`) rather than `drizzle-kit migrate`, so migrations use the exact same Bun.SQL connection and need no extra driver. `drizzle-kit generate` is the only migration generator; never hand-edit `drizzle/`.

### 3. Generate the `getUser` contract entry (policy-only)

Extend `packages/shared/scripts/generate-dto.ts` with an `httpPolicy` beside `dtoPolicy` and `eventPolicy`:

```ts
const httpPolicy = {
  getUser: {
    method: 'GET',
    path: '/api/users/:id',
    paramsSchema: 'UsersParamsSchema',
    paramsImport: '../../../api/src/gen/hono/users.ts',
    responseDto: 'user',
  },
} as const;
```

- Build the DTO import list for `events.ts` from the union of `eventPolicy` and `httpPolicy` `dto`/`responseDto` values (deduped, sorted), so `PublicUserSchema` is imported once.
- Build a separate deduped `paramsImport` import block (`import { UsersParamsSchema } from '../../../api/src/gen/hono/users.ts';`). The path was verified from `packages/shared/src/gen/` to resolve to `packages/api/src/gen/hono/users.ts`; it imports the **DRZL-generated** `UsersParamsSchema` (`type({ id: "string.numeric.parse" })`), not a hand-written copy.
- Emit `httpEntries` as `${name}: defineContract.http({ method: '${policy.method}', path: '${policy.path}', data: ${policy.paramsSchema}, response: ${publicSchemaName(policy.responseDto)} })`.
- Update `publicSchemaName`'s error message from `in eventPolicy` to `in dtoPolicy`.

The generated `packages/shared/src/gen/events.ts` becomes:

```ts
// Generated from DRZL row schemas by packages/shared/scripts/generate-dto.ts — do not edit.

import { defineContract } from '@cashflow/sdk';
import { UsersParamsSchema } from '../../../api/src/gen/hono/users.ts';
import { PublicUserSchema } from './dto/user';

export const events = { 'user:updated': defineContract.event({ data: PublicUserSchema }) } as const;

export const contract = defineContract({
  http: {
    getUser: defineContract.http({
      method: 'GET',
      path: '/api/users/:id',
      data: UsersParamsSchema,
      response: PublicUserSchema,
    }),
  },
  events,
});
```

`packages/shared/src/gen/wire.ts` already re-exports `./events`, so `@justbun/shared/wire` and all existing consumers pick up `contract.http.getUser` with no other edits. `UsersParamsSchema` uses `string.numeric.parse`, so `sValidator('param', UsersParamsSchema)` yields a numeric `id` in `c.req.valid('param')`.

Run `bun run drzl:generate` to write `events.ts`, then `bun run drzl:check` and `bun run typecheck`.

Update `packages/api/test/drzl-pilot.test.ts` first test to assert on the **generated** contract imported from `../../shared/src/gen/wire.ts` instead of the hand-rolled `defineContract({...})` literal there: `Object.keys(contract.http)` equals `['getUser']`, `contract.http.getUser.method === 'GET'`, `contract.http.getUser.path === '/api/users/:id'`, `contract.http.getUser.data === UsersParamsSchema`, `contract.http.getUser.response === PublicUserSchema`, and `Object.keys(contract.toEventMap())` equals `['user:updated']`. Remove the now-unused `defineContract` import from that test file.

### 4. Mount the hand-written runtime Hono handler

Create `packages/api/src/users.ts` (outside `src/gen/`, leaving generated `usersRoutes`/`UserService` stubs untouched and unmounted):

```ts
import { Hono } from 'hono';
import { sValidator } from '@hono/standard-validator';
import { eq } from 'drizzle-orm';
import { PublicUserSchema, users } from '@justbun/shared/server';
import { UsersParamsSchema } from './gen/hono/users.ts';
import { db } from './db';

export const usersHandler = new Hono()
  .get('/:id', sValidator('param', UsersParamsSchema), async (c) => {
    if (!db) return c.json({ error: 'database not configured' }, 503);
    const { id } = c.req.valid('param');
    const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!row) return c.json({ error: 'user not found' }, 404);
    const { passwordHash: _omitted, ...fields } = row;
    const payload = Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [
        key,
        value instanceof Date ? value.toISOString() : value,
      ]),
    );
    const validated = PublicUserSchema['~standard'].validate(payload);
    if ('issues' in validated) return c.json({ error: 'invalid user DTO' }, 500);
    return c.json(validated.value);
  });
```

Behaviour is exact: invalid/non-numeric id → 400 from `sValidator` before the handler; no `DATABASE_URL` → 503; missing row → 404; otherwise strip `passwordHash`, convert every `Date` column to an ISO string (so added date columns need no handler edit), validate with the generated `PublicUserSchema`, and return the validated value as 200 JSON. No hand-written schema or contract. `id=1.5` passes the generated numeric validation and matches no row → 404; add no integer check in the handler (the generated schema is the contract).

In `packages/api/src/index.ts`, add `import { usersHandler } from './users';` and `app.route('/api/users', usersHandler);` after `app.get('/api/health', ...)` and before `app.notFound(...)`. `createServer` already serves `app.fetch(req)` on port `PORT ?? 8080`, and root `cors` middleware applies to the mounted route.

### 5. Integration test against real Postgres

Create `packages/api/test/users-route.test.ts` importing `app` from `../src/index.ts`, `db` from `../src/db.ts`, `users` and `PublicUserSchema` from `@justbun/shared/server`, `operators` from `../../shared/src/db/schema/operators/operators.ts`, `contract` from `../../shared/src/gen/wire.ts`, and `eq` from `drizzle-orm`.

- Always-on tests: `contract.http.getUser` shape (`GET`, `/api/users/:id`, `UsersParamsSchema`, `PublicUserSchema`); `app.request('/api/users/1e5')` → 400 (param validation runs without DB).
- DB round-trip test gated with `test.skipIf(!process.env.DATABASE_URL)` (connection is captured at import time, so `DATABASE_URL` must be in the process env when `bun test` starts, not set inside the test body). Guard the top of the DB test with `if (!db) throw new Error('DATABASE_URL required')` after the skip (skipIf already guarantees it):
  - Insert an `operators` row (`name: 'test-operator-' + Date.now()`), then a `users` row with `operatorId`, unique `username`, `passwordHash: 'secret-test-hash'`, `displayName: 'Real User'`.
  - `app.request('/api/users/' + userId)` → 200; parse JSON; assert `PublicUserSchema['~standard'].validate(body)` has no `issues`; `body.username`, `body.displayName`, `body.id === userId`; `typeof body.createdAt === 'string'` and `!Number.isNaN(Date.parse(body.createdAt))`; `!('passwordHash' in body)`.
  - `app.request('/api/users/2147483647')` → 404 with `{ error: 'user not found' }`.
  - `afterAll`: delete the inserted user(s), then the inserted operator(s), then `await db.$client.close()`. No other test file queries the DB (`drzl-pilot.test.ts` imports only the generated stub routes, `typed-ws.test.ts` only the wire contract), so closing the shared client here is safe; any future DB-touching test file must remove this close or run in its own process.

### 6. Browser proof through the Vite proxy

Seed one known row (single-statement CTE, so the printed id is unambiguous — note the `$USER_ID` value and substitute that literal integer in the curl/browser steps):

```bash
export DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | cut -d= -f2-)" && test -n "$DATABASE_URL"
PG_PASS=$(docker inspect onebun-casino-postgres-1 --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^POSTGRES_PASSWORD=//p')
docker exec -e PGPASSWORD="$PG_PASS" onebun-casino-postgres-1 psql -U cashflow -d justbun_casino -Atc "DELETE FROM users WHERE username='browser-proof-user'"
docker exec -e PGPASSWORD="$PG_PASS" onebun-casino-postgres-1 psql -U cashflow -d justbun_casino -Atc "DELETE FROM operators WHERE name='justbun-browser-proof'"
USER_ID=$(docker exec -e PGPASSWORD="$PG_PASS" onebun-casino-postgres-1 psql -U cashflow -d justbun_casino -Atc "WITH op AS (INSERT INTO operators (name) VALUES ('justbun-browser-proof') RETURNING id) INSERT INTO users (operator_id, username, password_hash, display_name) SELECT id, 'browser-proof-user', 'secret-test-hash', 'Browser Proof' FROM op RETURNING id")
test -n "$USER_ID" && echo "seeded user id: $USER_ID"
```

Start two supervised background services, each in its own bash call beginning with the `DATABASE_URL` load snippet (`PORT=8080` on the Vite process is required: `vite.config.ts` reads `process.env.PORT` for the proxy target):

```bash
export DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | cut -d= -f2-)" && test -n "$DATABASE_URL" && PORT=8080 bun run --cwd apps/server start
```

```bash
cd apps/client && PORT=8080 bunx vite --port 5173
```

`apps/client/vite.config.ts` already proxies `/api` → `http://localhost:${PORT}` (`8080`). Check proxy with `curl -sS -i http://127.0.0.1:5173/api/users/<seeded-id>`. Then drive a real browser (`playwright-cli` or the eval `browser` tool): open `http://127.0.0.1:5173`, execute `const res = await fetch('/api/users/<seeded-id>'); const body = await res.json()` in page context, and assert `res.status === 200`, `body.username === 'browser-proof-user'`, `body.displayName === 'Browser Proof'`, ISO `body.createdAt`, and no `passwordHash` in `body`. Page load must show `Health: justbun-api ok: true` with no console errors — this also proves Vite resolves the generated `events.ts` → `UsersParamsSchema` import graph used by `apps/client/src/App.vue`.

## Critical files & anchors

- `packages/shared/scripts/generate-dto.ts` — `dtoPolicy`/`eventPolicy`, new `httpPolicy`, `events.ts` emitter; sole policy source for generated DTO/contract.
- `packages/shared/src/db/schema/users/users.ts` — `users` table + FKs to `operators`, `accounts`, and self; schema source for drizzle-kit and `PublicUserSchema`.
- `packages/api/src/gen/hono/users.ts` — DRZL-generated `UsersParamsSchema` (`string.numeric.parse`), imported by both generated contract and runtime handler; never edit.
- `packages/api/src/index.ts` — root `app` / `createServer`; mount point for `app.route('/api/users', usersHandler)`.
- `packages/api/src/db.ts` — DATABASE_URL-gated `Bun.SQL` Drizzle instance shared by handler, migration runner, and tests.

## Verification

Run from `/home/ash/Documents/justbun-casino`. Every command needing Postgres starts with `export DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | cut -d= -f2-)" && test -n "$DATABASE_URL"`. Each check maps to the step that produced it:

1. Step 2: `bun run db:generate` → emits `drizzle/0000_*.sql` + `drizzle/meta/`; inspect SQL for `CREATE TYPE` (5 enums), `CREATE TABLE` (`operators`, `accounts`, `users`), and the FK/index statements. `bun run db:migrate` → `migrations applied`; verify with `PG_PASS=$(docker inspect onebun-casino-postgres-1 --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^POSTGRES_PASSWORD=//p'); docker exec -e PGPASSWORD="$PG_PASS" onebun-casino-postgres-1 psql -U cashflow -d justbun_casino -Atc "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename"` → lists `accounts`, `operators`, `users`.
2. Step 3/4: `bun run drzl:check` → `Generated output is up to date.`; `bun run typecheck` → exits 0; `bun test` (with `DATABASE_URL` loaded) → all tests pass, including the updated generated-contract assertion and the DB round-trip `GET /api/users/:id` test (confirm it ran, not skipped).
3. Baseline without env: Bun auto-loads root `.env`, so merely unsetting the variable is not enough — `mv .env .env.hidden; env -u DATABASE_URL bun test; rc=$?; mv .env.hidden .env; test $rc -eq 0` → passes with only the DB round-trip test skipped (proves gating); `bun run typecheck` → exits 0.
4. Step 6: `curl -sS -i http://127.0.0.1:5173/api/users/<seeded-id>` → `HTTP/1.1 200 OK` + public user JSON with ISO dates and no `passwordHash`; real browser page-context `fetch('/api/users/<seeded-id>')` → same JSON, `Health: justbun-api ok: true`, zero console errors. Also call `http://127.0.0.1:5173/api/users/1e5` → 400 and `/api/users/2147483647` → 404 through the proxy.

## Assumptions & contingencies

- Isolated DB is created inside the existing local `onebun-casino-postgres-1` container as database `justbun_casino` (reusing its `cashflow` role/password via `$PG_PASS`), rather than starting a second Postgres container. If that container is absent when executing, start `postgres:17-alpine` locally on `127.0.0.1:55432` with a password from the shell environment and set `DATABASE_URL` accordingly; all subsequent steps are unchanged.
- Generated `events.ts` imports `UsersParamsSchema` from `../../../api/src/gen/hono/users.ts`. Vite 8's `.js`→`.ts` resolution and browser compatibility of Hono/ArkType are expected to cover the generated Hono `.js` specifier; the browser proof in step 6 is the gate. If Vite fails to resolve that import, keep `UsersParamsSchema` generated (no hand-written schema) by having `generate-dto.ts` additionally emit `packages/shared/src/gen/params.ts` containing `export const UsersParamsSchema = type({ id: 'string.numeric.parse' });` (derived from `httpPolicy` param expression `'string.numeric.parse'`), point `httpPolicy.paramsImport` at `'./params'`, regenerate, and re-run step 6.
