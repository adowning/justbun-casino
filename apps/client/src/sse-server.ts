import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { WebSocketServer, type WebSocket } from 'ws';
import { CashflowEmitter } from '../../../packages/realtime/src/server/index.ts';
import { CashflowSocketAdapter } from '../../../packages/realtime/src/websocket/websocket.ts';
import { nodeWebSocketUpgrade } from '../../../packages/realtime/src/websocket/server.ts';
import {
  MemoryTicketStore,
  createTicketAuth,
} from '../../../packages/realtime/src/auth.ts';
import type { EmitPayload } from '../../../packages/realtime/src/index.ts';
import type { EventId } from '../../../packages/realtime/src/server/index.ts';
import { events } from './events.ts';

type EventMap = typeof events;
type Emit = <K extends keyof EventMap>(
  type: K,
  payload: EmitPayload<EventMap, K>,
  id?: EventId
) => Promise<void>;

type LogEntry =
  | { id: number; type: 'status'; payload: EmitPayload<EventMap, 'status'> }
  | { id: number; type: 'tick'; payload: EmitPayload<EventMap, 'tick'> }
  | { id: number; type: 'notice'; payload: EmitPayload<EventMap, 'notice'> }
  | { id: number; type: 'headline'; payload: EmitPayload<EventMap, 'headline'> };

// Demo verifier: in a real app, look the token/session up against your auth
// store and return the user principal. Authentication is mandatory —
// `handleSseRequest` must pass `emitter.authorize()` before `stream()`.
export const emitter = CashflowEmitter.init(events, {
  auth: {
    cookieName: 'session',
    verify: (cred) => (cred.token === 'demo-token' ? { id: 'demo-user' } : null),
  },
});

// --- WebSocket (ticket-authenticated) -------------------------------------
// Browsers cannot set Authorization on a WebSocket handshake, so the client
// first calls /api/ws-ticket (behind the same demo-token check) to get a
// short-lived, single-use, audience-bound ticket, then presents it as
// ?ticket=… in the upgrade URL. nodeWebSocketUpgrade verifies BEFORE
// handleUpgrade, so a bad/missing ticket never becomes a socket.
type WsPrincipal = { id: string };

const wsTicketAuth = createTicketAuth<WsPrincipal>({
  store: new MemoryTicketStore<WsPrincipal>(),
  audience: 'vue-vapor-chat',
  queryParam: 'ticket',
  ttlMs: 30_000,
  ipBinding: 'ignore', // dev server: the browser's apparent IP is unstable
});

export const wsAdapter = CashflowSocketAdapter.server<typeof events, WsPrincipal>(
  events,
  { auth: wsTicketAuth.asAuthOptions() }
);

// `chat` in -> `chat.echo` back to the sender, tagged with their principal.
wsAdapter.on('chat', (payload, ws) => {
  const principal = wsAdapter.getPrincipal(ws);
  (ws as WebSocket).send(
    JSON.stringify({
      type: 'chat.echo',
      data: { text: payload.text, from: principal?.id ?? 'unknown' },
    })
  );
});

/**
 * Server side of RPC over WebSocket. The adapter's `on()` handlers receive
 * only the payload, not the request `id`, so an RPC request is answered
 * here: parse it, compute the result, and echo the `id` back so the
 * client's pending `request()` resolves. Returns true when the message was
 * an RPC request and has been answered.
 */
function answerRpc(text: string, ws: WebSocket): boolean {
  let msg: { type?: unknown; data?: unknown; id?: unknown };
  try {
    msg = JSON.parse(text);
  } catch {
    return false;
  }
  if (msg.type !== 'rpc.add' || typeof msg.id !== 'string') return false;
  // Demo: the UI only sends numbers. A production server should validate
  // the request (e.g. with a Standard Schema on the event) before computing.
  const { a, b } = msg.data as { a: number; b: number };
  ws.send(
    JSON.stringify({ type: 'rpc.add', data: { sum: a + b }, id: msg.id })
  );
  return true;
}

