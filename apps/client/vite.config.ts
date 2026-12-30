import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

const apiPort = process.env.PORT ?? '8080';
const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: [
      { find: /^realtime\/client$/, replacement: source('../../packages/realtime/src/client/index.ts') },
      { find: /^realtime\/server$/, replacement: source('../../packages/realtime/src/server/index.ts') },
      { find: /^realtime\/websocket$/, replacement: source('../../packages/realtime/src/websocket/index.ts') },
      { find: /^realtime$/, replacement: source('../../packages/realtime/src/index.ts') },
      { find: /^@cashflow\/sdk\/server$/, replacement: source('../../packages/sdk/src/server/index.ts') },
      { find: /^@cashflow\/sdk\/vue$/, replacement: source('../../packages/sdk/src/vue/index.ts') },
      { find: /^@cashflow\/sdk$/, replacement: source('../../packages/sdk/src/index.ts') },
    ],
  },
  server: {
    proxy: {
      '/api': `http://localhost:${apiPort}`,
      '/ws': { target: `ws://localhost:${apiPort}`, ws: true },
    },
  },
});
