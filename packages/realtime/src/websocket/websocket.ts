// src/websocket/adapter.ts
import type {
  EventMap,
  EventData,
  InvalidHandler,
  ResponseData
} from '../types/core';
import {
  CashflowError,
  InvalidMessageError,
  RequestTimeoutError,
  WebSocketClosedError
} from '../types/core';
import { createValidator, validateOutgoing } from '../validate';
import type {
  Authorized,
  ExpiryTimer,
  Unauthorized,
  WebSocketAuthOptions,
  WebSocketAuthorizeInput
} from '../auth';
import {
  createExpiryTimer,
  createWebSocketAuthorizer,
  extractTicketCredential,
  isAuthorized,
  principalMatches,
  validateWebSocketAuth
} from '../auth';

/**
 * Environment-agnostic WebSocket adapter.
 * Can be plugged into existing WebSocket implementations.
 *
 * Two modes:
 * - Client mode (plain constructor): parses messages on an already-open
 *   socket, exactly as before.
 * - Server mode (`CashflowSocketAdapter.server(events, { auth })`):
 *   authentication is mandatory. `authorizeConnection()` (or the upgrade
 *   helpers in `realtime/websocket/server`) verifies the ticket and
 *   binds the principal to the connection; every message entry point
 *   refuses unbound connections.
 */
/** Pending request tracking for request/response semantics */
interface PendingRequest {
  type: string;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  /** Server-mode connection the request was issued on, if any. */
  connectionRef?: unknown;
}

interface ConnectionBinding<P = unknown> {
  principal: P;
  authorizedAt: number;
  /** Ticket token, when the credential was a ticket (for revocation). */
  ticket?: string;
  expiry?: ExpiryTimer;
}

/** A socket-like value the adapter can close on auth expiry/revocation. */
interface ClosableSocket {
  close?: (code?: number, reason?: string) => void;
}

export class CashflowSocketAdapter<T extends EventMap, P = unknown> {
  private events: T;
  private eventHandlers: {
    [K in keyof T]?: Set<(data: EventData<T, K>, metadata?: any) => void>;
  } = {};
  private debug: boolean = false;
  private pendingRequests = new Map<string, PendingRequest>();
  private requestIdCounter = 0;
  private validate: ReturnType<typeof createValidator>;
  /** Server mode only: verified bindings keyed by connection reference. */
  private readonly serverAuth?: WebSocketAuthOptions<P>;
  private readonly bindings = new Map<unknown, ConnectionBinding<P>>();
  private readonly authorizeFn?: (
    input: WebSocketAuthorizeInput | Request
  ) => Promise<Authorized<P> | Unauthorized>;

  /**
   * @param options.onInvalid - Called for every incoming message or response
   * whose data fails its event's schema. The message is not dispatched.
   */
  constructor(
    events: T,
    options: { debug?: boolean; onInvalid?: InvalidHandler } = {},
    serverAuth?: WebSocketAuthOptions<P>
  ) {
    this.events = events;
    this.debug = options.debug ?? false;
    this.validate = createValidator(options.onInvalid);
    if (serverAuth) {
      validateWebSocketAuth(serverAuth);
      this.serverAuth = serverAuth;
      this.authorizeFn = createWebSocketAuthorizer<P>(serverAuth);
    }
  }

  /**
   * Server-mode adapter. Authentication is mandatory: without `auth` this
   * throws, and every message entry point refuses connections that were
   * never authorized via `authorizeConnection()` (or the upgrade helpers).
   */
  public static server<T extends EventMap, P = unknown>(
    events: T,
    options: {
      debug?: boolean;
      onInvalid?: InvalidHandler;
      auth: WebSocketAuthOptions<P>;
    }
  ): CashflowSocketAdapter<T, P> {
    if (!options || !options.auth) {
      throw new CashflowError(
        'CashflowSocketAdapter.server() requires `auth` ({ queryParam, verify }). Authentication is mandatory'
      );
    }
    return new CashflowSocketAdapter<T, P>(
      events,
      { debug: options.debug, onInvalid: options.onInvalid },
      options.auth
    );
  }

