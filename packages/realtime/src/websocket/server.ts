// src/websocket/server.ts
//
// Pre-upgrade ticket authorization helpers (Bun, Node `ws`, Fetch) and the
// client-side URL builders. Authentication happens BEFORE the upgrade:
// a rejected handshake never reaches `server.upgrade()` / `handleUpgrade()`.
//
// Browsers cannot set `Authorization` on a WebSocket handshake, so the
// ticket travels as a URL query parameter or as a cookie, which
// same-origin browsers send automatically.
import { CashflowError } from '../types/core';
import type {
  Authorized,
  Unauthorized,
  WebSocketAuthOptions,
  WebSocketAuthorizeInput
} from '../auth';
import { createWebSocketAuthorizer } from '../auth';
import type { CashflowSocketAdapter } from './websocket';

/** Minimal structural view of Bun's `Server` (only `upgrade` is used). */
export interface BunWebSocketServer {
  upgrade(
    request: Request,
    options?: { data?: unknown }
  ): boolean;
}

/** Minimal structural view of Node's HTTP upgrade inputs (no `ws` import). */
export interface NodeUpgradeSocket {
  write(data: string): unknown;
  destroy?: () => void;
}

export type NodeUpgradeHead = Uint8Array | Buffer | object;

/** Authorizes a WebSocket handshake and, on success, binds the principal to
 * `adapter` under `connectionRef` (typically the socket, known only after
 * upgrade. Pass the adapter and ref when you have them, for example Bun's
 * `server.upgrade(req, { data })` pattern: authorize first, upgrade second,
 * then bind to the `ServerWebSocket` in `open`). */
export async function authorizeWebSocketUpgrade<P>(
  input: WebSocketAuthorizeInput | Request,
  auth: WebSocketAuthOptions<P>
): Promise<Authorized<P> | Unauthorized> {
  return createWebSocketAuthorizer<P>(auth)(input);
}

/** Bun style: authorize BEFORE `server.upgrade()`. On failure returns the
 * 401 `Response` to send back; on success upgrades (with the principal in
 * the upgrade data) and binds `connectionRef` (default: the request
 * object), returning `null`. In your `open(ws)` handler, move the binding
 * onto the socket: `adapter.transferBinding(req, ws)`. Or pass the socket
 * itself as `connectionRef` via upgrade data. Bun sockets only exist
 * after upgrade, so the request-ref and transfer pattern is the norm. */
export async function bunWebSocketUpgrade<TEvents extends import('../types/core').EventMap, P>(
  req: Request,
  server: BunWebSocketServer,
  adapter: CashflowSocketAdapter<TEvents, P>,
  opts: {
    connectionRef?: unknown;
    data?: Record<string, unknown>;
    ip?: string;
  } = {}
): Promise<Response | null> {
  const ref = opts.connectionRef ?? req;
  const auth = await adapter.authorizeConnection(ref, {
    url: req.url, headers: req.headers, ip: opts.ip, origin: req.headers.get('origin') ?? undefined, request: req
  });
  if (!auth.ok) return auth.response;
  const upgraded = server.upgrade(req, {
    data: {
      ...opts.data,
      principal: auth.principal,
      authorizedAt: auth.authorizedAt,
      // The reference the binding was made under, so `open(ws)` can move it
      // onto the socket: adapter.transferBinding(ws.data.__authRef, ws)
      __authRef: ref
    }
  });
  if (!upgraded) {
    adapter.deauthorize(ref);
    return new Response('WebSocket upgrade failed', { status: 400 });
  }
  return null;
}

/** Node `ws` style: authorize BEFORE `handleUpgrade()`. On failure writes a
 * plain 401 and destroys the socket (the callback is never invoked); on
 * success calls `handleUpgrade` with the principal in `info`, then binds
 * `connectionRef` (default: the socket passed to the callback). */
