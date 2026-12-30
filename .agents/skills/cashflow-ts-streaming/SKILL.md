---
name: cashflow-ts-streaming
description: Type-safe Server-Sent Events (SSE) and WebSocket communication using realtime library. Use when working with this codebase to: (1) Define typed event schemas with CashflowEvents builder, (2) Implement SSE streaming on server with CashflowEmitter, (3) Consume SSE streams on client with CashflowClient, (4) Handle WebSocket communication with CashflowSocketAdapter, (5) Implement request/response RPC patterns over WebSocket, (6) Work with chunked/streamed data events.
---

## Quick Reference

realtime provides three main components:
- `CashflowEvents` - Type-safe event schema builder
- `CashflowEmitter` - Server-side SSE streaming
- `CashflowClient` - Client-side SSE consumption
- `CashflowSocketAdapter` - WebSocket message handling with request/response support

## Event Definition

Define events using the builder pattern:

```typescript
import { CashflowEvents } from 'realtime';

const events = new CashflowEvents()
  .defineEvent('message', { message: 'Hello' })
  .defineEvent('data', { data: {} as { id: number; name: string } })
  .defineEvent('stream', { data: [] as string[], stream: true, chunkSize: 100 })
  // Request/response pattern with explicit response type
  .defineEvent('rpc.call', {
    data: {} as { method: string; params: unknown },
    response: {} as { result: unknown; error?: string }
  })
  // Runtime validation: `data` is inferred from the schema's output
  .defineEvent('job.run', {
    schema: z.object({ id: z.string(), priority: z.number() }),
    responseSchema: z.object({ ok: z.boolean() }) // optional, for request()
  })
  .build();
```

Reserved event types: `close`, `error` - do not define these.