  /** Whether this adapter is in gated server mode. */
  public isServerMode(): boolean {
    return this.serverAuth !== undefined;
  }

  private requireServerAuth(): WebSocketAuthOptions<P> {
    if (!this.serverAuth || !this.authorizeFn) {
      throw new CashflowError(
        'CashflowSocketAdapter is not in server mode. Construct it with CashflowSocketAdapter.server(events, { auth })'
      );
    }
    return this.serverAuth;
  }

  /**
   * Verifies a connection's ticket (URL query parameter, then cookie) and,
   * on success, binds the principal to `connectionRef`. Call this before
   * completing the upgrade, or use `bunWebSocketUpgrade` /
   * `nodeWebSocketUpgrade`, which bind for you on success.
   */
  public async authorizeConnection(
    connectionRef: unknown,
    input: WebSocketAuthorizeInput | Request
  ): Promise<Authorized<P> | Unauthorized> {
    const auth = this.requireServerAuth();
    if (connectionRef === undefined || connectionRef === null) {
      throw new CashflowError(
        'authorizeConnection requires a connection reference (the socket object or a caller-supplied id)'
      );
    }
    if (this.bindings.has(connectionRef)) {
      throw new CashflowError(
        'Connection is already authorized. Deauthorize it before rebinding'
      );
    }
    const result = await this.authorizeFn!(input);
    if (!result.ok) return result;

    const isRequest =
      typeof Request !== 'undefined' && input instanceof Request;
    const url = isRequest
      ? (input as Request).url
      : (input as WebSocketAuthorizeInput).url;
    const headers = isRequest
      ? (input as Request).headers
      : ((input as WebSocketAuthorizeInput).headers ??
        (input as WebSocketAuthorizeInput).request?.headers);
    const cred = extractTicketCredential({
      url,
      headers,
      queryParam: auth.queryParam,
      cookieName: auth.cookieName
    });

    this.bindConnection(connectionRef, result, cred?.token);
    return result;
  }

  /**
   * Binds an already-minted `Authorized` context to `connectionRef` without
   * re-verifying. For upgrade flows where the socket only exists after the
   * handshake check: authorize against the request, upgrade, then bind the
   * real socket here (or `transferBinding()` from the request reference).
   * Throws if the reference is already bound or the context is not a
   * branded `Authorized` minted by this library.
   */
  public bindConnection(
    connectionRef: unknown,
    authorized: Authorized<P>,
    ticket?: string
  ): void {
    this.requireServerAuth();
    if (!isAuthorized<P>(authorized)) {
      throw new CashflowError(
        'bindConnection requires a branded Authorized context from authorizeConnection()/authorizeWebSocketUpgrade(). Hand-built objects are rejected'
      );
    }
    if (connectionRef === undefined || connectionRef === null) {
      throw new CashflowError(
        'bindConnection requires a connection reference (the socket object or a caller-supplied id)'
      );
    }
    if (this.bindings.has(connectionRef)) {
      throw new CashflowError(
        'Connection is already authorized. Deauthorize it before rebinding'
      );
    }
    const binding: ConnectionBinding<P> = {
      principal: authorized.principal,
      authorizedAt: authorized.authorizedAt,
      ticket
    };
    this.bindings.set(connectionRef, binding);
    this.armExpiry(connectionRef, binding);
  }

  /**
   * Moves a binding from one reference to another (e.g. request → socket
   * after upgrade) without re-verification, preserving `authorizedAt`, the
   * ticket (for revocation), and re-arming expiry. Returns false when the
   * source was not bound. Throws if the target is already bound.
   */
  public transferBinding(fromRef: unknown, toRef: unknown): boolean {
    this.requireServerAuth();
    if (toRef === undefined || toRef === null) {
      throw new CashflowError(
        'transferBinding requires a target connection reference'
      );
    }
    const binding = this.bindings.get(fromRef);
    if (!binding) return false;
    if (fromRef === toRef) return true;
    if (this.bindings.has(toRef)) {
      throw new CashflowError(
        'Target connection is already authorized. Deauthorize it before transferring'
      );
    }
    this.bindings.delete(fromRef);
    binding.expiry?.cancel();
    this.bindings.set(toRef, binding);
    this.rejectPendingFor(fromRef);
    this.armExpiry(toRef, binding);
    return true;
  }

