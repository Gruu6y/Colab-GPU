# Architecture Decision Records (ADRs)

This directory documents key architectural choices behind **Colab GPU (`agy-colab`)**.

| ID | Title | Summary |
| :--- | :--- | :--- |
| [ADR-001](./ADR-001-dual-visibility-mcp-app.md) | Dual-Visibility MCP App Architecture | Separates 13 model-visible `colab_*` agent tools (including guarded async racing) from 21 Sidecar-only `app_*` tools via `@modelcontextprotocol/ext-apps` |
| [ADR-002](./ADR-002-multi-exit-proxy-pool-and-circuit-breaker.md) | Multi-Exit Proxy Pool & Circuit Breaker | Combines `per_account`/`fastest`/`round_robin` routing, exponential cooldowns, transparent failover, and isolated probe sweeps |
| [ADR-003](./ADR-003-atomic-leases-and-multi-signal-idle-guard.md) | Atomic Leases & Multi-Signal Idle Watchdog | Domain-locked `PluginStore` persistence paired with multi-signal telemetry and mandatory Agent ETA heartbeats |
