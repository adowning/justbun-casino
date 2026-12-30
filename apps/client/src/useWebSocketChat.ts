import { onUnmounted, ref, shallowRef } from 'vue';
import {
  CashflowSocketAdapter,
  connectWebSocket,
  type ManagedWebSocket,
} from 'realtime/websocket';
import { events } from './events';

export type WsState = 'idle' | 'connecting' | 'live' | 'closed';

export interface ChatEcho {
  text: string;
  from: string;
}

/**
 * Ticket-authenticated WebSocket chat. `connectWebSocket` calls the
 * ticketProvider before every (re)connect, so each attempt presents a
 * fresh single-use ticket minted by /api/ws-ticket — reconnects never
 * reuse a burned ticket. Messages go through a client-mode
 * CashflowSocketAdapter using the shared event map.
 */
export function useWebSocketChat() {
  const state = ref<WsState>('idle');
  const echoes = ref<ChatEcho[]>([]);
  const ticketFetches = ref(0);
  const handle = shallowRef<ManagedWebSocket | null>(null);
  const adapter = shallowRef<CashflowSocketAdapter<typeof events> | null>(null);

  adapter.value = new CashflowSocketAdapter(events);
  adapter.value.on('chat.echo', (data: { text: string; from: string }) => {
    echoes.value = [{ text: data.text, from: data.from }, ...echoes.value].slice(0, 40);
  });

  async function fetchTicket(): Promise<string> {
    ticketFetches.value++;
    const res = await fetch('/api/ws-ticket', {
      headers: { Authorization: 'Bearer demo-token' },
    });
    if (!res.ok) throw new Error(`ticket request failed: ${res.status}`);
    const body = (await res.json()) as { ticket: string };
    return body.ticket;
  }

  async function start() {
    stop();
    state.value = 'connecting';
    const managed = await connectWebSocket('ws://localhost:5181/api/ws', {
      queryParam: 'ticket',
      ticketProvider: fetchTicket,
    });
    handle.value = managed;

    // Route every socket message through the adapter; rebind listeners
    // whenever the managed handle swaps sockets on reconnect.
    managed.addEventListener('open', () => {
      state.value = 'live';
    });
    managed.addEventListener('close', () => {
      if (state.value === 'live') state.value = 'connecting';
      // Reject RPCs still waiting on the dead socket (WebSocketClosedError).
      adapter.value?.clearPendingRequests();
    });
    managed.addEventListener('message', (event: MessageEvent) => {
      adapter.value?.handleMessage(String(event.data));
    });
    void managed.opened.catch(() => {
      state.value = 'closed';
    });
  }

  function sendChat(text: string): boolean {
    const socket = handle.value?.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({ type: 'chat', data: { text } }));
    return true;
  }

  /**
   * RPC over the same socket: resolves with the server's reply to
   * `rpc.add`. Rejects with RequestTimeoutError after 5s, or
   * WebSocketClosedError if the socket closes first.
   */
  async function rpcAdd(a: number, b: number): Promise<number> {
    const socket = handle.value?.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !adapter.value) {
      throw new Error('WebSocket is not live');
    }
    const { sum } = await adapter.value.request(
      'rpc.add',
      { a, b },
      (msg) => socket.send(msg),
      5000
    );
    return sum;
  }

  function stop() {
    handle.value?.close();
    handle.value = null;
    if (state.value !== 'idle') state.value = 'closed';
  }

  onUnmounted(stop);

  return { state, echoes, ticketFetches, start, stop, sendChat, rpcAdd };
}