  /** Principal bound to a connection, if it is authorized. */
  public getPrincipal(connectionRef: unknown): P | undefined {
    return this.bindings.get(connectionRef)?.principal;
  }

  /** All bindings and their verified principals. */
  public listConnections(): { connectionRef: unknown; principal: P }[] {
    return Array.from(this.bindings.entries(), ([connectionRef, b]) => ({
      connectionRef,
      principal: b.principal
    }));
  }

  /** Connection references authorized for a principal (per `principalKey`). */
  public getConnectionsForPrincipal(target: P): unknown[] {
    const out: unknown[] = [];
    for (const [ref, b] of this.bindings) {
      if (
        principalMatches(this.serverAuth?.principalKey, b.principal, target)
      ) {
        out.push(ref);
      }
    }
    return out;
  }

  /**
   * Drops a connection's binding (revoking its ticket when store-backed)
   * and rejects its pending requests. Returns whether a binding existed.
   */
  public deauthorize(connectionRef: unknown): boolean {
    const binding = this.bindings.get(connectionRef);
    if (!binding) return false;
    this.bindings.delete(connectionRef);
    binding.expiry?.cancel();
    this.rejectPendingFor(connectionRef);
    if (binding.ticket && this.serverAuth?.revokeCredential) {
      try {
        void Promise.resolve(
          this.serverAuth.revokeCredential(binding.ticket)
        ).catch((error) =>
          console.error(
            'CashflowSocketAdapter: revokeCredential rejected:',
            error
          )
        );
      } catch (error) {
        console.error(
          'CashflowSocketAdapter: revokeCredential threw:',
          error
        );
      }
    }
    return true;
  }

  /**
   * Deauthorizes every connection whose principal matches `target` and,
   * when the reference is socket-like, closes it with code 4401. Returns
   * the number of connections deauthorized.
   */
  public disconnectByPrincipal(
    target: P,
    closeReason = 'unauthorized'
  ): number {
    const matches = this.getConnectionsForPrincipal(target);
    for (const ref of matches) {
      this.closeSocket(ref, closeReason);
      this.deauthorize(ref);
    }
    return matches.length;
  }

  private closeSocket(ref: unknown, reason: string): void {
    const close = (ref as ClosableSocket | null)?.close;
    if (typeof close !== 'function') return;
    try {
      close.call(ref, 4401, reason);
    } catch (error) {
      console.error('CashflowSocketAdapter: socket close(4401) threw:', error);
    }
  }

  private armExpiry(
    connectionRef: unknown,
    binding: ConnectionBinding<P>
  ): void {
    const auth = this.serverAuth;
    if (!auth || auth.maxConnectionAgeMs === undefined) return;
    binding.expiry = createExpiryTimer({
      maxAgeMs: auth.maxConnectionAgeMs,
      authorizedAt: binding.authorizedAt,
      run: auth.revalidate
        ? () =>
            auth.revalidate!(binding.principal, {
              transport: 'websocket',
              connectionRef,
              authorizedAt: binding.authorizedAt
            })
          : undefined,
      onExpire: () => {
        if (!this.bindings.has(connectionRef)) return;
        console.log(
          'CashflowSocketAdapter: Auth expired for connection; closing.'
        );
        this.closeSocket(connectionRef, 'unauthorized');
        this.deauthorize(connectionRef);
      }
    });
  }

  private rejectPendingFor(connectionRef: unknown): void {
    for (const [id, pending] of this.pendingRequests) {
      if (pending.connectionRef === connectionRef) {
        clearTimeout(pending.timeout);
        pending.reject(new WebSocketClosedError());
        this.pendingRequests.delete(id);
      }
    }
  }