export async function nodeWebSocketUpgrade<TEvents extends import('../types/core').EventMap, P>(
  req: { url?: string; headers?: Record<string, string | string[] | undefined> },
  socket: NodeUpgradeSocket,
  head: NodeUpgradeHead,
  adapter: CashflowSocketAdapter<TEvents, P>,
  opts: {
    handleUpgrade: (
      req: unknown,
      socket: unknown,
      head: unknown,
      cb: (ws: unknown, info: { principal: P; authorizedAt: number }) => void
    ) => void;
    connectionRef?: unknown;
    ip?: string;
    onUpgrade?: (ws: unknown, info: { principal: P; authorizedAt: number }) => void;
  }
): Promise<boolean> {
  const url = req.url ?? '/';
  const headers = req.headers;
  const origin =
    headers === undefined
      ? undefined
      : (Array.isArray(headers.origin)
          ? headers.origin[0]
          : headers.origin) ?? undefined;
  const fromRef = opts.connectionRef ?? socket;
  const result = await adapter.authorizeConnection(fromRef, {
    url,
    headers,
    ip: opts.ip,
    origin
  });
  if (!result.ok) {
    // Deauthorize the pre-bound ref: nothing gets upgraded on failure.
    adapter.deauthorize(fromRef);
    const body = '{"error":"unauthorized"}';
    try {
      socket.write(
        'HTTP/1.1 401 Unauthorized\r\n' +
          'Content-Type: application/json\r\n' +
          'Cache-Control: no-store\r\n' +
          'WWW-Authenticate: Bearer\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          'Connection: close\r\n\r\n' +
          body
      );
    } catch {
      /* socket already gone */
    }
    socket.destroy?.();
    return false;
  }
  opts.handleUpgrade(req, socket, head, (ws) => {
    // Move the pre-upgrade binding onto the real socket (no re-verify:
    // the ticket is already consumed, so authorizing again would fail).
    if (ws !== fromRef) {
      try {
        if (!adapter.transferBinding(fromRef, ws)) {
          throw new CashflowError('transferBinding found no live binding');
        }
      } catch (error) {
        console.error(
          'realtime: nodeWebSocketUpgrade binding transfer failed:',
          error
        );
        if (ws && typeof ws === 'object' && 'close' in ws) {
          const close = ws.close;
          if (typeof close === 'function') close.call(ws);
        }
        socket.destroy?.();
        return;
      }
    }
    opts.onUpgrade?.(ws, {
      principal: result.principal,
      authorizedAt: result.authorizedAt
    });
  });
  return true;
}

/**
 * Builds a WebSocket URL carrying `ticket` under `queryParam`, plus any
 * extra variable params. Existing params are preserved (`set` semantics:
 * duplicates replaced); the fragment stays a fragment, never a credential.
 */
export function buildWebSocketUrl(
  baseUrl: string,
  opts: {
    ticket?: string;
    queryParam?: string;
    params?: Record<string, string | number | boolean>;
  } = {}
): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    url = new URL(baseUrl, 'http://localhost');
  }
  if (opts.params) {
    for (const [key, value] of Object.entries(opts.params)) {
      url.searchParams.set(key, String(value));
    }
  }
  if (opts.queryParam !== undefined) {
    const ticket = opts.ticket ?? '';
    if (!ticket.trim()) {
      throw new CashflowError(
        `buildWebSocketUrl: a non-empty ticket is required for param '${opts.queryParam}'. Authentication is mandatory`
      );
    }
    url.searchParams.set(opts.queryParam, ticket);
  }
  return url.toString();
}

/** Supplies a fresh ticket for a (re)connect. Called before *every*
 * connection attempt, so each reconnect presents a new single-use ticket. */
export type TicketProvider = () => string | Promise<string>;