/** Chat WebSocket server on its own port (5181). Vite owns its HTTP
 * server's upgrade event for HMR, so sharing port 5180's upgrade hook is
 * not reliable — a dedicated port keeps the example simple and robust.
 * `noServer: true` + our own HTTP server lets `nodeWebSocketUpgrade`
 * authorize before `handleUpgrade` completes the handshake. */
export const WS_PORT = 5181;

// Vite re-executes this module on every config-source edit (server
// restart). The previous module instance's WS HTTP server may still hold
// port 5181 (and its upgrade listener closes over the OLD wsAdapter/ticket
// store). So: keep a close-handle on globalThis and tear the previous
// instance down before creating a fresh one — never reuse stale closures.
const WS_GLOBAL_KEY = Symbol.for('realtime.vue-vapor.wsServer');
type WsGlobal = {
  wss: WebSocketServer;
  httpServer: import('node:http').Server;
  close: () => void;
};
const wsGlobal = globalThis as unknown as Record<symbol, WsGlobal | undefined>;

let wsServer: WebSocketServer | undefined;

export function startWsServer(): { wss: WebSocketServer; httpServer: import('node:http').Server } {
  const previous = wsGlobal[WS_GLOBAL_KEY];
  if (previous) {
    try {
      previous.close();
    } catch {
      /* already closing */
    }
    delete wsGlobal[WS_GLOBAL_KEY];
  }
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const text = String(data);
      if (answerRpc(text, ws)) return;
      wsAdapter.handleMessage(text, ws);
    });
    ws.on('close', () => wsAdapter.clearPendingRequests(ws));
  });
  const httpServer = createServer((req, res) => {
    res.writeHead(426, { 'Content-Type': 'text/plain' });
    res.end('Upgrade Required');
  });
  httpServer.on('upgrade', (req, socket, head) => {
    void handleWsUpgrade(
      req,
      socket as Parameters<typeof handleWsUpgrade>[1],
      head
    );
  });
  httpServer.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      // Previous instance still closing after a Vite restart; retry shortly.
      setTimeout(() => httpServer.listen(WS_PORT, onListening), 150);
      return;
    }
    console.error('[ws] chat server error:', error);
  });
  const onListening = () => {
    process.stdout.write(`[ws] chat server listening on ws://localhost:${WS_PORT}/api/ws\n`);
  };
  httpServer.listen(WS_PORT, onListening);
  const entry: WsGlobal = {
    wss,
    httpServer,
    close: () => {
      wss.close();
      httpServer.close();
    },
  };
  wsGlobal[WS_GLOBAL_KEY] = entry;
  wsServer = wss;
  return entry;
}

function clientIp(req: IncomingMessage): string | undefined {
  return req.socket.remoteAddress;
}

export async function handleWsTicket(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  // Same demo gate as SSE: in a real app this is your session/bearer check.
  const authz = req.headers.authorization;
  if (authz !== 'Bearer demo-token') {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  const { ticket } = await wsTicketAuth.issueTicket(
    { id: 'demo-user' },
    { ip: clientIp(req) }
  );
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ticket }));
}

/** Upgrade handler for the dedicated WS HTTP server (see startWsServer):
 * authorize the ticket first, then let `ws` complete the handshake. On
 * failure nodeWebSocketUpgrade writes a plain 401 and destroys the socket
 * — `handleUpgrade` is never called. */
export async function handleWsUpgrade(
  req: IncomingMessage,
  socket: Parameters<typeof nodeWebSocketUpgrade>[1],
  head: Buffer
): Promise<void> {
  if (!wsServer) {
    // startWsServer() must run before any upgrade arrives; bail defensively.
    socket.destroy?.();
    return;
  }
  const server = wsServer;
  await nodeWebSocketUpgrade(req, socket, head, wsAdapter, {
    ip: clientIp(req),
    handleUpgrade: (r, s, h, cb) => {
      server.handleUpgrade(
        r as IncomingMessage,
        s as Parameters<WebSocketServer['handleUpgrade']>[1],
        h as Buffer,
        (ws: WebSocket) => {
          // `ws` does not emit 'connection' for manual handleUpgrade calls —
          // the callback IS the connection point. Forward it so the
          // server's connection handler (message wiring) runs.
          server.emit('connection', ws, r);
          cb(ws, { principal: wsAdapter.getPrincipal(ws)!, authorizedAt: Date.now() });
        }
      );
    },
  });
}

