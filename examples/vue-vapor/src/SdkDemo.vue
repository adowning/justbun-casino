<script setup lang="ts" vapor>
import { onMounted, ref } from 'vue';
import { createSdk, useHttp, useSse, useWebSocket } from '@cashflow/sdk/vue';
import { sdkContract } from './sdk-contract';

const sdk = createSdk(sdkContract, {
  baseUrl: 'http://localhost:5173',
  username: 'alice',
  password: 'secret',
});

const http = useHttp();
const sse = useSse();
const ws = useWebSocket();
const greeting = ref('');
const error = ref('');

onMounted(async () => {
  try {
    await sdk.login();
    greeting.value = await http.call('greeting');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
});
</script>

<template>
  <section class="sdk-demo">
    <h2>SDK demo</h2>
    <p>Status: {{ sdk.status.value }}</p>
    <p v-if="greeting">{{ greeting }}</p>
    <p v-if="error">{{ error }}</p>
    <p>SSE status: {{ sse.status.value }} · WS status: {{ ws.status.value }}</p>
  </section>
</template>
