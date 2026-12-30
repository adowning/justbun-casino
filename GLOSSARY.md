# Cashflow.ts

A typed, declarative toolkit for SSE, WebSocket, and HTTP communication, with an app-facing SDK layer.

## Language

### SDK

**SDK**:
The app-facing package in this project that owns authentication and presents HTTP, SSE, and WebSocket access through one declared contract.
_Avoid_: wrapper, facade

**Contract**:
The single typed declaration of endpoints and event types from which the SDK derives its HTTP, SSE, and WebSocket behaviour.
_Avoid_: schema map, route table

**Credentials check**:
The app-supplied verification of a username and password that gates issuance of the SDK's auth credential.
_Avoid_: login handler, auth provider

**Credential**:
The token issued by the SDK after a successful credentials check and presented on subsequent HTTP, SSE, and WebSocket requests.
_Avoid_: session, ticket

### Realtime core

**Event map**:
The declared set of event types and their payload/response schemas consumed by `realtime`'s client, emitter, and socket adapter.
_Avoid_: channel list, message registry

**Principal**:
The authenticated identity resolved from a credential, used for per-connection and per-event authorization.
_Avoid_: user (when used as an auth concept), account
