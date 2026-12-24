<div align="center">

<img src="../assets/logo.svg" width="88" height="88" alt="Colab GPU Logo" />

# Colab GPU · Antigravity Colab 算力驾驶舱

**官方 Colab Public API（`v1beta`）并发抢卡引擎 · 零 `gcloud` PKCE 鉴权 · 原生数据面执行与 Drive 挂载 · 零 Token 任务池**

[English](../README.md) | **简体中文 (当前)**

[**特色任务池**](#task-pool) · [**路线图与多宿主**](./ROADMAP.md) · [**架构宪章**](../.github/ARCHITECTURE.md) · [**更新日志**](../CHANGELOG.md) · [**下载发布包**](https://github.com/Gruu6y/Colab-GPU/releases) · [**社区讨论**](https://github.com/Gruu6y/Colab-GPU/discussions) · [**问题反馈**](https://github.com/Gruu6y/Colab-GPU/issues)

<p>
  <a href="https://github.com/Gruu6y/Colab-GPU/releases"><img src="https://img.shields.io/github/v/release/Gruu6y/Colab-GPU?style=flat-square&color=3186ff&label=Release" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Version-1.3.8-0f172a?style=flat-square" alt="Version 1.3.8" />
  <img src="https://img.shields.io/badge/抢卡速度-亚秒级%20API%20并发-ef4444?style=flat-square" alt="亚秒级 API 并发抢卡" />
  <img src="https://img.shields.io/badge/Protocol-Colab%20Public%20API%20(v1beta)%20%2B%20OAuth2%20PKCE-f59e0b?style=flat-square" alt="Colab Public API (v1beta) + OAuth2 PKCE" />
  <img src="https://img.shields.io/badge/GCP%20配额-零%20gcloud%20免费自动引导-0ea5e9?style=flat-square" alt="零 gcloud 免费 GCP 配额自动引导" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-1e293b?style=flat-square" alt="Platform" />
  <img src="https://img.shields.io/badge/Node-%3E%3D22.0.0-16a34a?style=flat-square" alt="Node >= 22" />
  <a href="https://github.com/Gruu6y/Colab-GPU/actions"><img src="https://img.shields.io/github/actions/workflow/status/Gruu6y/Colab-GPU/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-2563eb?style=flat-square" alt="License: GPL-3.0" /></a>
  <a href="../NOTICE"><img src="https://img.shields.io/badge/Attribution-Required%20(NOTICE)-8b5cf6?style=flat-square" alt="Attribution Required" /></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./images/hero-dark-zh.png" />
  <source media="(prefers-color-scheme: light)" srcset="./images/hero-light-zh.png" />
  <img src="./images/hero-dark-zh.png" width="100%" alt="Colab GPU v1.3.8 中文控制台面板实机截图" />
</picture>

<sub>基于编译产物 <code>dist/ui/index.html</code> 渲染的深/浅双色实机截图，采用虚构 <code>@example.com</code> 账号（不含任何真实凭据或工作区）——展示 <code>/v1beta/subscription</code> 自动检测的 <code>Pro+ / Pro</code> 订阅等级徽章、<code>(accelerator, shape)</code> 规格资格过滤与 <code>v1beta/runtimes</code> 并发抢卡。右上角支持 <code>EN / 中文</code> 实时切换。</sub>

</div>

> **免责声明与宿主范围**：独立开源项目（`GPL-3.0-only`），**与 Google LLC 无任何隶属或官方背书关系**。原生支持 **Google Antigravity**（`ui://` Sidecar），提供 **Codex** 与 **DeepSeek Harness** 一键单源 `--harness` 注册，并**零代码改动兼容 Claude Code、Cursor、Windsurf、Gemini CLI、Cline、Zed 等任意标准 MCP 客户端** —— 如需为其他宿主增加一键 `--harness` 预设，欢迎**[提交 Harness 预设需求 Issue](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml)**！

> **`v1.3.8` Public API 预览版（为 `v1.4.0` 正式版铺垫）**：将 GPU 实例全生命周期（`assign`、`list`、`refresh`、`delete`、`runtimespecs`、`subscription`）由旧版 `/tun/m/assign` 直迁至官方 Google Colab Public API（`colaboratory.googleapis.com/v1beta/runtimes`）与 `200s` LRO `:wait` 轮询（彻底解决 `A100 80G` 30s 503 超时），内置零 `gcloud` 免费 GCP 配额项目自动引导（严禁触碰付费/自定义项目）、`/v1beta/runtimespecs` `(accelerator, shape)` 资格预检、`/v1beta/subscription` 自动识别 `Pro+ / Pro / Free` 订阅徽章、脱离式 LRO 孤儿清道夫、43 分钟单卡 `GET /v1beta/{runtimeName}` 快速续期与防误杀保活核验。

---

## 为什么选 Colab GPU？

在真实多卡与 AI-Agent 场景下，`colab-cli` 和网页脚本痛点明显：单号串行抢不到稀缺 `G4 96G` / `H100` / `A100 80G`、暗降 `40G` 浑然不觉、关掉窗口即断连且无防空烧护栏。**Colab GPU (`agy-colab`)** 基于 Node + `undici` 直连官方 Google Colab Public API（`v1beta`）与 Jupyter WebSocket，零浏览器开销。

| 对比维度 | `colab-cli` / 网页脚本 | Colab GPU (`v1.3.8`) |
| :--- | :--- | :--- |
| **抢卡速度** | 单账号串行重试或脆弱 DOM 轮询 | **官方 Colab Public API（`v1beta/runtimes`）** `200s` LRO `:wait` 并发抢卡 + `(accelerator, shape)` `/v1beta/runtimespecs` 资格预检 + 快拒软风控退避 + `AIMD 429` |
| **显存与超抢防线** | 照单全收隐式 `A100 40G` 降级，易留孤儿卡 | **实测 VRAM 拒收降级** + **脱离式 LRO 孤儿清道夫** + 崩溃安全 `pendingOperations` + 存量基线 diff `stopAndVerify` 自动清尾 |
| **账号与代理池** | 脆弱 Cookie 或单一全局代理 | **隔离 PKCE OAuth** + **零 `gcloud` 免费 GCP 配额项目自动引导** + **`/v1beta/subscription` 自动识别 `Pro+ / Pro / Free`** + **无碰撞 1-IP-1-账号 `per_account`** 熔断 |
| **保活与防空烧** | 关 IDE 即断保活，无空烧与幽灵卡告警 | **脱离后台常驻保活守护** + **43 分钟单卡 `GET /v1beta/{runtimeName}` 快速续期** + **`v1beta` + `/api/kernels` 防误杀保活兜底** + **多信号防空烧雷达** |
| **执行、Drive 与权重** | 依赖外部 CLI，聊天易泄露明文 `HF_TOKEN` | **原生 `colab_exec` / `colab-run.mjs`**、**静默挂 Google Drive**、**0600 `🤗 模型凭据`** |
| **Agent 编排效率** | 高耗 Token 定时轮询与人工盲猜 ETA | **服务端长轮询 `autoClaim`**、**2–4 卡分片**、**0 Token 自动 ETA**（`tqdm`/步骤/历史） |

---

## 六大核心能力（`v1.3.8`）

<p align="center">
  <img src="./images/features-bento-zh.png" width="100%" alt="Colab GPU v1.3.8 六大核心能力矩阵" />
</p>

| 核心模块 | 解决的问题与关键特性 |
| :--- | :--- |
| **⚡ Public API（`v1beta`）反风控抢卡引擎** | 直连官方 `colaboratory.googleapis.com/v1beta/runtimes` 多账号多阶梯并行抢占（`G4 96G > H100 > A100 80G > 40G > L4 > T4`），支持 `200s` LRO `:wait` 轮询、30 分钟缓存 `/v1beta/runtimespecs` `(accelerator, shape)` 资格预检过滤、脱离式 LRO 孤儿清道夫与崩溃安全 `pendingOperations`、快拒软风控退避、`waitSec` 长轮询 + `autoClaim` 与 120s 多卡预留自动续期。 |
| **🖥️ 原生数据面执行 & Drive** | 直连 Jupyter WebSocket/HTTP（`colab_exec`、`colab_exec_logs`、`colab_files`、`colab_kernel`）与零 Token `colab-run.mjs` CLI；支持原生 `/content/drive` 挂载（`colab_mount_drive`、账号级开卡静默自动挂载与 `login_hint` 防串号）。 |
| **🤗 零泄漏模型凭据库** | 独立 **`🤗 模型凭据`** 页面将多份命名 HF Token 隔离存于 `hub-secrets.json`（`0600`），支持 `whoami-v2` 校验、`hf_transfer`、远端静默注入与全链路脱敏。 |
| **🛡️ 常驻保活、防空烧与静默刷新** | 脱离主进程的 `colab-run keepalive --daemon` 在关闭 IDE/重启 MCP 后继续执行 **43 分钟单卡 `GET /v1beta/{runtimeName}` 快速 `proxyToken` 续期** 与 **`sendKeepAlive` 防误杀 `v1beta` + `/api/kernels` 兜底核验**；配合空闲守卫伴生内核心跳（`paused_idle` 5 分钟退避）、幽灵卡监测、持久化静音（Snooze）与静默空闲出站优化（5 分钟 UI 空闲休眠、空池静默轮询、`localOnly` 本地叠加、5 分钟空闲 CCU 缓存与 6 小时更新缓存）。 |
| **🌐 多出口代理池 & 账号管控** | `direct` / `single` / 多节点 `pool`（**无碰撞 1-IP-1-账号 `per_account`** 含备用节点优先故障转移、`fastest`、`round_robin`），支持 `v1beta/runtimes` 代理探针、指数熔断与账密脱敏；隔离 PKCE OAuth + **零 `gcloud` 免费 GCP 配额项目自动引导**、**`/v1beta/subscription` 自动识别 `Pro+ / Pro / Free` 等级徽章**、原地 **冻结 / 解冻**（冻结账号自动对 Agent 隐藏）、安全删号与 90 天 FIFO 算力账本。 |
| **[📋 多卡分片租约 & 零 Token ETA](#task-pool)** | 跨进程 OS `file-lock` 与双 ID（`endpoint` + `runtimeName`）持久化、单会话 `1..4` 卡原子分片认领、零 Token `task-ping.mjs` 进度上报，以及基于 `tqdm`/Keras/`AGY_PROGRESS` 日志、步骤实测与历史校准的本地 **0 Token 自动 ETA**。 |

<details>
<summary><strong>📸 实机界面预览：🤗 零泄漏 HuggingFace 模型凭据库</strong></summary>

<p align="center">
  <img src="./images/hub-dark-zh.png" width="100%" alt="Colab GPU v1.3.8 零泄漏 HuggingFace 模型凭据库" />
</p>

</details>

---

<a id="task-pool"></a>

## 特色功能：多 Agent 任务池与零 Token 自动 ETA

告别无状态 CLI 脚本“长训黑盒盲跑”或 Agent 每隔 5 分钟定时轮询白烧数千上下文 Token 的痛点——Colab GPU 内置跨进程文件锁保护的 **任务池（`📋 任务池`）**，支持多会话 Agent 并发登记、`1–4` 卡并行分片追踪与 **0 LLM Token 本地自动校准 ETA**：

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./images/tasks-dark-zh.png" />
  <source media="(prefers-color-scheme: light)" srcset="./images/tasks-light-zh.png" />
  <img src="./images/tasks-dark-zh.png" width="100%" alt="Colab GPU v1.3.8 任务池：多 Agent 双卡分片与零 Token 自动校准 ETA" />
</picture>

<sub>任务池实机截图（自动适配深/浅色主题）：<code>agent-trainer</code> 将 Qwen2.5-14B 微调与 vLLM 评测分片调度至 <code>G4 96G</code> 与 <code>H100 80G</code>（经 <code>tqdm</code> 信号 0 Token 实时校准 ETA），<code>agent-vision</code> 在 <code>L4</code> 上独立运行后台 SDXL 蒸馏（步骤实测校准 ETA），已完成任务自动沉淀历史校准基线。</sub>

</div>

- **🧩 多 Agent 并发与 `1–4` 卡分片看板**：多个并行 Agent（`sourceAgent`）通过 `colab_task_create` 共享同一套 OS 文件锁看板（`tasks.json`）；单任务可原子绑定 `1..4` 张 GPU（`assignedEndpoints`）并将子步骤（`steps[].assignedEndpoint` / `minVramGb`）精确路由到对应分片卡位，实时显示单卡 `GPU %` 负载并在掉卡时秒级告警 `⚠️ 关联 GPU 已离线`。
- **⏱️ 四级零 Token 自动校准 ETA**：Agent 仅需在创建任务时上报一次粗略 `estimatedMinutes`；`task-eta.ts` 会在本地锁内按四级优先级 **0 LLM Token** 持续修正预计完成时刻、剩余时间窗与可信度：**① `tqdm` / Keras / `AGY_PROGRESS` 日志进度条**（支持 `Epoch e/E` 多轮折算）→ **② 已完成步骤实测比值校准**（自动对齐多卡并行慢分片）→ **③ 进度速率平滑外推** → **④ 按 Agent 维度的历史偏差中位数校准**（`eta-calibration.json`）。
- **📡 零 Token 后台直报（`colab-run.mjs` & `task-ping.mjs`）**：脱离后台作业无需唤醒大模型即可保持面板鲜活——`colab-run.mjs logs --follow --task-id <id>` 自动流式提取训练进度条并回写 ETA，`task-ping.mjs` 支持脚本直接上报 `--progress`、`--text` 与 `--step-status` / `--step-note`（全链路自动脱敏代理账密与 Token）。
- **🛡️ 联动防空烧雷达（抑误报 · 抓超期）**：防空烧看门狗实时对齐任务池的有效完成时间（`autoEta.finishAt ?? estimatedFinishAt`）——内核在经校准的 ETA 窗口内满载计算时自动抑制空闲误报并延长显存驻留宽限期；一旦任务 **已超预估（Overdue）** 或已完工却未释放算力卡，立即触发告警防止静默烧干 CU。

---

## 架构设计

<p align="center">
  <img src="./images/architecture-zh.png" width="100%" alt="Colab GPU v1.3.8 双可见性 MCP 架构图" />
</p>

**严格的双可见性权限隔离（`18` 个模型可见工具 vs. `34` 个仅面板可见工具）**：
- **模型可见（`colab_*`，18 个）**：`colab_open_panel`、`colab_status`、`colab_discover_ready_cards`、`colab_claim_card`、`colab_refresh_card_token`、`colab_release_card`、`colab_race_start`、`colab_race_status`、`colab_race_stop`、`colab_task_create`、`colab_task_update`、`colab_task_list`、`colab_task_remove`、`colab_exec`、`colab_exec_logs`、`colab_files`、`colab_kernel`、`colab_mount_drive`。
- **仅前端 UI 可见（`app_*`，34 个，`visibility: ['app']`）**：在 MCP-App 宿主上通过 `visibility: ['app']` 隔离、在标准 MCP 宿主上通过能力协商默认隐藏，完全不占用 LLM 上下文，涵盖 OAuth 授权、凭据冻结/删除、代理池测速、算力批次登记、保活开关、Drive 授权弹窗、`🤗 模型凭据` 保险库（`app_hub_*`）、SHA-256 校验自更新（`app_check_update` / `app_apply_update`）以及零重启服务端热切换（`app_reload_server`）。

<details>
<summary><strong>技术深潜（Public API v1beta、零重启热切换守护、跨进程锁、常驻守护、静默刷新、零 Token ETA、安全边界）</strong></summary>

- **零重启 MCP Stdio 热切换守护（`stdio-supervisor.ts`、`app_reload_server`）**：将 `dist/server.mjs` 运行为双角色父级 stdio 代理 + 子级 MCP Worker 架构，缓存宿主 `initialize` 握手用于无感合成重放，并在热切换完成后下发 `notifications/tools/list_changed` 与 `notifications/resources/list_changed`。无论是全局目录（`~/.gemini/config/plugins/agy-colab`）还是工作区目录（`.agents/plugins/agy-colab`）更新，均可在约 150ms 内热切换 MCP Worker，无需重启 Antigravity 也不掉在用 GPU，同时支持切换期请求缓冲与崩溃自动恢复。

- **官方 Colab Public API（`v1beta/runtimes`）与零 `gcloud` 配额引导（`quota-project.ts`、`api.ts`）**：按严格优先级通过 REST 自动发现或创建安全免费的 GCP 配额项目（`agy-colab-api-*` → `colab-cli-public-api-*` → `Default Gemini Project` + `gen-lang-client-*`，若均不存在则自动创建 `agy-colab-api-<8hex>`，严禁触碰任何自定义/付费项目，冻结账号零出站请求），内置并发单飞去重、`0600` 凭据持久化与 `403 SERVICE_DISABLED` / `USER_PROJECT_DENIED` 自动失效重引导。严格执行 `x-goog-user-project` 请求头边界隔离（仅发往 `colaboratory.googleapis.com`，绝不发往 CRM/ServiceUsage，且不附带 `?authuser=0`）。基于 `POST /v1beta/runtimes` 与 `200s` LRO `:wait` 长轮询（单次 `40s`）、30 分钟缓存 `/v1beta/runtimespecs` `(accelerator, shape)` 资格预检与 `/v1beta/subscription` 等级检测、脱离式后台 LRO 孤儿清道夫（`DELETE /v1beta/{runtimeName}?allowMissing=true` 使 `colab_race_stop` 立即返回不阻塞）+ 崩溃安全 `pendingOperations` 恢复，并在全部 4 类进程（MCP stdio 服务端 `dist/server.mjs`、`127.0.0.1` 本地 Web 控制台、脱离常驻 `keepalive --daemon`、零 Token 本地 CLI `colab-run.mjs` / `task-ping.mjs`）间同步持久化双 ID（`endpoint` + `runtimeName`）。
- **跨进程状态一致性**：`leases`、`tasks`、`config`、`accounts`、`ledger`、`race-state`、`runtime-sessions`、`keepalive-state` 与 `hub-secrets` 均通过分域异步锁 + OS 跨进程文件锁（`src/server/state/file-lock.ts`）序列化，在 `leases.json` 与 `runtime-sessions.json` 中安全保留双 ID（`endpoint` + `runtimeName`），后续内核/HF/Drive 更新绝不覆盖丢失 `runtimeName`。
- **常驻保活守护进程（`keepalive-daemon.ts`、`keepalive.ts`）**：存在可保活实例时自动拉起单例 detached `colab-run keepalive --daemon`，与进程内 `KeepAliveManager` 自动去重、执行 **43 分钟单卡 `GET /v1beta/{runtimeName}` 快速 `proxyToken` 续期**（过期前约 15 分钟触发，40 分钟兜底）、在 `sendKeepAlive` 遇到 `404`/`410`/`5xx` 时通过 `GET /v1beta/{runtimeName}` + `/api/kernels` 二次核验杜绝误杀健康 GPU、对后台作业发送 3 分钟空闲守卫内核心跳（连续 3 次真空闲自动暂停，进入 `paused_idle` 5 分钟退避复检且消除冷却期多余遥测 GET）、将守护进程 `5m` 任务同步限定于有租约/任务/保活跟踪的账号、插件更新前自动停机、零活跃卡时自动退出。
- **静默空闲出站刷新优化（`#31`，`idle-policy.ts`、`dashboard-cache.ts`、`loopback-server.ts`、`updater.ts`）**：无交互 5 分钟自动进入 UI 空闲休眠（`idle_sleep`），空卡/空任务池自动切换静默轮询（`idle_empty`）并按陈旧度门控唤醒同步（活跃 `15s` / 空池聚焦 `60s`）；本地 UI 变更走 `localOnly` 快照叠加避免重复远端请求，零活跃卡账号启用受变更代际保护的 5 分钟空闲 CCU 缓存（`IDLE_ACCOUNT_CCU_CACHE_MS`）；`127.0.0.1` 控制台排除后台被动轮询对空闲自动关闭计时的干扰，并将 GitHub 更新检查缓存 TTL 延长至 `6h`。
- **零 Token 自动 ETA（`task-eta.ts`、`progress-signal.ts`）**：在 `tasks` 域锁内本地重算 `autoEta`，优先级为 `tqdm`/`log`（`AGY_PROGRESS`）→ 已完成步骤校准 → 进度速率平滑外推 → 按 Agent 的历史中位数校准（`eta-calibration.json`）；Agent 显式修正的 ETA 在新证据到达前仍优先。
- **原生数据面与 Drive 挂载（`runtime-exec.ts`、`api.ts`）**：主 Python + 伴生 Shell 双内核隔离、后台脱离作业 `/tmp/agy_jobs/<jobId>/`、`401`/`403` 自动续签单次重试，以及 Colab `credentials-propagation` + `dfs_ephemeral` 拦截（注入 `login_hint` 防多号串号）。
- **安全红线**：`src/ui/` 100% 零 `innerHTML`；自更新器强制 HTTPS GitHub 白名单 + `SHA256SUMS.txt` + Zip-Slip/符号链接拦截；全链路 `scrubSecretsFromText` / `maskProxyUrl` 脱敏。

</details>

---

## 快速开始

> **环境要求**：`Node.js >= 22.0.0`，原生支持 **Google Antigravity**（`ui://` Sidecar），一键 `--harness` 支持 **Codex** / **DeepSeek Harness**，并零代码改动兼容 **Claude Code / Cursor / Windsurf / Gemini CLI / Cline / Zed 等任意标准 MCP 客户端**（[点此提交一键 `--harness` 预设需求](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml)）。

### 方式 A：下载便携发布包（推荐 · 免 `npm install`）

1. 前往 [**GitHub Releases**](https://github.com/Gruu6y/Colab-GPU/releases/latest) 下载 **`agy-colab-v1.3.8.zip`**（Windows）或 **`agy-colab-v1.3.8.tar.gz`**（macOS / Linux）。
2. 解压后进入 `agy-colab/` 执行：
   ```bash
   node install-portable.mjs
   ```
3. 在 Antigravity 的 **Plugins Manager** 中开启 **`Colab GPU` (`agy-colab`)**，然后对 Agent 说 `"打开 Colab GPU 面板"`。

> **一键升级（零重启无感热切换）**：后续可在面板 **⚙ 设置 → ⬆ 插件更新** 一键校验升级，或终端运行 `node ~/.gemini/config/plugins/agy-colab/update-plugin.mjs`（SHA-256 校验，零触碰 `${PLUGIN_DATA}`）。内置 **零重启 MCP Stdio 热切换守护（`stdio-supervisor.ts`、`app_reload_server`）**，无论是全局目录（`~/.gemini/config/plugins/agy-colab`）还是工作区目录（`.agents/plugins/agy-colab`）更新，均可在约 150ms 内无感热切换 MCP Worker，无需重启 Antigravity 也不中断在用 GPU 保活。

### 方式 B：从源码构建安装

```bash
git clone https://github.com/Gruu6y/Colab-GPU.git && cd Colab-GPU
npm ci && npm run build && npm run install:plugin
```

---

## 多宿主支持（Codex、DeepSeek Harness 与任意标准 MCP 客户端）

Colab GPU 采用**单源零冗余架构**：`~/.gemini/config/plugins/agy-colab` 始终作为唯一权威插件与 Skill 目录，**Codex**（`~/.codex/config.toml`）和 **DeepSeek Harness**（`~/.dsh/profiles/*/cordis.patch.yml`）仅写入托管 MCP 配置并创建指向该目录的 Skill 符号链接，**任意其他标准 MCP 客户端**也可零代码改动直接接入：

- **Antigravity 零影响默认行为**：不传 `--harness` 时，`node scripts/install-plugin.mjs` 与 `node install-portable.mjs` **仅**安装到 Antigravity，完全不触碰 `~/.codex` 或 `~/.dsh`。
- **单源一次升级、多宿主同步生效**：通过面板更新或 `update-plugin.mjs` 更新 `~/.gemini/config/plugins/agy-colab` 后，所有已注册宿主自动同步最新版本，无重复拷贝。
- **协议能力协商与零上下文污染**：MCP `initialize` 握手时，未声明 `io.modelcontextprotocol/ui` 的标准 MCP 宿主只会收到 `18` 个 `colab_*` Agent 工具，全部 `34` 个 `app_*` 前端工具保持禁用不暴露于 `tools/list`，同时完全不影响 Antigravity 原生 `ui://` Sidecar。
- **独立宿主本地 Web 控制台**：在非 MCP-App 宿主中调用 `colab_open_panel` 会自动打开本机 `127.0.0.1` 鉴权 Web 控制台；无头或 SSH 环境可运行 `node dist/colab-run.mjs ui` 并配合本地端口转发访问。

```bash
# 从源码仓库安装并注册多宿主（自动确保权威目录已安装）
node scripts/install-plugin.mjs --harness all           # Antigravity + Codex + DeepSeek Harness
node scripts/install-plugin.mjs --harness codex         # 仅注册 Codex（含权威目录安装）
node scripts/install-plugin.mjs --harness dsh           # 仅注册 DeepSeek Harness（含权威目录安装）
node scripts/install-plugin.mjs --uninstall-harness all # 清理 Codex/DSH 配置与 Skill 链接（保留插件与数据）

# 从便携发布包安装并注册多宿主
node install-portable.mjs --harness all

# 手动启动本机 127.0.0.1 Web 控制台（支持 SSH 本地端口转发）
node dist/colab-run.mjs ui
```

<details>
<summary><strong>接入任意其他标准 MCP Agent（Claude Code、Cursor、Windsurf、Gemini CLI、Cline、Zed 等，零代码改动）</strong></summary>

无需修改任何代码——先安装权威插件目录（`node install-portable.mjs` 或 `npm run install:plugin`），再在宿主的 MCP 配置文件中注册 `dist/server.mjs` 即可：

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

- **工具超时建议**：若宿主支持配置 MCP 工具调用超时，建议设为 **`330s`（`330000 ms`）**，避免 `colab_race_start` 长轮询或 `colab_exec` 同步执行提前超时。
- **可选 Skill 链接**：可将 `~/.gemini/config/plugins/agy-colab/skills/colab-agent-workflow` 符号链接（Windows 下可用目录联接 Junction）到宿主的 skills/rules 目录，启用零浪费协作规范。
- **打开控制台**：让 Agent 调用 `colab_open_panel`，或在终端运行 `node ~/.gemini/config/plugins/agy-colab/dist/colab-run.mjs ui`，即可打开本机 `127.0.0.1` 鉴权 Web 控制台。

</details>

---

## Agent 协作流程

内置 [`skills/colab-agent-workflow/SKILL.md`](../skills/colab-agent-workflow/SKILL.md) 规范，约束零浪费安全用卡：

0. **前置版本对齐与存量工作流增量迭代（`#32`）**：直接从 `SKILL.md` 读取受 SSOT 锁定的已安装 `agy-colab` 版本（零服务端/`colab_status` 侵入，保持用户手动更新插件模型），对照项目工作区的 `# agy-colab-workflow: v1.3.8` 基线标记与版本能力演进矩阵，严格保留用户既有技术栈，先与用户确认再做最小增量工作流升级。
1. **查卡与直接认领**：调用 `colab_status` → 有匹配 `[READY]` 卡直接 `colab_claim_card`（单次可原子认领 `1..4` 张）。
2. **确认后长轮询抢卡**：一次对话向用户确认规格、烧费与是否挂载 Drive → `colab_race_start`（`owner`、`userConfirmed: true`、`waitSec: 45`、`autoClaim: true`），严禁定时器/sleep 轮询。
3. **登记任务并直连执行**：`colab_task_create` 上报正数 ETA → 通过 `colab_exec` / `colab_files` / `colab_mount_drive` 或零 Token `dist/colab-run.mjs`（`exec`、`logs --follow --task-id`、`upload --tar`、`hf-pull`、`drive-mount`、`keepalive`）驱动计算。
4. **零 Token 进度与守护保活**：`colab-run logs --follow --task-id` 与 `task-ping.mjs` 本地零 Token 更新进度与 `autoEta`，常驻守护进程自动维持心跳与 `proxyToken` 续期。
5. **干净收尾停费**：更新任务为 `done`（`--clear-gpu`）并逐卡调用 `colab_release_card`（`action: "stop"` 或 `"ready"`）。

---

## 常见问题（FAQ）

- **HuggingFace Token 和代理账密会泄露给大模型吗？**
  不会。HF Token 仅存于 `${PLUGIN_DATA}/hub-secrets.json`（`0600`），仅由 `app_hub_*` 前端工具管理；所有 MCP 与 CLI 输出均全量脱敏。
- **需要安装 `gcloud` 或自己去 Google Cloud Console 申请 OAuth 吗？**
  不需要，内置桌面端 PKCE OAuth 开箱即用（也支持 `AGY_COLAB_OAUTH_CLIENT_ID` / `_SECRET` 环境变量覆盖）；`v1.3.8` 还支持零 `gcloud` 自动发现/创建免费 GCP 配额项目（`agy-colab-api-*` → `colab-cli-public-api-*` → `Default Gemini Project` + `gen-lang-client-*`）并自动启用 `colaboratory.googleapis.com`，绝不触碰自定义/付费项目或冻结账号。
- **更新或重载插件会丢失已有账号、卡位或任务吗？**
  不会，所有运行数据隔离保存在 `${PLUGIN_DATA}` 中，升级仅更新插件代码目录。
- **关闭 Antigravity 或重启 MCP 后，保活会断吗？**
  不会。默认开启 `persistentKeepAlive` 后，单例后台守护进程 `colab-run keepalive --daemon` 会继续维持心跳、43 分钟单卡 `v1beta` 快速续期与防误杀核验，无活跃卡时自动退出。

<details>
<summary><strong>常用开发命令与仓库目录结构（点击展开）</strong></summary>

```bash
npm run version:check    # 校验单版本 SSOT 在清单/代码/SKILL.md/文档间一致
npm run typecheck        # TypeScript 前后端类型校验
npm run build            # 构建单文件 UI、server.mjs、task-ping.mjs 与 colab-run.mjs
npm run test:gates       # 运行 5 项架构/安全/去演示/资产体积门禁
npm test                 # 运行全部 19 套单元测试与 MCP Stdio 集成测试
npm run install:plugin   # 安装至本机 ~/.gemini/config/plugins/agy-colab
npm run update:plugin    # SHA-256 校验自更新（支持 -- --check）
npm run package:release  # 打出便携 .zip / .tar.gz 发布包及 SHA256SUMS.txt
```

```text
Colab-GPU/
├── plugin.json / mcp_config.json         # 插件与 MCP 服务清单（ID: agy-colab）
├── LICENSE / NOTICE / CITATION.cff       # GPL-3.0-only、第 7 条署名条款与学术引用
├── AGENTS.md / CHANGELOG.md              # 工程架构红线与双语更新日志
├── assets/logo.svg                       # 紧凑矢量图标（< 256 KiB 体积预算）
├── docs/                                 # README.zh-CN.md、ROADMAP.md、ADR 与展示配图
├── skills/colab-agent-workflow/          # 内置零浪费 Agent 协作规范 Skill
├── scripts/                              # install-plugin、update-plugin、check-version、package-release
├── src/
│   ├── server/
│   │   ├── index.ts / stdio-supervisor.ts # 双角色 MCP stdio 热切换守护、协议能力协商与 ui:// 宿主
│   │   ├── colab/                        # auth, quota-project, api, racer, keepalive, keepalive-daemon, notifier, progress-signal, runtime, runtime-exec, hub
│   │   ├── cli/                          # task-ping.ts 与 colab-run.ts（零 Token 本地 CLI）
│   │   ├── net/                          # http.ts 与 proxy-pool.ts
│   │   ├── state/                        # file-lock, store, task-eta, balance-ledger, dashboard-cache, legacy-sync
│   │   ├── ui/                           # loopback-server.ts 与 loopback-client.ts（127.0.0.1 Web 控制台）
│   │   ├── updater/                      # SHA-256 校验 GitHub Release 自更新器
│   │   └── tools/                        # agent-tools.ts (18 colab_*), app-tools.ts (34 app_*), dashboard.ts, adopt.ts
│   └── ui/                               # React 19 单文件 MCP App 控制台面板
└── tests/                                # 19 套领域单测与架构门禁套件（node:test）
```

</details>

---

## 开源许可与贡献

本项目（`Copyright (C) 2026 Gruu6y`）采用 **[GNU GPL-3.0-only](../LICENSE)** 开源，并附带第 7 条署名条款 **[`NOTICE`](../NOTICE)**（依赖清单见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)）。衍生作品须保持 `GPL-3.0`、保留 `LICENSE`/`NOTICE` 署名链并注明修改。安全漏洞请通过 GitHub Security Advisories 提交（[`.github/SECURITY.md`](../.github/SECURITY.md)），贡献指南见 [`.github/CONTRIBUTING.md`](../.github/CONTRIBUTING.md)。
