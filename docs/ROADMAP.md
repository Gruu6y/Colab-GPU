# Colab GPU Roadmap & Host Harness Matrix / 路线图与宿主兼容矩阵

> **Current Release**: 🟢 **`v1.3.7` (Stable)** — Production multi-account Colab GPU racer with anti-risk-control stepped backoff & collision-free 1-IP-per-account proxy affinity, native runtime execution & Google Drive mount, Zero-Leak Model Hub, detached keep-alive daemon, 0-token Auto-ETA, universal multi-harness MCP support (`ui://` Sidecar + `127.0.0.1` Web Console), idle-quiet outbound refresh ([#31](https://github.com/Gruu6y/Colab-GPU/pull/31)), and SSOT-locked workflow version alignment ([#32](https://github.com/Gruu6y/Colab-GPU/pull/32)).

---

## 1. Host Harness Support Matrix / 宿主 Harness 支持状态

Colab GPU natively ships an interactive `ui://` Sidecar for **Google Antigravity**, provides one-command single-source `--harness` registration for **OpenAI Codex** ([#26](https://github.com/Gruu6y/Colab-GPU/issues/26)) and **DeepSeek Harness** ([#27](https://github.com/Gruu6y/Colab-GPU/issues/27)), and works out-of-the-box with **any standard MCP client** via capability-negotiated stdio tools (`18` `colab_*` tools, zero `app_*` context bloat) and the authenticated `127.0.0.1` Web Console. Need a dedicated one-command `--harness` installer preset? Open an Issue and we will add it promptly!

本插件原生提供 **Google Antigravity** `ui://` Sidecar 面板，已支持一键单源 `--harness` 注册至 **OpenAI Codex**（[#26](https://github.com/Gruu6y/Colab-GPU/issues/26)）与 **DeepSeek Harness**（[#27](https://github.com/Gruu6y/Colab-GPU/issues/27)），并可通过协议能力协商与 `127.0.0.1` Web 控制台**零代码改动兼容任意标准 MCP 客户端**；如需为其他宿主增加一键 `--harness` 预设，欢迎提 Issue 跟进！

| Host Harness / MCP Client | Status | Capabilities Supported | Preset / Request |
| :--- | :--- | :--- | :--- |
| **Google Antigravity** | ✅ **Native (`v1.0.0+`)** | Full MCP Stdio + Interactive Sidecar MCP App (`ui://`) + `colab-agent-workflow` Skill + one-command installer | Built-in (`--harness agy` / default) |
| **OpenAI Codex (App & CLI)** | ✅ **Supported (`--harness codex`, [#26](https://github.com/Gruu6y/Colab-GPU/issues/26))** | Single-source managed `~/.codex/config.toml` (`tool_timeout_sec = 330`, `env_vars`), symlinked `colab-agent-workflow` Skill, capability-gated `colab_*` tools, and `127.0.0.1` Web Console | Built-in (`--harness codex`) |
| **DeepSeek Harness (DSH)** | ✅ **Supported (`--harness dsh`, [#27](https://github.com/Gruu6y/Colab-GPU/issues/27))** | Single-source managed `~/.dsh/profiles/*/cordis.patch.yml` (`toolCallTimeoutMs: 330000`), symlinked `colab-agent-workflow` Skill, capability-gated `colab_*` tools, and `127.0.0.1` Web Console | Built-in (`--harness dsh`) |
| **Claude Code / Cursor / Windsurf / Gemini CLI / Cline / Zed / Any MCP Host** | ✅ **Universal MCP Compatible** | Works out-of-the-box with zero code changes via stdio registration of `dist/server.mjs` + `127.0.0.1` Web Console (`colab_open_panel` / `colab-run.mjs ui`); dedicated `--harness` installer presets available on request via Issue | [Request `--harness` Preset](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml) |

---

## 2. Core Engineering Focus & Non-Goals

### Core Focus
1. **Direct Protocol Reliability**: Pure API/OAuth/HTTP transport via Node + `undici`, deterministic account isolation, and fail-safe lease persistence.
2. **Exit & Rate-Limit Resilience**: Multi-exit proxy pools with isolated probes, per-account affinity, circuit breaking, and AIMD `429` concurrency throttling.
3. **Zero Silent Waste**: Multi-signal idle-burn detection across GPU, VRAM, RAM, Disk, standby timers, and Task Pool heartbeats.
4. **Clear Agent Collaboration**: Atomic card claiming, mandatory ETA reporting, live progress heartbeats, and non-disruptive proxy token renewal.

### Explicit Non-Goals
- No browser automation / Puppeteer / CAPTCHA-bypass hacks (PKCE OAuth + official Colab runtime endpoints only).
- No plaintext credential leakage in task cards, logs, or LLM tool payloads.
- No UI Demo/mock mode inside shipped production bundles.

---

## 3. Milestones / 里程碑

- **`v1.1` – `v1.3.7+` (✅ Shipped / 已交付)**:
  - Native Jupyter WebSocket/HTTP execution (`colab_exec`, `colab_exec_logs`, `colab_files`, `colab_kernel`, `colab-run.mjs`) and native `/content/drive` Google Drive mounting (`colab_mount_drive` + silent auto-mount).
  - Zero-Leak `🤗 Model Hub` credential vault (`0600` `hub-secrets.json`, online `whoami-v2` verification, silent runtime injection).
  - Detached singleton keep-alive daemon (`colab-run keepalive --daemon`) with idle-guarded kernel pulses and automatic `proxyToken` renewal.
  - Local 0-LLM-token Auto-ETA calibrated from `tqdm` / Keras / `AGY_PROGRESS` logs, step timings, progress rate, and per-agent history.
  - Universal MCP capability bridge (`io.modelcontextprotocol/ui` auto-negotiation keeping all `33` `app_*` tools out of standard MCP hosts' context), authenticated single-instance `127.0.0.1` Web Console (`colab_open_panel` / `colab-run.mjs ui`), and single-source `--harness codex|dsh|all` / `--uninstall-harness` installer ([#26](https://github.com/Gruu6y/Colab-GPU/issues/26), [#27](https://github.com/Gruu6y/Colab-GPU/issues/27)).
  - Idle-quiet production outbound refresh optimization ([#31](https://github.com/Gruu6y/Colab-GPU/pull/31)): 5m UI `idle_sleep`, empty-pool quiet polling, `localOnly` dashboard overlays, 5m idle CCU TTL (`IDLE_ACCOUNT_CCU_CACHE_MS`), `paused_idle` companion kernel backoff, scoped daemon assignment sync, loopback idle hygiene, and `6h` updater cache.
  - SSOT-locked workflow version alignment & incremental stack iteration ([#32](https://github.com/Gruu6y/Colab-GPU/pull/32)): zero server/`colab_status` plumbing with manual user-controlled plugin updates preserved, `npm run version:check` enforcement of `SKILL.md` version header & `# agy-colab-workflow: v<ver>` baseline stamp, Version Capability Evolution Matrix, and confirm-first minimal incremental workflow upgrades.
  - Anti-risk-control racing & collision-free 1-IP-per-account proxy affinity (`v1.3.7`): deterministic load-balanced `per_account` slot allocation with spare-node failover, fast-reject `NO_CAPACITY` soft risk-control detection with stepped backoff & account breathers, progressive `maxAccounts` preflight backfill, frozen-account hiding in `colab_status`, and VRAM-matched precision racing workflow presets.
- **Upcoming / 后续规划**:
  - Dedicated one-command `--harness` installer presets for additional MCP hosts on demand via [`harness_request.yml`](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml).
  - Colab API / runtime telemetry refinements as Google updates runtime endpoints.
  - Optional Task Pool Phase 2 controls (pause/cancel coordination webhooks and richer step timing analytics).
  - Per-account proxy pool latency Sparkline & automated cooldown diagnostics.
