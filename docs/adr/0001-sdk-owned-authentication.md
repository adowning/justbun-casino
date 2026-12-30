# ADR-0001: SDK-owned authentication

- Status: accepted
- Date: 2026-12-30

## Context

`packages/realtime` makes authentication mandatory on both transports via `AuthOptions<P>` (SSE) and `WebSocketAuthOptions<P>` (WebSocket). The new `@cashflow/sdk` must serve HTTP, SSE, and WebSocket from one declared contract, and the app wants to authenticate once with a username and password.

Three options were considered:
1. SDK owns authentication: the app injects a `verifyCredentials(username, password)` check on the server; the SDK issues and verifies one credential across all three transports.
2. Client-only login facade over an existing app auth endpoint.
3. `realtime` ticket auth (`createTicketAuth` / `MemoryTicketStore`) for WebSocket plus separate Bearer/cookie verification for SSE and HTTP.

## Decision

The SDK owns authentication. `createSdkAuth({ verifyCredentials })` runs on the server, exposes a login endpoint, and verifies the credential it issues for HTTP middleware, `AuthOptions.verify` (SSE), and `WebSocketAuthOptions.verify` (WebSocket). The client is initialized with `{ username, password }` and obtains the credential through the SDK's login flow.

The credentials check is injected rather than built in, so the app decides how usernames and passwords are validated while the SDK owns issuance, attachment, and verification.

## Consequences

- One credential works uniformly across HTTP, SSE, and WebSocket; consumers do not hand-roll three verifiers.
- `realtime`'s mandatory auth is satisfied without weakening it or creating a second auth system.
- The credentials check never ships to the browser.
- The SDK now has a server-side runtime in addition to its Vue Composables, and its credential format/lifetime becomes an SDK responsibility.
