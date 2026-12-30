import type { EmitPayload, EventMap, IterableSource } from '../types/core';
import { CashflowError, OutgoingValidationError } from '../types/core';
import { validateOutgoing } from '../validate';
import type {
  AuthContext,
  AuthOptions,
  Authorized,
  ExpiryTimer,
  HeaderInput,
  Unauthorized
} from '../auth';
import {
  createAuthorizer,
  createExpiryTimer,
  isAuthorized,
  principalMatches,
  validateSseAuth
} from '../auth';

// Re-export types that consumers might need
export type { EmitPayload, BaseEvent, EventMap, IterableSource } from '../types/core';
export type {
  AccessContext,
  AuthContext,
  AuthOptions,
  Authorized,
  CanAccessEvent,
  Credential,
  HeaderInput,
  Revalidate,
  Unauthorized
} from '../auth';

export interface CashflowConfig<P = unknown> {
  /** Default headers to merge with standard SSE headers. */
  headers?: Record<string, string>;
  /**
   * Authentication is mandatory: every stream must pass `emitter.authorize()`
   * before `stream()` will open it. Constructing an emitter without `auth`
   * throws.
   */
  auth: AuthOptions<P>;
}

/** Written as the SSE `id:` field; the client sends the last one back as `Last-Event-ID`. */
export type EventId = string | number;

/**
 * Clients send `Last-Event-ID` as UTF-8, but runtimes hand header values over
 * with one character per byte. Reads those bytes as UTF-8, so a non-ASCII id
 * comes back as it was emitted. A value the runtime already decoded (or that
 * is not UTF-8) is returned unchanged.
 */
function decodeHeaderValue(value: string): string {
  // oxlint-disable-next-line no-control-regex -- intentional: detect raw high bytes in header values
  if (!/[\x80-\xff]/.test(value) || /[^\x00-\xff]/.test(value)) return value;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(value, (char) => char.charCodeAt(0))
    );
  } catch {
    return value;
  }
}


// Helper type to infer the item type from potential iterables
type InferItemType<D> = D extends Iterable<infer U>
  ? U
  : D extends AsyncIterable<infer V>
  ? V
  : D;

// Interface for storing client information
interface ClientInfo<P = unknown> {
  writer: WritableStreamDefaultWriter;
  /** Function to cleanup resources for this client. Accepts an optional reason. */
  cleanup: (reason?: unknown) => Promise<void>;
  /** Verified principal bound to this connection at authorize() time. */
  principal: P;
  /** Identity token distinguishing this connection from a replacement with the same id. */
  token: object;
}

export class CashflowEmitter<T extends EventMap, P = unknown> {
  private config: CashflowConfig<P>;
  // Store writer and its associated cleanup function for each client
  private clients: Map<string, ClientInfo<P>> = new Map();
  // Store the event definitions provided at initialization
  private eventDefinitions: T;
  private readonly authorizeFn: (
    input: HeaderInput,
    extra?: Partial<AuthContext>
  ) => Promise<Authorized<P> | Unauthorized>;

  constructor(events: T, config: CashflowConfig<P>) {
    // Authentication is mandatory. Fail closed before anything else.
    validateSseAuth(config.auth);
    this.eventDefinitions = events;
    this.config = config;
    this.authorizeFn = createAuthorizer<P>(config.auth);
  }

  /**
   * Initializes a new CashflowEmitter instance.
   * @param events - An object defining the events and their expected data types.
   * @param config - Configuration; `auth` ({ cookieName, verify }) is required.
   */
  public static init<T extends EventMap, P = unknown>(
    events: T,
    config: CashflowConfig<P>
  ): CashflowEmitter<T, P> {
    return new CashflowEmitter<T, P>(events, config);
  }

