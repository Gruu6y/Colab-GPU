---
name: colab-agent-workflow
description: "Use this skill whenever an Agent works with Google Colab GPUs via the agy-colab MCP plugin — aligning the installed agy-colab version against existing workspace Colab workflows/tech stacks for minimal incremental upgrades without silent rewrites, checking CU balances and READY runtimes in minimal turns, racing GPUs with server-side long-polling (waitSec + autoClaim) instead of timer polling, updating the Colab Task Pool via event-driven transitions and the zero-token task-ping.mjs CLI (no 5-8m LLM heartbeats), relying on background proxyToken auto-renewal, and releasing GPUs cleanly when finished."
---

# Colab GPU Zero-Waste Agent Workflow (`agy-colab` v1.3.8)

Follow this protocol whenever using `agy-colab` MCP tools (`colab_*`). Every step is designed to minimize LLM turns and token waste while keeping CU accounting, Task Pool tracking, and multi-session isolation strict.

## Core Zero-Waste Principle

- **Never use `schedule` / shell `sleep` loops to poll `colab_race_status`.** Use server-side long-polling (`waitSec: 45, autoClaim: true`).
- **Never set 5–8 minute LLM timer heartbeats solely to call `colab_task_update`.** The idle-burn watchdog respects `estimatedFinishAt` automatically while the kernel is busy, and `task-ping.mjs` updates the Task Pool locally at **0 LLM tokens**.
- Call `colab_task_update` only on real phase transitions, failures, or completion.

## 0. Version Alignment & Incremental Workflow Iteration

1. **Installed Version Source (Zero Server Plumbing / Manual User Updates Only)**:
   - Plugin updates are strictly manual user actions notified in the Sidecar UI panel or executed via `update-plugin.mjs`. **Never** query remote GitHub releases or prompt the user to update `agy-colab`.
   - The heading version above (`agy-colab` v1.3.8 — locked to `package.json` and `plugin.json` by `npm run version:check`, and shared via single-source links across Antigravity, Codex, and DeepSeek Harness) **is** the currently installed version. Fallback if needed: read `<pluginRoot>/plugin.json` beside `dist/colab-run.mjs`.
2. **Check Existing Workspace Workflow Baseline**:
   - When the user's workspace already contains Colab scripts, launchers, configs, or project instructions (e.g., training/eval scripts, `Makefile`, Colab sections in `AGENTS.md` / `CLAUDE.md`), check for the baseline stamp `# agy-colab-workflow: v<X.Y.Z>` (or `<!-- agy-colab-workflow: v<X.Y.Z> -->` in Markdown). If unstamped, classify the workspace against the Version Capability Evolution Matrix below.
   - **Baseline == installed version** (and no legacy shims remain): run directly with zero migration chatter.
   - **Installed version > baseline** (or legacy patterns are detected): **never** rebuild from scratch or silently rewrite user files. Preserve the established tech stack (framework versions, Python/Conda/uv environment, directory layout, dataset/checkpoint paths, entrypoints, and business logic). Briefly summarize what changed between the project baseline and the installed `agy-colab` version, propose minimal incremental glue/workflow upgrades, and **confirm with the user before editing**.
   - Whenever creating or upgrading workspace Colab workflow files or docs, record the current baseline stamp `# agy-colab-workflow: v1.3.8` (or `<!-- agy-colab-workflow: v1.3.8 -->` in Markdown).
3. **Version Capability Evolution Matrix**:

