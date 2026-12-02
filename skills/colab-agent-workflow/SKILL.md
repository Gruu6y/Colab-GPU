---
name: colab-agent-workflow
description: >-
  Use this skill whenever an Agent works with Google Colab GPUs via the
  agy-colab MCP plugin — checking CU balances and active runtimes, discovering
  READY GPUs, starting confirmation- and cap-guarded async GPU races when no
  READY card is available, claiming GPUs atomically, renewing proxyToken on
  jobs running over 50 minutes, tracking user-negotiated tasks with mandatory
  ETA and 5–8 minute heartbeats in the Colab Task Pool, and safely releasing or
  stopping GPUs when finished.
---

# Colab GPU Agent Collaboration Protocol (`agy-colab`)

Follow this protocol whenever you allocate, run jobs on, monitor, or release Google Colab GPUs through the `agy-colab` MCP server.

## Tool Quick Reference

| Tool | Purpose | Key Inputs |
| :--- | :--- | :--- |
| `colab_open_panel` | Open or refresh the global Colab GPU UI panel | *(none)* |
| `colab_status` | Live CU balances, burn rate, active GPUs, VRAM/GPU util, `[READY/待用]`, `[GHOST]` | `accountId?` |
| `colab_discover_ready_cards` | List pre-allocated `READY` GPUs available to claim | `minVramGb?`, `accountId?` |
| `colab_race_start` | Start an async concurrent GPU race (requires explicit user confirmation; hard cap `<= 4` cards & `30–900s` timeout; supports multi-session disjoint-account concurrency) | `owner` **(req)**, `userConfirmed` **(req: `true`)**, `specs?` / `minVramGb?` *(one req)*, `count?` (`1..4`), `accountId?`, `maxAccounts?` (`1..16`), `maxDurationSec?` (`30..900`) |
| `colab_race_status` | Poll active/latest async GPU race progress, attempts, and won `READY` cards (all visible races in `activeRaces` or filter by `raceId`) | `raceId?` |
| `colab_race_stop` | Abort a running GPU race (local or cross-process cooperative stop) and run double-pass orphan cleanup (preserves won `READY` cards) | `raceId?`, `owner?`, `force?` |
| `colab_claim_card` | Atomically claim 1–4 `READY` GPUs (`ready -> in_use`) and get proxy/CLI connection dirs (respects 120s agent `owner` reservation) | `owner` **(req)**, `endpoint?`, `endpoints?`, `sessionName?`, `sessionNames?`, `count?` (`1..4`), `accountId?`, `minVramGb?`, `note?` |
| `colab_refresh_card_token` | Renew an expiring runtime `proxyToken` without stopping the GPU | `endpoint` **(req)**, `accountId?` |
| `colab_release_card` | Return your GPU to `READY` standby or stop/unassign billing completely | `endpoint` **(req)**, `action?: "ready" \| "stop"` |
| `colab_task_create` | Drop a user-negotiated task into the read-only Task Pool | `title` **(req)**, `estimatedMinutes` **(req > 0)**, `estimatedFinishAt?`, `steps?` *(supports step `assignedEndpoint?`)*, `assignedEndpoint?`, `assignedEndpoints?` |
| `colab_task_update` | Send progress heartbeat, update steps, bind/unbind endpoints, and dynamically revise ETA | `id` **(req)**, `status?`, `progress?`, `statusText?`, `assignedEndpoint?`, `assignedEndpoints?`, `estimatedMinutes?`, `estimatedFinishAt?`, `stepUpdates?` |
| `colab_task_list` | Inspect tasks currently in the Task Pool | `status?: "queued" \| "running" \| "done" \| "failed"` |
| `colab_task_remove` | Remove a cancelled or obsolete task | `id` **(req)** |

---

## End-to-End Workflow

### 1. Check Status & Discover Ready GPUs

1. Call `colab_status` to inspect account CU balances, current hourly burn, active runtimes, and any `[GHOST]` or idle alerts.
2. Call `colab_discover_ready_cards` (pass `minVramGb` when your workload needs a minimum VRAM tier, e.g. `24`, `40`, `80`, or `96`) to see pre-allocated `READY` (待用) cards.
3. If no suitable `READY` GPU is available:
   - Do **not** attempt to hijack an `in_use` GPU owned by another Agent or user session.
   - Ask the user for explicit confirmation before starting a billing GPU race: clearly state the target GPU specs (`specs` or `minVramGb`), card `count` (`1..4`, keep minimal), optional `accountId` / `maxDurationSec`, and that won GPUs immediately begin consuming Colab CU.
   - Alternatively, you may also open the panel via `colab_open_panel` if the user prefers clicking **⚡ 抢卡** manually.

