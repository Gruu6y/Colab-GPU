# ADR-001: Dual-Visibility MCP App Architecture

## Status
Accepted (`v1.0.0`)

## Context
A Colab GPU orchestrator serves two distinct callers:
1. **LLM Agents** that discover, claim, renew tokens on, update Task Pool ETAs for, and release GPU cards.
2. **Human Operators** inside the Sidecar UI managing OAuth logins, destructive account deletions, manual proxy URLs/credentials, CU batch top-ups, concurrent racing controls, and emergency card kills.

Exposing privileged credential/deletion operations to the model risks accidental destructive tool calls and bloats LLM tool schemas, while running a separate HTTP daemon creates port conflicts and extra auth surfaces.

## Decision
Package the UI as a single-file MCP App resource (`ui://agy-colab/panel.html`, bundled via `vite-plugin-singlefile`) inside the Stdio MCP server (`dist/server.mjs`):
- Register `10` workflow tools via `server.registerTool` (`colab_*`) for AI agents.
- Register `19` console management tools via `registerAppTool(..., _meta: { ui: { visibility: ['app'] } })` (`app_*`) invisible to LLMs and callable only through the MCP App host bridge.
- Include `protocolVersion: 3` + `serverBuildId` compared against `window.__AGY_DISK_BUILD_ID__` to flag stale running server processes after upgrades.

## Consequences
- Zero unauthenticated local HTTP server needed when running inside Antigravity.
- Agent context stays lean (`10` concise tools) while the visual dashboard retains full operational power.
- Extending to non-Antigravity harnesses without `ext-apps` Sidecar support can cleanly wrap the same backend handlers behind an authenticated loopback host adapter when requested.
