# Colab GPU Roadmap & Host Harness Matrix / 路线图与宿主兼容矩阵

> **Current Release**: 🟢 **`v1.0.0` (Stable)** — Production baseline for multi-account Colab GPU racing, multi-exit proxy routing, idle-burn protection, and Agent Task Pool collaboration.

---

## 1. Host Harness Support Matrix / 宿主 Harness 支持状态

This plugin currently supports **Google Antigravity** first as its reference MCP App harness.
**Whenever a user opens an Issue requesting another coding harness or MCP host**, support for that harness will be prioritized and added right away!

本插件当前**暂时只支持 Google Antigravity**；**只要有用户提出 Issue 要求适配其他 Harness**，就会立刻跟进增加对应支持！

| Host Harness / MCP Client | Status | Capabilities Supported | How to Request |
| :--- | :--- | :--- | :--- |
| **Google Antigravity** | ✅ **Supported (`v1.0.0`)** | Full MCP Stdio + Interactive Sidecar MCP App (`ui://`) + `colab-agent-workflow` Skill + one-command installer | Built-in |
| **Claude Code** | 🙋 **On-Demand** | Standard MCP Stdio (`colab_*` tools + `SKILL.md`); optional local web UI bridge | [Request via Issue](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml) |
| **Cursor / Windsurf / Cline / Zed** | 🙋 **On-Demand** | MCP Stdio toolset + host rules/skill export + optional localhost dashboard | [Request via Issue](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml) |
| **OpenAI Codex CLI / Custom MCP Hosts** | 🙋 **On-Demand** | Portable MCP Stdio bundle + tailored instructions/wrappers | [Request via Issue](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml) |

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

## 3. Planned Post-`1.0.0` Milestones

- **`v1.0.x` Patch Line**:
  - Immediate harness adapters triggered by user Issues (`harness_request.yml`).
  - Colab API / runtime telemetry refinements as Google updates runtime endpoints.
- **`v1.1.0` Next Feature Cycle**:
  - Multi-harness packaging profiles (`--harness` target flag in `scripts/install-plugin.mjs` + optional standalone `127.0.0.1` web UI fallback for MCP hosts without `ext-apps` Sidecar support).
  - Optional Task Pool Phase 2 controls (pause/cancel coordination webhooks and richer step timing analytics).
  - Per-account proxy pool latency Sparkline & automated cooldown diagnostics.