| Workspace Baseline / Legacy Pattern | Upgraded `agy-colab` Capability |
| --- | --- |
| `< v1.3.2` — external `colab-cli` wrappers, plaintext `HF_TOKEN` exports or chat pastes | `v1.3.2+` — native `colab_exec` / `colab_exec_logs` / `colab_files` / `colab_kernel`, zero-token `dist/colab-run.mjs`, `0600` `🤗 Model Hub` `hfProfile` silent injection |
| `< v1.3.3` — ad-hoc Drive mount workarounds | `v1.3.3+` — native `colab_mount_drive` & `colab-run.mjs drive-mount` with `login_hint` safety, per-account silent `autoDrive=ON` |
| `< v1.3.4` — IDE-bound foreground keep-alive, timer-polled LLM ETA turns | `v1.3.4+` — detached `colab-run.mjs keepalive --daemon` + idle-guarded companion shell heartbeat, 4-tier 0-token `autoEta` via `logs --follow --task-id` / tqdm / Keras / `AGY_PROGRESS` |
| `< v1.3.5` — single-harness custom glue, `<45s` assign retry wrappers, no headless UI entry | `v1.3.5+` — single-source `--harness codex\|dsh\|all`, capability-gated 18 `colab_*` tools, `127.0.0.1` Web Console via `colab_open_panel` / `colab-run.mjs ui`, 45s assign reconnect + desktop toast/chime |
| `< v1.3.6` — unstamped workspace workflows, aggressive idle polling | `v1.3.6+` — idle-quiet zero-outbound refresh optimization (`#31`: 5m UI idle-sleep, empty-pool quiet polling, `localOnly` overlays, 5m idle CCU TTL, `paused_idle` backoff, 6h updater cache) + SSOT-locked `# agy-colab-workflow: v<ver>` incremental workflow iteration (`#32`) |
| `< v1.3.7` — single-account hammering, unaligned proxy affinity, broad VRAM scans | `v1.3.7+` — collision-free 1-IP-per-account `per_account` proxy affinity + spare-node failover, fast-reject soft risk-control stepped backoff & account breathers, progressive `maxAccounts` backfill, frozen-account hiding in `colab_status`, and VRAM-matched multi-account racing presets |
| `< v1.3.8` — legacy `/tun/m/assign` 30s 503 timeouts, manual `gcloud` quota project setup | `v1.3.8+` — Colab Public API (`v1beta/runtimes`) preview (paving the way for `v1.4.0`): `200s` LRO `:wait` polling (resolving ~32.5s `A100 80G` spin-up timeouts), zero-`gcloud` free GCP Quota Project auto-bootstrap (`Default Gemini Project` / `agy-colab-api-*`), detached LRO orphan reaper + `pendingOperations` reconciliation, dual-ID (`endpoint` + `runtimeName`) persistence, 43m single-card `proxyToken` renewal, `sendKeepAlive` anti-false-kill `v1beta` + `/api/kernels` fallback, and automatic `/v1beta/subscription` tier badges |

## 1. Check Status & Claim Directly (1–2 Calls Max)

1. Call `colab_status()` (never call `colab_open_panel` unless the user asks to open the UI).
2. Inspect the active accounts and `Active runtimes` list:
   - `colab_status` returns only active (unfrozen) accounts. Account lines include `eligible=...` (supported GPU families), `[412-cooldown]` (when an account recently hit 412 quota/concurrency limits), and `autoDrive=ON` (silent Google Drive auto-mount); runtime lines show `[Drive:/content/drive]`, `[Drive:mounting]`, or `[Drive:auth_required]` when Drive state is known.
   - If sufficient `[READY/待用]` cards match your VRAM/spec needs, **skip `colab_discover_ready_cards`** and call `colab_claim_card({ endpoints, owner, note })` (or `{ count, minVramGb, owner }`) directly.
   - If reusing a READY card for a task that relies on datasets, checkpoints, private weights, or batch inference outputs and `[Drive:...]` is not already mounted, confirm concisely whether the user wants Google Drive mounted before starting execution.
   - Both `colab_status` (for READY cards) and `colab_claim_card` return `COLAB_CLI_CONFIG_DIR` (`legacyConfigDir`) directly.
   - Pass `colab_discover_ready_cards` only if you specifically need filtered re-probing across accounts without claiming yet.

## 2. Race & Auto-Claim Without Timer Polling (Anti-Risk-Control)

If you need new GPUs:

1. **Match `specs` precisely to actual VRAM needs (avoid broad high-burn scans or overly narrow 1-spec locks)**:
   - Use the `eligible=...` list from `colab_status()` and pick a focused 2–3 spec combination matched to the real workload instead of blindly expanding `minVramGb` across high-burn tiers:

