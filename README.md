<div align="center">

<img src="assets/logo.svg" width="88" height="88" alt="Colab GPU Logo" />

# Colab GPU

**Sub-Second Direct-API Colab GPU Racer, Native Runtime Executor & Zero-Token Agent Task Pool**

**English (Current)** | [简体中文](./docs/README.zh-CN.md)

[**Task Pool**](#task-pool) · [**Roadmap**](./docs/ROADMAP.md) · [**Architecture**](./.github/ARCHITECTURE.md) · [**Changelog**](./CHANGELOG.md) · [**Releases**](https://github.com/Gruu6y/Colab-GPU/releases) · [**Discussions**](https://github.com/Gruu6y/Colab-GPU/discussions) · [**Issues**](https://github.com/Gruu6y/Colab-GPU/issues)

<p>
  <a href="https://github.com/Gruu6y/Colab-GPU/releases"><img src="https://img.shields.io/github/v/release/Gruu6y/Colab-GPU?style=flat-square&color=3186ff&label=Release" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Version-1.3.8-0f172a?style=flat-square" alt="Version 1.3.8" />
  <img src="https://img.shields.io/badge/Grab%20Speed-Sub--Second%20API%20Race-ef4444?style=flat-square" alt="Sub-Second API Race" />
  <img src="https://img.shields.io/badge/Protocol-Colab%20API%20%2B%20OAuth2%20PKCE-f59e0b?style=flat-square" alt="Colab API + OAuth2 PKCE" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-1e293b?style=flat-square" alt="Platform" />
  <img src="https://img.shields.io/badge/Node-%3E%3D22.0.0-16a34a?style=flat-square" alt="Node >= 22" />
  <a href="https://github.com/Gruu6y/Colab-GPU/actions"><img src="https://img.shields.io/github/actions/workflow/status/Gruu6y/Colab-GPU/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-2563eb?style=flat-square" alt="License: GPL-3.0" /></a>
  <a href="./NOTICE"><img src="https://img.shields.io/badge/Attribution-Required%20(NOTICE)-8b5cf6?style=flat-square" alt="Attribution Required" /></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/hero-light.png" />
  <img src="docs/images/hero-dark.png" width="100%" alt="Colab GPU v1.3.8 Bilingual Sidecar Console" />
</picture>

<sub>Real dark &amp; light screenshots from the compiled <code>dist/ui/index.html</code> bundle using fictional <code>@example.com</code> accounts — zero real credentials or workspaces. Switch <code>EN / 中文</code> live from the top-right toggle.</sub>

</div>

> **Scope & Non-Affiliation**: Independent open-source project (`GPL-3.0-only`), **not affiliated with or endorsed by Google LLC**. Supports **Google Antigravity** natively (`ui://` Sidecar), one-command single-source `--harness` registration for **Codex** and **DeepSeek Harness**, and **zero-code-change compatibility with any standard MCP client** (Claude Code, Cursor, Windsurf, Gemini CLI, Cline, Zed, etc.) — want a dedicated one-command `--harness` installer preset? **[Request a Harness Preset](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml)**.

> **`v1.3.8` Public API Preview (Paving the Way for `v1.4.0`)**: Migrates the GPU runtime lifecycle (`assign`, `list`, `refresh`, `delete`, `runtimespecs`, `subscription`) from legacy `/tun/m/assign` to the official Google Colab Public API (`colaboratory.googleapis.com/v1beta/runtimes`) with `200s` LRO `:wait` polling (resolving 30s `A100 80G` 503 timeouts), zero-`gcloud` free GCP Quota Project auto-bootstrap (never touching custom/paid projects), detached LRO orphan reaping, 43-minute single-card token renewal, and anti-false-kill keep-alive verification.

---

## Why Colab GPU?

`colab-cli` and browser/cookie scripts fail in real multi-GPU AI-Agent workflows: slow serial retries miss scarce `G4 96G` / `H100` / `A100 80G` windows, silent `A100 80G → 40G` downgrades waste Compute Units, and idle runtimes quietly burn balance. **Colab GPU (`agy-colab`)** talks directly to Google Colab's REST + Jupyter WebSocket APIs over `undici` with zero browser overhead.

| Dimension | `colab-cli` / Browser Scripts | Colab GPU (`v1.3.8`) |
| :--- | :--- | :--- |
| **Grabbing Speed** | Serial CLI retries or fragile DOM polling | **Official Colab Public API (`v1beta/runtimes`)** `200s` LRO `:wait` racing + soft-throttle stepped backoff + `AIMD 429` |
| **VRAM & Excess Guard** | Silently accepts `A100 40G` downgrades; leaves orphan VMs | **Real VRAM probe** rejects stealth downgrades + **detached LRO orphan reaper** + baseline-diff `stopAndVerify` |
| **Auth & Proxy Pool** | Fragile cookies or single global proxy | **Isolated PKCE OAuth** + **zero-`gcloud` free GCP Quota Project bootstrap** + **collision-free 1-IP-per-account `per_account`** breaker |
| **Keep-Alive & Watchdog** | Dies when IDE closes; zero idle-burn protection | **Detached Keep-Alive Daemon** + **anti-false-kill `v1beta` + `/api/kernels` fallback** + **multi-signal watchdog** |
| **Exec, Drive & Weights** | External CLI wrappers; manual `HF_TOKEN` leaks in chat | **Native `colab_exec` / `colab-run.mjs`**, **silent Google Drive mount**, **0600 `🤗 Model Hub`** |
| **Agent Orchestration** | High-token timer polling & manual ETA guesses | **Long-poll `autoClaim`**, **2–4 GPU sharding**, **0-token Auto-ETA** (`tqdm` / steps / history) |

---

## Core Capabilities (`v1.3.8`)

<p align="center">
  <img src="docs/images/features-bento.png" width="100%" alt="Colab GPU v1.3.8 six core feature pillars" />
</p>

| Pillar | What You Get |
| :--- | :--- |
| **⚡ Public API (`v1beta`) Anti-Risk-Control Racer** | Parallel multi-account, multi-spec grabbing (`G4 96G > H100 > A100 80G > 40G > L4 > T4`) directly over official `colaboratory.googleapis.com/v1beta/runtimes` with `200s` LRO `:wait` polling, detached LRO orphan reaper + crash-safe `pendingOperations`, soft risk-control stepped backoff, `waitSec` long-polling + `autoClaim`, and 120s auto-renewed owner reservations. |
| **🖥️ Native Exec & Google Drive** | Direct Jupyter WebSocket/HTTP execution (`colab_exec`, `colab_exec_logs`, `colab_files`, `colab_kernel`) + zero-token `colab-run.mjs` CLI, plus native `/content/drive` mounting (`colab_mount_drive`, per-account silent auto-mount, `login_hint` safety). |
| **🤗 Zero-Leak Model Hub** | Dedicated **`🤗 Model Hub`** tab storing multiple named HuggingFace tokens in `hub-secrets.json` (`0600`) with online `whoami-v2` verification, `hf_transfer`, silent runtime injection, and full secret scrubbing. |
| **🛡️ Persistent Daemon, Watchdog & Idle-Quiet Refresh** | Detached `colab-run keepalive --daemon` keeps TFE heartbeats & `proxyToken` renewals alive after IDE/MCP close, paired with idle-guarded companion kernel pulses (`paused_idle` 5m backoff), Ghost GPU radar, persistent Snooze, and idle-quiet polling (5m UI idle-sleep, empty-pool quiet mode, `localOnly` overlays, 5m idle CCU TTL, 6h updater cache). |
| **🌐 Multi-Exit Proxy & Auth** | `direct` / `single` / multi-node `pool` (**collision-free 1-IP-per-account `per_account`** with spare-node failover, `fastest`, `round_robin`), exponential circuit breaker & credential redaction, isolated PKCE OAuth, in-place **Freeze / Unfreeze** (hidden from Agent `colab_status`), safe delete, and 90-day FIFO CU ledger. |
| **[📋 Multi-Card Leases & Auto-ETA](#task-pool)** | Cross-process OS `file-lock`, atomic `1..4` GPU sharding, zero-token `task-ping.mjs` updates, and local **0-LLM-token Auto-ETA** calibrated from `tqdm` / Keras / `AGY_PROGRESS` logs, step durations, progress rate, and per-agent history. |

<details>
<summary><strong>📸 Real UI Preview: 🤗 Zero-Leak HuggingFace Model Hub</strong></summary>

<p align="center">
  <img src="docs/images/hub-dark.png" width="100%" alt="Colab GPU Zero-Leak HuggingFace Model Hub" />
</p>

</details>

---

<a id="task-pool"></a>

## Signature Feature: Multi-Agent Task Pool & Zero-Token Auto-ETA

Instead of leaving multi-hour Colab jobs running blind in a terminal—or burning thousands of LLM tokens on 5-minute polling timers—Colab GPU ships a cross-process, OS-file-locked **Task Pool (`📋 Task Pool`)** where concurrent agents orchestrate `1–4` sharded GPUs with live telemetry and **0-LLM-token Auto-ETA**:

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/tasks-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/tasks-light.png" />
  <img src="docs/images/tasks-dark.png" width="100%" alt="Colab GPU Task Pool: Multi-Agent 2-GPU Sharding and Zero-Token Auto-ETA" />
</picture>

<sub>Live Task Pool view (auto-adapts to dark/light mode): <code>agent-trainer</code> shards Qwen2.5-14B LoRA + vLLM eval across <code>G4 96G</code> &amp; <code>H100 80G</code> (<code>tqdm</code>-calibrated at 0 LLM tokens), <code>agent-vision</code> runs detached SDXL distillation on <code>L4</code> (step-calibrated ETA), and completed runs record calibration baselines.</sub>

</div>

- **🧩 Multi-Agent & `1–4` GPU Sharding**: Multiple sibling agents (`sourceAgent`) register negotiated jobs (`colab_task_create`) onto one file-locked board (`tasks.json`), binding `1..4` GPUs (`assignedEndpoints`) per task and routing individual pipeline steps (`steps[].assignedEndpoint` / `minVramGb`) to dedicated shards with live per-card `GPU %` pills and instant `⚠️ Bound GPU Offline` alerts.
- **⏱️ 4-Tier Zero-Token Auto-ETA**: Agents report a rough `estimatedMinutes` **once** at creation; `task-eta.ts` continuously recalibrates finish clock, remaining window, and confidence `%` locally at **0 LLM tokens** in priority order: **① `tqdm` / Keras / `AGY_PROGRESS` logs** (with `Epoch e/E` multi-epoch projection) → **② finished-step `actual/est` ratio** (parallel-shard aware) → **③ smoothed progress velocity** → **④ per-agent history median** (`eta-calibration.json`).
- **📡 0-Token Background Sync (`colab-run.mjs` & `task-ping.mjs`)**: Detached jobs and local scripts keep the board live without waking the model—`colab-run.mjs logs --follow --task-id <id>` parses training bars automatically, while `task-ping.mjs` updates `--progress`, `--text`, and `--step-status` / `--step-note` with full proxy and secret scrubbing.
- **🛡️ Watchdog-Coupled Burn Protection**: The Idle-Burn Watchdog tracks each task's effective finish time (`autoEta.finishAt ?? estimatedFinishAt`), suppressing false idle alarms while kernels compute within their calibrated ETA window and alerting immediately when a task goes **Overdue** or finishes without releasing its GPUs.

---

## Architecture

<p align="center">
  <img src="docs/images/architecture.png" width="100%" alt="Colab GPU v1.3.8 Dual-Visibility MCP Architecture" />
</p>

**Strict Dual-Visibility Boundary (`18` Agent Tools vs. `33` App-Only UI Tools)**:
- **Model-Visible (`colab_*`, 18 tools)**: `colab_open_panel`, `colab_status`, `colab_discover_ready_cards`, `colab_claim_card`, `colab_refresh_card_token`, `colab_release_card`, `colab_race_start`, `colab_race_status`, `colab_race_stop`, `colab_task_create`, `colab_task_update`, `colab_task_list`, `colab_task_remove`, `colab_exec`, `colab_exec_logs`, `colab_files`, `colab_kernel`, `colab_mount_drive`.
- **App-Only UI (`app_*`, 33 tools, `visibility: ['app']`)**: Hidden from LLM context via `visibility: ['app']` on MCP-App hosts and capability-negotiated pre-connect disabling on standard MCP hosts — covers OAuth, credential freeze/delete, proxy pool probes, balance batches, keep-alive toggles, Drive OAuth UI, `🤗 Model Hub` vault (`app_hub_*`), and SHA-256 verified self-updates (`app_check_update` / `app_apply_update`).

<details>
<summary><strong>Technical Deep Dive (Concurrency, Daemon Keep-Alive, Idle-Quiet Refresh, Auto-ETA, Security)</strong></summary>

- **Cross-Process State Safety**: `leases`, `tasks`, `config`, `accounts`, `ledger`, `race-state`, `runtime-sessions`, `keepalive-state`, and `hub-secrets` serialize through domain-locked async mutexes + OS file locks (`src/server/state/file-lock.ts`).
- **Persistent Keep-Alive Daemon (`keepalive-daemon.ts`, `keepalive.ts`)**: Auto-spawns a singleton detached `colab-run keepalive --daemon` worker when eligible runtimes exist; deduplicates pings with in-process `KeepAliveManager`, refreshes expiring `proxyToken`s (~15m before expiry), sends 3-minute idle-guarded companion `shell`-kernel pulses (auto-pausing after 3 idle probes with `paused_idle` 5-minute recheck backoff and zero cooldown telemetry GETs), scopes `5m` daemon assignment sync to active/leased/tracked accounts, stops cleanly before self-updates, and auto-exits when 0 runtimes remain.
- **Idle-Quiet Outbound Refresh (`#31`, `idle-policy.ts`, `dashboard-cache.ts`, `loopback-server.ts`, `updater.ts`)**: Pauses UI polling after 5 minutes of inactivity (`idle_sleep`) or when the GPU/task pool is empty (`idle_empty`) with staleness-gated wake sync (`15s` active / `60s` empty-pool focus), uses `localOnly` dashboard overlays to avoid redundant upstream Colab calls on local UI mutations, caches zero-assignment account CCU for 5 minutes (`IDLE_ACCOUNT_CCU_CACHE_MS`, mutation-epoch guarded), excludes passive background polls from resetting `127.0.0.1` loopback idle shutdown timers, and caches GitHub release checks for `6h`.
- **Zero-Token Automatic ETA (`task-eta.ts`, `progress-signal.ts`)**: Recomputed locally inside the `tasks` lock with priority `tqdm`/`log` (`AGY_PROGRESS`) → finished `steps` calibration → smoothed `progress` rate → per-agent `history` median (`eta-calibration.json`); explicit Agent revisions win until fresh evidence arrives.
- **Native Drive & Data-Plane Exec (`runtime-exec.ts`, `api.ts`)**: Dual-kernel isolation (`kernelId` Python + `shellKernelId` companion bash), detached `/tmp/agy_jobs/<jobId>/`, automatic `401`/`403` token refresh retry, and Colab `credentials-propagation` + `dfs_ephemeral` WebSocket interception with `login_hint` multi-account protection.
- **Security Invariants**: Zero `innerHTML` in `src/ui/`, strict HTTPS GitHub allowlist + `SHA256SUMS.txt` + Zip-Slip/symlink guards in the self-updater, and `scrubSecretsFromText` / `maskProxyUrl` across all MCP and CLI outputs.

</details>

---

## Quick Start

> **Requires**: `Node.js >= 22.0.0` with **Google Antigravity** (native `ui://` Sidecar), **Codex** / **DeepSeek Harness** (one-command `--harness`), or **any standard MCP client** such as Claude Code, Cursor, Windsurf, Gemini CLI, Cline, or Zed ([request a one-command `--harness` preset](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml)).

### Option A: Portable Release Bundle (Recommended · Zero `npm install`)

1. Download **`agy-colab-v1.3.8.zip`** (Windows) or **`agy-colab-v1.3.8.tar.gz`** (macOS / Linux) from [**GitHub Releases**](https://github.com/Gruu6y/Colab-GPU/releases/latest).
2. Extract and run inside the `agy-colab/` folder:
   ```bash
   node install-portable.mjs
   ```
3. Enable **`Colab GPU` (`agy-colab`)** in Antigravity's **Plugins Manager** and ask `"Open the Colab GPU panel"`.

> **One-Click Upgrades**: Upgrade anytime via **⚙ Settings → ⬆ Updates** in the panel, or run `node ~/.gemini/config/plugins/agy-colab/update-plugin.mjs` (SHA-256 verified, zero impact on `${PLUGIN_DATA}`).

### Option B: Build from Source

```bash
git clone https://github.com/Gruu6y/Colab-GPU.git && cd Colab-GPU
npm ci && npm run build && npm run install:plugin
```

---

## Multi-Harness Support (Codex, DeepSeek Harness & Any MCP Client)

Colab GPU uses a **single-source architecture**: `~/.gemini/config/plugins/agy-colab` remains the single canonical runtime and skill installation, while **Codex** (`~/.codex/config.toml`) and **DeepSeek Harness** (`~/.dsh/profiles/*/cordis.patch.yml`) register managed MCP entries and symlinked skills pointing straight to it — and **any other standard MCP client** works out-of-the-box with zero code changes.

- **Zero-impact Antigravity default**: Running `node scripts/install-plugin.mjs` or `node install-portable.mjs` without `--harness` installs **only** for Antigravity and never touches `~/.codex` or `~/.dsh`.
- **Single-source upgrades**: Upgrading `~/.gemini/config/plugins/agy-colab` (via `update-plugin.mjs` or the UI updater) updates every registered harness at once with zero file duplication.
- **Capability-Negotiated Zero Context Bloat**: During MCP `initialize`, standard MCP hosts automatically receive only the `18` `colab_*` agent tools while all `33` `app_*` UI tools stay disabled from `tools/list`, with zero impact on Antigravity's native `ui://` Sidecar.
- **Standalone Local Web Console**: In non-MCP-App hosts, `colab_open_panel` automatically opens an authenticated `127.0.0.1` Web Console; for headless/SSH setups, launch it with `node dist/colab-run.mjs ui` and local port forwarding.

```bash
# From source checkout (ensures canonical install, then registers harness config + skill link)
node scripts/install-plugin.mjs --harness all           # Antigravity + Codex + DeepSeek Harness
node scripts/install-plugin.mjs --harness codex         # Codex (+ canonical install)
node scripts/install-plugin.mjs --harness dsh           # DeepSeek Harness (+ canonical install)
node scripts/install-plugin.mjs --uninstall-harness all # Remove Codex/DSH entries & skill links (keeps plugin & data)

# From portable release bundle
node install-portable.mjs --harness all

# Launch local 127.0.0.1 Web Console manually (supports SSH local port forwarding)
node dist/colab-run.mjs ui
```

<details>
<summary><strong>Register Any Other Standard MCP Agent (Claude Code, Cursor, Windsurf, Gemini CLI, Cline, Zed…)</strong></summary>

Zero code changes are required — after installing the canonical bundle (`node install-portable.mjs` or `npm run install:plugin`), register `dist/server.mjs` in your host's MCP configuration:

```json
{
  "mcpServers": {
    "agy-colab": {
      "command": "node",
      "args": ["/path/to/home/.gemini/config/plugins/agy-colab/dist/server.mjs"]
    }
  }
}
```

- **Tool timeout**: Set your host's MCP tool timeout to **`330s` (`330000 ms`)** if configurable so long-poll `colab_race_start` / `colab_exec` calls do not time out prematurely.
- **Optional zero-waste skill**: Symlink (or create a Windows Directory Junction for) `~/.gemini/config/plugins/agy-colab/skills/colab-agent-workflow` into your host's skills/rules directory.
- **Control panel**: Ask your agent to call `colab_open_panel` (or run `node ~/.gemini/config/plugins/agy-colab/dist/colab-run.mjs ui`) to open the authenticated `127.0.0.1` Web Console.

</details>

---

## Agent Collaboration Workflow

The bundled [`skills/colab-agent-workflow/SKILL.md`](./skills/colab-agent-workflow/SKILL.md) enforces a zero-waste protocol:

0. **Pre-Flight Version Alignment & Incremental Iteration (`#32`)**: Read the SSOT-locked installed `agy-colab` version directly from `SKILL.md` (zero server/`colab_status` plumbing; plugin updates remain strictly manual user actions) and check it against the workspace's `# agy-colab-workflow: v1.3.8` baseline stamp & Version Capability Evolution Matrix — strictly preserving the user's established tech stack and confirming minimal incremental workflow upgrades before iterating.
1. **Inspect & Claim**: Call `colab_status` → claim matching `[READY]` cards directly via `colab_claim_card` (`1..4` cards in one atomic call).
2. **Long-Poll Race (If Needed)**: Confirm GPU specs, CU cost, and Drive needs with the user in one turn → `colab_race_start` (`owner`, `userConfirmed: true`, `waitSec: 45`, `autoClaim: true`). No timer/sleep polling.
3. **Register & Execute**: Create a Task Pool card (`colab_task_create` with positive ETA) → run Python/shell/files via `colab_exec` / `colab_files` / `colab_mount_drive` or zero-token `dist/colab-run.mjs` (`exec`, `logs --follow --task-id`, `upload --tar`, `hf-pull`, `drive-mount`, `keepalive`).
4. **Zero-Token Progress & Daemon Keep-Alive**: `colab-run logs --follow --task-id` and `task-ping.mjs` update progress and calibrate `autoEta` at **0 LLM tokens**; the detached daemon handles TFE heartbeats and `proxyToken` renewals automatically.
5. **Clean Release**: Mark task `done` (`--clear-gpu`) and release every card via `colab_release_card` (`action: "stop"` or `"ready"`).

---

## FAQ

- **Can the LLM ever read my HuggingFace tokens or proxy passwords?**
  No. HF tokens stay in `${PLUGIN_DATA}/hub-secrets.json` (`0600`) behind app-only `app_hub_*` tools, and all secrets/proxy credentials are scrubbed from every MCP and CLI output.
- **Do I need `gcloud` or my own Google Cloud OAuth project?**
  No — Google's public installed desktop PKCE OAuth works out of the box (optional `AGY_COLAB_OAUTH_CLIENT_ID` / `_SECRET` env overrides supported), and `v1.3.8` automatically discovers or creates a free GCP Quota Project (`Default Gemini Project` / `agy-colab-api-*`) and enables `colaboratory.googleapis.com` via REST without ever touching custom/paid GCP projects.
- **Will updating the plugin wipe my accounts, leases, or tasks?**
  No — all state lives in Antigravity's separate `${PLUGIN_DATA}` directory, untouched by upgrades.
- **Does keep-alive stop if I close Antigravity or restart MCP?**
  No — when `persistentKeepAlive` is enabled (default), the singleton detached `colab-run keepalive --daemon` continues heartbeats and token renewals and exits automatically once no active runtimes remain.

<details>
<summary><strong>CLI Commands &amp; Repository Layout</strong></summary>

```bash
npm run version:check    # Verify single SemVer SSOT across manifests, code, SKILL.md & docs
npm run typecheck        # Typecheck React UI & MCP Server
npm run build            # Build dist/ui/index.html, server.mjs, task-ping.mjs & colab-run.mjs
npm run test:gates       # Run architecture, XSS/secret hygiene, zero-demo & asset gates
npm test                 # Run all 18 unit & MCP stdio integration test suites
npm run install:plugin   # Deploy to ~/.gemini/config/plugins/agy-colab (-- --copy-deps)
npm run update:plugin    # Check/apply SHA-256 verified GitHub Release updates (-- --check)
npm run package:release  # Build portable .zip / .tar.gz bundles + SHA256SUMS.txt
```

```text
Colab-GPU/
├── plugin.json / mcp_config.json         # Plugin & MCP server manifest (ID: agy-colab)
├── LICENSE / NOTICE / CITATION.cff       # GPL-3.0-only, Section 7 attribution & citation
├── AGENTS.md / CHANGELOG.md              # Engineering invariants & bilingual changelog
├── assets/logo.svg                       # Compact vector emblem (< 256 KiB budget)
├── docs/                                 # README.zh-CN.md, ROADMAP.md, ADRs & showcase images
├── skills/colab-agent-workflow/          # Bundled zero-waste Agent collaboration skill
├── scripts/                              # install-plugin, update-plugin, check-version, package-release
├── src/
│   ├── server/
│   │   ├── index.ts                      # MCP stdio entry, capability bridge & ui:// resource host
│   │   ├── colab/                        # auth, quota-project, api, racer, keepalive, keepalive-daemon, progress-signal, runtime, runtime-exec, hub
│   │   ├── cli/                          # task-ping.ts & colab-run.ts (zero-token CLIs)
│   │   ├── net/                          # http.ts & proxy-pool.ts
│   │   ├── state/                        # file-lock, store, task-eta, balance-ledger, dashboard-cache, legacy-sync
│   │   ├── ui/                           # loopback-server.ts & loopback-client.ts (127.0.0.1 web console)
│   │   ├── updater/                      # SHA-256 verified GitHub Release updater
│   │   └── tools/                        # agent-tools.ts (18 colab_*), app-tools.ts (33 app_*), dashboard.ts
│   └── ui/                               # React 19 single-file MCP App console
└── tests/                                # 18 domain & architectural gate suites (node:test)
```

</details>

---

## License, Attribution & Citation

**Colab GPU (`agy-colab`)** (`Copyright (C) 2026 Gruu6y`) is licensed under **[GPL-3.0-only](./LICENSE)** with mandatory Section 7 attribution in **[`NOTICE`](./NOTICE)** and dependency notices in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md). Derivatives must remain `GPL-3.0`, keep `LICENSE` / `NOTICE` intact with visible credit to `@Gruu6y`, and mark modifications.

<details>
<summary><strong>BibTeX Citation &amp; Community Links</strong></summary>

```bibtex
@software{gruu6y_colab_gpu_2026,
  author  = {Gruu6y},
  title   = {{Colab GPU (agy-colab): Direct Google Colab GPU Orchestrator, Multi-Exit Proxy Pool & Agent Task Cockpit}},
  year    = {2026},
  version = {1.3.8},
  license = {GPL-3.0-only},
  url     = {https://github.com/Gruu6y/Colab-GPU}
}
```

- **Contributors**: [`docs/CONTRIBUTORS.md`](./docs/CONTRIBUTORS.md) · [`.github/CONTRIBUTING.md`](./.github/CONTRIBUTING.md)
- **Security Policy**: Report vulnerabilities privately via GitHub Security Advisories — [`.github/SECURITY.md`](./.github/SECURITY.md)

</details>
