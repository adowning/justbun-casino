# ADR-0002: SDK implements typed HTTP directly and stays private to the workspace

- Status: accepted
- Date: 2026-12-30

## Context

`packages/realtime` provides SSE (`CashflowClient`, `CashflowEmitter`) and WebSocket (`CashflowSocketAdapter`, `connectWebSocket`) primitives. It has no HTTP client or server helper: `HTTPMethods` in `src/types/http.ts` only types `CashflowClient.prepare`, and `response` / `responseSchema` on `BaseEvent` serve WebSocket RPC. The new `@cashflow/sdk` must handle typed HTTP alongside SSE and WebSocket, and is intended only for this repository's apps and examples.

Routing HTTP through `realtime` would require adding a transport the package does not have. Publishing `@cashflow/sdk` to npm would additionally require resolving `packages/realtime`'s current `"private": true` state and dual-package release coordination.

## Decision

`@cashflow/sdk` implements its typed HTTP client directly (using Standard Schema validation like `realtime`), and consumes `realtime` only for SSE and WebSocket via `"realtime": "workspace:*"` plus source aliases. The package is `"private": true` and stays inside the workspace.

## Consequences

- The SDK can offer one coherent contract for HTTP, SSE, and WebSocket without distorting `realtime`'s event model to cover HTTP.
- No npm release coordination or build-order dependency is needed; dev and typecheck resolve `realtime` from source as `examples/vue-vapor` already does.
- Typed HTTP behaviour (validation, errors, auth attachment) is SDK-owned and may diverge from `realtime`'s wire conventions; shared code should stay minimal and deliberate.
- If `@cashflow/sdk` is ever published, dependency resolution and the private flag on `realtime` must be revisited.