  /**
   * Verifies a request's credentials (`Authorization: Bearer …` or the
   * configured session cookie). On success returns the branded context that
   * `stream()` requires; on failure a result whose `response` is a ready
   * 401. Pass a Fetch `Request`, its `headers`, or a plain header record.
   */
  public async authorize(
    input: HeaderInput,
    extra?: Partial<AuthContext>
  ): Promise<Authorized<P> | Unauthorized> {
    return this.authorizeFn(input, extra);
  }

  private principalMatchesTarget(target: P, principal: P): boolean {
    return principalMatches(
      this.config.auth.principalKey,
      principal,
      target
    );
  }

  /** Per-event ACL for outbound SSE events. Deny (or a throwing hook) skips
   * the send for this client only. */
  private checkAccess(
    principal: P,
    eventName: string,
    clientId: string
  ): boolean {
    const hook = this.config.auth.canAccessEvent;
    if (!hook) return true;
    try {
      return (
        hook(principal, eventName, {
          transport: 'sse',
          direction: 'out',
          clientId
        }) === true
      );
    } catch (error) {
      console.error(
        'CashflowEmitter: canAccessEvent threw; denying event:',
        error
      );
      return false;
    }
  }

  /** Principal bound to a connected client, if it is still connected. */
  public getPrincipal(clientId: string): P | undefined {
    return this.clients.get(clientId)?.principal;
  }

  /** All connected clients and their verified principals. */
  public listConnections(): { clientId: string; principal: P }[] {
    return Array.from(this.clients.entries(), ([clientId, info]) => ({
      clientId,
      principal: info.principal
    }));
  }

  // Type guard for AsyncIterable
  private isAsyncIterable<Item = unknown>(
    value: unknown
  ): value is AsyncIterable<Item> {
    return (
      typeof value === 'object' &&
      value !== null &&
      Symbol.asyncIterator in value
    );
  }

  // Type guard for Iterable
  private isIterable<Item = unknown>(value: unknown): value is Iterable<Item> {
    return (
      typeof value === 'object' && value !== null && Symbol.iterator in value
    );
  }

  /**
   * Ensures the data is an iterable source (sync or async).
   * If the input is not iterable, it's wrapped in an async generator yielding the single item.
   * Preserves the inferred item type.
   */
  private ensureIterable<D>(data: D): IterableSource<InferItemType<D>> {
    type Item = InferItemType<D>;

    if (this.isIterable<Item>(data)) {
      return data;
    }
    if (this.isAsyncIterable<Item>(data)) {
      return data;
    }

    // Wrap single item in an async generator for consistent handling
    async function* singleItemGenerator(): AsyncIterable<Item> {
      yield data as Item;
    }
    return singleItemGenerator();
  }

  /**
   * Safely writes a pre-formatted string chunk to the writer.
   * Returns true on success, false on failure.
   */
  private async writeChunk(
    writer: WritableStreamDefaultWriter,
    chunkString: string
  ): Promise<boolean> {
    try {
      // Underlying `write` doesn't guarantee completion on return, but await helps backpressure.
      await writer.write(chunkString);
      return true;
    } catch (error) {
      // Error during write usually means the connection is broken.
      console.warn('CashflowEmitter: Error writing chunk:', error);
      return false; // Indicate failure
    }
  }

  /** An `id:` line. CR, LF and NULL cannot appear in an event id, so they are dropped. */
  private idLine(id: EventId | undefined): string {
    return id === undefined
      ? ''
      : `id: ${String(id).replace(/[\r\n\0]/g, '')}\n`;
  }