export interface ConnectWebSocketOptions {
  /** Static ticket for the first connection (still single-use server-side;
   * reconnects need `ticketProvider` or a cookie). */
  ticket?: string;
  /** Fetch a fresh ticket before every (re)connect. Takes precedence over
   * `ticket`. Must resolve to a non-empty string. */
  ticketProvider?: TicketProvider;
  queryParam?: string;
  params?: Record<string, string | number | boolean>;
  protocols?: string | string[];
  /** Auto-reconnect with a fresh ticket after an unexpected close.
   * Requires `ticketProvider` (or cookie mode). Default: true when a
   * provider is given or no ticket param is used; false when only a
   * static `ticket` is given (it is already burned). */
  reconnect?: boolean;
  /** First reconnect delay in ms (default 250). Doubles per attempt. */
  initialDelay?: number;
  /** Reconnect delay cap in ms (default 5000). */
  maxDelay?: number;
  /** Called with the underlying error when `ticketProvider` throws or
   * returns an empty ticket. The attempt is abandoned (no socket). */
  onTicketError?: (error: unknown) => void;
}

export interface ManagedWebSocket {
  /** The current underlying socket (replaced on every reconnect). */
  readonly socket: WebSocket;
  /** Resolves once the current connection is open; rejects if the ticket
   * provider fails or the socket errors/closes before opening. */
  readonly opened: Promise<WebSocket>;
  /** Permanently stops reconnecting and closes the current socket. */
  close(code?: number, reason?: string): void;
  addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (event: WebSocketEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  removeEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (event: WebSocketEventMap[K]) => void,
    options?: boolean | EventListenerOptions
  ): void;
}

/**
 * Opens a client WebSocket and resolves once it is open. With `queryParam`
 * set, a ticket is fetched per attempt, from `ticketProvider` when given
 * or from the static `ticket` on the first attempt only. A missing or
 * empty ticket rejects before connecting. Without a ticket the connection
 * relies on same-origin cookies, the only ambient credential a browser WebSocket
 * can send. Browsers give no access to a failed handshake's HTTP status.
 *
 * The returned handle auto-reconnects (with a fresh ticket) after an
 * unexpected close unless `reconnect: false`; `handle.socket` always
 * points at the live socket. Call `close()` to stop for good.
 */