| Workload VRAM Need | Recommended `specs` | Rationale |
| --- | --- | --- |
| `≤ 16 GB` (light eval / small scripts) | `["L4", "T4"]` or `["T4"]` | High availability, low CU burn |
| `~24 GB` (video/image inference, 7B–14B) | `["A100_40", "L4"]` | Balances 24G supply with 40G headroom; avoids scarce 80G+ high-burn tiers |
| `~40 GB` (mid-scale training / 30B quant) | `["A100_40", "A100_80"]` | Focused 2-spec pool without triggering broad-scan throttling |
| `≥ 80 GB` (large training / 70B+) | `["A100_80", "H100", "G4"]` | High-VRAM pool; confirm higher CU burn rate with the user first |

2. **Confirm cost & Drive persistence in one turn**:
   - Explain target `specs`, card count (`1`–`4`), and Colab CU burn rate, and get explicit user approval before passing `userConfirmed: true`.
   - **On-demand Google Drive mount prompt (0 extra turns)**: Whenever the task involves datasets, training checkpoint resume, private weights, or batch inference outputs that should persist beyond ephemeral `/content`, ask in this **same confirmation turn** whether to mount Google Drive (`/content/drive`) after the GPU comes up (mentioning if active accounts already have `autoDrive=ON`). Skip asking for pure one-off scripts or quick checks that do not need Drive persistence.
3. **Use all idle active accounts by default (1-IP-per-account dispersion)**:
   - For single-session races, **omit `accountId` and `maxAccounts`** so the engine disperses low-frequency probes across all idle active accounts concurrently with collision-free 1-IP-per-account proxy affinity. Hammering a single account lowers success rate and accelerates Colab soft risk-control.
   - Reserve `maxAccounts: 1` or an explicit `accountId` **strictly** for true multi-session concurrent racing where sibling sessions need separate accounts.
4. **Start + long-poll + auto-claim in one call**:
   ```json
   {
     "specs": ["A100_40", "L4"],
     "count": 1,
     "owner": "<unique-agent-id>",
     "waitSec": 45,
     "autoClaim": true,
     "userConfirmed": true
   }
   ```
   - `colab_race_start` blocks up to `45s` on the server until the first card wins or the race finishes, and claims any won READY card atomically. Default race timeout is `300s` (configurable up to `900s`).
5. **Continue long-polling only if still active** (`active: true`):
   - Call `colab_race_status({ raceId, waitSec: 45, knownWonCount, autoClaim: true, owner })` directly in sequence (no `schedule` timers, no filler replies between waits).
   - **Do not prematurely call `colab_race_stop`** just because the first 45s wait returns `0` cards or `statusMessage` reports anti-risk-control stepped backoff (`已自动降速退避`) — letting the engine pace calmly through Colab throttling waves is expected.
6. **Risk-control / zero-card failure fallback**:
   - If a race round ends or times out with `0` cards won:
     - Report `totalAttempts`, active account count, and any backoff / `412` / `429` / timeout `statusMessage`.
     - **Never launch an immediate back-to-back retry race** (continuous hammering deepens soft risk-control). Advise cooling down a few minutes first.
     - Present clear next-step options: (a) cool down a few minutes and retry, (b) adjust/broaden the target `specs` tier, (c) let the user adjust available accounts in the panel, or (d) hand off to manual racing in the Sidecar panel (`colab_open_panel` if requested).
7. **Mount Google Drive only if requested & not already mounted**:
   - Check the claimed card's `driveMounted` / `driveAutoMountStatus` (`| Drive=/content/drive`, `| Drive=mounting`, `| Drive=auth_required`) returned by `colab_claim_card` or `colab_status`.
   - If `driveMounted: true`, skip calling `colab_mount_drive` (already mounted via auto-mount or prior mount).
   - If the user requested Drive (or `driveAutoMountStatus === "auth_required"` on an `autoDrive=ON` account), call `colab_mount_drive({ endpoint })` — already-authorized accounts mount silently, and first-time accounts return `authUrl` + `accountEmail` for one-time browser approval.
8. **Stop isolation**: Stop only your own race with `colab_race_stop({ raceId, owner })`.

## 3. Task Pool & Zero-Token Progress (`task-ping.mjs`)

1. Immediately after claiming GPUs for a negotiated job, call `colab_task_create`:
   - Set realistic `estimatedMinutes` (> 0) and bind all shards via `assignedEndpoints` (or `assignedEndpoint` + `steps[].assignedEndpoint`).
   - Save the returned `taskPingCommand` (`node "<dist/task-ping.mjs>" <taskId> ...`).
