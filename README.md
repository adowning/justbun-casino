# realtime monorepo

Composable, declarative, and type-safe SSE & WebSocket events.

## Layout

| Path | Description |
| --- | --- |
| `packages/realtime` | The publishable [`realtime`](packages/realtime/README.md) library |
| `examples/` | Standalone usage examples, including the [Vue 3.6 Vapor demo](examples/vue-vapor/README.md) |
| `.agents/skills/cashflow-ts-streaming` | Agent skill for working with the library |

## Common commands

Run from the repository root:

```bash
bun install        # install workspace dependencies
bun test           # run all package test suites
bun run typecheck  # typecheck packages/realtime
bun run build      # build packages/realtime into packages/realtime/dist
```

See [`packages/realtime/README.md`](packages/realtime/README.md) for the library API and usage.