/** Bounded event log so reconnecting clients can resume via `Last-Event-ID`. */
const history: LogEntry[] = [];
let sequence = 0;

function nextId(): number {
  return ++sequence;
}

function remember(entry: LogEntry): void {
  history.push(entry);
  if (history.length > 200) history.shift();
}

async function deliver(emit: Emit, entry: LogEntry): Promise<void> {
  switch (entry.type) {
    case 'status':
      await emit('status', entry.payload, entry.id);
      break;
    case 'tick':
      await emit('tick', entry.payload, entry.id);
      break;
    case 'notice':
      await emit('notice', entry.payload, entry.id);
      break;
    case 'headline':
      await emit('headline', entry.payload, entry.id);
      break;
  }
}

async function broadcastStatus(message: string): Promise<void> {
  const id = nextId();
  const payload = {
    message,
    data: emitter.getConnectedClients().length,
  };
  remember({ id, type: 'status', payload });
  await emitter.broadcast('status', payload, id);
}

export async function handleSseRequest(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const authorized = await emitter.authorize(req.headers);
  if (!authorized.ok) {
    res.writeHead(authorized.status, {
      'Content-Type': 'application/json',
      'Cache-Control': authorized.cacheControl,
      'WWW-Authenticate': authorized.wwwAuthenticate
    });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  const rawLastId = req.headers['last-event-id'];
  const lastEventId = Array.isArray(rawLastId) ? rawLastId[0] : rawLastId;
  const after = Number.parseInt(lastEventId ?? '', 10) || 0;
  const abort = new AbortController();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticks = 0;

  const stream = emitter.stream({
    authorized,
    retry: 2000,
    keepAlive: 15_000,
    lastEventId: lastEventId ?? null,
    signal: abort.signal,
    callback: async (emit, _clientId, resumeFrom) => {
      const cursor = Number.parseInt(resumeFrom ?? '', 10) || after;
      for (const entry of history) {
        if (entry.id > cursor) await deliver(emit, entry);
      }

      await broadcastStatus('Connected');

      timer = setInterval(() => {
        ticks++;
        const id = nextId();
        const payload = { data: ticks };
        remember({ id, type: 'tick', payload });
        void emitter.broadcast('tick', payload, id);

        if (ticks % 5 === 0) {
          // Streamed event: chunkSize: 1 sends one chunk per item.
          const headlineId = nextId();
          const payload = { data: ['Alpha', 'Beta', 'Gamma'] };
          remember({ id: headlineId, type: 'headline', payload });
          void emitter.broadcast('headline', payload, headlineId);
        }
      }, 1000);
    },
    ondisconnect: () => {
      clearInterval(timer);
      void broadcastStatus('Client disconnected');
    },
  });

  res.writeHead(200, Object.fromEntries(emitter.headers().entries()));

  const readable = Readable.fromWeb(
    stream as unknown as WebReadableStream<Uint8Array>
  );
  res.on('close', () => {
    abort.abort();
    readable.destroy();
  });
  readable.pipe(res);
}

export async function handleBroadcast(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  let body = '';
  for await (const chunk of req) body += chunk;
  let message = 'Hello from broadcast';
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      message = parsed.message.trim();
    }
  } catch {
    // Empty or invalid body falls back to the default notice.
  }

  const id = nextId();
  const payload = { message };
  remember({ id, type: 'notice', payload });
  await emitter.broadcast('notice', payload, id);

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, id, message }));
}
