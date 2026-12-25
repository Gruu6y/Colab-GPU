# Architecture Constitution / 架构宪章

This document defines the module boundaries, concurrency guarantees, security invariants, and automated CI gates for **Colab GPU (`agy-colab`)**.

## 1. Layered Module DAG

Dependencies flow strictly downward from interface boundaries to persistence & transport primitives:

```text
L4  UI Console        src/ui/* (App.tsx, components/, lib/mcp-client.ts, theme.css)
                      └─ communicates exclusively via MCP App bridge (App -> Server tools)
L3  MCP Tool Layer    src/server/index.ts, src/server/tools/{agent-tools.ts, app-tools.ts, dashboard.ts}
                      └─ dual-visibility boundary: 17 colab_* (model) vs 29 app_* (app-only)
L2  Orchestration     src/server/colab/{api.ts, auth.ts, racer.ts, keepalive.ts, runtime.ts, runtime-exec.ts, hub.ts}
                      └─ OAuth PKCE, AIMD concurrent racer, runtime keepalive, Jupyter WS/Contents execution & HF Hub
L1.5 Local CLIs       src/server/cli/{task-ping.ts, colab-run.ts}
                      └─ zero-token detached scripts (dist/task-ping.mjs, dist/colab-run.mjs)
L1  State & Watchdog  src/server/state/{store.ts, dashboard-cache.ts, balance-ledger.ts, legacy-sync.ts}
                      └─ domain-locked JSON persistence, 90-day FIFO ledger, multi-signal idle detection
L0  Net & Proxy Pool  src/server/net/{proxy-pool.ts, http.ts}
                      └─ ProxyPoolManager, circuit breaker, isolated probe dispatchers, credential scrubbing
```

No `L0` or `L1` module may import `L3` tools or `src/ui/`. No `src/ui/` file may import Node/server modules.

## 2. Core Engineering Invariants

1. **Dual-Visibility Tool Separation**: Account removal, OAuth initiation, raw proxy edits, plugin self-updates, and manual Sidecar controls remain registered with `_meta: { ui: { visibility: ['app'] } }`. Agent-accessible async racing (`colab_race_start` / `colab_race_status` / `colab_race_stop`) shares `RaceManager` (with cross-process coordination via `race-state.json`) and enforces explicit `userConfirmed: true`, explicit GPU spec selection, a max cap of `4` cards per race, a `30–900s` duration ceiling, session `owner` stop isolation, and 120s soft reservation on won `READY` cards.
2. **Plugin Identity & User-Data Isolation**: `plugin.json` `name` remains `"agy-colab"`, while credentials, leases, balance batches, snoozes, and tasks live solely inside `${PLUGIN_DATA}` (`~/.gemini/antigravity/plugin_data/agy-colab`).
3. **Domain-Locked Cross-Process Concurrency**: All mutations in `PluginStore` go through `withDomainLock(domain, ...)`, backed by OS-level exclusive file locks (`src/server/state/file-lock.ts` using `O_EXCL` lockfiles + stale PID/TTL recovery) and synchronized legacy `sessions.json` updates (`src/server/state/legacy-sync.ts`). Concurrent races across disjoint accounts coordinate through locked `race-state.json` leases and heartbeats, and tail orphan cleanup uses fresh store/legacy snapshots with anti-friendly-fire filtering. `claimReadyCard` is atomic across processes.
4. **Zero Credential Leaks**: Proxy and HuggingFace credentials are scrubbed via `maskProxyUrl` / `maskHfToken` / `scrubSecretsFromText`; runtime `proxyToken`, OAuth `refresh_token`, and HF tokens (`hub-secrets.json`) are never leaked into LLM tool outputs, Task Pool summaries, or UI status notes.
5. **Lightweight Assets & Zero Demo Policy**: Shipped `assets/` stays `< 256 KiB` (only `assets/logo.svg`); showcase graphics live in `docs/images/`. Production builds contain zero Demo mode branches (`Gate 3`).

## 3. Automated CI & Local Gates (`tests/gates.test.mjs`)

1. `Gate 1` — Single Version SSOT (`npm run version:check`)
2. `Gate 2` — Manifest, MCP config, SKILL frontmatter & `assets/` byte budget (`< 256 KiB`)
3. `Gate 3` — Zero Demo residuals in `src/` & `skills/`
4. `Gate 4` — Zero `innerHTML` / `dangerouslySetInnerHTML` XSS sinks and zero secret / local path leaks
5. `Gate 5` — Built MCP bundle budgets (`dist/ui/index.html < 2 MiB`, `dist/server.mjs < 1 MiB`, `dist/colab-run.mjs < 512 KiB`, `dist/task-ping.mjs < 256 KiB`, fail-closed under `AGY_REQUIRE_DIST=1`) & `__AGY_DISK_BUILD_ID__` handshake
6. `Gate 6` — GitHub Actions CI/CD supply-chain & workflow invariants (40-char SHA action pinning, explicit per-job `timeout-minutes`, read-only top-level `permissions`, zero `pull_request_target` / `macos-latest` arm64 starvation / `run:` template injection, and `labeler.yml` ↔ `release-drafter.yml` parity)