2. **Zero-token updates from scripts/workers**:
   - Have your local runner or background command invoke `taskPingCommand` periodically (e.g. per step or milestone) with `--progress`, `--text`, `--step`, `--step-status`, `--step-note`.
   - When finishing outside an LLM turn is NOT applicable, report genuine phase changes via `colab_task_update`.
3. **Automatic ETA (zero token, no re-estimation turns)**:
   - The plugin corrects the ETA locally (`task.autoEta`, with `source`), in this priority: `tqdm`/`log` signal → `steps` calibration → `progress` rate → per-agent `history`.
   - For background jobs, run `colab-run.mjs logs --endpoint <ep> --job <id> --follow --task-id <taskId>` in a local background process: tqdm / Keras bars (with `Epoch e/E` hints) are parsed automatically. Scripts without bars can print `AGY_PROGRESS <pct> [ETA <sec|Nm|Nh>]`.
   - Give `steps[].estMinutes` when a job has distinct phases; finished-step timings calibrate the rest.
   - Do NOT spend LLM turns re-estimating. Pass `--eta` / `estimatedMinutes` only when you have genuinely new information (it overrides auto ETA until fresh evidence arrives).
4. **Idle-burn watchdog awareness**:
   - While `kernelBusy` and `Date.now() <=` the effective finish time (`autoEta.finishAt`, else `estimatedFinishAt`), the watchdog suppresses false `keepalive_idle` alarms and extends `vram_resident` grace automatically.

## 4. Direct Data-Plane Execution & Zero-Leak Model Hub (`v1.3.2+`)

You do **not** need external `colab-cli` to run code or pull weights on claimed GPUs:

1. **MCP Execution & Files**:
   - `colab_exec({ endpoint, code, mode: 'python' | 'shell', background?, timeoutSec?, cwd?, injectHf?, hfProfile? })`: Executes stateful Python on the primary kernel or bash commands on an isolated companion shell kernel. Pass `background: true` for long training/download jobs — launches detached under `/tmp/agy_jobs/<jobId>/` and returns immediately with `jobId` & `logPath`.
   - `colab_exec_logs({ endpoint, jobId, tailLines?, offsetBytes?, waitSec?, kill? })`: Incremental or tailed log inspection with `waitSec` (`0..45`) server-side long-polling (no timer sleeps).
   - `colab_files({ endpoint, action: 'ls'|'read'|'write'|'upload'|'download'|'delete'|'mkdir', remotePath, localPath?, content? })`: Bidirectional transfer and remote filesystem inspection.
   - `colab_kernel({ endpoint, action: 'list'|'interrupt'|'restart'|'ensure'|'sync_hf', target?, hfProfile? })`: Kernel inspection/control or manual HuggingFace credential sync.
   - `colab_mount_drive({ endpoint, mountPath?, forceRemount?, authSessionId?, cancel? })`: Mount the owning Google account's native Google Drive onto the runtime (default `/content/drive`). Mounts silently with zero interaction once that Google account has authorized Colab Drive access; on first-time auth, returns `status: "auth_required"` with `authUrl`, `accountEmail` (the exact Google account that must approve), and `authSessionId` — ask the user to approve in their browser (or click `📁 挂载 Drive` on the Sidecar GPU card) and then call `colab_mount_drive({ endpoint, authSessionId })` to finish mounting. Users who frequently need Drive can also enable per-account **`📁 开卡自动静默挂载 Drive` / `📁 Auto-Mount Drive on Startup`** in Sidecar **Settings → Accounts** so newly won GPUs on previously authorized accounts mount automatically in the background (unauthorized accounts skip cleanly with `[Drive:auth_required]` without blocking the kernel).
   - `colab_tunnel({ action: 'open'|'close'|'list', endpoint?, ports?, force? })`: Forward services inside a claimed Colab container (e.g. `8000` vLLM/SGLang, `8188` ComfyUI, `6006` TensorBoard, `7860` Gradio) strictly to local `127.0.0.1:<localPort>` over Colab's native `/colab/ssh` WebSocket + OpenSSH multiplexing. Preserves `Authorization` headers, real-time SSE streaming, WebSockets, and 1-IP-per-account proxy affinity; survives MCP hot-reloads via a detached singleton daemon and auto-tears down on card stop. Pass `force: true` to clear stale `sshd` sessions if Colab returns `HTTP 429 already-active-session`.