`schema` and `responseSchema` accept any Standard Schema (zod, valibot, arktype; https://standardschema.dev). Events with a `schema` are validated at runtime in both directions, in every environment. Events without one are type-checked only.

## Server-Side SSE (CashflowEmitter)

```typescript
import { CashflowEmitter } from 'realtime/server';

// Authentication is mandatory: constructing without `auth` throws, and
// stream() requires the branded context from authorize().
const emitter = CashflowEmitter.init(events, {
  auth: {
    cookieName: 'session',                    // required, no default
    verify: (cred) => findUserByToken(cred.token), // Bearer or cookie -> principal | null
    principalKey: (p) => p.id,                // optional: identity for targeted sends
    canAccessEvent: (p, event) => p.plan === 'pro' || event !== 'premium',
    maxConnectionAgeMs: 15 * 60 * 1000,       // optional mid-connection expiry
    revalidate: (p) => sessionStillValid(p.id),
    onAuthFailure: (info) => metrics.inc('auth_failure', { reason: info.reason }), // never gets the token
    onAuthSuccess: (info) => logAudit(info.principal.id)
  }
});

// Authorize first (401 otherwise), then open the stream.
const authorized = await emitter.authorize(req);
if (!authorized.ok) return authorized.response;

const stream = emitter.stream({
  authorized,
  callback: async (emit, clientId, _lastId, principal) => {
    await emit('message', { message: 'Connected' });
    await emit('data', { data: { id: 1, name: 'test' } });
  },
  clientId: 'optional-custom-id',
  ondisconnect: (clientId, principal) => console.log(`${clientId} disconnected`)
});

return new Response(stream, { headers: emitter.headers() });

// Broadcast to all clients
await emitter.broadcast('message', { message: 'Update' });

// Send to specific client
await emitter.sendToClient('client-id', 'data', { data: { id: 2, name: 'specific' } });
```

Outgoing validation: `emit`, `broadcast`, `broadcastTo`, `sendToClient`, and `sendToPrincipal` check `data` against the event's `schema` before anything is written. Invalid data throws `OutgoingValidationError` (`.type`, `.issues`, `.data`) and nothing reaches the wire. Stream events are checked per chunk; chunks written before a bad one stay sent.

Resumable streams. All options are optional:

```typescript
const stream = emitter.stream({
  retry: 3000,            // ms; written once as `retry:` when the stream opens
  keepAlive: 15_000,      // ms; writes a `: keep-alive` comment so proxies keep the connection
  lastEventId: request.headers.get('Last-Event-ID'), // read it from the request yourself
  signal: request.signal,
  callback: async (emit, clientId, lastEventId) => {
    // lastEventId is undefined on a first connection; replay everything after it
    for (const entry of log.after(lastEventId)) {
      await emit('message', { message: entry.text }, entry.id); // 3rd arg = event id
    }
  }
});

await emitter.broadcast('message', { message: 'Update' }, 42);          // optional id
await emitter.sendToClient('client-id', 'message', { message: 'x' }, 43); // optional id
```

Event ids are `string | number` and may be non-ASCII: `stream()` decodes the `Last-Event-ID` header as UTF-8, so the callback gets the id as it was emitted. For `stream: true` events the id is written after the last chunk.

## Client-Side SSE (CashflowClient)

```typescript
import { CashflowClient } from 'realtime/client';

const client = CashflowClient.init(events, { reconnect: true });

client
  .prepare('http://localhost:3000/events', { method: 'GET' })
  .on('message', (data) => console.log(data.message))
  .on('data', (data) => console.log(data.id, data.name))
  .stream();

// Close connection
client.close();
// stream() can be called again after close()
```

Client options (all optional; reconnect is off by default):

```typescript
const client = CashflowClient.init(events, {
  reconnect: true,                       // or { initialDelay: 1000, maxDelay: 30_000 }
  lastEventId: savedId,                  // sent as Last-Event-ID on the first connection
  onInvalid: (type, issues, raw) => {},  // events that fail their schema; never dispatched
  credentials: 'include',                // send cookies (forces fetch path; prepare() overrides)
  onUnauthorized: () => refreshToken(),  // called once on 401; then call stream() again
  fetchFn: fetch,
  headers: { Authorization: 'Bearer ...' }
});

client.lastEventId; // read-only: id of the last event received; persist it to resume later
client.addEventListener('open', () => {});       // each successful connection
client.addEventListener('reconnect', (e) => {}); // (e as CustomEvent).detail = { attempt, delay, error }
client.addEventListener('close', () => {});      // stopped for good
```

Reconnect rules:
- Retries: network errors, 5xx, 429, and a stream that ends without a `close` event.
- Stops for good: HTTP 204, other 4xx, `client.close()`, the server's `close` event.
- Delay: `Retry-After` (429/503), else the server's `retry:` value, else exponential backoff with jitter, capped at `maxDelay`.
- Every reconnect sends `Last-Event-ID` (fetch path). A GET with no headers at all (none in `init()`, none in `prepare()`) uses the browser `EventSource`, which reconnects and resumes by itself; any header, another method or an initial `lastEventId` selects `fetch`.

The parser follows the WHATWG event-stream rules: CRLF/LF/CR line endings, `:` comments, `event`/`data`/`id`/`retry` fields, multiple `data:` lines joined with `\n`, default type `message`. Event data must be JSON.

## WebSocket Adapter (CashflowSocketAdapter)

Client mode (plain constructor) parses messages on an already-open socket:

```typescript
import { CashflowSocketAdapter } from 'realtime/websocket';

const adapter = new CashflowSocketAdapter(events, { debug: false });

// Register event handlers
adapter.on('message', (data) => console.log(data));
adapter.off('message', handler); // Unregister

// Handle incoming messages (call from ws.onmessage)
adapter.handleMessage(messageData);

// Send messages (async; rejects with OutgoingValidationError if data fails its schema)
await adapter.send('data', { data: { id: 1, name: 'test' } }, (msg) => ws.send(msg));
```

Server mode is gated: `CashflowSocketAdapter.server(events, { auth })`
requires ticket auth (URL query param or cookie, checked before upgrade,
single-use + audience-bound). Without `auth` it throws; unbound
connections are refused by every entry point. Upgrade helpers
(`bunWebSocketUpgrade` / `nodeWebSocketUpgrade`) authorize pre-upgrade and
bind under the request; move the binding onto the socket in `open(ws)`
with `adapter.transferBinding(ws.data.__authRef, ws)`. Every rejection
carries a server-side `reason` (`missing`, `malformed`, `invalid`,
`expired`, `reused`, `audience_mismatch`, `ip_mismatch`,
`claims_rejected`, `verifier_error`) on `Unauthorized.reason` and via the
optional `onAuthFailure`/`onAuthSuccess` hooks — the wire 401 stays generic
and hooks never receive the token. Client side: `connectWebSocket(url, {
queryParam, ticketProvider })` fetches a fresh ticket per (re)connect and
auto-reconnects; `await handle.opened`, then use `handle.socket`. See the
README "Authentication (mandatory)" section for the full flow (Heroku
ticket pattern: https://devcenter.heroku.com/articles/websocket-security).

Runtime validation (events with a `schema`):

```typescript
import { CashflowSocketAdapter, InvalidMessageError } from 'realtime/websocket';

const adapter = new CashflowSocketAdapter(events, {
  onInvalid: (type, issues, raw) => console.warn(type, issues, raw)
});
```

- `handleMessage()` validates `data` against the event's `schema`; an invalid message goes to `onInvalid` and is not dispatched. Without `onInvalid` it is logged with `console.warn`.
- `request()` validates the response against `responseSchema` (or `schema` when the event has neither `responseSchema` nor a `response` type) and rejects with `InvalidMessageError` (`.type`, `.issues`) when invalid.
- Handlers receive the schema's output. Async schemas are supported and arrival order is kept.
- `CashflowClient` does the same for the `data` field of incoming SSE events. Malformed SSE JSON also goes to `onInvalid`.
- Outgoing: `send()` and `request()` validate `data` before sending. Invalid data rejects with `OutgoingValidationError` and nothing is sent. `createMessage()` is async too.
- Binary/Blob frames and messages with an unknown `type` are not validated; they go to the raw `message` handler.

## WebSocket Request/Response Pattern

For RPC-style communication with automatic type inference:

```typescript
import {
  CashflowSocketAdapter,
  RequestTimeoutError,
  WebSocketClosedError
} from 'realtime/websocket';

// Events with explicit response types
const events = new CashflowEvents()
  .defineEvent('instance.spawn', {
    data: {} as { cwd: string },
    response: {} as { instanceId: string; status: 'created' | 'error' }
  })
  .build();

const adapter = new CashflowSocketAdapter(events);

// Route messages through adapter
ws.onmessage = (e) => adapter.handleMessage(e.data);
ws.onclose = () => adapter.clearPendingRequests();

// Make request - response type is inferred from event definition
const response = await adapter.request(
  'instance.spawn',
  { cwd: '/app' },
  (msg) => ws.send(msg),
  10000 // timeout in ms (default: 30000)
);
// response is typed as { instanceId: string; status: 'created' | 'error' }
```

Wire format for request/response:
```json
// Request (outgoing)
{ "type": "instance.spawn", "data": { "cwd": "/app" }, "id": "uuid" }

// Response (incoming) - server echoes back the id
{ "type": "instance.spawn", "data": { "instanceId": "123", "status": "created" }, "id": "uuid" }
```

## Key Types

```typescript
import { EventData, ResponseData, EmitPayload } from 'realtime';

// EventData<T, K> - Extract data type for receiving/handling
// ResponseData<T, K> - Extract response type for request() return value
// EmitPayload<T, K> - Extract payload type for emitting (excludes type/stream/chunkSize/schema/responseSchema)
// InvalidHandler - (type, issues, raw) => void, the `onInvalid` signature
// InvalidMessageError - thrown by request() for a response that fails its schema
// OutgoingValidationError - thrown for outgoing data that fails its schema (emit/broadcast/send/request)
```

## Project Structure

```
packages/realtime/
├── src/
│   ├── index.ts      # Main exports (CashflowEvents, types)
│   ├── builder.ts    # CashflowEvents builder class
│   ├── validate.ts   # Standard Schema validation (inbound reporting + outgoing checks)
│   ├── client/       # CashflowClient for SSE consumption
│   ├── server/       # CashflowEmitter for SSE streaming
│   ├── websocket/    # CashflowSocketAdapter for WebSocket
│   └── types/
│       ├── core.ts   # BaseEvent, EventMap, EventData, ResponseData
│       └── http.ts   # HTTPMethods type
└── test/             # Bun test suites
```

## Verification

Run `bun test` (suites in `packages/realtime/test/`, including
`packages/realtime/test/validation.test.ts`), then `bun run typecheck` and
`bun run build` from the monorepo root. Check important changes against a live
server too.

## Build and release

Build with: `bun run build` from the monorepo root (delegates to `packages/realtime`, uses unbuild)

Output goes to `packages/realtime/dist/` with separate entry points for `/client`, `/server`, `/websocket`.

Release by bumping the version in `packages/realtime/package.json` and pushing to main: `.github/workflows/publish.yml` typechecks, builds and publishes to npm when the registry does not have that version yet. A prerelease version (one containing `-`, such as `1.3.0-test.1` from `bun run bump:test`) is published under the `test` dist-tag; any other version becomes `latest`. The workflow is the only publisher.