  /** Server-mode gate: the binding for a connection, or a thrown
   * CashflowError. Client-mode adapters skip the check entirely. */
  private requireBinding(
    connectionRef: unknown
  ): ConnectionBinding<P> | undefined {
    if (!this.serverAuth) return undefined;
    const binding = this.bindings.get(connectionRef);
    if (!binding) {
      throw new CashflowError(
        'CashflowSocketAdapter: connection is not authorized. Call authorizeConnection() or an upgrade helper before processing messages'
      );
    }
    return binding;
  }

  /** Per-event ACL. Deny (or a throwing hook) fails closed. */
  private checkAccess(
    principal: P,
    eventName: string,
    direction: 'in' | 'out',
    connectionRef?: unknown
  ): boolean {
    const hook = this.serverAuth?.canAccessEvent;
    if (!hook) return true;
    try {
      return (
        hook(principal, eventName, {
          transport: 'websocket',
          direction,
          connectionRef
        }) === true
      );
    } catch (error) {
      console.error(
        'CashflowSocketAdapter: canAccessEvent threw; denying event:',
        error
      );
      return false;
    }
  }

  /**
   * Register an event handler
   */
  public on<K extends keyof T>(
    type: K,
    handler: (data: EventData<T, K>, metadata?: any) => void
  ): this {
    if (!this.eventHandlers[type]) {
      this.eventHandlers[type] = new Set();
    }
    this.eventHandlers[type]?.add(handler);
    return this;
  }

  /**
   * Unregister an event handler
   */
  public off<K extends keyof T>(
    type: K,
    handler: (data: EventData<T, K>, metadata?: any) => void
  ): this {
    this.eventHandlers[type]?.delete(handler);
    return this;
  }

  /**
   * Handle an incoming message from any WebSocket implementation
   * Enhanced for Autobahn compliance tests
   *
   * Server mode: `metadata` must be the authorized connection reference
   * (the same value passed to `authorizeConnection()`); unbound
   * connections are refused before anything is dispatched.
   */
  public handleMessage(
    message: string | Buffer | ArrayBuffer | Uint8Array | Blob,
    metadata?: any
  ): void {
    try {
      // Gate first: in server mode nothing is processed without a binding.
      const binding = this.requireBinding(metadata);

      // Handle binary data directly
      if (
        message instanceof ArrayBuffer ||
        message instanceof Uint8Array
      ) {
        if (this.debug) {
          console.log('Received binary data:', message);
        }
        this.dispatchRawMessage(message, metadata, binding);
        return;
      }

      // Handle Blob asynchronously
      if (typeof Blob !== 'undefined' && message instanceof Blob) {
        if (this.debug) {
          console.log('Received Blob data');
        }
        this.dispatchRawMessage(message, metadata, binding);
        return;
      }

      // Handle string message
      if (typeof message === 'string') {
        if (this.debug) {
          console.log('Received string data:', message.substring(0, 100));
        }

        // Try to parse as JSON, but don't fail if not valid JSON
        try {
          const parsed = JSON.parse(message);
          const { type, data, id } = parsed;

          // Check if this is a response to a pending request
          if (id && typeof id === 'string' && this.pendingRequests.has(id)) {
            const pending = this.pendingRequests.get(id)!;
            // Server mode: a response is only honoured on its own connection.
            if (
              this.serverAuth &&
              pending.connectionRef !== undefined &&
              pending.connectionRef !== metadata
            ) {
              if (this.debug) {
                console.log(
                  'Ignored response arriving on the wrong connection'
                );
              }
              return;
            }
            // Keep the entry registered until validation settles so timeout
            // and deauthorize can still cancel a pending async validation.
            const settle = (finish: () => void): void => {
              if (this.pendingRequests.get(id) !== pending) return;
              this.pendingRequests.delete(id);
              clearTimeout(pending.timeout);
              finish();
            };
            // A response is checked by `responseSchema`, or by `schema` when
            // the event declares no separate response type.
            const event = this.events[pending.type];
            this.validate(
              pending.type,
              event?.responseSchema ??
                (event && 'response' in event ? undefined : event?.schema),
              data,
              message,
              (value) => settle(() => pending.resolve(value)),
              (issues) =>
                settle(() =>
                  pending.reject(new InvalidMessageError(pending.type, issues))
                )
            );
            return;
          }

          // Only dispatch if we have a valid type
          if (
            type &&
            typeof type === 'string' &&
            this.events[type as keyof T]
          ) {
            this.validate(
              type,
              this.events[type]?.schema,
              data,
              message,
              (value) =>
                this.dispatchInbound(type, value, metadata, binding)
            );
            return;
          }
        } catch {
          // Not valid JSON, just continue to raw handler
          if (this.debug) {
            console.log('Not valid JSON, treating as raw message');
          }
        }

        // If we reach here, either it wasn't JSON or didn't have a valid type
        this.dispatchRawMessage(message, metadata, binding);
        return;
      }

      // If we get here, dispatch as raw
      this.dispatchRawMessage(message, metadata, binding);
    } catch (error) {
      // The auth gate throws CashflowError. Those errors must surface.
      if (error instanceof CashflowError) throw error;
      // Safety net for any other errors: never let one message break the socket.
      if (this.debug) console.error('CashflowSocketAdapter: inbound error:', error);
    }
  }

