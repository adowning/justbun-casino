<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { createSdk } from '@cashflow/sdk/vue';
import { contract } from '@justbun/shared/wire';

const health = ref('checking API health...');
const wsMessage = ref('waiting for WS...');
let ws: WebSocket | undefined;

onMounted(async () => {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { ok?: boolean; service?: string };
    health.value = `${data.service ?? 'api'} ok: ${data.ok === true}`;
  } catch (err) {
    health.value = `API error: ${err instanceof Error ? err.message : String(err)}`;
  }

  const sdk = createSdk(contract, { baseUrl: '' });
  const adapter = sdk.createWebSocketAdapter();
  adapter.on('user:updated', (user) => {
    wsMessage.value = `user:updated ${user.username}`;
  });

  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${protocol}://${location.host}/ws`);
  ws.onopen = () => {
    wsMessage.value = 'WS connected';
  };
  ws.onmessage = (event) => {
    adapter.handleMessage(String(event.data));
  };
  ws.onerror = () => {
    wsMessage.value = 'WS error';
  };
  ws.onclose = () => {
    wsMessage.value = 'WS closed';
  };
});

onUnmounted(() => {
  ws?.close();
  ws = undefined;
});
</script>

<template>
  <main>
    <h1>justbun-casino</h1>
    <p>Health: {{ health }}</p>
    <p>WS: {{ wsMessage }}</p>
  </main>
</template>