  /**
   * Handles emitting events where the data is potentially iterable (stream: true).
   * Chunks the data according to event config or defaults.
   * The id is written after the last chunk, so a client that lost the
   * connection halfway does not record the event as received.
   */
  private async emitStreamEvent<K extends keyof T>(
    writer: WritableStreamDefaultWriter,
    event_type: K,
    payload: EmitPayload<T, K>, // Expects the specific payload type for the event
    id?: EventId
  ): Promise<void> {
    const event_config = this.eventDefinitions[event_type];
    // `chunk_size` is the documented builder option; `chunkSize` is the BaseEvent field.
    const chunk_size =
      event_config?.chunkSize ??
      (event_config as { chunk_size?: number } | undefined)?.chunk_size ??
      1024;
    const schema = event_config?.schema;

    // Extract data from payload for streaming - streaming events must have data property
    const data = (payload as any).data;
    if (data === undefined) {
      throw new Error(`Stream event ${String(event_type)} requires a 'data' property`);
    }

    // Infer the type of items within the data
    type Item = InferItemType<T[K]['data']>;
    const iterable = this.ensureIterable<T[K]['data']>(data);

    let chunk: Item[] = [];
    let writeSuccess = true;

    try {
      for await (const item of iterable) {
        chunk.push(item);
        if (chunk.length >= chunk_size) {
          const valid = (await validateOutgoing(
            String(event_type),
            schema,
            chunk
          )) as Item[];
          // Create payload with chunked data, preserving other properties
          const chunkPayload = { ...payload, data: valid } as any;
          const event_data = `event: ${String(
            event_type
          )}\ndata: ${JSON.stringify(chunkPayload)}\n\n`;
          writeSuccess = await this.writeChunk(writer, event_data);
          if (!writeSuccess) break; // Stop iteration if write failed
          chunk = []; // Reset chunk
        }
      }
      // Send any remaining items after the loop finishes (if write hasn't failed)
      if (writeSuccess && chunk.length > 0) {
        const validLast = (await validateOutgoing(
          String(event_type),
          schema,
          chunk
        )) as Item[];
        // Create payload with remaining chunked data, preserving other properties
        const finalPayload = { ...payload, data: validLast } as any;
        const event_data = `event: ${String(
          event_type
        )}\ndata: ${JSON.stringify(finalPayload)}\n\n`;
        writeSuccess = await this.writeChunk(writer, event_data);
      }
      // A block with only an id sets the client's last event id and dispatches nothing.
      if (writeSuccess && id !== undefined) {
        await this.writeChunk(writer, `${this.idLine(id)}\n`);
      }
    } catch (error) {
      if (error instanceof OutgoingValidationError) throw error;
      // Error during iteration itself (write failures already stopped the loop).
      console.error(
        `CashflowEmitter: Error iterating stream for event ${String(event_type)}:`,
        error
      );
      throw error;
    }
  }

  /**
   * Handles emitting a single event payload (stream: false or undefined).
   */
  private async emitSingleEvent<K extends keyof T>(
    writer: WritableStreamDefaultWriter,
    event_type: K,
    payload: EmitPayload<T, K>, // Expects the specific payload type for the event
    id?: EventId
  ): Promise<void> {
    // Send the structured payload, correctly JSON stringified.
    const event_data = `${this.idLine(id)}event: ${String(
      event_type
    )}\ndata: ${JSON.stringify(payload)}\n\n`;
    await this.writeChunk(writer, event_data);
  }

  /**
   * Validates a non-stream event's `data` against its schema before anything
   * is written. Stream events are validated chunk by chunk while streaming.
   * Throws OutgoingValidationError; resolves with the payload carrying the
   * schema output.
   */
  private async checkOutgoing<K extends keyof T>(
    event_type: K,
    payload: EmitPayload<T, K>
  ): Promise<EmitPayload<T, K>> {
    const config = this.eventDefinitions[event_type];
    if (!config?.schema || config.stream) return payload;
    const data = await validateOutgoing(
      String(event_type),
      config.schema,
      (payload as any)?.data
    );
    return { ...(payload as object), data } as EmitPayload<T, K>;
  }

