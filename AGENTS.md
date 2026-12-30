# Repository Guidelines

## Mandatory rule

**Read `docs/drzl/` (`llms.txt` and `llms-full.txt`) before any work or discussion involving `@justbun/shared`, the database (Drizzle schema, `drzl.config.ts`, `drzl:generate`, `drzl:check`), or `packages/api`.** This applies equally to answering questions, planning, reviewing, and editing, before proposing or making changes; these are the offline DRZL reference docs — consult them instead of web-searching DRZL.

## Project Overview

Bun-first TypeScript monorepo pairing the publishable `realtime` SSE/WebSocket library with the private **Cashflow.ts** application stack (`@cashflow/sdk`, DRZL-generated contracts, Hono/Bun server, Vue 3.6 Vapor client). `README.md` still describes it as the "realtime monorepo"; `CLAUDE.md` and `GLOSSARY.md` describe the Cashflow.ts layer.

**Current runtime reality:**
- `apps/server` is a skeleton — only `GET /`, `GET /api/health`, and a `/ws` echo upgrade are live (`packages/api/src/index.ts:38-62`). Generated `packages/api/src/gen/*` Hono routes and `UserService` are unwired placeholders (`Not implemented`).
- **No DB runtime exists.** `drizzle-orm` is a `@justbun/shared` dependency for schema definitions only; there is no DB connection, Drizzle client, or migration. `packages/shared/src/db/schema/index.ts` is drizzle-kit-only. The `DATABASE_URL`-gated connection is *planned* in `SSOT_USERS_ENDPOINT_PLAN.md` §2.
- **SDK auth is not wired into the app.** `createSdkAuth` is imported only by `examples/vue-vapor/vite.config.ts:5,15`. `packages/api/src/index.ts` has no auth middleware and its `/ws` is a raw echo (`{ type: 'echo', data }`), which `apps/client/src/App.vue:20-25` pipes into `sdk.createWebSocketAdapter().handleMessage(...)`. No typed event round-trips in `apps/*`, and `CashflowSocketAdapter.server` is not mounted (deferred by the plan).

## Architecture & Data Flow

**One schema set → generated contracts → three transports:**

```text
packages/shared/src/db/schema/{users,accounts,operators}/*.ts  (Drizzle leaf tables)
        │  drzl.config.ts (include: ['users'], columns.omit: ['passwordHash'])
        ▼
packages/shared/src/gen/arktype/   +   packages/api/src/gen/{hono,services}/
        │  packages/shared/scripts/generate-dto.ts  (DTO/wire policy)
        ▼
packages/shared/src/gen/{dto,events,wire}.ts  →  @justbun/shared/wire
        │  structural SdkContract (packages/sdk/src/vue/index.ts:35)
        ▼
createHttpClient (typed HTTP)  ·  createSseClient  ·  createWebSocketAdapter
```

- **No imports into `@justbun/shared` without explicit user approval.** The shared package must be self-contained: never import from `packages/api`, `@cashflow/sdk`, or other workspace packages into `packages/shared/src` or its generated files. External libraries already approved are `arktype` and `drizzle-orm`. Generate shared artifacts via `packages/shared/scripts/generate-dto.ts` instead of reaching into other packages; consumers import *from* shared (`@justbun/shared/wire`, `@justbun/shared/server`).
- **Browser/server isolation is deliberate.** `@justbun/shared` root (`packages/shared/src/index.ts`) exports **types only**; Drizzle tables/schemas live in `@justbun/shared/server` (`packages/shared/src/server.ts`); `packages/shared/src/db/schema/index.ts` is drizzle-kit-only (never import from app code). Never let Drizzle reach the browser bundle.
- **Auth boundary (design, not yet wired in `apps/*`):** `realtime` never stores users. `createSdkAuth({ verifyCredentials })` (`packages/sdk/src/server/auth.ts:73`) supplies one credential across HTTP, SSE, and WS (ADR `docs/adr/0001-sdk-owned-authentication.md`). `realtime` mints a `WeakSet`-branded `Authorized<P>` consumed by `CashflowEmitter.stream()` and `CashflowSocketAdapter.bindConnection()` — hand-built `Authorized` objects are rejected. `@cashflow/sdk` owns typed HTTP directly and uses `realtime` only for SSE/WS (ADR `docs/adr/0002-sdk-implements-http-directly.md`).
- **HTTP/WS runtime:** `apps/server/src/index.ts` → `createServer({ port, routes })` → Hono app + `Bun.serve` with a `/ws` echo upgrade. Extra routes are appended via `createServer({ routes })` or `app.on(method, path, ...)`.
- **Realtime transports:** SSE = `emitter.authorize()` → `stream({ authorized, callback })` → `ReadableStream<Uint8Array>` of `event:`/`data:`/`id:` frames, parsed incrementally by `CashflowClient` with `Last-Event-ID` resume and backoff. WS = ticket auth before upgrade (`bunWebSocketUpgrade`), branded connection bindings, per-event ACL, `id`-correlated RPC.