2. **Zero-Token CLI (`colab-run.mjs`)**:
   - Both `colab_status` and `colab_claim_card` surface `colabRunCommand` / `colabRunScriptPath`. Use `node "<dist/colab-run.mjs>" exec|logs|kill|upload --tar|download|ls|kernel|hf-pull|drive-mount|tunnel` from shell/scripts when transferring folders (`--tar`), streaming live logs (`--follow`), pulling weights, mounting Google Drive, or opening local `127.0.0.1` port forwards at zero LLM token cost.
3. **Zero-Leak HuggingFace Tokens**:
   - **Never ask the user to paste an `hf_...` token into chat.** Direct them to open the Sidecar UI tab **`🤗 模型凭据` / `🤗 Model Hub`** to save and verify one or more named tokens in `hub-secrets.json`.
   - When `autoInjectOnExec` is on (default), `colab_exec` and `colab-run.mjs` silently write `~/.cache/huggingface/token` (`0600`) and set `HF_TOKEN` inside the runtime without ever exposing the secret in MCP outputs. If the user stored multiple tokens, pass `hfProfile: "<label-or-id>"` by name only.

### Sandboxed Harnesses (`Codex` / `DeepSeek Harness`)

Keep `task-ping.mjs` and `colab-run.mjs` as the primary zero-token path whenever local shell access outside the workspace is unrestricted (e.g. Antigravity). When running inside a `workspace-write` shell sandbox:

- **Immediate MCP fallback**: If invoking `task-ping.mjs` or `colab-run.mjs` fails with `EPERM`/`EACCES` outside the workspace or triggers per-command approval prompts, fall back directly to host-plane MCP tools (`colab_exec`, `colab_exec_logs`, `colab_files`, `colab_kernel`, `colab_mount_drive`, `colab_task_update`) instead of retrying shell escalation.
- **Control panel & headless/SSH**: `colab_open_panel` opens the embedded panel in MCP-App hosts (Antigravity) or auto-opens the local `127.0.0.1` Web Console in standalone MCP hosts. For headless or SSH setups where a browser cannot auto-open, users can run `node "<dist/colab-run.mjs>" ui` with local port forwarding.

## 5. Long-Running Proxy Tokens (>60 Minutes)

- `KeepAliveManager` automatically refreshes `proxyToken` in the background (~15 minutes before expiry, with a 40-minute fallback) for active cards and updates both `runtime-sessions.json` and `sessions.json` without overwriting `kernel_id`, `session_id`, or `running`.
- **Do not schedule 45–50 minute LLM wakeups** just to renew tokens. `RuntimeExecutor` auto-refreshes before expiry or on `401`/`403`; only call `colab_refresh_card_token({ endpoint })` manually if needed.

## 6. Completion & Clean GPU Release

1. Update the Task Pool to `done` (or `failed`), `progress: 100`, and clear GPU bindings (`assignedEndpoint: null, assignedEndpoints: null`) via `colab_task_update` (or `task-ping.mjs --status done --progress 100 --clear-gpu`).
2. Release every claimed GPU promptly via `colab_release_card`:
   - `action: "stop"` — user has no further tasks or explicitly wants billing stopped.
   - `action: "ready"` — user has immediate follow-up work on the card.
   - Unclear -> ask concisely; idle billable GPUs must not sit unclaimed.

## 7. Hard Safety Rules

- Never pass `userConfirmed: true` without explicit user agreement on GPU specs, count, and CU spend.
- Never initiate `> 4` cards or `> 900s` races via Agent tools (user can use the sidecar panel via `colab_open_panel` if explicitly requested).
- Never call `colab_race_stop` without `raceId`/`owner` when other sessions may be active.
- Never write `refresh_token`, `client_secret`, `proxyToken`, HuggingFace `hf_*` tokens, or proxy URL credentials into Task Pool fields (`summary`, `statusText`, `steps[].note`) or chat output.
- Never fabricate GPU telemetry, VRAM numbers, or CU balances not returned by `colab_*` tools.
