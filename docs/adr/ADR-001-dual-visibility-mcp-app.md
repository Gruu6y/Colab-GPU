# ADR-001: Dual-Visibility MCP App Architecture

## Status
Accepted (`v1.0.0`, amended for guarded async Agent racing)

## Context
A Colab GPU orchestrator serves two distinct callers:
1. **LLM Agents** that discover, start confirmation- and cap-guarded async GPU races when no READY card is available, claim, renew tokens on, update Task Pool ETAs for, and release GPU cards.
2. **Human Operators** inside the Sidecar UI managing OAuth logins, destructive account deletions, manual proxy URLs/credentials, CU batch top-ups, higher-cap racing/banner dismissal controls, self-updates, and emergency card kills.

Exposing privileged credential/deletion operations to the model risks accidental destructive tool calls and bloats LLM tool schemas, while running a separate HTTP daemon creates port conflicts and extra auth surfaces.

## Decision
Package the UI as a single-file MCP App resource (`ui://agy-colab/panel.html`, bundled via `vite-plugin-singlefile`) inside the Stdio MCP server (`dist/server.mjs`):
- Register `13` workflow tools via `server.registerTool` (`colab_*`) for AI agents, including pure-async race controls (`colab_race_start`, `colab_race_status`, `colab_race_stop`) guarded by mandatory explicit confirmation (`userConfirmed: true`), explicit GPU spec selection, a hard cap of `<= 4` cards per race, and a `30–900s` wall-clock timeout (default `300s`).
- Register `21` console management tools via `registerAppTool(..., _meta: { ui: { visibility: ['app'] } })` (`app_*`) invisible to LLMs and callable only through the MCP App host bridge.
- Include `protocolVersion: 3` + `serverBuildId` compared against `window.__AGY_DISK_BUILD_ID__` to flag stale running server processes after upgrades.

## Consequences
- Zero unauthenticated local HTTP server needed when running inside Antigravity.
- Agent context stays lean (`13` concise tools) while supporting end-to-end async GPU acquisition without sacrificing CU billing guardrails or visual Sidecar oversight (both surfaces share the same `RaceManager` singleton).
- Extending to non-Antigravity harnesses without `ext-apps` Sidecar support can cleanly wrap the same backend handlers behind an authenticated loopback host adapter when requested.
