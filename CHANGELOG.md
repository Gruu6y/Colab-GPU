# Changelog / 更新日志

All notable changes to **Colab GPU (`agy-colab`)** are documented in this file.
This project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) and [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

本项目遵循语义化版本（SemVer）规范，记录各正式版本的新增功能、架构变更、安全加固与缺陷修复。

## [1.3.8] - 2026-12-24

> **`v1.3.8` Colab Public API (`v1beta/runtimes`) Preview Release (paving the way for `v1.4.0`)**
>
> **`v1.3.8` Colab Public API（`v1beta/runtimes`）预览版（为 `v1.4.0` 正式版铺垫）**

### English Summary

#### Added & Changed
- **Direct Migration to Official Colab Public API (`v1beta/runtimes`) (`src/server/colab/api.ts`, `src/server/colab/runtime.ts`)**:
  - Migrated the full GPU runtime control plane (`assignGpu`, `listAssignments`, `refreshRuntimeProxyToken`, `unassignEndpoint` / `unassignByRuntimeName` / `stopAndVerify`, `listRuntimeSpecs`, `getSubscription`) from legacy `/tun/m/assign` to official `https://colaboratory.googleapis.com/v1beta/runtimes` with LRO `:wait` polling (`200s` total budget, resolving ~32.5s `A100 80G` spin-ups that previously timed out at 30s HTTP 503 on `/tun/m/assign`).
  - Enforced strict shape compatibility (`SHAPE_HIGHMEM` only for `A100`/`T4` with `highMem: true`, forcing `SHAPE_STANDARD` for `L4`/`G4`/`H100`, `formatShapeLabel('SHAPE_HIGHMEM') === 'High-RAM'`, normalizing `VARIANT_CPU`/`NONE` to `'CPU'`), `parseEndpointFromProxyUrl` fallback when `connectionInfo.endpoint` is null, and `colab-vscode` v2-aligned LRO error classification (mapping `NO_RUNTIMES` and unknown `code === 9` to `NO_CAPACITY`, recovering `ALREADY_EXISTS` via `GET /v1beta/runtimes/{id}`).
- **Zero-`gcloud` Free GCP Quota Project Auto-Bootstrap (`src/server/colab/quota-project.ts`, `src/server/colab/auth.ts`, `src/server/state/legacy-sync.ts`)**:
  - Added automatic, zero-`gcloud` free GCP Quota Project discovery (`agy-colab-api-*` → `colab-cli-public-api-*` → `Default Gemini Project` `gen-lang-client-*`, strictly skipping custom/paid GCP projects) and automatic `colaboratory.googleapis.com` enablement via Service Usage REST API (`x-goog-user-project` sent ONLY to `colaboratory.googleapis.com`, never to CRM/Service Usage; zero outbound calls on frozen accounts).
  - Added single-flight concurrency deduplication, `0o600` credential persistence of `{ quota_project_id, colab_api_enabled: true }` preserved across OAuth re-login and legacy re-import, automatic cache invalidation + re-bootstrap retry on `403 SERVICE_DISABLED` / `USER_PROJECT_DENIED`, and clear GCP Terms-of-Service guidance if project creation requires one-time acceptance.
- **Detached LRO Orphan Reaper & Crash-Safe `pendingOperations` (`src/server/colab/api.ts`, `src/server/colab/racer.ts`)**:
  - Cancelling a race mid-LRO (`colab_race_stop`) returns immediately without blocking while handing in-flight `runtimes/{id}` operations to a detached background reaper that waits for completion and deletes orphaned instances via `DELETE /v1beta/{runtimeName}?allowMissing=true`.
  - Persisted `pendingOperations` in `PersistedRaceState` for crash-safe orphan reconciliation and integrated 30-minute cached `listRuntimeSpecs` into `preflightBatch` for `(accelerator, shape)` eligibility refinement.
- **Dual-ID Persistence, 43m Single-Card Token Renewal & Anti-False-Kill Keep-Alive (`src/server/state/store.ts`, `src/server/colab/keepalive.ts`, `src/server/colab/keepalive-daemon.ts`, `src/server/colab/runtime-exec.ts`, `src/server/tools/agent-tools.ts`, `src/server/tools/adopt.ts`)**:
  - Persisted dual identifiers (`endpoint` + `runtimeName`) across `leases.json` and `runtime-sessions.json` inside domain locks so subsequent kernel/HF/Drive updates never clobber `runtimeName`.
  - Enabled fast 43-minute single-card `proxyToken` renewal via `GET /v1beta/{runtimeName}` and upgraded `sendKeepAlive` with `GET /v1beta/{runtimeName}` + `/api/kernels` verification fallback on `/tun/m/*/keep-alive/` `404`/`410`/`5xx` so healthy runtimes are never falsely dropped.
- **UI Tier Auto-Detection, Confirm Dialog & Proxy Probe (`src/ui/components/AccountStrip.tsx`, `AuthProxyModal.tsx`, `ConfirmDialog.tsx`, `src/ui/lib/scheduler.ts`, `src/server/tools/dashboard.ts`, `src/server/net/proxy-pool.ts`)**:
  - Surfaced automatic `/v1beta/subscription` tier badges (`Pro+` / `Pro` / `Free`) in `AccountStrip` and `AuthProxyModal` when no manual `tierTag` is set, preserving `detectedTier` across dashboard merges/overlays in `scheduler.ts`.
  - Updated `ConfirmDialog` release copy to `Colab Runtime API (v1beta/runtimes)` and appended `https://colaboratory.googleapis.com/v1beta/runtimes` at `PROXY_PROBE_TARGETS[2]` for proxy pool diagnostics.
- **Regression Tests (`tests/quota-project.test.mjs`, `tests/assign-reconnect.test.mjs`, `tests/keepalive.test.mjs`, `tests/proxy-pool.test.mjs`)**:
  - Added full mock-server test suites covering free GCP project discovery & `x-goog-user-project` boundary isolation, `v1beta/runtimes` LRO `:wait` polling, detached LRO orphan reaping, `runtimeName` persistence, and `sendKeepAlive` anti-false-kill fallback.

### 中文摘要

#### 新增与优化
- **全生命周期直迁官方 Colab Public API（`v1beta/runtimes`）（`api.ts`、`runtime.ts`）**：
  - 将 GPU 实例核心控制面（`assignGpu`、`listAssignments`、`refreshRuntimeProxyToken`、`unassignEndpoint` / `unassignByRuntimeName` / `stopAndVerify`、`listRuntimeSpecs`、`getSubscription`）由旧版 `/tun/m/assign` 直接迁移至官方 `https://colaboratory.googleapis.com/v1beta/runtimes` 与 LRO `:wait` 长轮询（`200s` 总预算，彻底解决 ~32.5s `A100 80G` 拉起在旧版 `/tun/m/assign` 触发 30s 503 超时的问题）。
  - 严格对齐规格形状约束（仅 `A100`/`T4` 开启 `highMem` 时发送 `SHAPE_HIGHMEM`，`L4`/`G4`/`H100` 强制 `SHAPE_STANDARD`，`formatShapeLabel('SHAPE_HIGHMEM') === 'High-RAM'`，`VARIANT_CPU`/`NONE` 归一为 `'CPU'`）；补齐 `parseEndpointFromProxyUrl` 回退解析与对齐 `colab-vscode` v2 的 LRO 错误映射（`NO_RUNTIMES` 及未知 `code === 9` 归为 `NO_CAPACITY`，`ALREADY_EXISTS` 经 `GET /v1beta/runtimes/{id}` 无缝恢复）。
- **零 `gcloud` 免费 GCP 配额项目自动引导（`quota-project.ts`、`auth.ts`、`legacy-sync.ts`）**：
  - 自动发现或创建安全免费的 GCP 配额项目（`agy-colab-api-*` → `colab-cli-public-api-*` → `Default Gemini Project` `gen-lang-client-*`，严禁触碰任何用户自定义/付费项目），并通过 Service Usage REST API 自动启用 `colaboratory.googleapis.com`（`x-goog-user-project` 仅发往 `colaboratory.googleapis.com`，绝不发给 CRM/Service Usage；冻结账号零出站请求）。
  - 支持同账号并发单飞去重、`0o600` 凭据持久化（`quota_project_id` / `colab_api_enabled` 在 OAuth 重登与本地重导时自动保留）、`403 SERVICE_DISABLED` / `USER_PROJECT_DENIED` 自动失效重引导，以及首次需接受 GCP 服务条款时的清晰中文引导。
- **脱离式 LRO 孤儿清道夫与崩溃安全 `pendingOperations`（`api.ts`、`racer.ts`）**：
  - 抢卡中途停止（`colab_race_stop`）立即返回不阻塞，同时将未完结 LRO 移交后台脱离清道夫持续等待并在落成后立即调用 `DELETE /v1beta/{runtimeName}?allowMissing=true` 销毁孤儿实例；在 `PersistedRaceState` 中持久化 `pendingOperations` 防崩溃遗留，并在 `preflightBatch` 中接入 30 分钟缓存的 `listRuntimeSpecs` 精准校验 `(accelerator, shape)` 资格。
- **双 ID 跨进程持久化、43 分钟单卡快速续期与防误杀保活兜底（`store.ts`、`keepalive.ts`、`keepalive-daemon.ts`、`runtime-exec.ts`、`agent-tools.ts`、`adopt.ts`）**：
  - 在域锁保护的 `leases.json` 与 `runtime-sessions.json` 中同步持久化 `endpoint` 与 `runtimeName`，后续内核/HF/Drive 状态更新绝不覆盖丢失 `runtimeName`。
  - 支持 43 分钟单卡 `GET /v1beta/{runtimeName}` 快速续期 `proxyToken`；`sendKeepAlive` 在 `/tun/m/*/keep-alive/` 返回 `404`/`410`/`5xx` 时通过 `GET /v1beta/{runtimeName}` + `/api/kernels` 二次核验，杜绝将健康运行中的 GPU 误判失联剔除。
- **UI 自动订阅等级徽章、停机弹窗与代理池探针（`AccountStrip.tsx`、`AuthProxyModal.tsx`、`ConfirmDialog.tsx`、`scheduler.ts`、`dashboard.ts`、`proxy-pool.ts`）**：
  - 当账号未设置手动 `tierTag` 时，在 `AccountStrip` 与 `AuthProxyModal` 自动展示 `/v1beta/subscription` 检测出的订阅等级徽章（`Pro+` / `Pro` / `Free`），并在 `scheduler.ts` 快照合并/叠加中保留 `detectedTier`。
  - 将 `ConfirmDialog` 停机确认文案更新为 `Colab Runtime API (v1beta/runtimes)`，并在代理池测速列表 `PROXY_PROBE_TARGETS[2]` 追加官方 `v1beta/runtimes` 探针。
- **自动化回归测试（`tests/quota-project.test.mjs`、`tests/assign-reconnect.test.mjs`、`tests/keepalive.test.mjs`、`tests/proxy-pool.test.mjs`）**：
  - 新增本地 mock 服务端测试，全覆盖免费 GCP 项目发现与请求头隔离、`v1beta/runtimes` LRO `:wait` 轮询、脱离式 LRO 孤儿清理、`runtimeName` 持久化与防误杀保活兜底。

## [1.3.7] - 2026-12-22

### English Summary

#### Added & Changed
- **Collision-Free 1-IP-Per-Account Proxy Affinity (`src/server/net/proxy-pool.ts`, `index.ts`, `loopback-server.ts`, `dashboard.ts`, `app-tools.ts`, `racer.ts`)**:
  - Replaced raw `fnv1a32(accountId) % nodeCount` modulo hashing (which could collide multiple active accounts onto the same proxy exit even with spare nodes available) with deterministic, load-balanced linear probing over the active unfrozen account roster (`setAffinityAccounts` / `getAccountAffinityMap`), guaranteeing strict 1-IP-per-account isolation whenever enabled nodes ≥ active accounts.
  - Upgraded `per_account` failover to prefer healthy non-cooling spare nodes not already claimed as another active account's primary IP, releasing slots immediately when accounts are frozen or removed and rebalancing automatically when the proxy pool expands.
- **Anti-Risk-Control GPU Racing Engine (`src/server/colab/racer.ts`)**:
  - Lowered default per-account request aggressiveness to match stricter Google Colab anti-abuse throttling (`workersPerSpec = 1`, `maxPerAccountConcurrency = 2`, `noCapacityDelayRangeMs = [1200, 2200]`, `launchStaggerMaxMs = 400`, `account429BreatherMs = 2500`).
  - Added fast-reject soft risk-control detection on `NO_CAPACITY` responses (`< 2500ms`): stops AIMD re-acceleration on fast rejects or active backoff levels, steps per-account concurrency down to `1`, applies stepped backoff (`2.2s → 4s → 6.5s → 10s`) plus account breathers (`8s+`), and surfaces soft risk-control backoff & cooldown guidance in `statusMessage`.
  - Replaced `maxAccounts` preflight slice truncation with progressive preflight backfill: skips 0-CU, non-entitled, or failed-baseline accounts, releases their locks immediately, and backfills from remaining idle accounts without blocking sibling sessions.
- **Frozen Account Visibility & Anti-Risk-Control Agent Workflow (`src/server/tools/agent-tools.ts`, `skills/colab-agent-workflow/SKILL.md`)**:
  - Completely excluded frozen accounts from model-visible `colab_status` output (both text summary and `structuredContent`, while keeping frozen account management intact in app-only UI tools) and surfaced `eligible=...` GPU families and `[412-cooldown]` flags on active account lines.
  - Upgraded `colab-agent-workflow` (`SKILL.md`) and `colab_race_start` descriptions with a VRAM-matched precision `specs` table, default full-pool 1-IP-per-account dispersion for single-session races (reserving `maxAccounts: 1` / `accountId` for multi-session isolation), anti-premature-stop rules during backoff waves, and a zero-card cooldown/fallback protocol.
- **Regression Tests (`tests/proxy-pool.test.mjs`, `tests/racer.test.mjs`, `tests/reliability.test.mjs`)**:
  - Added automated coverage for collision-free 1-IP-per-account affinity & spare-node failover, fast-reject soft risk-control throttling & breather behavior, `maxAccounts` progressive preflight backfill, and frozen-account hiding in `colab_status`.

### 中文摘要

#### 新增与优化
- **无碰撞「1 IP 1 账号」代理亲和与备用节点故障转移（`proxy-pool.ts`、`index.ts`、`loopback-server.ts`、`dashboard.ts`、`app-tools.ts`、`racer.ts`）**：
  - 将原先简单的 `fnv1a32(accountId) % nodeCount` 取模映射（节点充裕时仍可能因哈希碰撞让多个活跃账号挤在同一出口 IP）升级为基于未冻结活跃账号名册的确定性负载均衡线性探测（`setAffinityAccounts` / `getAccountAffinityMap`），只要启用节点数 ≥ 活跃账号数即严格保证一账号一独立 IP。
  - `per_account` 故障转移优先选择未被其他活跃账号占用的空闲健康备用节点；冻结或移除账号时立即释放槽位，代理池扩容时自动重新分散。
- **抢卡引擎反风控升级（`src/server/colab/racer.ts`）**：
  - 降低默认单账号初始并发与请求频率以适配更严格的 Google Colab 风控（默认 `workersPerSpec = 1`、`maxPerAccountConcurrency = 2`、`noCapacityDelayRangeMs = [1200, 2200]`、`launchStaggerMaxMs = 400`、`account429BreatherMs = 2500`）。
  - 区分正常排队与快速拒绝（`< 2500ms` 的高频 `NO_CAPACITY`，疑似 Colab 软风控）：快拒或处于退避档位时禁止 AIMD 提速恢复，自动将单账号并发收敛至 `1`，触发阶梯退避（`2.2s → 4s → 6.5s → 10s`）与账号级冷却喘息（`8s` 起步逐级放大），并在运行态及 0 卡超时文案中清晰提示风控退避与冷却建议。
  - 将 `maxAccounts` 预检截断升级为渐进式预检递补：自动跳过 0 CU、无卡型资格或基线预检失败的账号并立即释放其锁，从剩余空闲账号中顺延补齐，同时不影响并行会话隔离。
- **冻结账号对 Agent 隐藏与反风控工作流升级（`agent-tools.ts`、`skills/colab-agent-workflow/SKILL.md`）**：
  - `colab_status` 文本与 `structuredContent` 均彻底过滤冻结账号（UI 面板专属工具仍保留完整冻结/解冻管理），并在未冻结账号行补充展示 `eligible=...` 可用卡型与 `[412-cooldown]` 冷却标记。
  - 更新 `colab-agent-workflow`（`SKILL.md`）与 `colab_race_start` 参数说明：新增按显存精准匹配的卡型预设表、明确单会话默认走全空闲账号 1-IP 亲和分散抢卡（仅多会话隔离时传 `maxAccounts: 1` / `accountId`）、禁止因正常退避提示提前停跑，以及 0 卡超时后的冷却与分流兜底策略。
- **自动化回归测试（`tests/proxy-pool.test.mjs`、`tests/racer.test.mjs`、`tests/reliability.test.mjs`）**：
  - 新增 1-IP-1-账号无碰撞隔离与备用节点故障转移、快拒软风控阶梯退避与并发收敛、`maxAccounts` 渐进预检递补、以及 `colab_status` 隐藏冻结账号的自动化验证。

## [1.3.6] - 2026-12-13

### English Summary

#### Added & Changed
- **SSOT-Locked Workflow Version Alignment & Incremental Stack Iteration (`#32`)**:
  - **Zero-Plumbing Version Alignment (`skills/colab-agent-workflow/SKILL.md`, `scripts/check-version.mjs`, `AGENTS.md`, `tests/gates.test.mjs`)**: Preserved the user-manual update model with zero server or `colab_status` plumbing changes; `npm run version:check` now enforces exact SemVer SSOT parity across `SKILL.md`'s version header and `# agy-colab-workflow: v<version>` baseline stamp alongside manifests, runtime code, and docs.
  - **Version Capability Evolution Matrix & Confirm-First Stack Preservation (`skills/colab-agent-workflow/SKILL.md`)**: Documented the cross-version capability evolution matrix and codified confirm-first, minimal incremental workflow iteration that strictly preserves existing user project tech stacks.
- **Idle-Quiet Production Outbound Refresh Optimization (`#31`)**:
  - **UI Idle-Sleep & Empty-Pool Quiet Polling (`src/ui/lib/idle-policy.ts`, `src/ui/App.tsx`, `src/ui/components/StatusBeacon.tsx`, `src/ui/lib/mcp-client.ts`)**: Added 5-minute user-inactivity `idle_sleep`, empty-pool quiet polling (`idle_empty`), `localOnly` refresh flows, staleness-gated wake sync (`15s` active / `60s` empty-pool focus), and poll-pause status indicators, backed by `tests/ui-idle-policy.test.mjs`.
  - **`localOnly` Dashboard Overlay & Idle CCU TTL (`src/server/tools/dashboard.ts`, `src/server/state/dashboard-cache.ts`, `src/server/tools/app-tools.ts`)**: Added `localOnly` snapshot overlays to avoid redundant upstream Colab calls on local UI mutations and a mutation-epoch-guarded 5-minute `IDLE_ACCOUNT_CCU_CACHE_MS` reuse window for zero-assignment accounts.
  - **Keep-Alive Backoff, Loopback Idle Hygiene & 6h Updater Cache (`src/server/colab/keepalive.ts`, `src/server/colab/keepalive-daemon.ts`, `src/server/ui/loopback-server.ts`, `src/server/updater/updater.ts`)**: Eliminated cooldown telemetry GETs, added 5-minute `paused_idle` companion kernel recheck backoff, scoped daemon assignment sync (`5m`) to active/leased/tracked accounts, excluded passive background polls from resetting loopback idle shutdown timers, and extended GitHub release check cache TTL from `30m` to `6h`.

### 中文摘要

#### 新增与优化
- **SSOT 锁定的工作流版本对齐与渐进式技术栈迭代（`#32`）**：
  - **零侵入版本对齐（`skills/colab-agent-workflow/SKILL.md`、`scripts/check-version.mjs`、`AGENTS.md`、`tests/gates.test.mjs`）**：保持用户手动更新模型且不改动服务端或 `colab_status` 管道；`npm run version:check` 现同步强校验 `SKILL.md` 版本头与 `# agy-colab-workflow: v<version>` 基线标记，确保与清单、代码及文档严格遵循单一版本源（SSOT）。
  - **版本能力演进矩阵与“先确认、最小增量”迭代规范（`skills/colab-agent-workflow/SKILL.md`）**：新增跨版本能力演进矩阵，明确以最小增量迭代与严格保留用户既有技术栈为前提的确认优先协作约束。
- **静默空闲出站刷新优化（`#31`）**：
  - **UI 空闲休眠与空池静默轮询（`src/ui/lib/idle-policy.ts`、`App.tsx`、`StatusBeacon.tsx`、`mcp-client.ts`）**：新增 5 分钟无交互自动休眠（`idle_sleep`）、空卡池静默轮询（`idle_empty`）、`localOnly` 本地刷新流、按陈旧度门控的唤醒同步（活跃 `15s` / 空池聚焦 `60s`）及状态指示器，并补充 `tests/ui-idle-policy.test.mjs` 回归测试。
  - **`localOnly` 仪表盘叠加与空闲 CCU 缓存（`dashboard.ts`、`dashboard-cache.ts`、`app-tools.ts`）**：本地变更采用 `localOnly` 快照叠加避免重复远端请求，并对零活跃卡账号启用受变更代际保护的 5 分钟空闲 CCU 复用窗口（`IDLE_ACCOUNT_CCU_CACHE_MS`）。
  - **保活退避、本机控制台空闲收敛与 6 小时更新缓存（`keepalive.ts`、`keepalive-daemon.ts`、`loopback-server.ts`、`updater.ts`）**：消除冷却期多余遥测 GET、为 `paused_idle` 伴生内核增加 5 分钟退避复检、将守护进程任务同步（`5m`）限定于有租约/任务/保活跟踪的账号、避免后台被动轮询重置 `127.0.0.1` 控制台空闲自动关闭计时，并将 GitHub 更新检查缓存 TTL 从 `30m` 延长至 `6h`。

## [1.3.5] - 2026-12-10

### English Summary

#### Added & Changed
- **Universal Multi-Harness Support, MCP Capability Bridge & `127.0.0.1` Loopback Web Console (`#26`, `#27`, `#30`)**:
  - **Single-Source Multi-Harness Installer (`scripts/install-plugin.mjs`, `scripts/package-release.mjs`)**: Added `--harness codex|dsh|all` and `--uninstall-harness` to both source and portable installers (`install-portable.mjs`), managing `~/.codex/config.toml` and `~/.dsh/profiles/*/cordis.patch.yml` plus symlinked/junctioned `colab-agent-workflow` skills while keeping `~/.gemini/config/plugins/agy-colab` as the single canonical runtime (zero-impact Antigravity default when `--harness` is omitted).
  - **Capability-Negotiated Zero Context Bloat (`src/server/index.ts`)**: Inspects `io.modelcontextprotocol/ui` during MCP `initialize` so standard MCP hosts (Claude Code, Cursor, Codex, DeepSeek Harness, Windsurf, Gemini CLI, Cline, Zed, etc.) automatically see only the `18` `colab_*` agent tools while all `33` `app_*` UI tools stay disabled from `tools/list`, with zero impact on Antigravity's native `ui://` Sidecar.
  - **Authenticated Single-Instance `127.0.0.1` Web Console (`src/server/ui/loopback-server.ts`, `loopback-client.ts`, `colab-run.ts`)**: Auto-launched by `colab_open_panel` on non-MCP-App hosts or manually via `node dist/colab-run.mjs ui` (SSH local port-forwarding ready), secured with one-time bootstrap nonces, `HttpOnly` session cookies, `X-Agy-Csrf`, and strict CSP.
- **45s Assign Timeout, Same-`nbh` Reconnect Probe & GPU-Won Desktop Toast/Chime (`#25`, `#28`)**:
  - Dedicated `45s` timeout for `POST /tun/m/assign` without proxy failover or false proxy node failure penalties on slow Colab VM provisioning, paired with a same-`nbh` `GET` reconnect probe (`pendingNotebookHash` carry-over across `UPSTREAM_TIMEOUT` / `NETWORK_ERROR`) to prevent missed or duplicate GPU assignments.
  - Added zero-dependency cross-platform `RaceNotifier` (`src/server/colab/notifier.ts`: WinRT desktop toast + in-memory synthesized `C5→G5` WAV chime on Windows, `osascript`/`afplay` on macOS, `notify-send`/`canberra-gtk-play`/`paplay` on Linux, plus WebAudio fallback in `src/ui/lib/sound.ts`), `raceNotifyDesktop` / `raceNotifySound` settings toggles, and UI-only `app_test_race_notify`.
- **Full-Stack Performance Optimization (`#29`)**:
  - Optimized hot paths across `PluginStore` / `file-lock`, `ProxyPool`, `RuntimeExecutor`, React UI (`App`, `TaskPipeline`, `scheduler` memoization & normalization), and parallel build scripts (`scripts/run-parallel.mjs`, `scripts/build-server.mjs`), validated by `tests/perf-benchmark.test.mjs`.
- **Bilingual Documentation & Signature Task Pool Showcase**:
  - Streamlined `README.md`, `docs/README.zh-CN.md`, and `docs/ROADMAP.md` with refreshed UI visuals and a dedicated dark/light-adaptive **Task Pool (`📋 Task Pool`)** visual showcase highlighting `1–4` GPU sharding and 4-tier zero-token Auto-ETA.

### 中文摘要

#### 新增与优化
- **通用多宿主支持、MCP 能力协商与本机 `127.0.0.1` Web 控制台（`#26`、`#27`、`#30`）**：
  - **单源零冗余多宿主安装器（`install-plugin.mjs`、`package-release.mjs`）**：源码与便携安装包均支持 `--harness codex|dsh|all` 与 `--uninstall-harness`，托管写入 `~/.codex/config.toml`、`~/.dsh/profiles/*/cordis.patch.yml` 并创建 `colab-agent-workflow` Skill 符号链接/目录联接，同时保持 `~/.gemini/config/plugins/agy-colab` 为唯一权威运行目录（不传 `--harness` 时对 Antigravity 零影响）。
  - **协议能力协商零上下文污染（`src/server/index.ts`）**：在 MCP `initialize` 阶段自动识别 `io.modelcontextprotocol/ui`，标准 MCP 宿主（Claude Code、Cursor、Codex、DeepSeek Harness、Windsurf、Gemini CLI、Cline、Zed 等）仅接收 `18` 个 `colab_*` Agent 工具，全部 `33` 个 `app_*` 前端工具保持禁用，且完全不影响 Antigravity 原生 `ui://` Sidecar。
  - **鉴权单例 `127.0.0.1` 本地 Web 控制台（`loopback-server.ts`、`loopback-client.ts`、`colab-run.ts`）**：在非 MCP-App 宿主中调用 `colab_open_panel` 自动拉起，也可在终端运行 `node dist/colab-run.mjs ui`（支持 SSH 本地端口转发）；内置一次性启动 Nonce、`HttpOnly` 会话 Cookie、`X-Agy-Csrf` 与严格 CSP 保护。
- **45s 开卡超时保护、同 `nbh` 重连探测与抢卡成功桌面通知/提示音（`#25`、`#28`）**：
  - `POST /tun/m/assign` 启用独立 `45s` 超时且超时时不触发代理切换或误判节点故障，配合同 `nbh` 的 `GET` 重连探测（跨 `UPSTREAM_TIMEOUT` / `NETWORK_ERROR` 延续 `pendingNotebookHash`），避免慢分配期间漏卡或重复开卡。
  - 新增零外部依赖的跨平台 `RaceNotifier`（`src/server/colab/notifier.ts`：Windows 原生 WinRT Toast + 内存合成 `C5→G5` WAV 提示音、macOS `osascript`/`afplay`、Linux `notify-send`/`paplay` 及前端 WebAudio 兜底），新增 `raceNotifyDesktop` / `raceNotifySound` 开关与面板测试工具 `app_test_race_notify`。
- **全栈热路径性能优化（`#29`）**：
  - 系统优化 `PluginStore` / `file-lock`、`ProxyPool`、`RuntimeExecutor`、React 前端渲染与快照归一化（`App`、`TaskPipeline`、`scheduler`）以及并行构建脚本（`run-parallel.mjs`、`build-server.mjs`），并新增 `tests/perf-benchmark.test.mjs` 基准回归测试。
- **双语文档与特色任务池图文专区**：
  - 全面精简升级 `README.md`、`docs/README.zh-CN.md` 与 `docs/ROADMAP.md`，新增自动适配深/浅色主题的 **多 Agent 任务池（`📋 任务池`）** 独立图文展示专区。

## [1.3.4] - 2026-12-09

### English Summary

#### Added & Changed
- **Persistent Cross-Platform Keep-Alive Daemon (`colab/keepalive-daemon.ts`, `#22`)**:
  - Previously `KeepAliveManager` only lived inside the MCP stdio process, so closing the chat/IDE or restarting the MCP server stopped all TFE `/keep-alive/` heartbeats and proxy token renewals. A singleton detached worker (`node dist/colab-run.mjs keepalive --daemon`, coordinated through domain-locked `keepalive-state.json` / spawn lock) now auto-starts when an eligible keep-alive runtime is active and `persistentKeepAlive` is enabled, survives MCP/IDE restarts, deduplicates pings with the in-process manager, falls back in-process if the daemon exits, stops before plugin self-updates, and auto-exits when zero eligible runtimes remain.
  - New CLI: `colab-run keepalive [--status | --start | --stop | --once | --daemon] [--force] [--json]`.
  - `hydrateFromStore()` now reads `runtimeSessions[endpoint].tokenExpiresAt` for pure-OAuth accounts.
- **Idle-Guarded Companion `shell`-Kernel Heartbeat (`#22`)**: refreshes `last_activity` on the isolated companion kernel every 3 minutes only for enabled `in_use` cards with idle kernels (no-op when VRAM/GPU/Task Pool activity is present, lightweight `/tmp/agy_jobs` + `/proc` probe otherwise, never spawning kernels on untouched VMs), and auto-pauses after 3 genuinely idle probes so the idle-burn watchdog and Colab reclamation still work.
- **Settings**: new app-only `persistentKeepAlive` and `kernelKeepAlive` toggles (default on, zero new model-visible tools); daemon/kernel pulse status in `RuntimeCard` tooltips.
- **Zero-Token Automatic Task Pool ETA (`state/task-eta.ts`, `colab/progress-signal.ts`)**:
  - `PoolTask.autoEta` (`finishAt`, `remainingMinutes`, `lowMinutes`/`highMinutes`, `source`, `confidence`) is recomputed locally on every Task Pool write inside the `tasks` domain lock — no LLM turns. Priority: fresh `tqdm`/`log` signal → `steps` calibration (measured actual/estimated ratio of finished steps; parallel running shards overlap) → smoothed `progress`-rate extrapolation blended with the Agent prior → per-agent `history` calibration.
  - `colab-run logs --follow --task-id` now parses tqdm bars (nested bars → outermost, per-epoch resets combined with `Epoch e/E` hints), Keras progbars, and explicit `AGY_PROGRESS <pct> [ETA <sec|Nm|Nh>]` lines, pushing throttled progress + remaining-time signals.
  - Step `startedAt` / `finishedAt` are auto-stamped on status transitions; completed tasks record actual/initial-estimate ratios in `eta-calibration.json` (median, clamped `0.33–3`, ≥ 3 samples, failed tasks excluded).
  - Explicit Agent revisions (`--eta`, `estimatedMinutes`, `estimatedFinishAt`) still win until fresh evidence arrives after them; `estimatedMinutes` / `estimatedFinishAt` semantics are unchanged.
  - The idle-burn watchdog, keep-alive active-task detection, `colab_task_*` summaries, `task-ping` output, and the panel ETA pill (with source label, confidence tooltip, and low-confidence range) use the effective ETA. Internal tracking (`etaTrack`) is stripped from every public read.

### 中文摘要

#### 新增与变更
- **跨平台后台常驻保活守护进程（`#22`）**：此前保活仅运行在 MCP stdio 进程内，关闭聊天/IDE 或重启 MCP 服务即中断 TFE 心跳与 `proxyToken` 续期。现新增单例 detached 后台进程 `colab-run keepalive --daemon`（基于分域文件锁协调），在存在可保活实例且开启 `persistentKeepAlive` 时自动拉起，跨 MCP/IDE 重启存活、与进程内保活去重、守护进程退出时自动回退进程内、插件自更新前自动停止，无活跃实例时自动退出。新增 CLI `colab-run keepalive [--status | --start | --stop | --once | --daemon]`。
- **空闲守卫的伴生 `shell` 内核心跳（`#22`）**：仅对已启用保活且内核空闲的 `in_use` 卡每 3 分钟刷新伴生内核 `last_activity`；连续 3 次真实空闲探测后自动暂停，确保防空烧看门狗与 Colab 回收机制正常生效。
- **设置项**：新增面板专属开关 `persistentKeepAlive` / `kernelKeepAlive`（默认开启，不新增模型可见工具），显卡卡片提示显示守护进程/内核心跳状态。
- **零 Token 任务池自动 ETA**：每次任务池写入时在本地（`tasks` 分域锁内）重算 `autoEta`，不消耗 LLM 回合；优先级为 tqdm/日志信号 → 步骤耗时校准 → 进度速率外推（与 Agent 初始预估加权融合）→ 按 Agent 的历史校准。`colab-run logs --follow --task-id` 自动解析 tqdm / Keras 进度条与 `AGY_PROGRESS` 标记行；面板 ETA 标签显示来源、可信度与低可信度区间，防空烧看门狗同步改用有效 ETA。Agent 显式修正的 ETA 在新证据出现前仍然优先。

## [1.3.3] - 2026-12-06

### English Summary

#### Added & Changed
- **Native Google Drive Mounting via Colab `credentials-propagation` + `dfs_ephemeral` Hook (`#19`)**:
  - Implemented `ColabApiClient.probeDriveCredentialPropagation` / `applyDriveCredentialPropagation` (`GET` XSRF token → `POST dryrun=true|false` with `multipart/form-data` `file_id=empty.ipynb`, one-time XSRF refresh retry on `401`/`403`, trusted Google OAuth redirect allowlist, and automatic `login_hint=<accountEmail>` injection for multi-account safety).
  - Added `RuntimeExecutor.startDriveMount`, `confirmDriveMount`, `cancelDriveMount`, and `dispose`, intercepting Jupyter WebSocket `colab_request` (`authType: 'dfs_ephemeral'`) frames on the companion `shell` kernel and replying with `stdin` `input_reply (colab_reply)`.
  - Supports zero-API fast-path when `/content/drive/MyDrive` is already mounted, zero-popup silent mounting whenever the owning Google account has already authorized Drive for Colab, and retryable HTTP `400`/`403` confirmation that preserves the live kernel WebSocket with scrubbed multi-account mismatch hints.
  - Persists `driveMounted`, `driveMountPath`, and `driveMountedAt` inside domain-locked `runtime-sessions.json` and surfaces them across dashboard snapshots and `colab_status`.
- **MCP Tools, Zero-Token CLI & Bilingual Sidecar UI (`app-tools.ts`, `agent-tools.ts`, `colab-run.ts`, `DriveMountModal.tsx`)**:
  - Added model-visible `colab_mount_drive` (start / confirm / cancel in one tool) and 3 UI-only tools (`app_drive_mount_start`, `app_drive_mount_confirm`, `app_drive_mount_cancel` with `visibility: ['app']`).
  - Added `dist/colab-run.mjs drive-mount --endpoint <ep> [--path </content/drive>] [--force] [--no-open] [--no-wait] [--task-id <id>] [--json]` with interactive browser launch, 400 retry loop, clean `Ctrl+C` kernel unblock, and Windows Node v24 graceful exit handling.
  - Added `📁 Drive` mounted badge, `📁 Mount Drive` / `📁 Drive Ready` card action, and bilingual `DriveMountModal` with prominent owning-account email verification and `MyDrive` top-level directory preview.

#### Fixed
- **Model Hub Refresh Button Flicker (`#18`)**: Stabilized `ModelHubPage` callback references to eliminate render-loop refetches causing the refresh button to flicker continuously.
- **Windows CLI Clean Exit (`colab-run.ts`)**: Deferred forced process exit briefly with an unref'd timer so closing `undici` WebSocket / HTTP handles finish cleanly without `UV_HANDLE_CLOSING` aborts on Windows Node v24.

### 中文更新摘要

#### 新增与优化
- **原生 Google Drive 挂载（Colab `credentials-propagation` + `dfs_ephemeral` 拦截，`#19`）**：
  - 在 `ColabApiClient` 新增 `probeDriveCredentialPropagation` 与 `applyDriveCredentialPropagation`（`GET` 获取 XSRF Token → `POST dryrun=true|false` 提交 `multipart/form-data` `file_id=empty.ipynb`，支持 `401`/`403` XSRF 单次刷新重试、Google 授权域名白名单校验及自动追加 `login_hint=<accountEmail>` 防多账号串号）。
  - 在 `RuntimeExecutor` 新增 `startDriveMount` / `confirmDriveMount` / `cancelDriveMount` / `dispose`，在伴生 `shell` 内核拦截 Jupyter WebSocket `colab_request (dfs_ephemeral)` 并回传 `stdin` `colab_reply`。
  - 支持已挂载快路径（0 次远端探测）、同一 Google 账号首次授权后后续开卡静默免弹窗挂载，以及 400/403 授权校验未通过时保留 WS 连接原地重试并输出脱敏账号核对提示。
  - 在域锁保护的 `runtime-sessions.json` 中持久化 `driveMounted` / `driveMountPath` / `driveMountedAt`，并在仪表盘快照与 `colab_status` 摘要中实时展示。
- **MCP 工具、零 Token CLI 与 Sidecar 交互弹窗**：
  - 新增 Agent 可见工具 `colab_mount_drive` 与 3 个面板专属工具 `app_drive_mount_start` / `confirm` / `cancel`（严格保持 `visibility: ['app']`）。
  - 新增 `dist/colab-run.mjs drive-mount` 子命令（支持交互自动打开浏览器、400 重试与 `Ctrl+C` 自动释放内核等待）。
  - 在 Sidecar 显卡卡片新增 `📁 Drive` 挂载徽章、`📁 挂载 Drive` 按钮及中英双语 `DriveMountModal`（多账号防串号提示、一键打开/复制授权链接与 `MyDrive` 目录预览）。

#### 问题修复
- **Model Hub 刷新按钮闪烁（`#18`）**：修复 `ModelHubPage` 回调引用变化触发的渲染循环重复拉取。
- **Windows CLI 优雅退出（`colab-run.ts`）**：修复 Windows Node v24 下 WebSocket 关闭后立即 `process.exit` 可能触发的 `UV_HANDLE_CLOSING` 异常退出。

## [1.3.2] - 2026-12-03

### English Summary

#### Added & Changed
- **Native Colab GPU Data-Plane Execution API (`src/server/colab/runtime-exec.ts`, `agent-tools.ts`)**:
  - Added 4 model-visible MCP tools (`colab_exec`, `colab_exec_logs`, `colab_files`, `colab_kernel`) communicating directly with Colab Runtime Jupyter Proxy + `undici.WebSocket` (`/api/kernels/{id}/channels`, `/api/contents`, `/files`) — eliminating external `colab-cli` dependencies for pure-OAuth and imported accounts alike.
  - Added dual-kernel separation (`kernelId` for stateful Python vs dedicated `shellKernelId` for bash commands, detached background jobs `/tmp/agy_jobs/<jobId>/`, `waitSec` long-polled log tailing, and file inspection) plus automatic `proxyToken` refresh/retry on expiry or HTTP `401`/`403`.
- **Zero-Token Data-Plane CLI (`src/server/cli/colab-run.ts` -> `dist/colab-run.mjs`)**:
  - Added standalone CLI supporting `exec`, `logs`, `kill`, `upload --tar`, `download`, `ls`, `kernel`, and `hf-pull`, with automatic secret scrubbing and `--task-id` progress syncing.
- **Persistent Pure-OAuth Runtime Session Store (`runtime-sessions.json` in `store.ts`, `racer.ts`, `keepalive.ts`)**:
  - Persists active `proxyUrl`, `proxyToken`, `tokenExpiresAt`, `kernelId`, `shellKernelId`, and HF injection hash across MCP restarts for all accounts (no `legacySessionsPath` required).
- **Multi-Token HuggingFace Hub Page & Zero-Leak Vault (`src/ui/components/ModelHubPage.tsx`, `src/server/colab/hub.ts`, `app-tools.ts`)**:
  - Added top-level navigation page **`🤗 Model Hub` (`🤗 模型凭据`)** and 6 UI-only tools (`app_hub_get`, `app_hub_save_token`, `app_hub_delete_token`, `app_hub_verify_token`, `app_hub_save_settings`, `app_hub_sync_runtime`) backed by domain-locked `hub-secrets.json` (`0o600`).
  - Supports multiple named HF tokens, online `/api/whoami-v2` verification, default profile switching, pull/injection policy (`autoInjectOnExec`, `HF_HOME`, `HF_HUB_ENABLE_HF_TRANSFER`, custom `HF_ENDPOINT`), manual sync to running GPUs, and full `hf_*` secret scrubbing across MCP & CLI outputs.

### 中文更新摘要

#### 新增与优化
- **原生 Colab GPU 数据面执行 API（`runtime-exec.ts`、`agent-tools.ts`）**：
  - 新增 4 个 Agent 可见工具（`colab_exec`、`colab_exec_logs`、`colab_files`、`colab_kernel`），基于 Colab Runtime Proxy + `undici.WebSocket`（`/api/kernels/{id}/channels`、`/api/contents`、`/files`）直连执行 Python/Shell、后台作业长轮询日志（`/tmp/agy_jobs/<jobId>/`）及双向文件传输，纯 OAuth 账号开箱即用。
  - 采用主 Python 内核与伴生 Shell 内核双隔离设计，配合 `proxyToken` 过期自动热刷新重试，彻底避免耗时计算阻塞日志探测。
- **零 Token 数据面 CLI（`src/server/cli/colab-run.ts` -> `dist/colab-run.mjs`）**：
  - 提供独立命令行 `exec`、`logs`、`kill`、`upload --tar`、`download`、`ls`、`kernel`、`hf-pull`，本地完成大模型文件打包传输、权重拉取与日志跟随，全面脱敏输出并支持 `--task-id` 任务进度联动。
- **全账号连接状态持久化（`runtime-sessions.json`）**：
  - 抢卡、认领与后台保活均同步持久化 `proxyUrl`/`proxyToken`/`kernelId`/`shellKernelId`，纯 OAuth 登录与遗留账号一视同仁。
- **多份 HuggingFace 凭据库页面（`🤗 模型凭据` / `🤗 Model Hub`）**：
  - 新增一级导航页 **`🤗 模型凭据`** 及 6 个 UI 专属只读隔离工具（`app_hub_*`），支持保存多份命名 HF Token、在线 `whoami-v2` 校验、切换默认凭据、配置 `autoInjectOnExec` / `HF_HOME` / `hf_transfer` / 镜像站并一键向运行中 GPU 静默注入；Token 永不进入大模型上下文或日志。

## [1.3.1] - 2026-12-02

### English Summary

#### Added & Changed
- **Zero-Waste Agent Collaboration Protocol (`skills/colab-agent-workflow/SKILL.md`)**:
  - Replaced high-frequency timer polling and 5–8 minute LLM Task Pool heartbeat loops with an event-driven, zero-waste workflow that preserves Prompt Cache locality and eliminates >70% idle orchestration token waste.
- **Server-Side Long-Polling & Atomic Auto-Claim Racing (`RaceManager.waitForUpdate`, `agent-tools.ts`)**:
  - Added optional `waitSec` (`0..45`) and `autoClaim` (`+ note`) on `colab_race_start` and `colab_race_status` (plus `knownWonCount`/`owner` on `colab_race_status`), blocking on `RaceManager.waitForUpdate` inside the MCP server and atomically claiming won `READY` cards before returning.
  - Enriched `colab_status` `READY` lines directly with `COLAB_CLI_CONFIG_DIR` so Agents can proceed straight to `colab_claim_card` without redundant `colab_discover_ready_cards` calls.
- **Background `proxyToken` Auto-Renewal & Safe `sessions.json` Sync (`keepalive.ts`, `legacy-sync.ts`, `dashboard.ts`)**:
  - Added `KeepAliveManager` background proxy token renewal (~15m before expiry or 40m fallback, 5m retry backoff) and `refreshLegacySessionTokenAsync`, updating `token`, `url`, and `token_expires_at` under file locks while strictly preserving live `kernel_id`, `session_id`, and `running` state.
  - Wired `colab_refresh_card_token` to record freshness in `KeepAliveManager` and sync `sessions.json` safely.
- **ETA-Aware Idle-Burn Watchdog (`dashboard-cache.ts`, `dashboard.ts`)**:
  - Suppressed false `keepalive_idle` alerts while a bound kernel is actively busy within the Task Pool `estimatedFinishAt` window, and extended `vram_resident` grace to `max(baseThreshold * 2, 30)` minutes under an active ETA — while keeping strict `bare_idle` alerts when `kernelBusy=false`.
- **Zero-Token Local Task Pool Updater CLI (`src/server/cli/task-ping.ts` -> `dist/task-ping.mjs`)**:
  - Added standalone `task-ping.mjs` CLI with `--progress`, `--text`, `--eta`, `--finish-at`, `--status`, `--step`, `--step-status`, `--step-note`, `--clear-gpu`, `--data-dir`, and `--json` (with proxy secret redaction), surfaced directly by `colab_task_create` as `taskPingScript` / `taskPingCommand`.

### 中文更新摘要

#### 新增与优化
- **零浪费 Agent 协作协议（`skills/colab-agent-workflow/SKILL.md`）**：
  - 废除定时轮询抢卡与 5–8 分钟 LLM 定时汇报心跳，改为服务端长轮询与本地零 Token 进度上报驱动，保护 Prompt Cache 命中率并大幅降低编排 Token 浪费。
- **抢卡服务端长轮询与自动原子认领（`RaceManager.waitForUpdate`、`agent-tools.ts`）**：
  - 为 `colab_race_start` 与 `colab_race_status` 新增 `waitSec`（0–45s）与 `autoClaim` 参数（以及 `knownWonCount` / `owner`），支持单次 RPC 阻塞等待到得卡或结束并自动认领。
  - `colab_status` 直接为 `[READY/待用]` 卡输出 `COLAB_CLI_CONFIG_DIR`，减少冗余探测调用。
- **后台自动续期 `proxyToken` 与无损同步 `sessions.json`（`keepalive.ts`、`legacy-sync.ts`）**：
  - `KeepAliveManager` 在令牌过期前约 15 分钟自动后台续期，并通过 `refreshLegacySessionTokenAsync` 在文件锁保护下仅更新 `token`/`url`/`token_expires_at`，严格保留运行中的 `kernel_id`/`session_id`/`running` 状态；`colab_refresh_card_token` 同步接入。
- **ETA 感知防空烧机制（`dashboard-cache.ts`、`dashboard.ts`）**：
  - 当任务处于 `estimatedFinishAt` 预计周期内且内核忙碌时，自动抑制 `keepalive_idle` 误报并延长 `vram_resident` 宽限期，同时保持死核空烧 `bare_idle` 严格告警不变。
- **本地零 Token 任务进度 CLI（`dist/task-ping.mjs`）**：
  - 新增独立命令行工具 `task-ping.mjs`，由 `colab_task_create` 自动返回调用命令（`taskPingCommand`），供长任务脚本本地直接更新任务池进度并自动脱敏代理凭据。

## [1.3.0] - 2026-12-02

### English Summary

#### Added & Changed
- **Single-Session Multi-Card Sharding & Batch Claiming (`#13`)**:
  - Upgraded `colab_claim_card` to atomically claim `1..4` GPUs in a single call via `endpoints`, `sessionNames`, `count`, and `accountId`, using a lease-targeted fast-path that memoizes `listAssignments` per target account (skipping full dashboard polling and unrelated accounts) and syncs legacy `sessions.json` directories cleanly.
  - Updated `colab_claim_card` text summaries (`content[0].text`) to expose `endpoint`, `region`, `accountId`, `tokenTTL`, and `COLAB_CLI_CONFIG_DIR` (`legacyConfigDir`) directly (strictly omitting raw `proxyToken`), alongside structured `{ card, cards, claimedCount, requestedCount, failed? }`.
  - Enriched `colab_status` and `colab_race_status` summaries with explicit `endpoint=`, `[READY/待用]`, `[预留给 <owner>]`, `[owner=<owner>]`, remaining reservation TTL, `COLAB_CLI_CONFIG_DIR`, and immediate claim hints while a race is in `cleaning`.
- **Mandatory Race Ownership, `maxAccounts` Scoped Sweeps & Auto-Renewed Multi-Card Reservations (`#13`)**:
  - Enforced non-empty `owner` on `colab_race_start` (both Zod schema and runtime validation) for unambiguous multi-session reservation and stop isolation, and added optional `maxAccounts` (`1..16`, ranking clean non-412 accounts with fewer active leases ahead of busy/cooled accounts).
  - Added domain-locked `PluginStore.renewReadyReservations` and `RaceManager.renewJobWonReservations` to automatically renew the `120s` `owner` reservation across all already-won `READY` cards whenever another card is won, during heartbeats, and before race completion/cleanup.
- **Native Multi-Card Task Pool, Watchdog Protection & Sidecar UI (`#13`, `skills/colab-agent-workflow/SKILL.md`)**:
  - Added `assignedEndpoints` on `PoolTask` and `assignedEndpoint` on `PoolTaskStep` (syncing canonical `assignedEndpoint`, supporting clean clearing via `null` / `[]`, and protecting all endpoints returned by `getActiveTaskBoundEndpoints` from false `IDLE_BURN` / `[GHOST]` alerts while unprotecting released shards immediately).
  - Updated `TaskPipeline.tsx` and `App.tsx` to render multi-GPU runtime pills, multi-endpoint offline alerts, per-step shard tags, and multi-endpoint runtime stop confirmations, and updated `SKILL.md` with the Single-Session Multi-Card Sharding (`2–4` GPUs) workflow.

#### Fixed
- **Race-to-READY Split-Brain, Optimistic Transitions & Concurrent MCP Stability (`#12`)**:
  - Resolved race-to-READY lease split-brain via `pruneMissingLeases` (`eligibleUpdatedAt` grace guard) + `DashboardCache` `mutationEpoch`, added optimistic UI `READY` transitions (`app_update_lease` `state='ready'` + `colab_release_card` adopting unleased active runtimes), distinguished `UPSTREAM_TIMEOUT` / quota `403` / HTML errors from `NETWORK_ERROR`, serialized `upsertLegacySessionAsync` & concurrent `ensureInitialized`, and hardened login redirect hostname validation.

### 中文更新摘要

#### 新增与优化
- **单会话多卡并行分片与 Fast-Path 批量认领（`#13`）**：
  - 升级 `colab_claim_card` 支持单次原子认领 `1..4` 张 GPU（`endpoints`、`sessionNames`、`count`、`accountId`），采用基于租约的 Fast-Path 按目标账号去重调用 `listAssignments`（跳过全池监控探测与无关账号），并在文本摘要中直接返回 `endpoint`、`region`、`accountId`、`tokenTTL` 与 `COLAB_CLI_CONFIG_DIR`（严格不暴露 `proxyToken`），同时返回 `{ card, cards, claimedCount, requestedCount, failed? }`。
  - 丰富 `colab_status` 与 `colab_race_status` 输出（`endpoint=`、`[READY/待用]`、`[预留给 <owner>]`、`[owner=<owner>]`、预留剩余秒数、`COLAB_CLI_CONFIG_DIR` 以及 `cleaning` 清尾阶段即可先认领已到位卡的提示）。
- **抢卡强制归属隔离、`maxAccounts` 范围控制与多卡预留自动续期（`#13`）**：
  - `colab_race_start` 现强制要求非空 `owner`（Schema 与运行时双校验），并新增可选 `maxAccounts`（`1..16`，优先选取未受 412 冷却且活跃租约更少的账号），防止单卡任务挤占并行会话配额。
  - 新增 `PluginStore.renewReadyReservations` 与 `RaceManager.renewJobWonReservations`，在多卡抢卡获胜后续卡、任务心跳及结束清尾前自动续期前面已胜出待用卡的 `120s` 预留，杜绝多卡凑齐期间前卡预留过期被截胡。
- **原生多卡 Task Pool、防空烧保护与面板 UI（`#13`，`skills/colab-agent-workflow/SKILL.md`）**：
  - `PoolTask` 与 `PoolTaskStep` 原生支持 `assignedEndpoints` 与步骤级 `assignedEndpoint`（自动与 `assignedEndpoint` 对齐并支持 `null`/`[]` 清空），`buildLiveDashboard` 通过 `getActiveTaskBoundEndpoints` 保护单任务名下全部在跑卡与活跃步骤卡免受 `IDLE_BURN`/`[GHOST]` 误报，提前解绑分片后即刻停止保护。
  - `TaskPipeline.tsx` 与 `App.tsx` 支持多卡算力胶囊、多卡离线计数告警、步骤级分片标记与停卡多关联校验，并同步更新 `SKILL.md` 单会话多卡分片协议。

#### 问题修复
- **并发稳健性、抢卡转待用分脑与分类加固（`#12`）**：
  - 修复抢卡转待用分脑问题（`pruneMissingLeases` 的 `eligibleUpdatedAt` 宽限校验与 `DashboardCache` `mutationEpoch`），完善面板 `app_update_lease(state='ready')` 与 `colab_release_card` 纳管在跑卡能力，精准区分 `UPSTREAM_TIMEOUT`/配额/HTML 异常与 `NETWORK_ERROR`，并发序列化 `upsertLegacySessionAsync` 与 `ensureInitialized`，并加强登录回调域名校验。

## [1.2.2] - 2026-12-02

### English Summary

#### Added
- **Credential Freeze / Unfreeze & Safe Account Deletion (`#9`)**:
  - Added `AccountMeta.frozen` / `frozenAt` and domain-locked `setAccountFrozen(accountId, frozen)` in `PluginStore`, while enhancing `removeAccount` to prune associated leases alongside account credentials and FIFO balance ledger entries.
  - Guarded `AuthManager.getAccessToken` / `refreshAccessToken` against frozen accounts (clearing cached tokens and rejecting refreshes) and automatically clearing frozen state upon fresh OAuth login or legacy ADC re-import.
  - Added UI-only `app_account_set_frozen` (`visibility: ['app']`) and hardened `app_account_remove` with fail-closed active-GPU & running-race guards (`force: true` override only when live GPU verification fails, plus direct deletion of already-frozen credentials).
  - Short-circuited `buildLiveDashboard` for frozen accounts with zero Google/Colab API calls, added `KeepAliveManager.untrackAccount` + `hydrateFromStore` active-account filtering + `app_set_keepalive` frozen guard, excluded frozen accounts from `RaceManager.start()` (while clearing persisted 412 rate limits via `clearRateLimitedAccount`), surfaced `[FROZEN/已冻结]` status in agent tools, and added inline/modal freeze & delete controls in `AccountStrip`, `AuthProxyModal`, and `RaceArena` (`13` model-visible `colab_*` vs. `23` app-only `app_*` tools).
- **Cross-Process File Locking & Disjoint-Account Multi-Session Concurrency (`src/server/state/file-lock.ts`, `src/server/colab/racer.ts`, `#8`)**:
  - Upgraded `PluginStore.withDomainLock` with OS-level cross-process file locks (`locksDir`, dead-PID / expired-TTL recovery) so parallel MCP host processes safely mutate `leases`, `tasks`, `config`, `accounts`, and `ledger` without losing updates.
  - Added persisted `race-state.json` coordination for concurrent multi-session GPU racing across disjoint accounts with `owner` / `raceId` stop isolation, `120s` `READY` card owner reservations in `colab_claim_card`, anti-friendly-fire double-pass cleanup, and multi-race `RaceArena` cards.
- **Default-On 60s Backend Keep-Alive & Single Global Panel (`src/server/colab/keepalive.ts`, `#7`)**:
  - Added `KeepAliveManager` and `ColabApiClient.sendKeepAlive` sending 60s Colab TFE heartbeats independently of panel state (enabled by default for non-ghost GPUs, exempt for pure-OAuth `[GHOST]` GPUs), backed by persisted `defaultKeepAlive` config, per-endpoint `keepAliveEnabled` overrides, and UI-only `app_set_keepalive`.
  - Consolidated `colab_open_panel` onto a single `global` panel entrypoint (removing `aux_pane`).
- **Compact Secondary RAM & Disk Progress Bars (`src/ui/components/RuntimeCard.tsx`, `src/ui/theme.css`, `#10`)**:
  - Rendered System RAM and Disk telemetry as compact secondary progress bars on GPU runtime cards alongside primary GPU/VRAM meters.

### 中文更新摘要

#### 新增功能
- **凭据冻结 / 解冻与安全删除闭环（`#9`）**：
  - 在 `PluginStore` 新增 `AccountMeta.frozen` / `frozenAt` 与分域加锁的 `setAccountFrozen`，并强化 `removeAccount` 在删除凭据目录与算力账本时同步清理关联卡位租约。
  - 在 `AuthManager` 中拦截冻结账号的 Token 刷新与访问（清理缓存并拒发请求），并在重新 OAuth 登录或重导 ADC 凭据时自动解除冻结。
  - 新增仅面板可见的 `app_account_set_frozen`（`visibility: ['app']`）并强化 `app_account_remove`：冻结/删除前均执行 Fail-Closed 在跑 GPU 与抢卡状态核验（仅远端核验异常时支持 `force: true` 二次确认强制覆盖；已冻结账号支持免鉴权直接安全删除）。
  - 在 `buildLiveDashboard`、`KeepAliveManager`（`untrackAccount` + `hydrateFromStore` 过滤 + `app_set_keepalive` 拦截）、`RaceManager`（过滤冻结账号 + `clearRateLimitedAccount` 同步清理持久化 412 冷却）与 Agent 工具（`[FROZEN/已冻结]` 状态汇报及卡位操作拦截）全面接入冻结边界，并在 `AccountStrip`、`AuthProxyModal` 与 `RaceArena` 补全行内/弹窗操作与禁用提示（共 `13` 个 `colab_*` 工具 vs. `23` 个 `app_*` 面板工具）。
- **跨进程文件锁与多会话隔离并发抢卡（`src/server/state/file-lock.ts`、`src/server/colab/racer.ts`，`#8`）**：
  - 为 `PluginStore.withDomainLock` 引入跨进程文件锁（支持死进程 PID / TTL 超时锁回收），确保多个并行 Agent/插件进程安全并发读写本地状态与历史会话文件。
  - 新增 `race-state.json` 跨进程状态协同，支持互不重叠账号（Disjoint Accounts）的多路会话并发抢卡、按 `owner` / `raceId` 隔离停抢、`READY` 卡位 120 秒 `reservedFor` 预留认领、防误杀清尾校验与面板多任务并发展示。
- **默认开启 60s 后台保活与单一全局面板入口（`src/server/colab/keepalive.ts`，`#7`）**：
  - 新增 `KeepAliveManager` 与 `ColabApiClient.sendKeepAlive`，在面板关闭时仍由服务端按 60 秒周期发送 Colab TFE 心跳（非幽灵卡默认开启、幽灵卡自动豁免），支持全局 `defaultKeepAlive` 开关、单卡 `app_set_keepalive` 覆盖及界面实时心跳状态展示。
  - 将 `colab_open_panel` 统一收敛为单一 `global` 全局面板入口（移除 `aux_pane`）。
- **运行卡片紧凑型 RAM / 磁盘双进度条（`src/ui/components/RuntimeCard.tsx`、`src/ui/theme.css`，`#10`）**：
  - 在 GPU 运行卡片中以紧凑型次级进度条直观展示 System RAM 与 Disk 占用情况，提升多卡同屏可读性。

## [1.2.1] - 2026-12-02

### English Summary

#### Fixed
- **Windows `.zip` Extraction of Linux-Built Release Archives (`src/server/updater/updater.ts`, `scripts/update-plugin.mjs`)**:
  - Fixed a PowerShell `InvalidCastIConvertible` failure when casting negative signed `Int32` Unix `ExternalAttributes` values (such as `0100644` / `0x81A40000` / `-2119958528` in `ubuntu-latest`-packaged release `.zip` archives) directly to `[uint32]`.
  - Both the Sidecar updater and standalone CLI updater now convert via `[System.BitConverter]::ToUInt32([System.BitConverter]::GetBytes([int32]$entry.ExternalAttributes), 0)` before masking `(mode -shr 16) -band 0xF000`, preserving strict `0xA000` symbolic-link rejection.
  - Added cross-platform regression tests in `tests/updater.test.mjs` covering high-bit Unix regular files/directories (`0x81a40000` / `0x41ed0000`) and Unix symlinks (`0xa1ff0000`) across both extractors.

### 中文更新摘要

#### 问题修复
- **修复 Windows 下解压 Linux 构建 Release `.zip` 安装包报错问题（`src/server/updater/updater.ts`、`scripts/update-plugin.mjs`）**：
  - GitHub Actions 在 `ubuntu-latest` 上打包的 `.zip` 带有 Unix 权限位（例如常规文件 `0100644` 对应 `0x81A40000`），.NET 将其暴露为负数有符号 `Int32`（`-2119958528`），导致旧版 PowerShell `[uint32]$entry.ExternalAttributes` 强转抛出 `InvalidCastIConvertible`。
  - Sidecar 面板更新器与独立 CLI 更新器现统一通过 `[System.BitConverter]::ToUInt32([System.BitConverter]::GetBytes([int32]$entry.ExternalAttributes), 0)` 进行无损位转换，完整保留 `0xA000` 符号链接拦截防线，并在 `tests/updater.test.mjs` 补充了高比特位 Unix 常规文件与符号链接的跨平台回归测试。

## [1.2.0] - 2026-12-02

### English Summary

#### Added
- **Guarded Pure-Async Agent GPU Racing MCP Tools (`src/server/tools/agent-tools.ts`, #3)**:
  - Exposed 3 model-visible MCP tools sharing the existing `RaceManager` singleton with the Sidecar UI (`13` model-visible `colab_*` vs. `21` app-only `app_*` tools):
    - `colab_race_start`: Pure-async start returning immediately with the live `RaceJobSnapshot`; enforces mandatory `userConfirmed: true`, explicit `specs` or `minVramGb` selection (preventing accidental default high-VRAM grabs), a hard count cap of `1..4` cards per race (default `1`), and a bounded wall-clock timeout `maxDurationSec` of `30..900s` (default `300s`).
    - `colab_race_status`: Non-blocking poll for race status, attempt count, won `READY` cards (without leaking raw `proxyToken`), and scrubbed `cleanupWarnings`.
    - `colab_race_stop`: Immediate abort with double-pass orphan cleanup while preserving any already-won `READY` cards (idempotent when idle).
  - Applies `scrubProxyCredentialsFromText` defense-in-depth to race snapshots and error messages.
- **Per-Job Wall-Clock Duration Override (`src/server/colab/racer.ts`, #3)**:
  - Added optional `maxDurationMs` to `RaceManager.start()` bounded by the manager's `15m` ceiling, preserving existing `app_race_start` behavior while enforcing tighter default timeouts for Agent-initiated races.

#### Changed
- **Status & Discovery Integration (`src/server/tools/agent-tools.ts`, #3)**:
  - Surfaced live `activeRace` status in `colab_status` and updated `colab_discover_ready_cards` empty-pool guidance.
- **Agent Skill, Architecture Docs & Tests (`skills/colab-agent-workflow/SKILL.md`, `docs/`, `tests/`, #3)**:
  - Updated `SKILL.md` with confirmation-first async racing workflow (`discover -> confirm -> race_start -> poll -> claim_card`) and Safety Rule #6.
  - Synced `ADR-001`, `docs/adr/README.md`, `.github/ARCHITECTURE.md`, `README.md`, and `docs/README.zh-CN.md`, and added unit + MCP stdio integration tests in `tests/racer.test.mjs` and `tests/smoke.test.mjs`.

---

### 中文更新摘要

#### 新增功能
- **面向 Agent 的带护栏纯异步 GPU 抢卡 MCP 工具（`src/server/tools/agent-tools.ts`，#3）**：
  - 新增 3 个模型可见 MCP 工具并与 Sidecar UI 共享同一 `RaceManager` 单例（共 `13` 个模型可见 `colab_*` 工具 vs. `21` 个仅前端可见 `app_*` 工具）：
    - `colab_race_start`：纯异步启动并立即返回 `RaceJobSnapshot`；强制校验 `userConfirmed: true`、必须显式传入 `specs` 或 `minVramGb`（防止误抢高显存默认规格）、单次硬上限 `1..4` 张卡（默认 `1`），以及 `30..900` 秒超时上限（默认 `300` 秒）。
    - `colab_race_status`：非阻塞轮询抢卡进度、尝试次数、已抢到 `READY` 卡列表（不泄露原始 `proxyToken`）以及脱敏后的 `cleanupWarnings`。
    - `colab_race_stop`：立即中止抢卡并执行双阶段残留卡清理，同时保留已抢到的 `READY` 卡（空闲时幂等）。
  - 对抢卡快照与报错信息统一应用 `scrubProxyCredentialsFromText` 凭据脱敏防线。
- **单任务墙钟超时覆盖（`src/server/colab/racer.ts`，#3）**：
  - 为 `RaceManager.start()` 增加受 `15 分钟` 顶帽约束的可选 `maxDurationMs` 参数，保持 `app_race_start` 原有行为的同时为 Agent 发起的抢卡任务提供更紧凑的默认超时。

#### 文档与测试
- **状态与发现接口联动（`src/server/tools/agent-tools.ts`，#3）**：在 `colab_status` 中输出实时 `activeRace` 状态，并完善 `colab_discover_ready_cards` 空池引导提示。
- **协议规范、架构文档与测试覆盖（`skills/colab-agent-workflow/SKILL.md`、`docs/`、`tests/`，#3）**：更新 `SKILL.md` 的先确认后异步抢卡工作流与安全红线 #6；同步更新 `ADR-001`、`docs/adr/README.md`、`.github/ARCHITECTURE.md`、`README.md` 与 `docs/README.zh-CN.md`；并在 `tests/racer.test.mjs` 与 `tests/smoke.test.mjs` 补充单元测试与 MCP stdio 集成测试。

## [1.1.1] - 2026-12-02

### English Summary

#### Fixed
- **Zero-Rate-Limit GitHub Release Fallback (`src/server/updater/updater.ts`, `scripts/update-plugin.mjs`)**:
  - When unauthenticated `api.github.com` requests hit HTTP `403` / `429` rate limits (common on shared proxy/VPN egress IPs), both the Sidecar updater and standalone CLI now automatically fall back to `https://github.com/<repo>/releases/latest` (302 tag resolution) + direct `SHA256SUMS.txt` manifest fetch, preserving full SHA-256 fail-closed verification and HTTPS GitHub allowlist invariants.
  - Added optional `AGY_COLAB_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` bearer auth strictly scoped to `https://api.github.com`.
- **Clean Windows `ProxyAgent` Shutdown (`scripts/update-plugin.mjs`)**:
  - Always cancels unread error response bodies and exits via `process.exitCode` instead of hard `process.exit(1)`, eliminating Node 22 / libuv `UV_HANDLE_CLOSING` assertion noise on Windows when a proxied request fails.

### 中文更新摘要

#### 问题修复
- **插件更新器支持 GitHub API `403 / 429` 自动降级（`src/server/updater/updater.ts`、`scripts/update-plugin.mjs`）**：
  - 共享代理 / VPN 出口访问未鉴权 `api.github.com` 遇到 `HTTP 403 / 429` 限流时，Sidecar 面板与独立 CLI 更新器现自动降级通过无 API 限流的 `github.com/<repo>/releases/latest` 302 跳转 + `SHA256SUMS.txt` 直连清单解析最新版本，同时完整保留 SHA-256 强制校验与 HTTPS 白名单防线；亦支持通过 `AGY_COLAB_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` 提升 API 额度。
- **修复 Windows 下 CLI 更新器代理报错退出时的 libuv 句柄断言（`scripts/update-plugin.mjs`）**：
  - 出错路径统一释放响应体并改用 `process.exitCode = 1` 优雅退出，避免 Node 22 + `undici` `ProxyAgent` 触发 `UV_HANDLE_CLOSING` 断言。

## [1.1.0] - 2026-12-02

### English Summary

#### Added
- **Built-In Verified Plugin Self-Updater (Sidecar UI + Standalone CLI)**:
  - Added app-only MCP tools `app_check_update` and `app_apply_update` (`visibility: ['app']`, keeping LLM tool context untouched) backed by `src/server/updater/updater.ts`.
  - Added an **Updates (`⬆ 插件更新` / `⬆ Updates`)** tab in Settings plus a clickable header update pill (`StatusBeacon`) that quietly checks GitHub Releases on panel connect (30-minute TTL cache), displays release notes in plain text (zero `innerHTML`), and applies verified upgrades with a post-update reload indicator.
  - Added standalone zero-extra-dependency CLI updater `scripts/update-plugin.mjs` (`npm run update:plugin`, and bundled as `update-plugin.mjs` inside every portable release archive) supporting `--check`, `--target`, `--version`, `--force`, `--proxy`, and `--json`.
  - Security & safety invariants: strict HTTPS GitHub allowlist + 50 MiB download cap, mandatory fail-closed `SHA256SUMS.txt` verification (plus GitHub asset digest cross-check), Zip-Slip & symlink rejection for `.zip` and `.tar.gz`, source-checkout guard (`.git`/`src/`), active-race guard, junction/symlink-safe `node_modules` replacement with automatic rollback, and zero touch on `${PLUGIN_DATA}`.
- **Bilingual `EN / 中文` Sidecar Console** (shipped on `main` since `v1.0.0`): automatic host/system locale detection with live header `EN / 中文` toggle.

#### Fixed
- **Colab GPU Utilization Calculation Bug (`src/server/colab/runtime.ts`, `RuntimeCard.tsx`)**:
  - Google Colab's `/api/colab/resources` endpoint reports `gpuUtilization` as a `[0.0, 1.0]` fraction (`int(row[4]) / 100`). Previously, `raw < 1` caused `gpuUtilization = 1.0` (100% load) to be interpreted as `1%`, displaying inaccurate telemetry and triggering false `idle_burn` alerts on fully saturated GPUs.
  - Introduced `normalizeGpuUtilPct(raw, { unit })` treating `[0, 1]` (inclusive of `1.0`) as fractional `0%–100%`, explicit `*Percent` keys as percentages, values `> 1` as clamped `[0, 100]`, invalid/negative values as `null`, and multi-GPU readings via total VRAM + max utilization.

---

### 中文更新摘要

#### 新增功能
- **内置可校验插件自更新功能（Sidecar 面板一键更新 + 独立 CLI）**：
  - 新增仅前端可见的 MCP 工具 `app_check_update` 与 `app_apply_update`（`visibility: ['app']`，不占用 LLM 工具上下文），由 `src/server/updater/updater.ts` 驱动。
  - 在设置弹窗新增 **⬆ 插件更新** 标签页，并在顶栏新增可点击更新提示胶囊（面板连接后静默检查 GitHub Releases、30 分钟缓存、纯文本展示 Release Notes 零 `innerHTML`、升级完成后自动提示重载插件）。
  - 新增独立零额外依赖 CLI 更新脚本 `scripts/update-plugin.mjs`（支持 `npm run update:plugin` 且随便携发布包打包为 `update-plugin.mjs`），支持 `--check`、`--target`、`--version`、`--force`、`--proxy`、`--json` 等参数。
  - 完备安全与防损保障：强制 HTTPS GitHub 下载域名白名单与 50 MiB 体积上限、强制 `SHA256SUMS.txt` 校验（缺校验或哈希不匹配一律失败中止）、`.zip` / `.tar.gz` 解压前 Zip-Slip 路径穿越与符号链接拦截、源码工作区保护（含 `.git`/`src/` 禁止原地覆盖）、抢卡运行中保护、Windows Junction / Unix Symlink 安全的原子替换与失败自动回滚，且全程零触碰 `${PLUGIN_DATA}` 数据目录。
- **中英双语 Sidecar 控制台**（合入自 `v1.0.0` 之后）：自动识别宿主/系统语言，顶栏支持 `EN / 中文` 实时无重启切换。

#### 问题修复
- **修复 Google Colab GPU 利用率计算 Bug（`src/server/colab/runtime.ts`、`RuntimeCard.tsx`）**：
  - Google Colab `/api/colab/resources` 接口返回的 `gpuUtilization` 为 `[0.0, 1.0]` 小数（`1.0` 表示 `100%` 满载）。旧逻辑使用 `raw < 1` 导致满载卡 `1.0` 被错算为 `1%`，不仅界面显示错误，还会误触发防空烧雷达 `idle_burn` 告警。
  - 新增 `normalizeGpuUtilPct(raw, { unit })`：将 `[0, 1]`（含 `1.0`）按小数换算为 `0%–100%`，显式 `*Percent` 字段按百分比处理，超界值截断至 `[0, 100]`、负数/非法值返回 `null`，并完善多卡显存求和与最高利用率聚合。

## [1.0.0] - 2026-12-02

### English Summary

Initial public open-source stable release of **Colab GPU (`agy-colab`)** — turning Google Colab GPU quotas across multiple accounts into an agent-ready compute pool directly inside Google Antigravity, with zero Python/browser automation bloat and strict safety guardrails.

> **Host Harness Support Notice**: `v1.0.0` currently supports **Google Antigravity** as its first target harness. Need support for another coding harness or MCP host (such as Claude Code, Cursor, Codex, Windsurf, Cline, Zed, etc.)? **Open a [Harness Request Issue](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml)** and support for your requested harness will be added promptly.

#### Core Capabilities
- **Multi-Spec Concurrent GPU Racer & AIMD Guard**: Select one or multiple GPU tiers (`G4 96G`, `A100 80G`, `A100 40G`, `V100 16G`, `L4 24G`, `T4 16G`, `Pro+ Priority`) and race up to exact target counts in parallel (`per-account baseline diff` before grabbing + single-spec 2-worker fan-out + adaptive AIMD concurrency halving on HTTP `429` with `Retry-After` respect). Rejects silent `A100 80G -> 40G` downgrades unless explicitly selected, verifies excess-GPU cleanup (`stopAndVerify`) with `cleanupWarnings`, and surfaces preflight diagnostics (`NOT_ENTITLED` / HTTP `412` / zero-balance skips).
- **Multi-Exit Proxy Pool & Circuit Breaker (`src/server/net/proxy-pool.ts`, `http.ts`)**: Configure `direct`, `single`, or multi-node `pool` routing with `per_account` deterministic affinity + automatic failover, `fastest` EMA-latency routing, or `round_robin` balancing. Features per-node persistent `ProxyAgent` reuse, exponential cooldown (`5s -> 15s -> 30s -> 60s`) + immediate cooldown on `429`, half-open probe recovery, single transparent failover even when `retries === 0`, isolated non-polluting probe sweeps (`app_test_proxy_pool`), and strict credential masking across logs/errors/API responses.
- **Isolated Multi-Account OAuth & 90-Day FIFO CU Ledger (`src/server/colab/auth.ts`, `balance-ledger.ts`)**: PKCE OAuth flow using Google's installed-app flow (plus optional `AGY_COLAB_OAUTH_CLIENT_ID` / `AGY_COLAB_OAUTH_CLIENT_SECRET` env overrides and legacy `~/.colab-accounts` / CLI ADC discovery/sync), paired with batch credit top-up tracking (`app_add_balance_batch`), FIFO 90-day expiry accounting, burn-rate telemetry, and single-glitch zero-balance protection.
- **Atomic Ready-Card Lease Pool & Token Auto-Renew (`src/server/state/store.ts`, `agent-tools.ts`)**: Domain-locked concurrent persistence (`leases`, `tasks`, `config`, `accounts`, `ledger`) preventing lost updates under `Promise.all` bursts, atomic `ready -> in_use` claiming (`colab_claim_card`), zero-downtime `proxyToken` renewal (`colab_refresh_card_token`) for jobs exceeding 60 minutes, and clean `ready` / `stop` release verification (`colab_release_card`).
- **Multi-Signal Idle-Burn Watchdog, Ghost Radar & Persistent Snooze (`dashboard-cache.ts`, `runtime.ts`)**: Multi-signal telemetry analyzing GPU util, VRAM motion, host RAM/disk growth, cold-start grace, `ready_timeout`, keepalive Python sleep loops (`vram_resident` fallback when GPU probe telemetry is unavailable), and recent Task Pool heartbeats (`< 10m`). Includes persisted per-endpoint Snooze (`app_snooze_idle`), 2-sample transient error shielding, and pure-OAuth `[GHOST]` runtime detection.
- **Read-Only Agent Task Pool (Phase 1) & Collaboration Skill (`skills/colab-agent-workflow/SKILL.md`)**: Enforces mandatory positive ETA (`estimatedMinutes` / ISO `estimatedFinishAt`) on `colab_task_create`, fine-grained step progress & ETA revisions via `colab_task_update`, automatic task sorting & `> 50` finished pruning, and full protocol instructions for AI agents in `colab-agent-workflow`.
- **Dual-Visibility MCP App Architecture & Clean Packaging**: Exposes `10` model-visible `colab_*` agent tools and `19` app-only `app_*` Sidecar console tools with built-in protocol handshake (`PROTOCOL_VERSION = 3` + `serverBuildId` staleness banner), zero Demo mode residuals, zero `innerHTML` sinks, cross-platform `scripts/install-plugin.mjs`, portable release bundles (`zip` / `tar.gz` + `SHA256SUMS.txt`), and automated architecture/security/budget gates.

---

### 中文更新摘要

**Colab GPU (`agy-colab`) `v1.0.0` 正式开源发布** —— 将多账号 Google Colab GPU 配额直接聚合为 Antigravity 内可调度的算力池与 Agent 协同驾驶舱，纯 TypeScript/React + 官方 MCP App 架构，零浏览器的轻量化实现，兼顾极速抢卡与安全风控防误烧。

> **关于宿主 Harness 支持范围的承诺**：本插件当前**暂时优先支持 Google Antigravity**。只要有用户在仓库 **[提出 Issue](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml)** 说明你使用的其他 Harness / MCP Host（如 Claude Code、Cursor、Codex、Windsurf、Cline、Zed 等），我们会**立刻增加对目标 Harness 的兼容支持**！

#### 核心能力亮点
- **多规格并发抢卡引擎 + AIMD 429 自适应退避**：支持多卡并行勾选与优先级调度、单卡双路并发抢占、基于并发前存量快照差的增量保留与自动清退校验（`stopAndVerify`）、A100 80G 隐式降级 40G 拦截保护，以及 HTTP 429 AIMD 退避恢复。
- **多出口代理池与熔断器（Multi-Exit Proxy Pool）**：支持 `direct` / `single` / 多节点 `pool`，内置 `per_account` 确定性亲和、延迟最优 `fastest` 与轮询 `round_robin` 策略；配备每节点独立 `ProxyAgent`、指数冷却熔断与半开试探、`retries === 0` 自动单次故障切换、隔离式节点测速，以及全链路凭据脱敏保护。
- **多账号隔离登录与 90 天 FIFO 算力账本**：原生 PKCE OAuth 多账号隔离管理（支持环境变量覆盖自定义 OAuth Client 及历史 ADC 凭证扫描导入），支持算力充值批次登记、90 天 FIFO 过期推演与单次接口偶发归零保护。
- **原子卡位租约池 & 长任务 Token 无损续期**：基于域锁（Domain Locks）保障高并发读写零丢更新，`colab_claim_card` 原子认领防并发撞车，长训练超 50 分钟可通过 `colab_refresh_card_token` 热续期不断内核、`colab_release_card` 支持放回待用或彻底关停校验。
- **多信号防空烧雷达、幽灵卡探测与持久化静音（Snooze）**：综合 GPU 利用率、显存/内存/磁盘增量、死循环保活识别、冷启动宽限及任务心跳等多重信号精准告警，误报探测盲区零假阳性，支持持久化静音与纯网页幽灵卡感知。
- **Phase 1 只读 Agent 任务池（强制 ETA + 心跳）**：强制 Agent 通过 `colab_task_create` 上报预期耗时 `estimatedMinutes` / 完成时间，并在任务期间每 `5–8` 分钟通过 `colab_task_update` 上报步骤进展与实时修正 ETA。
- **严格开源工程门禁与跨平台便携包**：内置 `10` 个模型可见 Agent 工具与 `19` 个仅前端可见 UI 工具的严格权限隔离、前后端 `serverBuildId` 热更新握手、演示代码彻底归零、`41+` 项回归测试 + `5` 项架构/安全门禁与 GitHub Actions 自动多平台 CI/Release 流水线。