  /**
   * Internal router to dispatch events to one client (single vs. stream),
   * gated by the per-event ACL. Returns false when the ACL denied the event.
   */
  private async emitEventEntry<K extends keyof T>(
    clientId: string,
    entry: ClientInfo<P>,
    event_type: K,
    payload: EmitPayload<T, K>, // Expects the specific payload type for the event
    id?: EventId
  ): Promise<boolean> {
    if (!this.checkAccess(entry.principal, String(event_type), clientId)) {
      console.warn(
        `CashflowEmitter: Access denied for client ${clientId} event ${String(
          event_type
        )}`
      );
      return false;
    }
    const event_config = this.eventDefinitions[event_type];

    // Check the definition provided during initialization
    if (event_config?.stream) {
      await this.emitStreamEvent(entry.writer, event_type, payload, id);
    } else {
      await this.emitSingleEvent(entry.writer, event_type, payload, id);
    }
    return true;
  }

  /**
   * Generates standard SSE headers, merged with configured and override headers.
   * Intended to be used by the server framework when creating the HTTP Response.
   * @param headers_override - Specific headers to add or override for this response.
   */
  public headers(headers_override?: Record<string, string>): Headers {
    const defaultHeaders = {
      'Content-Type': 'text/event-stream',
      'Content-Encoding': 'none',
      'Cache-Control': 'no-cache, no-transform',
      Vary: 'Authorization, Cookie',
      Connection: 'keep-alive',
      // Sensible CORS defaults - consider making Access-Control-Allow-Origin configurable
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers':
        'Origin, X-Requested-With, Content-Type, Accept'
    };

    return new Headers({
      ...defaultHeaders, // Start with SSE defaults
      ...this.config.headers, // Merge configured defaults
      ...headers_override // Apply specific overrides
    });
  }

