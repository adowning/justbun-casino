# realtime + Vue 3.6 Vapor example

A single-command example that streams typed Server-Sent Events from Vite's dev
(and preview) server into a Vue 3.6 Vapor SPA. All components opt into Vapor
compilation with `<script setup vapor>` and are mounted via `createVaporApp`.

## Run

From this directory:

```bash
bun install
bun run dev
```

Open the printed URL (default `http://localhost:5173`). The stream starts on
mount; `bun run build && bun run preview` serves the same SSE endpoints from the
preview server.

## What it demonstrates

- **`src/events.ts`** — one `CashflowEvents` map shared by server and client,
  including a `stream: true` event (`headline`) with `chunkSize: 1`.
- **`src/sse-server.ts`** — `CashflowEmitter` via a Vite middleware plugin:
  `retry`, `keepAlive`, event ids, replay from `Last-Event-ID`, `broadcast`,
  and `ondisconnect` cleanup.
- **`src/useCashflow.ts`** — a composable wrapping `CashflowClient` with
  `reconnect: true`, local persistence of `lastEventId`, and `onUnmounted`
  cleanup.
- **`src/App.vue`** — Vapor-only UI with reactive status, client count,
  broadcast form, and live event log.

Endpoints: `GET /api/events` (SSE) and `POST /api/broadcast` with
`{ "message": "…" }`.

`vite.config.ts` aliases `realtime`, `realtime/client`, and
`realtime/server` to `packages/realtime/src` so no prior build of the
library package is required. Modules loaded while Vite resolves its config
(`src/events.ts`, `src/sse-server.ts`) import that source relatively; client
code uses the `realtime/client` package specifier.

## API details worth copying

- `CashflowClient.stream()` silently returns until `.prepare('/api/events', { method: 'GET' })` has set a request URL.
- `deliver()` hands `.on()` handlers the parsed payload without a `type` field even though they are typed as `T[K]`, so `src/useCashflow.ts` tags each payload with its registered event name. On the plain-GET `EventSource` path the client also never dispatches `open`; the composable transitions to `live` on the first received event.
