import { onUnmounted, ref, shallowRef } from 'vue';
import { CashflowClient } from 'realtime/client';
import { events, type StreamEvent } from './events';

const STORAGE_KEY = 'realtime-vue-vapor:last-event-id';

export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'stopped';

export interface LogEntry {
  id: string;
  event: StreamEvent;
}

/**
 * Vue composable owning a CashflowClient lifecycle: reconnect, resume from the
 * last received event id, and cleanup on component unmount.
 */
export function useCashflowStream() {
  const state = ref<ConnectionState>('idle');
  const log = ref<LogEntry[]>([]);
  const clients = ref(0);
  const reconnectAttempt = ref(0);
  const lastEventId = ref(localStorage.getItem(STORAGE_KEY) ?? '');
  const stream = shallowRef<CashflowClient<typeof events> | null>(null);

  function record(event: StreamEvent) {
    const id = stream.value?.lastEventId ?? '';
    lastEventId.value = id;
    if (id) localStorage.setItem(STORAGE_KEY, id);
    // EventSource path does not dispatch an `open` event on CashflowClient.
    if (state.value === 'connecting' || state.value === 'reconnecting') {
      state.value = 'live';
    }
    if (event.type === 'status') clients.value = event.data;
    log.value = [{ id, event }, ...log.value].slice(0, 40);
  }

  function stop() {
    stream.value?.close();
    stream.value = null;
    state.value = 'stopped';
  }

  function start() {
    stop();

    const client = CashflowClient.init(events, {
      reconnect: true,
      lastEventId: lastEventId.value || undefined,
    });
    stream.value = client;

    client.addEventListener('open', () => {
      state.value = 'live';
      reconnectAttempt.value = 0;
    });
    client.addEventListener('reconnect', (event) => {
      state.value = 'reconnecting';
      reconnectAttempt.value = (event as CustomEvent).detail.attempt;
    });
    client.addEventListener('close', () => {
      if (stream.value === client) state.value = 'stopped';
    });

    // CashflowClient dispatches the parsed SSE payload (without `type`), so tag
    // each one with the event name known at the registration site.
    client
      .on('status', (payload) => record({ ...payload, type: 'status' }))
      .on('tick', (payload) => record({ ...payload, type: 'tick' }))
      .on('notice', (payload) => record({ ...payload, type: 'notice' }))
      .on('headline', (payload) => record({ ...payload, type: 'headline' }));

    state.value = 'connecting';
    void client
      .prepare('/api/events', {
        method: 'GET',
        headers: {
          // Demo credential accepted by the verifier in ./sse-server.ts.
          Authorization: 'Bearer demo-token'
        }
      })
      .stream();
  }

  function clearLog() {
    log.value = [];
    lastEventId.value = '';
    localStorage.removeItem(STORAGE_KEY);
  }

  function sendNotice(message: string) {
    return fetch('/api/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });
  }

  onUnmounted(stop);

  return {
    state,
    log,
    clients,
    reconnectAttempt,
    lastEventId,
    start,
    stop,
    clearLog,
    sendNotice,
  };
}
