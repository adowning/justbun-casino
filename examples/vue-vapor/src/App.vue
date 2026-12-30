<script setup lang="ts" vapor>
import { computed, onMounted, ref } from 'vue';
import { useCashflowStream } from './useCashflow';
import { useWebSocketChat } from './useWebSocketChat';
import type { StreamEvent } from './events';
import SdkDemo from './SdkDemo.vue';

const {
  state,
  log,
  clients,
  reconnectAttempt,
  lastEventId,
  start,
  stop,
  clearLog,
  sendNotice,
} = useCashflowStream();

const {
  state: wsState,
  echoes,
  ticketFetches,
  start: startWs,
  stop: stopWs,
  sendChat,
  rpcAdd,
} = useWebSocketChat();

const chatText = ref('Hello over WebSocket');

const notice = ref('Hello from Vue Vapor');
const sending = ref(false);
const active = computed(
  () => state.value === 'live' || state.value === 'reconnecting'
);

onMounted(start);

function describe(event: StreamEvent): string {
  switch (event.type) {
    case 'status':
      return `${event.message} (${event.data} client${event.data === 1 ? '' : 's'})`;
    case 'tick':
      return `Tick #${event.data}`;
    case 'notice':
      return event.message;
    case 'headline':
      return `Chunk: ${event.data.join(', ')}`;
    case 'chat':
      return `Chat: ${event.data.text}`;
    case 'chat.echo':
      return `Echo from ${event.data.from}: ${event.data.text}`;
  }
}

function sendWsChat() {
  const text = chatText.value.trim();
  if (!text) return;
  if (sendChat(text)) chatText.value = '';
}

const rpcA = ref(2);
const rpcB = ref(3);
const rpcResult = ref('');

async function runRpc() {
  rpcResult.value = 'calling…';
  try {
    const sum = await rpcAdd(Number(rpcA.value), Number(rpcB.value));
    rpcResult.value = `${rpcA.value} + ${rpcB.value} = ${sum} (via RPC)`;
  } catch (error) {
    rpcResult.value = `RPC failed: ${(error as Error).message}`;
  }
}

async function broadcast() {
  const message = notice.value.trim();
  if (!message) return;
  sending.value = true;
  try {
    await sendNotice(message);
    notice.value = '';
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <main class="shell">
    <header class="hero">
      <div>
        <p class="eyebrow">realtime × Vue 3.6 Vapor</p>
        <h1>Typed SSE stream</h1>
        <p class="subtitle">
          One shared event map, a <code>CashflowEmitter</code> in Vite's dev
          server, and a <code>CashflowClient</code> driven by Vapor reactivity.
        </p>
      </div>
      <div class="connection" :class="state">
        <span class="dot"></span>
        <span>{{ state }}</span>
      </div>
    </header>

    <section class="stats">
      <div class="stat">
        <span class="label">Connected clients</span>
        <strong>{{ clients }}</strong>
      </div>
      <div class="stat">
        <span class="label">Events received</span>
        <strong>{{ log.length }}</strong>
      </div>
      <div class="stat">
        <span class="label">Reconnect attempts</span>
        <strong>{{ reconnectAttempt }}</strong>
      </div>
      <div class="stat wide">
        <span class="label">Last event id (resume cursor)</span>
        <code>{{ lastEventId || '—' }}</code>
      </div>
    </section>

    <section class="controls">
      <button v-if="active" @click="stop">Disconnect</button>
      <button v-else class="primary" @click="start">Connect</button>
      <button @click="clearLog">Clear log &amp; cursor</button>
      <form class="broadcast" @submit.prevent="broadcast">
        <input
          v-model="notice"
          type="text"
          placeholder="Broadcast a notice…"
          aria-label="Broadcast message"
        />
        <button type="submit" :disabled="sending || !notice.trim()">
          Broadcast
        </button>
      </form>
    </section>

    <section class="controls">
      <div class="connection" :class="wsState">
        <span class="dot"></span>
        <span>ws: {{ wsState }}</span>
      </div>
      <button v-if="wsState === 'live' || wsState === 'connecting'" @click="stopWs">
        Disconnect WS
      </button>
      <button v-else class="primary" @click="startWs">Connect WS</button>
      <span class="label">tickets fetched: {{ ticketFetches }}</span>
      <form class="broadcast" @submit.prevent="sendWsChat">
        <input
          v-model="chatText"
          type="text"
          placeholder="Chat over WebSocket…"
          aria-label="Chat message"
        />
        <button type="submit" :disabled="wsState !== 'live' || !chatText.trim()">
          Send chat
        </button>
      </form>
      <ul v-if="echoes.length">
        <li v-for="(echo, i) in echoes" :key="i">
          <span class="type">chat.echo</span>
          <span class="payload">from {{ echo.from }}: {{ echo.text }}</span>
        </li>
      </ul>
      <form class="broadcast" @submit.prevent="runRpc">
        <input
          v-model.number="rpcA"
          type="number"
          aria-label="RPC first operand"
        />
        <input
          v-model.number="rpcB"
          type="number"
          aria-label="RPC second operand"
        />
        <button type="submit" :disabled="wsState !== 'live'">
          Add over RPC
        </button>
      </form>
      <p v-if="rpcResult" class="label">{{ rpcResult }}</p>
    </section>

    <section class="feed">
      <div class="feed-head">
        <h2>Event log</h2>
        <span>newest first</span>
      </div>
      <p v-if="log.length === 0" class="empty">
        Waiting for events from <code>/api/events</code>…
      </p>
      <ul v-else>
        <li v-for="(entry, index) in log" :key="`${entry.id}-${index}`">
          <span class="id">{{ entry.id || '—' }}</span>
          <span class="type">{{ entry.event.type }}</span>
          <span class="payload">{{ describe(entry.event) }}</span>
        </li>
      </ul>
    </section>
  </main>
</template>
