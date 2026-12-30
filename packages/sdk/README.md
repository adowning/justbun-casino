# @cashflow/sdk

Private workspace package. It provides a Vue 3 Vapor SDK over `realtime` with SDK-owned authentication and typed HTTP.

## Declaring a contract

```ts
import { defineContract } from '@cashflow/sdk';

export const contract = defineContract({
  http: {
    greeting: defineContract.http({
      method: 'GET',
      path: '/greet',
      response: stringSchema, // any Standard Schema v1
    }),
  },
  events: {
    ping: defineContract.event({ data: stringSchema }),
  },
});
```

The Contract compiles to a `realtime` Event map via `contract.toEventMap()`. The same declaration drives SSE and WebSocket. HTTP descriptors drive the typed HTTP client.

## Server authentication

```ts
import { createSdkAuth } from '@cashflow/sdk/server';

const sdkAuth = createSdkAuth({
  verifyCredentials: (username, password) =>
    username === 'alice' && password === 'secret' ? { username } : null,
});

// In your HTTP handler:
// 1. sdkAuth.handle(request) serves the login and logout endpoints.
// 2. sdkAuth.authorizeHttpRequest(request) verifies the Credential for other routes.
// 3. Pass sdkAuth.sseAuth to CashflowEmitter and
//    sdkAuth.webSocketAuth to CashflowSocketAdapter.
```

The login endpoint issues an opaque, TTL-bound Credential as an HttpOnly cookie. `sdkAuth.logout()` revokes the Credential and clears the cookie. The same Credential authenticates HTTP requests made with `credentials: 'include'` and SSE connections made with the `cookie` option. Browser WebSocket connections use the session cookie because browsers cannot send an `Authorization` header on a WebSocket upgrade.

## Vue 3 Vapor composables

```ts
import { createSdk, useHttp, useSse, useWebSocket } from '@cashflow/sdk/vue';

createSdk(contract, {
  baseUrl: '/api',
  username: 'alice',
  password: 'secret',
});
await sdk.login();

// Inside `<script setup vapor>`:
const http = useHttp();
const greeting = await http.call('greeting');
const sse = useSse();
const ws = useWebSocket();
```

`status` and `error` are reactive refs. A 401 response sets `status` to `unauthorized`. The SDK does not retry a 401 automatically. Call `sdk.login()` again to recover from an unauthorized state or `sdk.logout()` to revoke the Credential. Composables dispose their subscriptions and connections when the component scope ends.

See `docs/adr/0001-sdk-owned-authentication.md` and `docs/adr/0002-sdk-implements-http-directly.md` for the design rationale.
