import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createSdkAuth } from '../../packages/sdk/src/server/index.ts';
import {
  handleBroadcast,
  handleSseRequest,
  handleWsTicket,
  startWsServer,
} from './src/sse-server.ts';

const apiPort = process.env.PORT ?? '8080';

const source = (path: string) =>
  fileURLToPath(new URL(path, import.meta.url));

const sdkAuth = createSdkAuth({
  cookieName: 'cashflow_credential',
  secureCookie: false,
  verifyCredentials: (username, password) =>
    username === 'alice' && password === 'secret' ? { username } : null,
});

function realtimeSse(): Plugin {
  const handler = (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void
  ) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const url = `http://localhost${req.url ?? '/'}`;
    void (async () => {
      // Only consume the request body for SDK auth routes; other routes
      // (notably POST /api/broadcast and proxied API calls) must see it intact.
      if (req.method === 'POST' && (pathname === sdkAuth.loginPath || pathname === sdkAuth.logoutPath)) {
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        const handled = await sdkAuth.handle(
          new Request(url, { method: req.method, headers, body })
        );
        if (handled) {
          res.writeHead(handled.status, Object.fromEntries(handled.headers));
          res.end(await handled.text());
          return;
        }
      }
      if (pathname === '/api/events') {
        await handleSseRequest(req, res);
        return;
      }
      if (pathname === '/api/broadcast') {
        await handleBroadcast(req, res);
        return;
      }
      if (pathname === '/api/ws-ticket') {
        await handleWsTicket(req, res);
        return;
      }
      if (pathname === '/api/greeting') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify('Hello from the Cashflow SDK'));
        return;
      }
      next();
    })();
  };

  return {
    name: 'realtime-sse-example',
    configureServer(server) {
      server.middlewares.use(handler);
      // Dedicated WS port (5181): Vite owns its HTTP server's upgrade
      // event for HMR, so the chat socket runs on its own HTTP server.
      startWsServer();
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
      startWsServer();
    },
  };
}

export default defineConfig({
  plugins: [vue(), realtimeSse()],
  ssr: { noExternal: ['@cashflow/sdk', 'realtime'] },
  server: {
    proxy: {
      '/api': `http://localhost:${apiPort}`,
      '/ws': { target: `ws://localhost:${apiPort}`, ws: true },
    },
  },
  // Resolve the library straight from workspace source so the example runs
  // without publishing or building `realtime` first.
  resolve: {
    alias: [
      {
        find: /^realtime\/client$/,
        replacement: source('../../packages/realtime/src/client/index.ts'),
      },
      {
        find: /^realtime\/server$/,
        replacement: source('../../packages/realtime/src/server/index.ts'),
      },
      {
        find: /^realtime\/websocket$/,
        replacement: source('../../packages/realtime/src/websocket/index.ts'),
      },
      { find: /^realtime$/, replacement: source('../../packages/realtime/src/index.ts') },
      {
        find: /^@cashflow\/sdk\/server$/,
        replacement: source('../../packages/sdk/src/server/index.ts'),
      },
      {
        find: /^@cashflow\/sdk\/vue$/,
        replacement: source('../../packages/sdk/src/vue/index.ts'),
      },
      {
        find: /^@cashflow\/sdk$/,
        replacement: source('../../packages/sdk/src/index.ts'),
      },
    ],
  },
});