  /**
   * Creates a ReadableStream for a new SSE connection.
   * The stream outputs Uint8Array chunks representing the SSE message payload.
   * @param options - Configuration for this specific stream connection.
   * @param options.authorized - Branded context from `emitter.authorize()`. Required. A stream without it throws.
   * @param options.callback - Function executed when the connection starts. Receives an `emit` function scoped to this client and the `clientId`.
   * @param options.clientId - Optional custom client ID. If not provided, a random one is generated.
   * @param options.ondisconnect - Optional callback executed when this client disconnects.
   * @param options.signal - Optional AbortSignal to link stream lifecycle to an external signal (e.g., HTTP request).
   * @param options.retry - Optional reconnection delay in ms, sent once as a `retry:` field when the stream opens.
   * @param options.lastEventId - The request's `Last-Event-ID` header as received, if any. Decoded as UTF-8 and passed to `callback` so it can replay missed events.
   * @param options.keepAlive - Optional interval in ms at which a comment line is written, so proxies keep an idle connection open.
   */
  public stream({
    authorized,
    callback,
    clientId: customClientId,
    ondisconnect,
    signal,
    retry,
    lastEventId,
    keepAlive
  }: {
    authorized: Authorized<P>;
    callback: (
      emit: <K extends keyof T>(
        event_type: K,
        payload: EmitPayload<T, K>,
        id?: EventId
      ) => Promise<void>,
      clientId: string,
      lastEventId: string | undefined,
      principal: P
    ) => void | Promise<void>; // Allow async setup
    clientId?: string;
    ondisconnect?: (clientId: string, principal: P) => void;
    signal?: AbortSignal;
    retry?: number;
    lastEventId?: string | null;
    keepAlive?: number;
  }): ReadableStream<Uint8Array> {
    // Explicitly returns stream of bytes

    // Authentication is mandatory: only emitter.authorize() can mint this.
    if (!isAuthorized<P>(authorized)) {
      throw new CashflowError(
        'CashflowEmitter.stream() requires an `authorized` context from emitter.authorize(). Authentication is mandatory'
      );
    }
    const principal = authorized.principal;

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const emitterInstance = this; // Stable reference for closures
    const connectionToken = {};
    let clientIdRef: string | null = null; // Ref for cancellation/cleanup
    let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
    let expiryTimer: ExpiryTimer | undefined;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const encoder = new TextEncoder();
        // Use TransformStream for encoding and managing writer lifecycle conveniently
        const { readable, writable } = new TransformStream<string, Uint8Array>({
          transform(chunk, ctl) {
            ctl.enqueue(encoder.encode(chunk)); // Encode string messages to bytes
          }
        });

        const writer = writable.getWriter();

        clientIdRef = customClientId || Math.random().toString(36).slice(2, 9);
        const clientId = clientIdRef; // Local non-nullable ref

        // --- Idempotent Cleanup Function ---
        // Handles all disconnection aspects for this specific client.
        let cleanedUp = false;
        const cleanup = async (reason?: unknown) => {
          if (cleanedUp) return;
          cleanedUp = true;
          // A newer stream may have claimed the same clientId; never remove
          // its entry or fire our ondisconnect callback in that case.
          const ownsEntry =
            emitterInstance.clients.get(clientId)?.token === connectionToken;

          const reasonStr =
            reason instanceof Error ? reason.message : String(reason);
          console.debug(
            `CashflowEmitter: Cleaning up client ${clientId}${
              reason ? ` (Reason: ${reasonStr})` : ''
            }`
          );

          // 1. Remove from active clients *before* potentially slow operations
          if (ownsEntry) emitterInstance.clients.delete(clientId);
          clearInterval(keepAliveTimer);
          expiryTimer?.cancel();

          // 2. Call user's disconnect callback
          if (ownsEntry && ondisconnect) {
            try {
              ondisconnect(clientId, principal);
            } catch (err) {
              console.error(
                `CashflowEmitter: Error in ondisconnect for ${clientId}:`,
                err
              );
            }
          }

          // 3. Abort the writer to stop any pending writes and signal downstream
          if (writer) {
            // Don't await abort, just fire and forget. Catch potential rejection.
            writer.abort(reason).catch((_err) => {
              /* Usually safe to ignore abort errors */
            });
          }

          // 4. Ensure the main ReadableStream controller is closed if it's still active
          try {
            // desiredSize becomes null when closed/errored
            if (controller.desiredSize !== null) {
              controller.close(); // Graceful close if possible
            }
          } catch {
            /* Ignore error if already closed/errored */
          }
        };
        // ------------------------------------

        // Replace any live connection using the same id before registering.
        const existing = emitterInstance.clients.get(clientId);
        if (existing) await existing.cleanup('Client ID replaced');
        // Store client info (including the verified principal)
        emitterInstance.clients.set(clientId, {
          writer,
          cleanup,
          principal,
          token: connectionToken
        });

        // Typed emit function scoped to this client's writer
        const emit = async <K extends keyof T>(
          event_type: K,
          payload: EmitPayload<T, K>,
          id?: EventId
        ): Promise<void> => {
          // Only attempt to emit if the client is still considered connected
          const entry = emitterInstance.clients.get(clientId);
          if (entry) {
            const checked = await emitterInstance.checkOutgoing(
              event_type,
              payload
            );
            await emitterInstance.emitEventEntry(
              clientId,
              entry,
              event_type,
              checked,
              id
            );
          } else {
            console.warn(
              `CashflowEmitter: Attempted to emit to disconnected client ${clientId}`
            );
            // Optionally throw an error here if needed
            // throw new Error(`Client ${clientId} is disconnected.`);
          }
        };

        // --- Event Listener Handling ---
        const externalAbortHandler = () => {
          console.debug(
            `CashflowEmitter: External signal aborted for client ${clientId}.`
          );
          cleanup('External Signal Abort'); // Trigger cleanup
        };
        // Add listener if signal is provided
        signal?.addEventListener('abort', externalAbortHandler, { once: true });
        // Abort events are not replayed on an already-aborted signal.
        if (signal?.aborted) {
          externalAbortHandler();
          return;
        }

        // Cleanup listener when the stream naturally ends or errors
        const removeSignalListener = () => {
          signal?.removeEventListener('abort', externalAbortHandler);
        };
        // --- End Event Listener Handling ---

        // Pipe the encoded bytes to the main stream controller
        readable
          .pipeTo(
            new WritableStream({
              write(chunk) {
                try {
                  if (controller.desiredSize !== null) {
                    controller.enqueue(chunk);
                  } else {
                    // Controller closed, stop piping (shouldn't happen often if cleanup works)
                    console.warn(
                      `CashflowEmitter: Controller closed for ${clientId}, but pipe write attempted.`
                    );
                    // Might need to abort the readable side of transform stream here?
                  }
                } catch (error) {
                  console.error(
                    `CashflowEmitter: Error enqueueing chunk for client ${clientId}:`,
                    error
                  );
                  cleanup('Enqueue Error'); // Trigger cleanup on enqueue failure
                }
              },
              close() {
                // Internal pipe finished gracefully - usually means writer was closed intentionally
                // console.debug(`CashflowEmitter: Internal pipe closed for ${clientId}`);
                removeSignalListener();
                try {
                  if (controller.desiredSize !== null) {
                    controller.close(); // Ensure main controller is also closed
                  }
                } catch {
                  /* Ignore */
                }
              },
              abort(reason) {
                console.error(
                  `CashflowEmitter: Internal pipe aborted for client ${clientId}:`,
                  reason
                );
                removeSignalListener();
                // Abort here likely means connection issue from source (writer)
                cleanup(reason ?? 'Internal Pipe Abort'); // Trigger cleanup
                try {
                  if (controller.desiredSize !== null) {
                    controller.error(reason); // Signal error to stream consumer
                  }
                } catch {
                  /* Ignore */
                }
              }
            })
          )
          .catch((error) => {
            // Catch errors from the piping process itself (less common)
            console.error(
              `CashflowEmitter: Error piping stream for client ${clientId}:`,
              error
            );
            cleanup(error ?? 'Pipe Error'); // Trigger cleanup
            removeSignalListener();
          });

        // Watch for the writer closing/erroring independently (e.g., write error caught by writeChunk)
        writer.closed
          .catch((error) => {
            console.warn(
              `CashflowEmitter: Writer closed unexpectedly for client ${clientId}:`,
              error
            );
            cleanup(error ?? 'Writer Closed Error'); // Trigger cleanup
          })
          .finally(() => {
            // Always remove listener when writer loop finishes, regardless of success/error
            removeSignalListener();
          });

        if (retry !== undefined) {
          void emitterInstance.writeChunk(writer, `retry: ${retry}\n\n`);
        }
        if (keepAlive) {
          keepAliveTimer = setInterval(() => {
            void emitterInstance.writeChunk(writer, ': keep-alive\n\n');
          }, keepAlive);
        }
        const authConfig = emitterInstance.config.auth;
        if (authConfig.maxConnectionAgeMs !== undefined) {
          expiryTimer = createExpiryTimer({
            maxAgeMs: authConfig.maxConnectionAgeMs,
            authorizedAt: authorized.authorizedAt,
            run: authConfig.revalidate
              ? () =>
                  authConfig.revalidate!(principal, {
                    transport: 'sse',
                    clientId,
                    authorizedAt: authorized.authorizedAt
                  })
              : undefined,
            onExpire: () => {
              console.log(
                `CashflowEmitter: Auth expired for client ${clientId}; disconnecting.`
              );
              void cleanup('auth-expired');
            }
          });
        }

        // Execute the user's setup callback
        try {
          console.log(`CashflowEmitter: Client ${clientId} connected.`);
          await callback(
            emit,
            clientId,
            lastEventId ? decodeHeaderValue(lastEventId) : undefined,
            principal
          );
          // If the callback completing naturally means the stream should end,
          // you might close the writer here:
          // await writer.close(); // This would trigger the pipe close/cleanup path.
          // Usually for SSE, the connection stays open until explicitly closed or cancelled.
        } catch (error) {
          console.error(
            `CashflowEmitter: Error in stream callback for client ${clientId}:`,
            error
          );
          if (controller.desiredSize !== null) {
            controller.error(error); // Propagate callback error to the stream consumer
          }
          await cleanup(error); // Ensure cleanup happens on callback error
        }
      },