### 1b. Async GPU Racing (Confirmation & Cap Guarded)

Only invoke `colab_race_start` **after** `colab_discover_ready_cards` confirmed no suitable `READY` card exists **and** the user explicitly approved racing:

```json
{
  "owner": "video-render-agent",
  "specs": ["A100_80", "H100", "G4"],
  "count": 1,
  "maxAccounts": 1,
  "maxDurationSec": 300,
  "userConfirmed": true
}
```

Rules for `colab_race_start` / `colab_race_status` / `colab_race_stop`:
- **Pure async**: `colab_race_start` returns immediately with a race snapshot (`status: "running"`) including its unique `id` (`raceId`) and assigned `accountIds`. Do not assume the GPU is ready yet.
- **Hard caps**: Agent races are capped at **`count <= 4`** (default `1`) and **`maxDurationSec` in `30..900` seconds** (default `300`s / 5 min), and must specify `specs` or `minVramGb` explicitly so you never race high-tier GPUs by accident.
- **Mandatory `owner` & disjoint-account concurrency**:
  - `owner` is **required** on `colab_race_start` (use a consistent, session-unique string matching what you pass to `colab_claim_card` and `colab_race_stop`).
  - Multiple sessions/processes can race **different accounts simultaneously**; starting on an `accountId` already being raced fails cleanly, while omitting `accountId` uses free eligible accounts. When only racing 1 card (`count: 1`) on a multi-account pool, consider passing `maxAccounts: 1` (or `1–2`) so free accounts stay available for parallel sessions unless user urgency justifies wide fan-out.
  - Cards won by an agent race carry a **120-second soft reservation** (`reservedFor: owner`, `reservedUntil`) in `READY` that is **automatically renewed** across all already-won cards whenever another card is won, during race heartbeats, and right before race completion/cleanup finishes — preventing other sessions from claiming earlier won cards while a multi-card race finishes winning remaining cards or cleaning up excess attempts.
- **Calm polling & claim immediately on win**: Poll `colab_race_status` with `{ "raceId": "..." }` every 10–20 seconds until `active: false` (`completed`, `stopped`, or `failed`). When `wonCards` already contains cards (including when `status` is `cleaning`), you can **immediately** call `colab_claim_card` on those endpoints without waiting for cleanup to finish. When calling `colab_race_stop`, always pass `raceId` and your `owner` so you never stop another session's race (cross-owner stop requires `force: true`).
- **Still claim atomically**: Cards listed in `wonCards` enter the `READY` standby pool. You **must** still call `colab_claim_card` (using the same `owner`) to atomically claim endpoints (`ready -> in_use`) and obtain `legacyConfigDir` (`COLAB_CLI_CONFIG_DIR`) / `proxyUrl` / `proxyToken`.
- **Inspect `cleanupWarnings`**: If a finished/stopped race reports non-empty `cleanupWarnings`, surface them to the user and check `colab_status` immediately to ensure no excess GPUs remain billing.

### 2. Claim One or Multiple Ready GPUs

Call `colab_claim_card` to atomically claim `1..4` `READY` cards and mark them `in_use`:

```json
{
  "endpoint": "m-s-xxxxxxxx",
  "owner": "video-render-agent",
  "note": "EP09 60s rendering pipeline"
}
```

Or batch-claim multiple GPUs in one call for data-parallel / multi-shard jobs:

```json
{
  "endpoints": ["m-s-aaaaaaaa", "m-s-bbbbbbbb"],
  "owner": "train-shard-session",
  "note": "LoRA shard 0 + shard 1"
}
```

- Always pass a clear, identifiable `owner` (matching your `colab_race_start` `owner` if you raced for the card) and concise `note`.
- Target selection modes: `endpoint` or `endpoints` (up to 4), `sessionName` or `sessionNames` (up to 4), or auto-select `count` (`1..4`) matching optional `minVramGb` and `accountId` (prefers your `reservedFor` cards within the 120s window and smallest fitting VRAM).
- **Use `legacyConfigDir` (`COLAB_CLI_CONFIG_DIR`) directly**: `colab_claim_card` returns `endpoint`, `accountId`, `region`, `COLAB_CLI_CONFIG_DIR` (`legacyConfigDir`), and `tokenTTL` in its summary text, plus full structured fields (`card`, `cards`, `claimedCount`, `requestedCount`, `failed?`). Do **not** scan local config files by hand when `legacyConfigDir` is already provided (set `COLAB_CLI_CONFIG_DIR=<legacyConfigDir>` for `colab` CLI calls). Never print raw `proxyToken` to chat or task notes.
- **Conflict handling**: Claiming is atomic (serialized across processes via OS file locks). If another Agent claimed the card first or it is actively reserved by another `owner` (`reservedByOther`), pick another `READY` card or inspect `failed` entries in a batch claim before reporting to the user.

