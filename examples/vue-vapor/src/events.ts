// Relative to source: this module is also imported while Vite loads its config,
// before Vite's `resolve.alias` entries are active. Client code can import
// 'realtime' / 'realtime/client' directly.
import { CashflowEvents } from '../../../packages/realtime/src/index.ts';

/**
 * Shared, type-safe event map. Both the SSE server and the Vue Vapor client
 * import this file, so emitters and handlers stay in sync at compile time.
 */
export const events = new CashflowEvents()
  .defineEvent('status', {
    message: '' as string,
    data: 0 as number, // connected client count
  })
  .defineEvent('tick', {
    data: 0 as number, // sequence number
  })
  .defineEvent('notice', {
    message: '' as string,
  })
  .defineEvent('headline', {
    data: [] as string[],
    stream: true,
    chunkSize: 1,
  })
  // WebSocket events (ticket-authenticated; see sse-server.ts). `chat` is
  // what a client sends; `chat.echo` is what the server sends back.
  .defineEvent('chat', {
    data: { text: '' } as { text: string },
  })
  .defineEvent('chat.echo', {
    data: { text: '', from: '' } as { text: string; from: string },
  })
  // RPC over WebSocket: the client calls `request('rpc.add', ...)` and the
  // server answers with the same `id`, so the reply resolves that call.
  .defineEvent('rpc.add', {
    data: { a: 0, b: 0 } as { a: number; b: number },
    response: { sum: 0 } as { sum: number },
  })
  .build();

export type StreamEventName =
  | 'status'
  | 'tick'
  | 'notice'
  | 'headline'
  | 'chat'
  | 'chat.echo';

/** Union of every payload the client can receive from `.on(...)`. */
export type StreamEvent = (typeof events)[StreamEventName];