### Client-side realtime gotchas

Verified in `packages/realtime/README.md:200-237,626-654`:

- `reconnect` defaults to `false`; when enabled it **stops permanently** on HTTP `204`, any other `4xx`, `client.close()`, or a server `close` event. Resume sends `Last-Event-ID` on reconnect.
- A plain GET with no headers uses the browser's `EventSource`; headers, a non-GET method, or an initial `lastEventId` force the `fetch` path.
- `adapter.send` and `adapter.createMessage` are `async` — always `await` them.
- Malformed SSE JSON is never dispatched; it goes to `onInvalid` with a `malformed JSON` issue (otherwise `console.warn`). Invalid messages are dropped rather than dispatched.
- `MemoryTicketStore` is single-process only; tickets placed in URLs land in logs/history, so keep TTL short.

## Key Directories

| Path | Purpose |
| --- | --- |
| `apps/server/src/` | Bun HTTP/WS entry (`index.ts`, `PORT ?? 8080`) |
| `apps/client/src/` | Vue 3.6 Vapor app (`App.vue` fetches `/api/health`, connects `/ws`) |
| `packages/realtime/src/` | Core library: `auth.ts`, `validate.ts`, `builder.ts`, `client/`, `server/`, `websocket/`, `types/` |
| `packages/sdk/src/` | `contract.ts` (`defineContract`), `http.ts`, `vue/index.ts` (composables), `server/auth.ts` |
| `packages/shared/src/` | Drizzle `db/schema/`, generated `gen/{arktype,dto,events,wire}.ts`, browser-safe type barrel |
| `packages/api/src/` | Hono app + `Bun.serve` (`index.ts`) and generated `gen/` placeholders; no DB file |
| `packages/*/test/` | `bun:test` suites; no shared harness/fixtures dir |
| `docs/agents/`, `docs/adr/`, `GLOSSARY.md` | Issue workflow, triage labels, domain terminology, accepted ADRs |

`examples/vue-vapor/` is **outside root workspaces**; run and typecheck it explicitly (`bun run --cwd examples/vue-vapor dev` / `typecheck`). Its Vite config aliases `realtime`/`@cashflow/sdk` directly to workspace TS sources, wires `createSdkAuth`, and runs WS on a dedicated port because Vite owns HTTP upgrade for HMR.

## Development Commands

```bash
bun install
bun run dev:server          # bun --watch run src/index.ts in apps/server (:8080)
bun run dev:client          # Vite; proxies /api and /ws to PORT ?? 8080
bun run start:server
bun run build               # packages/realtime (unbuild → dist) + packages/sdk (typecheck)
bun run watch               # unbuild watch for packages/realtime
bun run typecheck           # tsc --noEmit for realtime, sdk, shared, api
bun run --cwd apps/client typecheck   # vue-tsc --noEmit (not in root typecheck)
bun run --cwd apps/server typecheck   # tsc --noEmit (not in root typecheck)
bun test                    # all packages/*/test/*.test.ts
bun run drzl:generate       # DRZL codegen + generate-dto.ts (after schema/policy changes)
bun run drzl:check          # generated-output freshness gate
```

**No lint or formatter script exists** (no ESLint/Biome/Prettier config), but `packages/realtime/src` contains `// biome-ignore` / `eslint-disable` comments — do not "clean them up". Follow the existing style: 2-space indent, semicolons, trailing commas, `import type` for type-only imports; `packages/realtime` uses double quotes, `@cashflow/sdk` and `apps/client` use single quotes.

## Common Tasks

- **New table or column:** add a leaf file under `packages/shared/src/db/schema/<domain>/` (or edit an existing one) → export from `packages/shared/src/db/schema/index.ts` (kit-only barrel) → add the table name to `drzl.config.ts` `include` → `bun run drzl:generate` → `bun run drzl:check`. Generated date-column nullability flows from Drizzle metadata; no generator edit needed for timestamps.
- **New wire event or DTO policy:** edit `eventPolicy` / `dtoPolicy` in `packages/shared/scripts/generate-dto.ts` (never `gen/`) → `bun run drzl:generate` → `bun run drzl:check`.
- **New HTTP endpoint:** write a hand-written Hono route **outside** `gen/` and mount it via `createServer({ routes })` or `app.on(...)`; validate with generated ArkType schemas.
- **New realtime event:** define via `CashflowEvents` / `defineEvent()` (`packages/realtime/src/builder.ts`); `close` and `error` are reserved names. Add its payload to `eventPolicy` in `generate-dto.ts` so the typed contract stays in sync.