      // cancel is called when the *consumer* of the ReadableStream stops reading
      // (e.g., browser closes connection, or downstream pipe breaks)
      async cancel(reason) {
        console.debug(
          `CashflowEmitter: Stream cancelled for client ${clientIdRef}${
            reason ? ` (Reason: ${reason})` : ''
          }`
        );
        const clientId = clientIdRef; // Get the captured clientId
        if (clientId) {
          const clientInfo = emitterInstance.clients.get(clientId);
          if (clientInfo) {
            // Call the specific cleanup function associated with this client
            await clientInfo.cleanup(reason ?? 'Cancel'); // Pass reason
          }
        }
        // No need to iterate all clients here! This only affects the cancelled stream.
      }
    });

    return stream;
  }

  /**
   * Sends an event to all currently connected clients.
   * Uses Promise.allSettled to attempt sending to all, even if some fail.
   */
  public async broadcast<K extends keyof T>(
    event_type: K,
    payload: EmitPayload<T, K>,
    id?: EventId
  ): Promise<void> {
    const checked = await this.checkOutgoing(event_type, payload);
    // Get a stable list of client entries [clientId, clientInfo] *before* awaiting
    const clientEntries = Array.from(this.clients.entries());
    if (clientEntries.length === 0) {
      return; // Nothing to broadcast to
    }

    const promises = clientEntries.map(([clientId, entry]) =>
      this.emitEventEntry(clientId, entry, event_type, checked, id)
    );

    const results = await Promise.allSettled(promises);
    const invalid = results.find(
      (r): r is PromiseRejectedResult =>
        r.status === 'rejected' && r.reason instanceof OutgoingValidationError
    );
    if (invalid) throw invalid.reason;

    // Process results, relating back to the stable clientEntries list
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        // Get the corresponding client entry using the index
        const clientEntry = clientEntries[index]; // Type is [string, ClientInfo] | undefined

        // *** FIX: Check if clientEntry exists before accessing it ***
        if (clientEntry) {
          const clientId = clientEntry[0]; // Safely access the clientId (the key)
          console.error(
            `CashflowEmitter: Failed to broadcast event ${String(
              event_type
            )} to client ${clientId}:`,
            result.reason
          );

          // Optional: Attempt to disconnect the client that failed broadcasting
          // Consider potential race conditions if broadcast is called very frequently
          // this.disconnectClient(clientId);
        } else {
          // This case indicates a logic error or unexpected concurrent modification,
          // but satisfies TypeScript's check.
          console.error(
            `CashflowEmitter: Mismatch processing broadcast result at index ${index}. Client entry not found.`
          );
        }
      }
    });
  }

  /**
   * Gracefully disconnects a specific client by closing its writer.
   * The cleanup function associated with the client will handle map removal and ondisconnect.
   * @param clientId - The ID of the client to disconnect.
   */
  public async disconnectClient(clientId: string): Promise<void> {
    const clientInfo = this.clients.get(clientId);
    if (clientInfo) {
      console.log(
        `CashflowEmitter: Disconnecting client ${clientId} by server request.`
      );
      // Trigger the cleanup process for this specific client
      await clientInfo.cleanup('Server Disconnect Request');
    } else {
      console.warn(
        `CashflowEmitter: Attempted to disconnect non-existent client ${clientId}`
      );
    }
  }

  /**
   * Sends an event to a single specific client identified by its ID.
   */
  public async sendToClient<K extends keyof T>(
    clientId: string,
    event_type: K,
    payload: EmitPayload<T, K>,
    id?: EventId
  ): Promise<void> {
    const checked = await this.checkOutgoing(event_type, payload);
    const clientInfo = this.clients.get(clientId);
    if (clientInfo) {
      try {
        await this.emitEventEntry(
          clientId,
          clientInfo,
          event_type,
          checked,
          id
        );
      } catch (error) {
        if (error instanceof OutgoingValidationError) throw error;
        console.error(
          `CashflowEmitter: Error sending event ${String(
            event_type
          )} to client ${clientId}:`,
          error
        );
        // Optional: Trigger disconnect on send error
        // await clientInfo.cleanup(error ?? `Send Error to ${clientId}`);
      }
    } else {
      // Log if trying to send to a client that's no longer in the map
      console.warn(
        `CashflowEmitter: Client ${clientId} not found for sendToClient event ${String(
          event_type
        )}.`
      );
    }
  }

  /**
   * Sends an event to every connection whose principal matches `target`
   * (per `auth.principalKey`, or `Object.is`). Returns the number of
   * connections written to; ACL-denied connections are skipped.
   */
  public async sendToPrincipal<K extends keyof T>(
    target: P,
    event_type: K,
    payload: EmitPayload<T, K>,
    id?: EventId
  ): Promise<number> {
    const checked = await this.checkOutgoing(event_type, payload);
    const matches = Array.from(this.clients.entries()).filter(([, info]) =>
      this.principalMatchesTarget(target, info.principal)
    );
    let sent = 0;
    for (const [clientId, info] of matches) {
      try {
        if (
          await this.emitEventEntry(clientId, info, event_type, checked, id)
        ) {
          sent++;
        }
      } catch (error) {
        if (error instanceof OutgoingValidationError) throw error;
        console.error(
          `CashflowEmitter: Error sending event ${String(
            event_type
          )} to client ${clientId}:`,
          error
        );
      }
    }
    return sent;
  }

  /**
   * Sends an event to every connection whose principal satisfies
   * `predicate`. Returns the number of connections written to;
   * ACL-denied connections are skipped.
   */
  public async broadcastTo<K extends keyof T>(
    predicate: (principal: P, clientId: string) => boolean,
    event_type: K,
    payload: EmitPayload<T, K>,
    id?: EventId
  ): Promise<number> {
    const checked = await this.checkOutgoing(event_type, payload);
    const matches = Array.from(this.clients.entries()).filter(
      ([clientId, info]) => predicate(info.principal, clientId)
    );
    const results = await Promise.allSettled(
      matches.map(([clientId, info]) =>
        this.emitEventEntry(clientId, info, event_type, checked, id)
      )
    );
    const invalid = results.find(
      (r): r is PromiseRejectedResult =>
        r.status === 'rejected' && r.reason instanceof OutgoingValidationError
    );
    if (invalid) throw invalid.reason;
    let sent = 0;
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        if (result.value) sent++;
      } else {
        const match = matches[index];
        console.error(
          `CashflowEmitter: Failed to broadcast event ${String(
            event_type
          )} to client ${match ? match[0] : '?'}:`,
          result.reason
        );
      }
    });
    return sent;
  }

  /**
   * Disconnects every connection whose principal matches `target`.
   * Returns the number of connections disconnected.
   */
  public async disconnectByPrincipal(target: P): Promise<number> {
    const matches = Array.from(this.clients.entries()).filter(([, info]) =>
      this.principalMatchesTarget(target, info.principal)
    );
    let count = 0;
    for (const [clientId, info] of matches) {
      console.log(
        `CashflowEmitter: Disconnecting client ${clientId} by principal request.`
      );
      await info.cleanup('Server Disconnect By Principal');
      count++;
    }
    return count;
  }

  /**
   * Returns an array of IDs of all currently connected clients.
   */
  public getConnectedClients(): string[] {
    return Array.from(this.clients.keys());
  }
}