  /** ACL-gated inbound dispatch. Client mode (no binding) dispatches freely. */
  private dispatchInbound(
    type: string,
    value: unknown,
    metadata: unknown,
    binding?: ConnectionBinding<P>
  ): void {
    if (binding) {
      if (
        !this.checkAccess(binding.principal, type, 'in', metadata)
      ) {
        console.warn(
          `CashflowSocketAdapter: Access denied for inbound event '${type}'`
        );
        return;
      }
    }
    this.dispatchEvent(type as keyof T, value, metadata);
  }

  /**
   * Dispatch a raw message to the 'message' event handlers
   */
  private dispatchRawMessage(
    data: any,
    metadata?: any,
    binding?: ConnectionBinding<P>
  ): void {
    if (this.eventHandlers.message) {
      this.dispatchInbound('message', data, metadata, binding);
    }
  }

  /**
   * Create a message string ready to be sent
   * Can be used with any send method
   */
  public async createMessage<K extends keyof T>(
    type: K,
    data: T[K]['data']
  ): Promise<string> {
    const checked = await validateOutgoing(
      String(type),
      this.events[type]?.schema,
      data
    );
    return JSON.stringify({ type, data: checked });
  }

  /**
   * Helper to send a message if you provide a send function.
   * Works with any WebSocket implementation.
   *
   * Server mode: pass the authorized connection as the 4th argument
   * (`adapter.send(type, data, fn, connectionRef)`); without (or with an
   * unbound) reference the send is refused and returns false.
   */
  public async send<K extends keyof T>(
    type: K,
    data: T[K]['data'],
    sendFn: (message: string) => void,
    connectionRef?: unknown
  ): Promise<boolean> {
    if (this.serverAuth) {
      let binding: ConnectionBinding<P>;
      try {
        binding = this.requireBinding(connectionRef)!;
      } catch (error) {
        console.error('CashflowSocketAdapter: send refused:', error);
        return false;
      }
      if (
        !this.checkAccess(
          binding.principal,
          String(type),
          'out',
          connectionRef
        )
      ) {
        console.warn(
          `CashflowSocketAdapter: Access denied for outbound event '${String(type)}'`
        );
        return false;
      }
    }
    // Invalid outgoing data throws OutgoingValidationError; nothing is sent.
    const message = await this.createMessage(type, data);
    try {
      sendFn(message);
      return true;
    } catch (error) {
      console.error('Error sending message:', error);
      return false;
    }
  }

  /**
   * Generate a unique request ID
   */
  private generateRequestId(): string {
    // Use crypto.randomUUID if available, otherwise fall back to counter + timestamp
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return `req-${Date.now()}-${++this.requestIdCounter}`;
  }