## Code Conventions & Common Patterns

- **Construction/DI:** factories with injected option callbacks, not decorators or an IoC container: `createServer({ port, routes })`, `createSdk(contract, { baseUrl })`, `createSdkAuth({ verifyCredentials, now, ttlMs })`, `createHttpClient(contract, { fetchFn })`, `CashflowEmitter.init(events, { auth })`, `CashflowSocketAdapter.server(events, { auth })`. Vue DI uses `provide(SDK_KEY, sdk)` / `inject` with a module-level `currentSdk` fallback (`packages/sdk/src/vue/index.ts:52,164-177`). Generics `<T extends EventMap, P = unknown>` thread principal and event types end to end.
- **Naming:** `create*` factories, `Cashflow*` classes, static `.init()`/`.server()` constructors, `use*` Vue composables, `*Schema` for ArkType, `Insert*/Update*/Select*` for generated row schemas, `UPPER_SNAKE` constants, camelCase Drizzle properties → snake_case SQL columns. `gen/` files carry "do not edit" headers.
- **Error handling & security (fail-closed):** auth is mandatory — `CashflowEmitter.init` and `CashflowSocketAdapter.server` throw without `auth`. All auth failures return an identical generic `401 {"error":"unauthorized"}`; `Unauthorized.reason` stays server-side. A present `Authorization` header never falls back to cookie; SSE never accepts query-string credentials; for WS the query ticket wins over cookie, `Authorization` on upgrade is ignored, and a wrong-audience presentation burns the single-use ticket. On Bun WS upgrade, `open(ws)` must call `adapter.transferBinding(ws.data.__authRef, ws)`. Typed errors: `CashflowError`, `RequestTimeoutError`, `WebSocketClosedError`, `InvalidMessageError`, `OutgoingValidationError`, `HttpValidationError`, `HttpUnauthorizedError`. Outgoing validation throws before any wire write; inbound invalid messages go to `onInvalid` (or `console.warn`); `broadcast` uses `Promise.allSettled`; 401 is never auto-retried by the client.
- **Async/streaming:** `async`/`await`; `ReadableStream`/`TransformStream`; `AbortController` + abortable `sleep`; exponential backoff with jitter and `Retry-After`; ordered async validation queue (`packages/realtime/src/validate.ts:50-91`); promise-based RPC via `pendingRequests` map + timeout (default 30s); `onScopeDispose` for Vue cleanup; idempotent stream cleanup cancelling timers.
- **State:** Vue `ref` / `shallowRef` / `computed` (no Pinia). Realtime state is in-process `Map`s (`clients`, `bindings`, `pendingRequests`, `credentials`), listener `Set`s, and SSE `lastId`. `CashflowClient extends EventTarget` dispatches `CustomEvent('open'|'reconnect'|'close')`.
- **Glossary terms** (`GLOSSARY.md:5-30`): use *SDK*, *Contract*, *Credentials check*, *Credential*, *Event map*, *Principal*; avoid "wrapper", "session", "ticket" as generic synonyms for credential. `docs/agents/domain.md` requires flagging ADR conflicts explicitly.

## Important Files

- `package.json:6-22` — all root scripts and workspace list; `tsconfig.json:10-18` — path aliases (`realtime`, `realtime/client`, `realtime/server`, `realtime/websocket`, `@cashflow/sdk/*`)
- `drzl.config.ts` + `.drzl/manifest.json` — DRZL generators (`arktype`, `hono`, `service`), `columns` exclusion policy, and generated-file manifest
- `packages/shared/scripts/generate-dto.ts` — **sole wire DTO/params/contract generator**; `dtoPolicy`, `paramsPolicy`, `eventPolicy`, `httpPolicy`; date-column nullability derived from Drizzle metadata, rejects undeclared keys; emits a self-contained wire contract; `--check` exits 1 on stale output
- `packages/shared/src/db/schema/index.ts` — drizzle-kit-only barrel (never import from app code); `packages/shared/src/gen/wire.ts` and `packages/shared/src/gen/dto/user.ts` — `PublicUserSchema` (rejects undeclared keys, stringifies dates)
- `.github/workflows/publish.yml` — CI runs `bun run typecheck` only; `packages/realtime/dist` is the sole publishable artifact

