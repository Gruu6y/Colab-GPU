<div align="center">

<img src="../assets/logo.svg" width="88" height="88" alt="Colab GPU Logo" />

# Colab GPU · Antigravity Colab 算力驾驶舱

**亚秒级直连 API 抢卡引擎 · 原生数据面执行与 Drive 挂载 · 中英双语 Agent 控制台**

[English](../README.md) | **简体中文 (当前)**

[**路线图与多宿主**](./ROADMAP.md) · [**架构宪章**](../.github/ARCHITECTURE.md) · [**更新日志**](../CHANGELOG.md) · [**下载发布包**](https://github.com/Gruu6y/Colab-GPU/releases) · [**社区讨论**](https://github.com/Gruu6y/Colab-GPU/discussions) · [**问题反馈**](https://github.com/Gruu6y/Colab-GPU/issues)

<p>
  <a href="https://github.com/Gruu6y/Colab-GPU/releases"><img src="https://img.shields.io/github/v/release/Gruu6y/Colab-GPU?style=flat-square&color=3186ff&label=Release" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Version-1.3.4-0f172a?style=flat-square" alt="Version 1.3.4" />
  <img src="https://img.shields.io/badge/抢卡速度-亚秒级%20API%20并发-ef4444?style=flat-square" alt="亚秒级 API 并发抢卡" />
  <img src="https://img.shields.io/badge/Protocol-Colab%20API%20%2B%20OAuth2%20PKCE-f59e0b?style=flat-square" alt="Colab API + OAuth2 PKCE" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-1e293b?style=flat-square" alt="Platform" />
  <img src="https://img.shields.io/badge/Node-%3E%3D22.0.0-16a34a?style=flat-square" alt="Node >= 22" />
  <a href="https://github.com/Gruu6y/Colab-GPU/actions"><img src="https://img.shields.io/github/actions/workflow/status/Gruu6y/Colab-GPU/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-2563eb?style=flat-square" alt="License: GPL-3.0" /></a>
  <a href="../NOTICE"><img src="https://img.shields.io/badge/Attribution-Required%20(NOTICE)-8b5cf6?style=flat-square" alt="Attribution Required" /></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./images/hero-dark-zh.png" />
  <source media="(prefers-color-scheme: light)" srcset="./images/hero-light-zh.png" />
  <img src="./images/hero-dark-zh.png" width="100%" alt="Colab GPU v1.3.4 中文控制台面板实机截图" />
</picture>

<sub>基于编译产物 <code>dist/ui/index.html</code> 渲染的深/浅双色实机截图，使用虚构 <code>@example.com</code> 账号与示例任务，不含任何真实凭据。右上角支持 <code>EN / 中文</code> 实时切换。</sub>

</div>

> **免责声明与宿主范围**：独立开源项目（`GPL-3.0-only`），**与 Google LLC 无任何隶属或官方背书关系**。当前优先支持 **Google Antigravity** —— 需要适配 Claude Code、Cursor、Codex、Windsurf、Cline 或 Zed？**[提交 Harness 需求 Issue](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml)** 即刻跟进支持！

---

## 为什么选 Colab GPU？

在真实多卡与 AI-Agent 场景下，`colab-cli` 和网页脚本痛点明显：单号串行抢不到稀缺 `G4 96G` / `H100` / `A100 80G`、暗降 `40G` 浑然不觉、关掉窗口即断连且无防空烧护栏。**Colab GPU (`agy-colab`)** 基于 Node + `undici` 直连 Google Colab REST 与 Jupyter WebSocket，零浏览器开销。

| 对比维度 | `colab-cli` / 网页脚本 | Colab GPU (`v1.3.4`) |
| :--- | :--- | :--- |
| **抢卡速度** | 单账号串行重试或脆弱 DOM 轮询 | **450–900 ms 多账号并发 API 抢卡** + 单卡双路强攻 + `AIMD 429` |
| **显存与超抢防线** | 照单全收隐式 `A100 40G` 降级，易留孤儿卡 | **实测 VRAM 拒收降级** + 存量基线 diff `stopAndVerify` 自动清尾 |
| **账号与代理池** | 脆弱 Cookie 或单一全局代理 | **隔离 PKCE OAuth**（一键冻结/删号）+ **`per_account` / `fastest` / `round_robin`** 熔断 |
| **保活与防空烧** | 关 IDE 即断保活，无空烧与幽灵卡告警 | **脱离后台常驻保活守护** + 空闲守卫内核心跳 + **多信号防空烧雷达** |
| **执行、Drive 与权重** | 依赖外部 CLI，聊天易泄露明文 `HF_TOKEN` | **原生 `colab_exec` / `colab-run.mjs`**、**静默挂 Google Drive**、**0600 `🤗 模型凭据`** |
| **Agent 编排效率** | 高耗 Token 定时轮询与人工盲猜 ETA | **服务端长轮询 `autoClaim`**、**2–4 卡分片**、**0 Token 自动 ETA**（`tqdm`/步骤/历史） |

---

## 六大核心能力（`v1.3.4`）

<p align="center">
  <img src="./images/features-bento-zh.png" width="100%" alt="Colab GPU v1.3.4 六大核心能力矩阵" />
</p>

| 核心模块 | 解决的问题与关键特性 |
| :--- | :--- |
| **⚡ 并发极速抢卡引擎** | 多账号多阶梯并行抢占（`G4 96G > H100 > A100 80G > 40G > L4 > T4`），服务端 `waitSec` 长轮询 + `autoClaim` 原子认领、120s 多卡预留自动续期与 `maxAccounts` 隔离。 |
| **🖥️ 原生数据面执行 & Drive** | 直连 Jupyter WebSocket/HTTP（`colab_exec`、`colab_exec_logs`、`colab_files`、`colab_kernel`）与零 Token `colab-run.mjs` CLI；支持原生 `/content/drive` 挂载（`colab_mount_drive`、账号级开卡静默自动挂载与 `login_hint` 防串号）。 |
| **🤗 零泄漏模型凭据库** | 独立 **`🤗 模型凭据`** 页面将多份命名 HF Token 隔离存于 `hub-secrets.json`（`0600`），支持 `whoami-v2` 校验、`hf_transfer`、远端静默注入与全链路脱敏。 |
| **🛡️ 常驻保活守护 & 防空烧** | 脱离主进程的 `colab-run keepalive --daemon` 在关闭 IDE/重启 MCP 后继续维持 TFE 心跳与 `proxyToken` 续期；配合空闲守卫伴生内核心跳、幽灵卡监测、紧凑 RAM/磁盘条与持久化静音（Snooze）。 |
| **🌐 多出口代理池 & 账号管控** | `direct` / `single` / 多节点 `pool`（`per_account`、`fastest`、`round_robin`）含指数熔断与账密脱敏；隔离 PKCE OAuth、原地 **冻结 / 解冻**、安全删号与 90 天 FIFO 算力账本。 |
| **📋 多卡分片租约 & 零 Token ETA** | 跨进程 OS `file-lock`、单会话 `1..4` 卡原子分片认领、零 Token `task-ping.mjs` 进度上报，以及基于 `tqdm`/Keras/`AGY_PROGRESS` 日志、步骤实测与历史校准的本地 **0 Token 自动 ETA**。 |

<details>
<summary><strong>📸 更多实机界面截图：任务池（零 Token 自动 ETA）与 🤗 模型凭据库</strong></summary>

<p align="center">
  <img src="./images/tasks-dark-zh.png" width="100%" alt="Colab GPU 任务池：多卡分片与零 Token 自动 ETA" />
</p>
<p align="center">
  <img src="./images/hub-dark-zh.png" width="100%" alt="Colab GPU 零泄漏 HuggingFace 模型凭据库" />
</p>

</details>

---

## 架构设计

<p align="center">
  <img src="./images/architecture-zh.png" width="100%" alt="Colab GPU v1.3.4 双可见性 MCP 架构图" />
</p>

**严格的双可见性权限隔离（`18` 个模型可见工具 vs. `32` 个仅面板可见工具）**：
- **模型可见（`colab_*`，18 个）**：`colab_open_panel`、`colab_status`、`colab_discover_ready_cards`、`colab_claim_card`、`colab_refresh_card_token`、`colab_release_card`、`colab_race_start`、`colab_race_status`、`colab_race_stop`、`colab_task_create`、`colab_task_update`、`colab_task_list`、`colab_task_remove`、`colab_exec`、`colab_exec_logs`、`colab_files`、`colab_kernel`、`colab_mount_drive`。
- **仅前端 UI 可见（`app_*`，32 个，`visibility: ['app']`）**：完全不占用 LLM 上下文，涵盖 OAuth 授权、凭据冻结/删除、代理池测速、算力批次登记、保活开关、Drive 授权弹窗、`🤗 模型凭据` 保险库（`app_hub_*`）以及 SHA-256 校验自更新（`app_check_update` / `app_apply_update`）。

<details>
<summary><strong>技术深潜（跨进程锁、常驻守护进程、零 Token ETA、安全边界）</strong></summary>

- **跨进程状态一致性**：`leases`、`tasks`、`config`、`accounts`、`ledger`、`race-state`、`runtime-sessions`、`keepalive-state` 与 `hub-secrets` 均通过分域异步锁 + OS 跨进程文件锁（`src/server/state/file-lock.ts`）序列化。
- **常驻保活守护进程（`keepalive-daemon.ts`）**：存在可保活实例时自动拉起单例 detached `colab-run keepalive --daemon`，与进程内 `KeepAliveManager` 自动去重、提前约 15 分钟自动续期 `proxyToken`、对后台作业发送 3 分钟空闲守卫内核心跳（连续 3 次真空闲自动暂停）、插件更新前自动停机、零活跃卡时自动退出。
- **零 Token 自动 ETA（`task-eta.ts`、`progress-signal.ts`）**：在 `tasks` 域锁内本地重算 `autoEta`，优先级为 `tqdm`/`log`（`AGY_PROGRESS`）→ 已完成步骤校准 → 进度速率平滑外推 → 按 Agent 的历史中位数校准（`eta-calibration.json`）；Agent 显式修正的 ETA 在新证据到达前仍优先。
- **原生数据面与 Drive 挂载（`runtime-exec.ts`、`api.ts`）**：主 Python + 伴生 Shell 双内核隔离、后台脱离作业 `/tmp/agy_jobs/<jobId>/`、`401`/`403` 自动续签单次重试，以及 Colab `credentials-propagation` + `dfs_ephemeral` 拦截（注入 `login_hint` 防多号串号）。
- **安全红线**：`src/ui/` 100% 零 `innerHTML`；自更新器强制 HTTPS GitHub 白名单 + `SHA256SUMS.txt` + Zip-Slip/符号链接拦截；全链路 `scrubSecretsFromText` / `maskProxyUrl` 脱敏。

</details>

---

## 快速开始

> **环境要求**：`Node.js >= 22.0.0`，目前配合 **Google Antigravity** 使用（[点此提交其他 Harness 适配需求](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml)）。

### 方式 A：下载便携发布包（推荐 · 免 `npm install`）

1. 前往 [**GitHub Releases**](https://github.com/Gruu6y/Colab-GPU/releases/latest) 下载 **`agy-colab-v1.3.4.zip`**（Windows）或 **`agy-colab-v1.3.4.tar.gz`**（macOS / Linux）。
2. 解压后进入 `agy-colab/` 执行：
   ```bash
   node install-portable.mjs
   ```
3. 在 Antigravity 的 **Plugins Manager** 中开启 **`Colab GPU` (`agy-colab`)**，然后对 Agent 说 `"打开 Colab GPU 面板"`。

> **一键升级**：后续可在面板 **⚙ 设置 → ⬆ 插件更新** 一键校验升级，或终端运行 `node ~/.gemini/config/plugins/agy-colab/update-plugin.mjs`（SHA-256 校验，零触碰 `${PLUGIN_DATA}`）。

### 方式 B：从源码构建安装

```bash
git clone https://github.com/Gruu6y/Colab-GPU.git && cd Colab-GPU
npm ci && npm run build && npm run install:plugin
```

---

## Agent 协作流程

内置 [`skills/colab-agent-workflow/SKILL.md`](../skills/colab-agent-workflow/SKILL.md) 规范，约束零浪费安全用卡：

1. **查卡与直接认领**：调用 `colab_status` → 有匹配 `[READY]` 卡直接 `colab_claim_card`（单次可原子认领 `1..4` 张）。
2. **确认后长轮询抢卡**：一次对话向用户确认规格、烧费与是否挂载 Drive → `colab_race_start`（`owner`、`userConfirmed: true`、`waitSec: 45`、`autoClaim: true`），严禁定时器/sleep 轮询。
3. **登记任务并直连执行**：`colab_task_create` 上报正数 ETA → 通过 `colab_exec` / `colab_files` / `colab_mount_drive` 或零 Token `dist/colab-run.mjs`（`exec`、`logs --follow --task-id`、`upload --tar`、`hf-pull`、`drive-mount`、`keepalive`）驱动计算。
4. **零 Token 进度与守护保活**：`colab-run logs --follow --task-id` 与 `task-ping.mjs` 本地零 Token 更新进度与 `autoEta`，常驻守护进程自动维持心跳与 `proxyToken` 续期。
5. **干净收尾停费**：更新任务为 `done`（`--clear-gpu`）并逐卡调用 `colab_release_card`（`action: "stop"` 或 `"ready"`）。

---

## 常见问题（FAQ）

- **HuggingFace Token 和代理账密会泄露给大模型吗？**
  不会。HF Token 仅存于 `${PLUGIN_DATA}/hub-secrets.json`（`0600`），仅由 `app_hub_*` 前端工具管理；所有 MCP 与 CLI 输出均全量脱敏。
- **需要自己去 Google Cloud Console 申请 OAuth 吗？**
  不需要，内置桌面端 PKCE OAuth 开箱即用（也支持通过 `AGY_COLAB_OAUTH_CLIENT_ID` / `_SECRET` 环境变量覆盖）。
- **更新或重载插件会丢失已有账号、卡位或任务吗？**
  不会，所有运行数据隔离保存在 `${PLUGIN_DATA}` 中，升级仅更新插件代码目录。
- **关闭 Antigravity 或重启 MCP 后，保活会断吗？**
  不会。默认开启 `persistentKeepAlive` 后，单例后台守护进程 `colab-run keepalive --daemon` 会继续维持心跳与 Token 续期，无活跃卡时自动退出。

<details>
<summary><strong>常用开发命令（点击展开）</strong></summary>

```bash
npm run version:check    # 校验单版本 SSOT 在清单/代码/文档间一致
npm run typecheck        # TypeScript 前后端类型校验
npm run build            # 构建单文件 UI、server.mjs、task-ping.mjs 与 colab-run.mjs
npm run test:gates       # 运行 5 项架构/安全/去演示/资产体积门禁
npm test                 # 运行全部 13 套单元测试与 MCP Stdio 集成测试
npm run install:plugin   # 安装至本机 ~/.gemini/config/plugins/agy-colab
npm run update:plugin    # SHA-256 校验自更新（支持 -- --check）
npm run package:release  # 打出便携 .zip / .tar.gz 发布包及 SHA256SUMS.txt
```

</details>

---

## 开源许可与贡献

本项目（`Copyright (C) 2026 Gruu6y`）采用 **[GNU GPL-3.0-only](../LICENSE)** 开源，并附带第 7 条署名条款 **[`NOTICE`](../NOTICE)**（依赖清单见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)）。衍生作品须保持 `GPL-3.0`、保留 `LICENSE`/`NOTICE` 署名链并注明修改。安全漏洞请通过 GitHub Security Advisories 提交（[`.github/SECURITY.md`](../.github/SECURITY.md)），贡献指南见 [`.github/CONTRIBUTING.md`](../.github/CONTRIBUTING.md)。