  /**
   * Send a message and wait for a response with matching id.
   * Implements RPC-style request/response semantics over WebSocket.
   *
   * The response type is inferred from the event definition:
   * - If the event has a `response` field defined, that type is used
   * - Otherwise, falls back to the event's `data` type (EventData<T, K>)
   *
   * Server mode: pass the authorized connection as the last argument
   * (`adapter.request(type, data, fn, timeout, connectionRef)`); responses
   * are only honoured on that same connection.
   *
   * @param type - Event type
   * @param data - Event payload
   * @param sendFn - Function to send the message (e.g., ws.send)
   * @param timeout - Timeout in ms (default: 30000)
   * @param connectionRef - Server-mode connection the request belongs to
   * @returns Promise that resolves with response data (inferred from event's response type)
   * @throws RequestTimeoutError if no response within timeout
   * @throws WebSocketClosedError if WebSocket closes while request is pending
   */
  public request<K extends keyof T>(
    type: K,
    data: T[K]['data'],
    sendFn: (message: string) => void,
    timeout: number = 30000,
    connectionRef?: unknown
  ): Promise<ResponseData<T, K>> {
    if (this.serverAuth) {
      let binding: ConnectionBinding<P>;
      try {
        binding = this.requireBinding(connectionRef)!;
      } catch (error) {
        return Promise.reject(error);
      }
      if (
        !this.checkAccess(
          binding.principal,
          String(type),
          'out',
          connectionRef
        )
      ) {
        return Promise.reject(
          new CashflowError(
            `CashflowSocketAdapter: Access denied for event '${String(type)}'`
          )
        );
      }
    }
    const id = this.generateRequestId();

    return new Promise<ResponseData<T, K>>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new RequestTimeoutError(String(type), timeout));
      }, timeout);

      // Registered synchronously so deauthorize/clear/timeout settle this
      // request even while outgoing validation is still pending.
      this.pendingRequests.set(id, {
        type: String(type),
        resolve: resolve as (data: unknown) => void,
        reject,
        timeout: timeoutId,
        connectionRef
      });

      // Invalid data rejects with OutgoingValidationError and nothing is sent.
      validateOutgoing(String(type), this.events[type]?.schema, data)
        .then((checked) => {
          // Settled meanwhile (timeout, deauthorize, clear): send nothing.
          if (!this.pendingRequests.has(id)) return;
          const message = JSON.stringify({ type, data: checked, id });
          if (this.debug) {
            console.log('Sending request:', message.substring(0, 100));
          }
          sendFn(message);
        })
        .catch((error) => {
          if (!this.pendingRequests.has(id)) return;
          this.pendingRequests.delete(id);
          clearTimeout(timeoutId);
          reject(error);
        });
    });
  }

  /**
   * Clear pending requests (e.g., when WebSocket closes).
   * Server mode: pass the connection reference to clear only its requests
   * and drop its binding; omit it to clear everything.
   * Should be called when the WebSocket connection is closed.
   */
  public clearPendingRequests(connectionRef?: unknown): void {
    if (this.serverAuth && connectionRef !== undefined) {
      // deauthorize already rejects this connection's pending requests.
      this.deauthorize(connectionRef);
      return;
    }
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new WebSocketClosedError());
      this.pendingRequests.delete(id);
    }
    if (this.serverAuth) {
      for (const ref of Array.from(this.bindings.keys())) {
        this.deauthorize(ref);
      }
    }
  }

  /**
   * Get the number of pending requests
   */
  public getPendingRequestCount(): number {
    return this.pendingRequests.size;
  }

  /**
   * Check if there are any pending requests
   */
  public hasPendingRequests(): boolean {
    return this.pendingRequests.size > 0;
  }

  /**
   * Dispatch an event to registered handlers
   */
  private dispatchEvent<K extends keyof T>(
    type: K,
    data: any,
    metadata?: any
  ): void {
    const handlers = this.eventHandlers[type];
    if (handlers) {
      handlers.forEach((handler) => {
        handler(data as EventData<T, K>, metadata);
      });
    }
  }
}