## Runtime/Tooling Preferences

- **Bun for everything** (`bun install`, `bun test`, `bunx`, `bun --watch run`). `bun.lock` (lockfileVersion 2) is authoritative. Never use other package managers for workspace dependencies.
- TypeScript `strict`; `moduleResolution: "bundler"`; `allowImportingTsExtensions`; `noEmit` in workspace tsconfigs.
- **Do not hand-edit generated files** (`packages/api/src/gen/`, `packages/shared/src/gen/`). Change the Drizzle schema or `generate-dto.ts` policy, then `bun run drzl:generate` and `bun run drzl:check`.
- **No DB runtime:** `drizzle-orm` is schema-only in `@justbun/shared`; `packages/shared/src/db/schema/index.ts` is drizzle-kit-only; there is no `drizzle.config.ts`, `drizzle-kit`, or migration script (only `drzl.config.ts`). The `DATABASE_URL`-gated connection is planned in `SSOT_USERS_ENDPOINT_PLAN.md` §2. Since Bun auto-loads root `.env`, a future import-time gate must read `process.env.DATABASE_URL` at module load; never hardcode or print DB credentials.
- `apps/client/vite.config.ts:4,10-11` reads `process.env.PORT` for its `/api` and `/ws` proxy target; set `PORT` on the Vite process if the server is not on 8080.

## Issue Tracker & Triage

Issues and specs live at `adowning/cashflow.ts`, operated via `gh` (`docs/agents/issue-tracker.md`); "publish to the issue tracker" means `gh issue create`, and "fetch the relevant ticket" means `gh issue view <number> --comments`. **PRs as a request surface: no.** The five triage labels map 1:1 (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`; `docs/agents/triage-labels.md`). GitHub shares one number space between issues and PRs — resolve a bare `#42` with `gh pr view` then `gh issue view`. Wayfinder blocker edges need the blocker's numeric **database id** (`gh api repos/adowning/cashflow.ts/issues/<n> --jq .id`), not `#number` or `node_id`.

## Testing & QA

- **`bun:test` exclusively** — `packages/*/test/*.test.ts`. No Vitest/Jest, no `bunfig.toml`, no coverage runner or threshold, no fixture/helper directory, no DB/Redis service or seeding.
- Run `bun test` from root; scope with `bun test packages/realtime/test` or a single file. No env vars needed. Contract typing is checked by `@ts-expect-error` in `packages/api/test/typed-ws.test.ts:29`.
- **Hermetic fixtures:** inline `makeEmitter()` / `makeServerAdapter()` factories, hand-written `StandardSchemaV1` objects, injected `fetchFn` fakes, canned `publicUser` JSON, injected `now: () => now` for deterministic expiry. Integration tests mount on `Bun.serve({ port: 0 })` and stop with `server.stop(true)` in `afterAll`. Always restore monkeypatched globals in `finally`.
- Style: `describe`/`test`/`expect` from `bun:test`, `rejects.toThrow(/regex/i)` or `rejects.toBeInstanceOf`, explicit `if (!a.ok) throw ...` narrowing (`expect` is not a TS type guard). Cover happy path, missing/invalid credentials, malformed input, audience/IP mismatch, ticket replay/expiry, ACL denial, mid-connection expiry, and 401-no-retry. Avoid sub-50 ms sleeps; SSE read helpers use 150–250 ms deadline-bounded `Promise.race`.
- **Gates by change** (CI runs only `bun run typecheck`, which omits `apps/*` and all `test/` dirs except `packages/sdk`):

  | Change | Checks to run |
  | --- | --- |
  | Drizzle schema, `drzl.config.ts`, or `generate-dto.ts` policy | `bun run drzl:generate`, `bun run drzl:check`, `bun test` |
  | `packages/{realtime,sdk,shared,api}/src` | `bun run typecheck`, `bun test` |
  | Any `test/` file (type assertions) | `bunx tsc --noEmit -p tsconfig.json` |
  | `apps/client` | `bun run --cwd apps/client typecheck` |
  | `apps/server` | `bun run --cwd apps/server typecheck` |

- Documentation/stale-check caution: `README.md`, `.agents/skills/cashflow-ts-streaming/SKILL.md`, and `SSOT_USERS_ENDPOINT_PLAN.md` lag root `package.json` on build/typecheck scope, DB scripts, and `httpPolicy`; treat current config and code as authoritative.