export async function connectWebSocket(
  baseUrl: string,
  opts: ConnectWebSocketOptions = {}
): Promise<ManagedWebSocket> {
  const useTicketParam = opts.queryParam !== undefined;
  const hasProvider = typeof opts.ticketProvider === 'function';
  if (useTicketParam && !hasProvider && !(opts.ticket && opts.ticket.trim())) {
    throw new CashflowError(
      `connectWebSocket: a non-empty ticket (or ticketProvider) is required for param '${opts.queryParam}'. Authentication is mandatory`
    );
  }
  const reconnect = opts.reconnect ?? (hasProvider || !useTicketParam);
  if (reconnect && useTicketParam && !hasProvider) {
    // A static ticket is single-use: reconnecting with it would just 401.
    // Cookie mode (no param) reconnects fine. The browser resends cookies.
    throw new CashflowError(
      'connectWebSocket: reconnect requires a ticketProvider (tickets are single-use). Pass ticketProvider or set reconnect: false'
    );
  }

  const initialDelay = opts.initialDelay ?? 250;
  const maxDelay = opts.maxDelay ?? 5000;
  interface ListenerEntry {
    listener: EventListener;
    once: boolean;
  }
  const listeners = new Map<string, Set<ListenerEntry>>();
  let socket: WebSocket | undefined;
  let stopped = false;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let settleOpened: {
    resolve: (ws: WebSocket) => void;
    reject: (err: unknown) => void;
  } | undefined;
  let opened!: Promise<WebSocket>;

  const settle = (kind: 'resolve' | 'reject', value: unknown): void => {
    const current = settleOpened;
    settleOpened = undefined;
    if (kind === 'resolve') current?.resolve(value as WebSocket);
    else current?.reject(value);
  };

  const fire = (event: Event): void => {
    const set = listeners.get(event.type);
    if (!set) return;
    for (const entry of Array.from(set)) {
      if (entry.once) set.delete(entry);
      try {
        entry.listener(event);
      } catch (error) {
        console.error('realtime: connectWebSocket listener threw:', error);
      }
    }
  };

  const armOpened = (): void => {
    const deferred = Promise.withResolvers<WebSocket>();
    opened = deferred.promise;
    settleOpened = deferred;
    // Avoid unhandled rejections when callers only use `socket`.
    void opened.catch(() => undefined);
  };

  const fetchTicket = async (): Promise<string | undefined> => {
    if (!useTicketParam) return undefined;
    if (hasProvider) {
      const ticket = await opts.ticketProvider!();
      if (typeof ticket !== 'string' || !ticket.trim()) {
        throw new CashflowError(
          'connectWebSocket: ticketProvider must resolve to a non-empty ticket'
        );
      }
      return ticket;
    }
    return opts.ticket;
  };

  const connectOnce = async (): Promise<void> => {
    if (stopped) return;
    armOpened();
    let ticket: string | undefined;
    try {
      ticket = await fetchTicket();
    } catch (error) {
      settle('reject', error);
      opts.onTicketError?.(error);
      stopped = true; // provider failure is not retryable blindly
      return;
    }
    if (stopped) return;

    let url: string;
    try {
      url = buildWebSocketUrl(baseUrl, {
        ticket,
        queryParam: opts.queryParam,
        params: opts.params
      });
    } catch (error) {
      settle('reject', error);
      stopped = true;
      return;
    }

    let ws: WebSocket;
    try {
      ws =
        opts.protocols !== undefined
          ? new WebSocket(url, opts.protocols)
          : new WebSocket(url);
    } catch (error) {
      settle('reject', error);
      stopped = true;
      return;
    }
    socket = ws;

    ws.addEventListener('open', (event) => {
      attempt = 0;
      settle('resolve', ws);
      fire(event);
    });
    ws.addEventListener('error', (event) => {
      settle(
        'reject',
        new CashflowError('WebSocket connection failed before opening')
      );
      fire(event);
    });
    ws.addEventListener('close', (event) => {
      fire(event);
      settle('reject', new CashflowError('WebSocket closed before opening'));
      if (stopped || !reconnect) return;
      const delay = Math.min(maxDelay, initialDelay * 2 ** attempt);
      attempt++;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        if (stopped) return;
        void connectOnce().catch((error) =>
          console.error('realtime: connectWebSocket reconnect failed:', error)
        );
      }, delay);
      (reconnectTimer as { unref?: () => void } | undefined)?.unref?.();
    });
    ws.addEventListener('message', (event) => fire(event));
  };

  void connectOnce().catch((error) =>
    console.error('realtime: connectWebSocket failed:', error)
  );

  const handle: ManagedWebSocket = {
    get socket(): WebSocket {
      if (!socket) {
        throw new CashflowError(
          'connectWebSocket: no socket yet (ticket provider pending)'
        );
      }
      return socket;
    },
    get opened(): Promise<WebSocket> {
      return opened;
    },
    close(code?: number, reason?: string): void {
      stopped = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      settle('reject', new CashflowError('WebSocket closed before opening'));
      socket?.close(code, reason);
    },
    addEventListener(type, listener, options) {
      const once = typeof options === 'object' && options?.once === true;
      const signal = typeof options === 'object' ? options.signal : undefined;
      if (signal?.aborted) return;
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      const entry: ListenerEntry = {
        listener: listener as EventListener,
        once
      };
      set.add(entry);
      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            listeners.get(type)?.delete(entry);
          },
          { once: true }
        );
      }
    },
    removeEventListener(type, listener) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of set) {
        if (entry.listener === (listener as EventListener)) set.delete(entry);
      }
    }
  };
  return handle;
}
