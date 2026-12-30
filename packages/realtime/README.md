![00171-1636846244](https://github.com/Bewinxed/cashflow.ts/assets/9145989/091aba33-d05b-496e-a44b-aa59e9ff469d)

# realtime. Composable, typesafe SSE and WebSocket events

[![License](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-4.3.5-blue.svg)](https://www.typescriptlang.org/)
[![npm](https://img.shields.io/npm/v/realtime)](https://www.npmjs.com/package/realtime)

realtime is a powerful library for handling both Server-Sent Events (SSE) and WebSockets in TypeScript. It allows you to build a common interface for events, then use it consistently on both server and client sides, with full type safety.
Compatible with express-like backends, modern frontend frameworks, and WebSocket implementations.

## Features

- 💡 Easy-to-use API for defining, emitting, and handling events
- 🔄 Opt-in reconnection with backoff, `Retry-After` and resume via `Last-Event-ID`
- ✅ Optional runtime validation with any [Standard Schema](https://standardschema.dev) library (zod, valibot, arktype, ...)
- 📜 Spec-compliant event-stream parsing (multi-line data, comments, CRLF/LF/CR, split UTF-8)
- 🔌 Works with various HTTP methods and supports custom headers, body, etc.
- 🛠️ Type-safe event handlers and payload definitions
- 🚀 Streamlined setup for both server and client sides
- 🧩 Unified API for both SSE and WebSockets
- 💻 Environment-agnostic WebSocket adapter
- 📊 Chunking support for stream-based events
- 🌐 Built-in proper cleanup and lifecycle management

## Installation

```bash
npm install realtime
# or
yarn add realtime
# or
pnpm add realtime
# or
bun add realtime
```

## Usage

### Define your event map


Use the `CashflowEvents` class to define your event structure:

```typescript
import { CashflowEvents } from 'realtime';

const events = new CashflowEvents()
  .defineEvent('ping', {
    message: 'pong'
  })
  .defineEvent('payload', {
    data: [
      { id: 1, name: 'Alice' },
      { id: 2, name: 'Bob' }
    ],
    stream: true,
    chunk_size: 100 // Optional: customize chunk size for streamed events
  })
  .build();
```

### On the server (SSE)

Use `CashflowEmitter` to set up the server-side event emitter:

```typescript
import { CashflowEmitter } from 'realtime/server';
import { events } from './events';

const emitter = CashflowEmitter.init(events);

// Example with a standard web server
function handleSSE(req, res) {
  const stream = emitter.stream({
    callback: async (emit, clientId) => {
      console.log(`Client ${clientId} connected`);
      
      // Emit single events
      await emit('ping', { message: 'pong' });
      
      // Emit streamed events (will be automatically chunked)
      const largeDataset = Array.from({ length: 1000 }, (_, i) => ({ id: i, value: `Item ${i}` }));
      await emit('payload', largeDataset);
      
      // You can access the client ID that was generated or provided
      console.log(`Finished initial events for client ${clientId}`);
    },
    clientId: 'custom-id-123', // Optional: set a custom client ID
    ondisconnect: (clientId) => {
      console.log(`Client ${clientId} disconnected`);
    },
    signal: request.signal // Optional: link to an AbortSignal
  });

  return new Response(stream, {
    headers: emitter.headers()
  });
}

// Later, you can broadcast to all clients
await emitter.broadcast('update', { message: 'System update completed' });

// Or send to a specific client
await emitter.sendToClient('custom-id-123', 'private', { message: 'Just for you' });

// Get all connected clients
const clients = emitter.getConnectedClients();
console.log(`${clients.length} clients connected`);

// Disconnect a specific client
await emitter.disconnectClient('custom-id-123');
```

#### Event ids, replay, retry and keep-alive

Give events an id and a reconnecting client tells you where it stopped. All of these are optional:

```typescript
function handleSSE(request: Request) {
  const stream = emitter.stream({
    // Sent once as `retry: 3000`: how long clients wait before reconnecting
    retry: 3000,
    // Writes a comment line every 15s so proxies keep an idle connection open
    keepAlive: 15_000,
    // The id of the last event this client received, if it is reconnecting
    lastEventId: request.headers.get('Last-Event-ID'),
    signal: request.signal,
    callback: async (emit, clientId, lastEventId) => {
      // Replay what the client missed, then carry on live
      for (const entry of log.after(lastEventId)) {
        // Third argument: the event id, written as an `id:` line
        await emit('ping', { message: entry.text }, entry.id);
      }
    }
  });

  return new Response(stream, { headers: emitter.headers() });
}

// broadcast() and sendToClient() take the same optional id
await emitter.broadcast('ping', { message: 'pong' }, 42);
```

| `stream()` option | Type | What it does |
| --- | --- | --- |
| `retry` | `number` (ms) | Written once as a `retry:` field when the stream opens. |
| `lastEventId` | `string \| null` | The request's `Last-Event-ID` header, as received. Decoded as UTF-8 and passed to `callback` as its third argument (`undefined` when absent). |
| `keepAlive` | `number` (ms) | Interval at which a `: keep-alive` comment is written. Clients ignore it. |

Ids are strings or numbers, and may contain non-ASCII characters: pass the `Last-Event-ID` header to `stream()` as you received it and the callback gets the id exactly as it was emitted. For a `stream: true` event the id is written after the last chunk, so a client that lost the connection halfway asks for the event again.

### On the client (SSE)

Use `CashflowClient` to set up the client-side event listener:

```typescript
import { CashflowClient } from 'realtime/client';
import { events } from './events';

const client = CashflowClient.init(events, {
  reconnect: true, // Optional: enable automatic reconnection
  // Called once on a 401 (the client never retries 401s by itself):
  // refresh your token here, then call stream() again.
  onUnauthorized: async () => {
    await refreshAccessToken();
  }
});

client
  .prepare('http://localhost:3000/events', {
    method: 'GET',
    headers: {
      // The credential for the server's verify(). See Authentication below.
      'Authorization': `Bearer ${getAccessToken()}`
    }
    // Or send cookies instead: credentials: 'include'
  })
  .on('ping', (data) => {
    console.log('Ping received:', data.message);
  })
  .on('payload', (data) => {
    // For streamed events, this will be called with each chunk
    console.log('Payload chunk received:', data);
  })
  .on('close', () => {
    console.log('Server closed the connection');
  })
  .stream();

// To close the connection manually
client.close();

// stream() can be called again after close()
client.stream();
```

#### Reconnecting and resuming

Reconnection is off by default. Turn it on with `reconnect: true`, or pass the backoff limits:

```typescript
const client = CashflowClient.init(events, {
  reconnect: { initialDelay: 1000, maxDelay: 30_000 }, // these are the defaults
  // Resume across page reloads: start from the id you saved last time
  lastEventId: localStorage.getItem('lastEventId') ?? undefined
});

client.addEventListener('open', () => console.log('connected'));
client.addEventListener('reconnect', (event) => {
  const { attempt, delay, error } = (event as CustomEvent).detail;
  console.log(`reconnecting in ${delay}ms (attempt ${attempt})`, error);
});
client.addEventListener('close', () => console.log('stopped for good'));

client.on('ping', () => {
  // Read-only: the id of the last event received
  localStorage.setItem('lastEventId', client.lastEventId);
});
```

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `reconnect` | `boolean \| { initialDelay?, maxDelay? }` | `false` | Retry after a dropped connection. |
| `lastEventId` | `string` | `''` | Sent as `Last-Event-ID` on the first connection. |
| `onInvalid` | `(type, issues, raw) => void` | warns | Receives events that fail their schema (see [Runtime validation](#runtime-validation)). |
| `fetchFn` | `typeof fetch` | `fetch` | Custom fetch implementation. |
| `headers` | `Record<string, string>` | none | Sent with every request. |

With `reconnect` on:

- **Retried:** network errors, `5xx` and `429` responses, and a stream that ends without a `close` event.
- **Not retried:** HTTP `204`, any other `4xx`, `client.close()`, and the server's `close` event.
- **Delay:** `Retry-After` on a `429` or `503`; otherwise the server's `retry:` value if it sent one; otherwise exponential backoff with jitter from `initialDelay` up to `maxDelay`.
- **Resume:** every reconnect sends the last received event id as the `Last-Event-ID` header, so the server can replay from there.

A plain `GET` with no headers at all (neither in `init()` nor in `prepare()`) uses the browser's `EventSource`, which reconnects and sends `Last-Event-ID` by itself. Requests with headers, another method, or an initial `lastEventId` use `fetch`, because `EventSource` cannot send them. The parser follows the [WHATWG event-stream rules](https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation): CRLF, LF or CR line endings, `:` comments, `event` / `data` / `id` / `retry` fields, several `data:` lines joined with a newline, and `message` as the default event type.

### WebSocket support

realtime also includes an environment-agnostic WebSocket adapter that can be used with any WebSocket implementation. Server-side adapters are gated. See [Authentication](#authentication-mandatory) above for the full ticket flow. The shape is:

```typescript
import { CashflowEvents } from 'realtime';
import {
  CashflowSocketAdapter,
  MemoryTicketStore,
  createTicketAuth,
  bunWebSocketUpgrade
} from 'realtime/websocket';

// Define your events
const events = new CashflowEvents()
  .defineEvent('message', { data: '' as string | Uint8Array })
  .defineEvent('notification', { data: { id: 0, text: '' } })
  .build();

// Server-mode adapter: ticket auth is mandatory (query param or cookie).
const ticketAuth = createTicketAuth<{ id: string }>({
  store: new MemoryTicketStore(),
  audience: 'notifications',
  queryParam: 'ticket',
  cookieName: 'ws_ticket',
  ttlMs: 30_000
});
const socketAdapter = CashflowSocketAdapter.server(events, {
  auth: ticketAuth.asAuthOptions(),
  debug: true
});

// Register event handlers
socketAdapter.on('message', (data) => {
  console.log(`Received message: ${typeof data === 'string' ? data : 'binary data'}`);
});

socketAdapter.on('notification', (data) => {
  console.log(`Notification #${data.id}: ${data.text}`);
});

// Example using with Bun's WebSocket server
const server = Bun.serve({
  port: 3000,
  async fetch(req, server) {
    // Authorize BEFORE upgrading: a bad/missing ticket gets a 401.
    const refused = await bunWebSocketUpgrade(req, server, socketAdapter);
    if (refused) return refused;
    return new Response('Expected a WebSocket connection', { status: 400 });
  },
  websocket: {
    async message(ws, message) {
      // Process incoming messages with the adapter (gated per connection)
      socketAdapter.handleMessage(message, ws);

      // Send a message using the adapter (rejects if the data fails its schema)
      await socketAdapter.send('notification',
        { id: 1, text: 'Message received!' },
        (msg) => ws.send(msg),
        ws
      );
    },
    open(ws) {
      // Move the pre-upgrade binding onto the socket (no re-verify).
      socketAdapter.transferBinding(ws.data.__authRef, ws);
      console.log('Client connected');
    },
    close(ws, code, reason) {
      console.log(`Client disconnected: ${code} - ${reason}`);
      // Clean up pending requests and the auth binding on close
      socketAdapter.clearPendingRequests(ws);
    }
  }
});
```

### Request/response pattern (RPC-style)

The WebSocket adapter supports RPC-style request/response semantics using the `request()` method. You can define both request (`data`) and response types in your event definitions:

```typescript
import { CashflowEvents } from 'realtime';
import {
  CashflowSocketAdapter,
  RequestTimeoutError,
  WebSocketClosedError
} from 'realtime/websocket';

// Define events with explicit request (data) and response types
const events = new CashflowEvents()
  .defineEvent('instance.spawn', {
    data: {} as { cwd: string; model?: string },
    response: {} as { instanceId: string; status: 'created' | 'error' }
  })
  .defineEvent('task.execute', {
    data: {} as { taskId: string; params: Record<string, unknown> },
    response: {} as { result: unknown; executionTime: number }
  })
  // Events without explicit response fall back to data type
  .defineEvent('ping', {
    data: {} as { timestamp: number }
  })
  .build();

const adapter = new CashflowSocketAdapter(events);

// Using with a WebSocket client
const ws = new WebSocket('ws://localhost:3000');

ws.onmessage = (event) => {
  // Route all incoming messages through the adapter
  adapter.handleMessage(event.data);
};

ws.onclose = () => {
  // Clean up pending requests when connection closes
  adapter.clearPendingRequests();
};

// Make an RPC-style request - response type is automatically inferred!
async function spawnInstance(cwd: string) {
  try {
    const response = await adapter.request(
      'instance.spawn',
      { cwd },
      (msg) => ws.send(msg),
      10000 // 10 second timeout (default: 30000ms)
    );
    // response is typed as { instanceId: string; status: 'created' | 'error' }
    console.log('Instance spawned:', response.instanceId);
    console.log('Status:', response.status);
    return response;
  } catch (error) {
    if (error instanceof RequestTimeoutError) {
      console.error(`Request timed out after ${error.timeout}ms`);
    } else if (error instanceof WebSocketClosedError) {
      console.error('Connection closed while waiting for response');
    }
    throw error;
  }
}

// Multiple concurrent requests are supported
const [instance1, instance2] = await Promise.all([
  adapter.request('instance.spawn', { cwd: '/app1' }, (msg) => ws.send(msg)),
  adapter.request('instance.spawn', { cwd: '/app2' }, (msg) => ws.send(msg))
]);
// Both are typed as { instanceId: string; status: 'created' | 'error' }
```

#### Wire format

The `request()` method adds a unique `id` field to outgoing messages for correlation:

```typescript
// Outgoing request
{ "type": "instance.spawn", "data": { "cwd": "/app" }, "id": "abc123" }

// Server should echo back the same id in the response
{ "type": "instance.spawn", "data": { "instanceId": "inst-1", "status": "created" }, "id": "abc123" }
```

Messages without an `id` field (or with an unrecognized `id`) are dispatched to regular event handlers as before.

## Authentication (mandatory)

Authentication is not optional: an emitter or WebSocket server adapter cannot
be constructed without `auth`, an SSE stream cannot open without a verified
context from `emitter.authorize()`, and a server-mode WebSocket adapter
refuses every connection that was never authorized. There is no opt-out flag.
The library never stores users or sessions. Your app supplies a `verify`
function (or a ticket store) and the library extracts credentials, calls it,
and gates everything on the result. Query-string credentials are never
accepted for SSE.

### SSE: Bearer or cookie

```typescript
import { CashflowEmitter } from 'realtime/server';

type Principal = { id: string; plan: 'free' | 'pro' };

const emitter = CashflowEmitter.init(events, {
  auth: {
    cookieName: 'session', // required, no default
    verify: async (cred) => {
      // cred is { kind: 'bearer', token } or { kind: 'cookie', token }
      const user = await db.findUserByToken(cred.token);
      return user ? { id: user.id, plan: user.plan } : null; // null/throw -> 401
    },
    // Optional per-event ACL. Return true to allow an event for a principal.
    canAccessEvent: (principal, event) =>
      principal.plan === 'pro' || event !== 'premium_metric',
    // Optional: disconnect connections older than this (ms), optionally kept
    // alive when revalidate() returns true.
    maxConnectionAgeMs: 15 * 60 * 1000,
    revalidate: (principal) => db.sessionStillValid(principal.id)
  }
});

export async function GET(req: Request) {
  const authorized = await emitter.authorize(req);
  if (!authorized.ok) return authorized.response; // generic 401, nothing leaks

  return new Response(
    emitter.stream({
      authorized,
      lastEventId: req.headers.get('Last-Event-ID'),
      callback: async (emit, clientId, _lastId, principal) => {
        await emit('ping', { message: `hello ${principal.id}` });
      }
    }),
    { headers: emitter.headers() }
  );
}
```

Rules worth knowing:

- **Precedence:** a present `Authorization` header (even malformed) wins over
  the cookie and never falls back to it. A rejected bearer is a 401, not a
  cookie retry.
- **401s are generic:** `{"error":"unauthorized"}` with
  `WWW-Authenticate: Bearer` and `Cache-Control: no-store`. Verifier errors
  are logged server-side only. For observability, every rejection carries a
  server-side `reason` (`missing` | `malformed` | `invalid` | `expired` |
  `reused` | `audience_mismatch` | `ip_mismatch` | `claims_rejected` |
  `verifier_error`) on `Unauthorized.reason` and via the optional
  `auth.onAuthFailure(info)` / `auth.onAuthSuccess(info)` hooks. Neither
  hook ever receives the credential token, and the reason never reaches
  the wire.
- **Principals are stored per connection:** `getPrincipal(clientId)`,
  `listConnections()`, `sendToPrincipal(principal, …)`,
  `broadcastTo(predicate, …)`, `disconnectByPrincipal(principal)`.
  Principals compare with `Object.is` unless you set
  `auth.principalKey` (e.g. `(p) => p.id`).
- **Cookie auth on non-GET requests** relies on your cookie's `SameSite`
  attribute (`Lax`/`Strict` recommended). Use the `serializeCookie` /
  `clearCookie` helpers (from `realtime/server` or `realtime`) for
  secure defaults: `HttpOnly; Secure; SameSite=Lax; Path=/`.
- **Mid-connection expiry:** connections are not re-verified continuously.
  With `maxConnectionAgeMs` they are disconnected at that age unless
  `revalidate` keeps them alive.
- **Client:** send `Authorization` via `prepare()` headers, or cookies via
  `credentials: 'include'` (config or `prepare()`). Either forces the fetch
  path (EventSource cannot send them). On 401 the client dispatches an
  `'unauthorized'` event and calls `onUnauthorized` once. It never retries
  a 401 automatically.

### WebSocket: tickets in the URL (or a cookie)

Browsers cannot set `Authorization` on a WebSocket handshake, and the
protocol has no built-in auth. Following
[Heroku's WebSocket Security guide](https://devcenter.heroku.com/articles/websocket-security),
realtime uses ticket-based authentication. Your HTTP server mints a
short-lived, single-use, audience-bound ticket (recording the user, the
client IP, and a timestamp), and the client presents it at handshake as a
URL query parameter (or as a cookie). The ticket is checked **before the
upgrade completes**; a reused, expired, wrong-audience, or IP-mismatched
ticket is refused with a 401 and no message is ever dispatched.

```typescript
import {
  CashflowSocketAdapter,
  MemoryTicketStore,
  createTicketAuth,
  bunWebSocketUpgrade
} from 'realtime/websocket';

const ticketAuth = createTicketAuth<{ id: string }>({
  store: new MemoryTicketStore(), // single-process; swap in Redis/DB for fleets
  audience: 'chat',                // tickets are bound to this audience
  queryParam: 'ticket',            // ?ticket=… in the WebSocket URL
  cookieName: 'ws_ticket',         // …or this cookie when the param is absent
  ttlMs: 30_000,                   // keep short
  ipBinding: 'strict'              // ticket must come back from the issuing IP
});

const adapter = CashflowSocketAdapter.server(events, {
  auth: ticketAuth.asAuthOptions()
});

// 1. Ticket endpoint, behind your normal login/session check.
app.post('/ws-ticket', async (req) => {
  const user = await currentUser(req); // your auth, however you do it
  if (!user) return new Response('unauthorized', { status: 401 });
  const { ticket } = await ticketAuth.issueTicket({ id: user.id }, { ip: clientIp(req) });
  return Response.json({ ticket }, {
    headers: { 'Set-Cookie': ticketAuth.ticketCookieHeader(ticket) }
  });
});

// 2. WebSocket endpoint. Authorize before upgrade.
const server = Bun.serve({
  async fetch(req, srv) {
    if (new URL(req.url).pathname === '/ws') {
      const refused = await bunWebSocketUpgrade(req, srv, adapter, { ip: clientIp(req) });
      if (refused) return refused; // 401. The upgrade never happened.
      return undefined;
    }
    return new Response('expected a WebSocket', { status: 400 });
  },
  websocket: {
    open(ws) {
      // Move the pre-upgrade binding onto the socket (no re-verify).
      adapter.transferBinding(ws.data.__authRef, ws);
    },
    message(ws, message) { adapter.handleMessage(message, ws); },
    close(ws) { adapter.clearPendingRequests(ws); }
  }
});
```

On the client, use a ticket provider. It is called before every
(re)connect so each attempt presents a fresh single-use ticket:

```typescript
import { connectWebSocket, buildWebSocketUrl } from 'realtime/websocket';

const handle = await connectWebSocket('wss://example.com/ws', {
  queryParam: 'ticket',
  ticketProvider: async () => {
    const res = await fetch('/ws-ticket');
    return (await res.json()).ticket;
  },
  params: { room: 42 } // extra variable params, rebuilt per attempt
});
await handle.opened;                 // resolves once the socket is open
handle.socket.send(...);              // current socket (swaps on reconnect)
handle.addEventListener('message', (e) => console.log(e.data));
handle.close();

// One-shot, no reconnect: pass a static ticket and reconnect: false.
// Manual URL building stays available: buildWebSocketUrl(url, { ticket, queryParam: 'ticket' })
```

Notes:

- **Transport of the ticket:** query parameter first; the cookie is consulted
  only when the parameter is absent (a rejected query ticket never falls
  back). `Authorization` headers on upgrades are ignored.
- **Audience binding:** a ticket minted for `chat` cannot be redeemed at
  `admin`, and presenting it to the wrong audience burns it (single-use).
- **Revocation:** `adapter.deauthorize(ref)` drops a binding and revokes
  its ticket; `adapter.disconnectByPrincipal(principal)` closes matching
  sockets with code 4401.
- Caveats. Tickets in URLs land in logs and history, so keep TTLs short
  and scrub logs. `Origin` is advisory only and never counts as authentication.
  Check it in `verifyClaims` if you want defense in depth. Prefer `wss://`.
  Browsers cannot read a failed handshake's 401. Listen for `error`/`close`.
- **Node `ws`:** `nodeWebSocketUpgrade(req, socket, head, adapter, { handleUpgrade })`
  does the same pre-upgrade check and writes the 401 itself.
- Client-mode adapters (`new CashflowSocketAdapter(events)`) are unchanged
  and parse messages on already-open sockets.

## Runtime validation

Types alone do not check what arrives over the wire. Give an event a `schema` from any [Standard Schema](https://standardschema.dev) library and incoming data is validated before your handler runs. The event's `data` type is inferred from the schema's output, so you do not write it twice.

```typescript
import { CashflowEvents } from 'realtime';
import { CashflowClient } from 'realtime/client';
import { CashflowSocketAdapter, InvalidMessageError } from 'realtime/websocket';
import { z } from 'zod';

const events = new CashflowEvents()
  .defineEvent('job.run', {
    schema: z.object({ id: z.string(), priority: z.number() }),
    // Optional: validates the response to request()
    responseSchema: z.object({ ok: z.boolean() })
  })
  // Events without a schema behave exactly as before
  .defineEvent('ping', { message: 'pong' })
  .build();

// SSE client: validates the `data` of each incoming event
const client = CashflowClient.init(events, {
  onInvalid: (type, issues, raw) => console.warn(type, issues, raw)
});
client.on('job.run', (event) => event.data.priority); // number

// WebSocket adapter: validates handleMessage() data and request() responses
const adapter = new CashflowSocketAdapter(events, {
  onInvalid: (type, issues, raw) => console.warn(type, issues, raw)
});
adapter.on('job.run', (data) => data.priority); // number
```

- An invalid message is never dispatched. It goes to `onInvalid(type, issues, raw)`, where `issues` are the schema's issues and `raw` is the message as received. Without `onInvalid` it is logged with `console.warn`.
- `request()` rejects with `InvalidMessageError` (which carries `type` and `issues`) when the response is invalid.
- A response is checked by `responseSchema`. If the event has no `responseSchema` and no `response` type, it is checked by `schema`.
- Handlers receive the schema's output, so transforms and defaults apply.
- Schemas may validate asynchronously. Messages are still dispatched in the order they arrived.
- Validation always runs when an event has a `schema`, in every environment. There is no dev-only switch.

### Outgoing validation

Outgoing `data` is validated against the event's `schema` before anything is written. Invalid data **throws** `OutgoingValidationError` (with `type`, `issues`, `data`) and nothing reaches the wire.

| Call | Checked against | On invalid |
| --- | --- | --- |
| `emitter.sendToClient` / `sendToPrincipal` / `broadcast` / `broadcastTo` | `schema` | throws (rejects) |
| `emit` inside `stream({ callback })` | `schema` | throws |
| Stream events (`stream: true`) | `schema`, per chunk | throws; chunks already written stay sent |
| `adapter.send` / `adapter.createMessage` | `schema` | rejects |
| `adapter.request` | `schema` | rejects; nothing is sent, pending request removed |

- The payload sent is the schema's output, so transforms and defaults apply on both sides.
- `adapter.send` and `adapter.createMessage` are now `async`. Use `await adapter.send(...)`.
- An event's `schema` describes the `data` of one message. For stream events that is each chunk, not the whole iterable.

### Inbound validation points

| Input | Validated by | On invalid |
| --- | --- | --- |
| SSE event `data` | `schema` | `onInvalid` (not dispatched) |
| SSE malformed JSON | none | `onInvalid` with a `malformed JSON` issue |
| WebSocket typed message | `schema` | `onInvalid` (not dispatched) |
| WebSocket `request()` response | `responseSchema`, or `schema` | `request()` rejects with `InvalidMessageError` |
| WebSocket binary / Blob frames, unknown `type` | not typed | sent to the raw `message` handler |

### Breaking changes

- `sendToClient`, `sendToPrincipal`, `broadcast`, `broadcastTo`, and `adapter.send` now throw or reject on invalid data. Before, nothing checked outgoing data at runtime.
- `adapter.send` and `adapter.createMessage` return a Promise. Update call sites to `await` them.
- SSE malformed JSON now goes to `onInvalid`. Before, it was only logged with `console.error`.

## Type safety

Leverage TypeScript's type system for type-safe event handling:

```typescript
import { EventData } from 'realtime';
import { events } from './events';

type Events = typeof events;

// Get the data type for a specific event
type PayloadData = EventData<Events, 'payload'>;

// Type-safe event handlers
function handlePayload(data: PayloadData) {
  // TypeScript knows the exact shape of this data
  data.forEach(item => console.log(item.id, item.name));
}

// This would cause a TypeScript error if 'ping' doesn't have this structure
client.on('ping', (data) => {
  console.log(data.missing_property); // TypeScript error!
});
```

## Contributing

Contributions are welcome! If you find any issues or have suggestions for improvements, please open an issue or submit a pull request.

## License

This project is licensed under the MIT License.