### 2b. Single-Session Multi-Card Sharding Workflow (2–4 GPUs)

One Agent session can drive **2–4 GPUs in parallel** (e.g. multi-seed search, train/eval split, sharded rendering, or data-parallel training):

1. **Discover & race**: Check `colab_discover_ready_cards` first; if additional cards are needed, get user confirmation and race for only the missing count (`count <= 4`, with your session `owner`).
2. **Batch-claim atomically**: Call `colab_claim_card` with `endpoints: [...]` or `count: N` (`<= 4`) using the same `owner`. Check `claimedCount` vs `requestedCount` and record each card's `endpoint` + `COLAB_CLI_CONFIG_DIR`.
3. **Bind all cards in the Task Pool**: Pass `assignedEndpoints: [ep1, ep2, ...]` on `colab_task_create` (and bind per-shard steps via `steps[].assignedEndpoint`), or `assignedEndpoint` for single-card tasks. Every `running` task endpoint bound via `assignedEndpoint`, `assignedEndpoints`, or a `running` step's `assignedEndpoint` is protected from false `IDLE_BURN` alerts as long as the task stays heartbeating (`< 10m`).
4. **Drive shards independently & release finished shards early**:
   - Renew `proxyToken` independently per endpoint via `colab_refresh_card_token` if a shard runs `> 50` minutes.
   - As soon as Shard A finishes while Shard B continues, **immediately** call `colab_release_card({ endpoint: epA, action: "stop" })` and unbind `epA` in `colab_task_update` (update `assignedEndpoints: [epB]` and mark Shard A's step `done`) so idle billing stops right away while Shard B remains protected.

### 3. Drop Negotiated Tasks into the Read-Only Task Pool (Mandatory ETA)

The panel's Task Pool is a **read-only live tracker for the user**. Only create tasks that have been **negotiated and agreed with the user** (check `colab_task_list` first to avoid duplicates).

```json
{
  "id": "ep09-render",
  "title": "EP09 60s 短片渲染",
  "sourceAgent": "video-render-agent",
  "summary": "音频预处理 + 主体扩散渲染 + 合成回传",
  "status": "running",
  "statusText": "已认领 G4 96G，开始第 1 步音频预处理",
  "assignedEndpoint": "m-s-xxxxxxxx",
  "assignedGpu": "G4 96G",
  "accountLabel": "cinema",
  "estimatedMinutes": 45,
  "steps": [
    { "id": "s1", "name": "音频预处理", "status": "running", "estMinutes": 10 },
    { "id": "s2", "name": "主体渲染", "status": "pending", "minVramGb": 80, "estMinutes": 30 },
    { "id": "s3", "name": "合成与回传", "status": "pending", "estMinutes": 5 }
  ]
}
```

Rules for `colab_task_create`:
- **ETA is mandatory**: You **must** provide a positive `estimatedMinutes` (and optionally a valid ISO 8601 `estimatedFinishAt` if you have a fixed deadline/timestamp; malformed timestamps are rejected).
- **Per-step estimates**: Include `estMinutes` on `steps` whenever a task has multiple phases so the user can see where time is spent.
- **Bind the GPU endpoint(s)**: Always set `assignedEndpoint` (for 1 GPU) or `assignedEndpoints` (for 2–4 GPUs, matching claimed `card.endpoint` values; optionally plus step-level `assignedEndpoint` on `running` steps) as soon as cards are claimed, so the idle-burn watchdog protects every bound GPU.
- Re-calling `colab_task_create` with the same `id` upserts cleanly without erasing `createdAt` or existing ETA unless new ETA fields are supplied.

### 4. Heartbeat Progress & Dynamically Revise ETA Every 5–8 Minutes

During any GPU job lasting more than a few minutes, call `colab_task_update` every **5–8 minutes** (and at every step transition):

```json
{
  "id": "ep09-render",
  "progress": 55,
  "statusText": "主体渲染 6/10 镜完成 · 平均 3.2m/镜",
  "estimatedMinutes": 18,
  "stepUpdates": [
    { "id": "s1", "status": "done", "note": "已回传" },
    { "id": "s2", "status": "running", "assignedGpu": "G4 96G", "note": "6/10 镜" }
  ]
}
```

Why this heartbeat cadence is critical:
- **Prevents false `IDLE_BURN` alerts**: The `agy-colab` telemetry watchdog treats a GPU with a bound `running` task whose `updatedAt` is `< 10 minutes` old as actively managed. CPU-bound preprocessing, dataset uploads, model downloads, or steady-VRAM inference steps (`vram_resident`) will falsely trigger idle-burn warnings if you go silent for >10 minutes.
- **Keeps ETA honest**: Whenever real throughput is slower or faster than initially assumed, pass updated `estimatedMinutes` (remaining duration — auto-recalculates `estimatedFinishAt` for `running` tasks) or an explicit ISO 8601 `estimatedFinishAt`.
- **Progress preservation**: Updating only `note` / `assignedGpu` / `estMinutes` in `stepUpdates` without changing a step's `status` preserves your fine-grained `progress` value.

### 5. Renew `proxyToken` on Long-Running Jobs (>50 Minutes)

Colab runtime proxy tokens typically expire after **~60 minutes** (`tokenExpiresInSeconds` ≈ `3600`).

- For any job expected to run **>50 minutes** (or whenever remaining token lifetime drops to **<= 10 minutes**, or immediately upon a proxy `401` / `403` error):
  1. Call `colab_refresh_card_token` with `{ "endpoint": "<your-endpoint>" }` (and `accountId` if known).
  2. Replace your client's `proxyToken` (and `proxyUrl` if changed) with the freshly returned values and track the new `tokenExpiresInSeconds`.
- Do **not** stop or re-allocate the runtime just because a proxy token expired — `colab_refresh_card_token` renews access to the same live GPU runtime without interrupting running kernels or losing VRAM/disk state.

### 6. Finalize the Task & Release or Stop the GPU

When the workload completes (or terminates on an unrecoverable error):

1. **Close out the Task Pool entry** via `colab_task_update`:
   - On success: set `status: "done"`, `progress: 100`, final `statusText`, mark steps `done`, and clear GPU binding (`assignedEndpoint: null`, `assignedEndpoints: []`, `assignedGpu: null`).
   - On failure: set `status: "failed"`, record the exact error in `statusText` and the failed step's `note`, and clear GPU binding (`assignedEndpoint: null`, `assignedEndpoints: []`) if you are releasing the card(s).
2. **Release or stop each GPU** via `colab_release_card`:
   - **Default when all GPU work is finished — stop billing**:
     ```json
     { "endpoint": "m-s-xxxxxxxx", "action": "stop" }
     ```
     Verify the response reports `stopped: true` (if not, retry or alert the user immediately so the GPU does not keep burning CU).
   - **Return to `READY` standby ONLY when appropriate**:
     ```json
     { "endpoint": "m-s-xxxxxxxx", "action": "ready" }
     ```
     Use `action: "ready"` only when another queued Agent/task will claim the GPU immediately or when the user explicitly asked to keep the GPU warm. Note that `READY` cards **still burn CU** and trigger `ready_timeout` alerts after 20–30 minutes.

---

## Safety Rules (Non-Negotiable)

1. **Never kill, stop, or steal another Agent's `in_use` GPU.** Only call `colab_release_card` on endpoints you claimed yourself (or an endpoint the user explicitly asked you to stop after confirming its owner via `colab_status`).
2. **Respect claim atomicity.** Never force-use a GPU whose `colab_claim_card` failed with a conflict error.
3. **Report errors and overruns honestly.** Never fake progress, suppress CUDA/OOM/network errors, or leave stale optimistic ETAs in the Task Pool. Mark failed steps `failed` with real diagnostics and revise `estimatedMinutes` / `estimatedFinishAt` promptly when a run slips.
4. **Never leak credentials.** Never paste `proxyToken`, OAuth `refresh_token`, or `client_secret` into `statusText`, `note`, `summary`, or user-visible output.
5. **Never leave finished GPUs burning.** Always pair task completion or cancellation with an explicit `colab_release_card` (`stop` unless handoff/standby was explicitly requested) and confirm stop verification succeeded.
6. **Never start a GPU race without explicit user confirmation.** Always verify no suitable `READY` card exists first, confirm specs/count/billing with the user before passing `userConfirmed: true` to `colab_race_start`, stay within minimal card counts (`<= 4`), and only call `colab_race_stop` for a race you started or when explicitly requested by the user.
