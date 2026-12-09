<div align="center">

<img src="../assets/logo.svg" width="96" height="96" alt="Colab GPU Logo" />

# Colab GPU · Antigravity Colab 算力驾驶舱

**全 GitHub 最快 Colab 抢卡引擎 · 直连 Google Colab API + 多账号隔离 PKCE OAuth · 中英双语控制台**

[English](../README.md) | **简体中文 (当前)**

亚秒级并发 API 抢卡 · 直连 Colab API + OAuth2 PKCE · 原生 GPU 数据面执行 & 零 Token CLI · 多份 HF 模型凭据库 · 多出口代理池与熔断器 · 中英双语 Sidecar 控制台

[**路线图与多宿主支持**](./ROADMAP.md) · [**架构宪章**](../.github/ARCHITECTURE.md) · [**更新日志**](../CHANGELOG.md) · [**下载发布包 (Releases)**](https://github.com/Gruu6y/Colab-GPU/releases) · [**社区讨论 (Discussions)**](https://github.com/Gruu6y/Colab-GPU/discussions) · [**问题反馈 (Issues)**](https://github.com/Gruu6y/Colab-GPU/issues)

<p>
  <a href="https://github.com/Gruu6y/Colab-GPU/releases"><img src="https://img.shields.io/github/v/release/Gruu6y/Colab-GPU?style=flat-square&color=3186ff&label=Release" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Version-1.3.4-0f172a?style=flat-square" alt="Version 1.3.4" />
  <img src="https://img.shields.io/badge/抢卡速度-全%20GitHub%20最快%20(亚秒级%20API%20并发)-ef4444?style=flat-square" alt="全 GitHub 最快抢卡速度" />
  <img src="https://img.shields.io/badge/Protocol-Colab%20API%20%2B%20OAuth2%20PKCE-f59e0b?style=flat-square" alt="Colab API + OAuth2 PKCE" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-1e293b?style=flat-square" alt="Platform" />
  <img src="https://img.shields.io/badge/Node-%3E%3D22.0.0-16a34a?style=flat-square" alt="Node >= 22" />
  <a href="https://github.com/Gruu6y/Colab-GPU/actions"><img src="https://img.shields.io/github/actions/workflow/status/Gruu6y/Colab-GPU/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-2563eb?style=flat-square" alt="License: GPL-3.0" /></a>
  <a href="../NOTICE"><img src="https://img.shields.io/badge/Attribution-Required%20(NOTICE)-8b5cf6?style=flat-square" alt="Attribution Required" /></a>
</p>
<p><sub>🟢 <strong>v1.3.4 正式开源发布</strong> — 这个插件目前<strong>暂时只支持 Antigravity</strong>；只要有用户 <a href="https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml"><strong>提出 Issue</strong></a> 指定你想用的 Harness（如 Claude Code、Cursor、Codex、Windsurf、Cline 等），会<strong>立刻增加对用户提出的 Harness 的支持</strong>！</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./images/hero-dark-zh.png" />
  <source media="(prefers-color-scheme: light)" srcset="./images/hero-light-zh.png" />
  <img src="./images/hero-dark-zh.png" width="100%" alt="Colab GPU v1.3.4 中文控制台面板实机截图" />
</picture>

<sub>上图为直接基于编译产物 <code>dist/ui/index.html</code> 渲染的深/浅双色真实中文控制台截图，使用虚构 <code>@example.com</code> 账号与示例任务生成，不含任何真实邮箱、代理账密、Token 或个人工作区数据；控制台右上角支持 <code>EN / 中文</code> 一键实时切换。</sub>

</div>

> **非官方社区项目与宿主适配承诺**
>
> **Colab GPU (`agy-colab`) 为独立开源项目，与 Google LLC 无任何隶属、赞助或官方背书关系。**
> 文中提及的 “Google”、“Google Colab” 与 “Antigravity” 仅作兼容性说明用途。
>
> **关于宿主 Harness 支持范围**：`v1.3.4` 当前**暂时只支持 Google Antigravity**；**只要有用户提交 Issue 提出想要接入其他 Harness / MCP Host**（例如 Claude Code、Cursor、Codex、Windsurf、Cline、Zed 等），我们会**立刻排期并增加对应 Harness 的适配支持**！👉 [**提交 Harness 适配需求**](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml)

> **为什么做这个项目？—— `colab-cli` 实在太难用，试遍全 GitHub 开源项目都抢不到卡，无奈自研全网最快抢卡引擎**
>
> 说实话，**拿 `colab-cli` 跑真实多卡 / Agent 算力场景简直是灾难级体验**：单账号串行命令磨洋工、完全没有多账号并发抢卡与多规格兜底、没有独立代理池与 `429` 隔离（一限流全卡死）、平台悄悄把 `A100 80G` 降级成 `40G` 也浑然不觉、没有超 60 分钟长任务的 `proxyToken` 热续期，更没有任何防空烧告警与幽灵卡监测，只能眼睁睁看着 CU 在后台悄悄烧光。
>
> 作者最初把 **`colab-cli` 以及 GitHub 上几乎所有 Google Colab 开源项目和脚本都踩坑试用了一遍**，结果面对紧俏高显存卡（`G4 96G`、`H100`、`A100 80G`），笨重的 CLI 轮询、无头浏览器模拟和 DOM 脚本根本抢不过瞬时放量窗口。万般无奈之下，只能基于 **Node + `undici` 直连 Colab API + 多账号隔离 PKCE OAuth** 从零重写整套高并发抢卡调度内核，只为做到 **全 GitHub 最快的 Colab 抢卡速度**：
> - **450–900 ms 亚秒级高频 API 探测周期**：零 CLI 冷启动开销、无浏览器加载与 DOM 水合延迟，Worker 启动错峰控制在 `<= 180 ms`。
> - **多账号多规格并发 + 单卡双路强攻**：每个账号最高 `4` 并发（`maxPerAccountConcurrency = 4`），单选规格自动 2 路并发抢占，同时覆盖 `G4 > H100 > A100 80G > A100 40G > L4 > T4` 阶梯梯队。
> - **单账号独立出口 IP + 孤立流控隔离**：配合代理池 `per_account` 绑定独立出口 IP，单一账号触发 `429` AIMD 退避（`2s` 喘息窗口）或 `412` 冷却（`10 分钟`）时绝不拖慢其余健康账号。
> - **存量基线 diff 与显存防降级校验（`stopAndVerify`）**：抢卡前锁定存量基线，抢到即刻 `1.2s` 周期探针核验 `80 GB` 实测显存，自动退还隐式降级的 `A100 40G` 与并发超抢尾卡，零浪费高算力 CU。

---

## 核心亮点

- **后台常驻保活守护进程与零 Token 自动 ETA（`v1.3.4`）**：单例 detached `colab-run keepalive --daemon` 后台进程在关闭聊天/IDE 或 MCP 服务重启后继续维持 TFE 心跳与 `proxyToken` 续期（无活跃实例时自动退出）；为后台任务新增空闲守卫的伴生 `shell` 内核心跳，真正空闲的实例仍可被正常回收。任务池 ETA 改为本地 **0 LLM Token** 自动重算：解析 tqdm / Keras / `AGY_PROGRESS` 日志信号、步骤实测耗时、进度速率与按 Agent 的历史校准。
- **原生 Google Drive 一键挂载（`v1.3.3`）**：通过 `colab_mount_drive` MCP 工具、零 Token CLI `dist/colab-run.mjs drive-mount` 或 Sidecar 显卡卡片上的 **`📁 挂载 Drive`** 弹窗，直接将实例所属 Google 账号的原生 Drive 挂载至 `/content/drive`；自动注入 `login_hint` 防多账号串号，同一账号首次授权后后续开卡静默免弹窗挂载，支持 400 校验重试与 `MyDrive` 目录预览。
- **原生 GPU 数据面执行 API 与零泄漏 Model Hub 凭据页（`v1.3.2`）**：新增 `colab_exec` / `colab_exec_logs` / `colab_files` / `colab_kernel` 四个工具与零 Token CLI `dist/colab-run.mjs`，直连 Colab Jupyter Proxy + WebSocket 执行 Python/Shell、后台任务日志长轮询及双向文件传输，纯 OAuth 账号无需外部 `colab-cli` 开箱即用；控制台新增 **`🤗 模型凭据`** 页面，支持多份 HuggingFace Token 保存与在线校验，在远端拉取受限模型前静默注入并全链路脱敏。
- **零浪费 Agent 协作协议、服务端长轮询与原子自动认领抢卡**：废除定时轮询抢卡与 5–8 分钟 LLM 定时汇报心跳，改为事件驱动工作流，保护 Prompt Cache 命中率并消除 >70% 空转 Token 浪费。`colab_race_start` / `colab_race_status` 新增 `waitSec`（`0..45`，服务端内 `RaceManager.waitForUpdate` 阻塞等待）与 `autoClaim`（返回前原子认领获胜待用卡）参数，`colab_status` 直接在 `[READY/待用]` 行输出 `COLAB_CLI_CONFIG_DIR`。
- **零 Token 本地任务池 CLI 与 ETA 感知防空烧**：`colab_task_create` 返回独立 `task-ping.mjs` 命令（`taskPingCommand`），长任务可在本地以 **0 LLM Token** 更新进度、步骤与 ETA（自动脱敏代理凭据）；后台自动续期 `proxyToken`（过期前约 15 分钟）并在文件锁保护下无损同步 `sessions.json`（严格保留运行中的 `kernel_id`/`session_id`/`running`）；防空烧雷达在任务 `estimatedFinishAt` 窗口内且内核忙碌时自动抑制误报。
- **单会话多卡并行分片与亚秒级多账号并发抢卡（`AIMD 429` + `file-lock`）**：支持**单个 Agent 会话并行驱动 2–4 张 GPU**（通过 `colab_claim_card` 的 `endpoints` / `sessionNames` / `count` 原子批量 Fast-Path 认领，直出 `COLAB_CLI_CONFIG_DIR` 无需翻找文件），原生多卡任务绑定（`assignedEndpoints` + 步骤级 `assignedEndpoint` + 已完成分片提前解绑停卡），并在多卡抢卡获胜与清尾期间**自动续期前面已获胜待用卡的 `120s` 预留（`renewReadyReservations`）**；`colab_race_start` 强制要求 `owner` 并支持 `maxAccounts` 控制扫号范围，严防 `A100 80G` 隐式降级并自动清退超抢尾卡。
- **直连 Google Colab API + 凭据冻结 / 解冻与安全删除**：原生采用 OAuth2 PKCE 授权与 Refresh Token 隔离持久化（免建 GCP 项目，支持 `AGY_COLAB_OAUTH_CLIENT_*` 覆盖与 `~/.colab-accounts` ADC 扫描导入），全程通过 `undici` 直连 Colab API。支持**一键冻结 / 解冻凭据**（原地保留配置的同时零 API 轮询、拦截 Token 刷新、移出抢卡与后台保活，并在冻结前 Fail-Closed 核验在跑卡）以及**安全删号**（同步清理本地目录、租约、FIFO 账本与 412 冷却状态）。
- **默认开启 60s 后台保活 + 紧凑型 RAM/磁盘双进度条（单一全局中文/英文控制台）**：`KeepAliveManager` 在面板关闭后仍由服务端按 60 秒周期发送 Colab TFE 心跳（非幽灵卡默认开启、幽灵卡自动豁免，支持全局与单卡覆盖）；GPU 运行卡片在主算力条下方以**紧凑型次级进度条直观呈现 RAM 与磁盘占用**，统一收敛于单一全局 Sidecar 面板，支持 `EN / 中文` 与深/浅主题实时切换。
- **多出口代理池与熔断器（Multi-Exit Proxy Pool）**：支持 `direct` 直连、`single` 单代理与多节点 `pool`，提供按账号确定性亲和（`per_account`，故障自动切换）、最低延迟优选（`fastest` EMA 测速）与轮询（`round_robin`）三种策略；内建节点级 `ProxyAgent` 复用、指数冷却熔断与半开试探、`retries === 0` 单次透明故障转移、不污染线上池的隔离探针测速，以及全链路代理账密脱敏。
- **90 天 FIFO 算力账本与偶发归零保护**：支持算力充值批次登记、90 天 FIFO 过期推演、实时每小时烧卡速率汇总，并对上游接口偶发单次归零做平滑防误报隔离。
- **多信号防空烧雷达、幽灵卡探测与持久化静音（Snooze）**：综合 GPU 利用率、VRAM 显存波动、宿主 RAM / 磁盘字节增量、死循环保活脚本（`vram_resident` 且无探针盲区误报）、冷启动宽限、待用卡超时 `ready_timeout` 以及单任务多卡绑定的 `< 10` 分钟心跳进行精准告警，支持按卡持久化 Snooze 与纯网页 `[GHOST]` 幽灵卡感知。
- **跨进程原子租约池 + 多卡只读任务池**：借助 OS 级跨进程文件锁（`withFileLock`）、`PluginStore` 分域异步锁与 `pruneMissingLeases` 宽限校验/`mutationEpoch` 防分脑机制，确保多进程并行写状态不丢更新；Agent 支持多卡批量认领 `colab_claim_card`、通过 `colab_task_create`（**强制填写 ETA**，支持 `assignedEndpoints`）上报多卡分片任务、通过零 Token `task-ping.mjs` 本地汇报进度或事件驱动调用 `colab_task_update`、后台自动续期 `proxyToken` 不断内核，完成后逐卡调用 `colab_release_card` 放回待用或彻底关停计费。
- **内置可校验插件自更新（面板一键升级 + 独立 CLI）**：在 **⚙ 设置 → ⬆ 插件更新** 或终端运行 `node update-plugin.mjs` / `npm run update:plugin` 即可一键拉取 GitHub Releases 并自动校验 `SHA256SUMS.txt`、拦截 Zip-Slip 与符号链接、安全替换 Junction/Symlink 依赖并支持失败自动回滚，零触碰 `${PLUGIN_DATA}` 中的账号、租约与任务数据。

### 为什么选 Colab GPU，而不是 `colab-cli` 或网页脚本？

| 对比维度 | `colab-cli`（简陋难用） | 网页脚本 / 浏览器爬虫 | Colab GPU（`直连 Colab API + OAuth`） |
| :--- | :--- | :--- | :--- |
| **抢卡速度** | 单账号串行重试、冷启动笨重，稀缺高显存卡基本抢不到 | 网页加载慢、DOM 定位脆弱、改版即挂 | **亚秒级 `450–900 ms` 多账号并发抢卡** + 单卡双路强攻 |
| **多规格与防降级** | 手动死磕单一规格；平台暗降 `A100 40G` 照单全收 | 无实测显存校验、无并发前存量基线清退 | **多阶梯并发抢占**，实测 VRAM 拒收隐式 `40G` 降级，超抢尾卡自动清退 |
| **多账号与鉴权** | 多号切换繁琐、会话管理混乱 | 共用浏览器上下文、Cookie 频繁过期重登 | **多账号隔离 OAuth2 PKCE**（自动刷新 Token、零 Cookie、零 GCP 配置） |
| **多出口与流控** | 无代理池、无 `429` 退避隔离，一限流全阻塞 | 所有标签共用单一全局代理规则 | **`per_account` / `fastest` / `round_robin` 多出口代理池** + 指数熔断 + 孤立 `429/412` 冷却 |
| **防空烧与长任务** | 无防空烧告警、无幽灵卡探测、无 Token 续期，CU 白烧 | 依赖假保活网页标签，长任务动辄断连 | **多信号防空烧雷达** + **`colab_refresh_card_token`** 原地热续期（>60m）+ Agent 原子租约池 |
| **远程执行与权重拉取** | 外部 CLI 脆弱、纯 OAuth 账号无法直接运行、模型侧易泄露 `HF_TOKEN` | 依赖手动贴入 Notebook Cell；明文粘贴凭据风险高 | **`colab_exec` / `colab_exec_logs` / `colab_files` / `colab_kernel`** + 零 Token **`dist/colab-run.mjs`** + **`🤗 模型凭据`** 静默注入 |

---

## 视觉概览

### 1. 四大核心能力矩阵

<p align="center">
  <img src="./images/features-bento-zh.png" width="100%" alt="Colab GPU 四大核心能力（中文版）" />
</p>

| 模块 | 解决什么问题 | 核心工程机制 |
| :--- | :--- | :--- |
| **并发抢卡引擎** | 跨多账号与多会话隔离精准抢占指定规格与数量 | `race-state.json` 跨进程协调 + 服务端 `waitSec` 长轮询 + `autoClaim` 原子认领 + 存量 diff + AIMD `429` 退避 + 多卡 `120s` 自动续期预留 + `maxAccounts` + `stopAndVerify` 清退 |
| **代理池与凭据管控** | 多节点高可用分流与安全冻结/删除谷歌账号 | `per_account` / `fastest` / `round_robin` 熔断 + Fail-Closed 冻结/解冻与删号清理 |
| **防空烧与后台保活** | 杜绝卡在后台空耗 CU 并保持长任务活跃 | 多信号融合 + 紧凑 RAM/磁盘条 + 默认开启 `60s` 后台 TFE 心跳（幽灵卡豁免） |
| **单/多卡租约与任务池** | 跨进程防冲突与单会话 2–4 卡分片透明调度 | OS `file-lock` + 批量 Fast-Path `colab_claim_card` + `assignedEndpoints` / 步骤级分片 + 强制 ETA + 零 Token `task-ping.mjs` + 后台 Token 自动续期 |
| **原生 GPU 执行与模型凭据库** | 纯 OAuth/传统账号免依赖直连跑代码、传文件与安全拉取受限权重 | Jupyter WS/HTTP `RuntimeExecutor` + 后台 `/tmp/agy_jobs/` + 零 Token `dist/colab-run.mjs` + `hub-secrets.json`（`0600`）多份 HF Token 静默注入 |

### 2. 双可见性 MCP 架构设计

<p align="center">
  <img src="./images/architecture-zh.png" width="100%" alt="Colab GPU 双可见性 MCP 架构图（中文版）" />
</p>

**严格的模型权限与前端权限隔离（`17` 个模型可见 Agent 工具 vs. `29` 个仅前端可见 UI 工具）**：
- **模型可见 Agent 工具（`colab_*`）**：`colab_open_panel`、`colab_status`、`colab_discover_ready_cards`、`colab_claim_card`、`colab_refresh_card_token`、`colab_release_card`、`colab_exec`、`colab_exec_logs`、`colab_files`、`colab_kernel`、`colab_race_start`、`colab_race_status`、`colab_race_stop`、`colab_task_create`、`colab_task_update`、`colab_task_list`、`colab_task_remove`。（其中 `colab_race_start` 强制要求传入 `owner`、用户确认 `userConfirmed: true`、显式指定卡型，支持跨进程互不重叠账号并行与可选 `maxAccounts` 上限，单次最多 `4` 张卡与 `30–900` 秒超时；`colab_claim_card` 支持批量 Fast-Path 认领 `1..4` 张卡并直出 `COLAB_CLI_CONFIG_DIR` 与 `colabRunCommand`；`colab_exec*` / `colab_files` / `colab_kernel` 直接在后端注入凭据并驱动卡内运行，永不回传明文 Token。）
- **仅前端 UI 可见工具（`app_*`，`visibility: ['app']`）**：完全隐藏在 Sidecar 面板上下文内，不占用 LLM 工具窗口，覆盖看板查询、配置热保存、多节点代理测速、OAuth 授权、凭据冻结/解冻（`app_account_set_frozen`）与删除（`app_account_remove`）、算力批次回填、手工抢停卡、Snooze、60s 后台保活开关（`app_set_keepalive`）、内置插件检查/升级（`app_check_update` / `app_apply_update`）以及 **`🤗 模型凭据` 多份 HF Token 管理**（`app_hub_get`、`app_hub_save_token`、`app_hub_delete_token`、`app_hub_verify_token`、`app_hub_save_settings`、`app_hub_sync_runtime`）。

<details>
<summary><strong>技术深潜：单会话多卡分片、跨进程多会话抢卡、60s 后台保活与防分脑持久化（点击展开）</strong></summary>

1. **多会话隔离并发抢卡、预留自动续期与 A100 隐式降级防护（`src/server/colab/racer.ts`）**：通过 `race-state.json` 跨进程同步占用账号（支持死进程 PID / TTL 自动回收）、按 `owner`/`raceId` 隔离停抢、按非 412 冷却与低活跃租约优选 `maxAccounts` 个账号，并在多卡抢卡获胜与清尾期间自动为先前已抢到的 `READY` 卡续期 120 秒专属预留；精准区分 `UPSTREAM_TIMEOUT` / 配额 / HTML 异常与 `NETWORK_ERROR`，实测 VRAM 拒收隐式降级的 `A100 40G` 与并发超抢尾卡。
2. **默认开启 60s 后台保活与凭据冻结闭环（`src/server/colab/keepalive.ts`、`auth.ts`）**：`KeepAliveManager` 在无前端面板时持续以 60 秒间隔发送 Colab TFE 保活心跳（幽灵卡默认豁免）；执行冻结（`app_account_set_frozen`）或删号（`app_account_remove`）时执行 Fail-Closed 在跑卡校验（仅网络/鉴权异常时支持 `force: true` 覆盖），冻结后实现零 Google API 轮询与保活/412 自动清理。
3. **多出口代理池隔离与凭据脱敏（`src/server/net/proxy-pool.ts` / `http.ts`）**：`per_account` 基于账号 ID 确定性哈希绑定同一出口 IP，单节点故障自动故障转移；`app_test_proxy_pool` 使用独立短生命周期分发器执行探针，不破坏现网长连接；所有含账密的代理 URL 均经过 `maskProxyUrl` 与 `scrubProxyCredentialsFromText` 脱敏。
4. **多信号防空烧、单任务多卡绑定保护与紧凑型资源条（`src/server/state/dashboard-cache.ts` / `colab/runtime.ts` / `tools/dashboard.ts`）**：兼容 `0..1` 与 `0..100` GPU 利用率及 RAM/磁盘双进度条；通过 `getActiveTaskBoundEndpoints` 将单任务绑定在 `assignedEndpoint`、`assignedEndpoints` 与 `running` 步骤上的所有卡纳入 `< 10m` 心跳防空烧/防幽灵保护，提前解绑已完成分片后立刻停止保护。
5. **跨进程文件锁、防分脑保护与分域异步锁（`src/server/state/file-lock.ts` / `store.ts` / `server/index.ts`）**：`leases`、`tasks`、`config`、`accounts`、`ledger`、`race-state`、`runtime-sessions`、`hub-secrets` 与历史 `sessions.json` 均通过异步互斥与跨进程 OS 文件锁序列化，并借助 `pruneMissingLeases` 的 `eligibleUpdatedAt` 宽限校验与 `DashboardCache` `mutationEpoch` 消除抢卡转待用分脑；每次看板响应附带 `protocolVersion: 3` 与 `serverBuildId` 进行热重载校验。
6. **原生 Jupyter 数据面执行与多份 HuggingFace 凭据隔离（`runtime-exec.ts`、`hub.ts`、`cli/colab-run.ts`、`ModelHubPage.tsx`）**：基于 Colab Runtime Proxy HTTP + `undici.WebSocket` 与 `runtime-sessions.json` 持久连接表，采用 `python`（`kernelId`）与伴生 `shell`（`shellKernelId`）双内核隔离、`waitSec` 长轮询 `/tmp/agy_jobs/<jobId>/` 后台日志、超过 1.5 MiB 自动分片 `/api/contents` 上传以及 `401`/`403` 自动续签单次重试；多份 HuggingFace Token 仅存于 `0o600` 权限的 `hub-secrets.json`，由 `🤗 模型凭据` 页面独占管理并支持 `/api/whoami-v2` 在线核验，在远端静默注入后经 `scrubSecretsFromText` 全链路脱敏，绝不回流至大模型上下文或 `dist/colab-run.mjs` 输出。

</details>

---

## 快速开始

> **环境要求**：**Node.js >= 22.0.0**，目前配合 **Google Antigravity** 使用（其他 Harness 提 Issue 即刻适配）。

### 方式 A：下载便携发布包（推荐 · 免 `npm install`）

1. 前往 [**GitHub Releases**](https://github.com/Gruu6y/Colab-GPU/releases/latest) 下载 `agy-colab-v1.3.4.zip`（Windows）或 `agy-colab-v1.3.4.tar.gz`（macOS / Linux），并核对 `SHA256SUMS.txt`。
2. 解压后进入 `agy-colab/` 目录执行：

```bash
node install-portable.mjs
```

3. 在 Antigravity 的 **Plugins Manager** 中开启 **`Colab GPU` (`agy-colab`)**（更新后开关重载一次），对 Agent 说 `"打开 Colab GPU 面板"` 或调用 `colab_open_panel`（单一全局面板入口）。

> **后续版本更新**：安装 `v1.1.0+` 后，可直接点击面板 **⚙ 设置 → ⬆ 插件更新** 一键校验并升级，或在终端运行 `node ~/.gemini/config/plugins/agy-colab/update-plugin.mjs`。

### 方式 B：从源码构建安装（开发者）

```bash
git clone https://github.com/Gruu6y/Colab-GPU.git
cd Colab-GPU

npm ci
npm run build
npm run install:plugin
```

`npm run install:plugin` 会自动安装至 `~/.gemini/config/plugins/agy-colab`（默认使用 symlink/junction 链接 `node_modules`，也可加 `-- --copy-deps` 独立复制生产依赖）。

### 想在其他 Harness 使用？（Claude Code / Cursor / Codex / Windsurf / Cline 等）

本插件目前**暂时只支持 Antigravity**。如果你希望它在其他 Harness 或 MCP 宿主中运行，欢迎直接 **[提交 Harness 适配 Issue](https://github.com/Gruu6y/Colab-GPU/issues/new?template=harness_request.yml)**，看到后会立刻跟进补齐支持！

---

## Agent 协作协议（`colab-agent-workflow` Skill）

插件自带 [`skills/colab-agent-workflow/SKILL.md`](../skills/colab-agent-workflow/SKILL.md) 规范，约束 Agent 安全用卡并支持单会话多卡并行：

1. **查卡、确认抢卡与服务端长轮询自动认领**：先调 `colab_status`（待用卡行直接输出 `COLAB_CLI_CONFIG_DIR`、`colabRunCommand` 与脱敏 `hubSummary`）找待用卡；无合适待用卡时，先征得用户确认再传入必填 `owner` 通过 `colab_race_start`（`userConfirmed: true`，上限 4 张，可选 `maxAccounts`，传 `waitSec: 45, autoClaim: true`）使用空闲未冻结账号抢卡 —— 服务端阻塞等待并在同一调用内原子认领获胜卡；仅在仍 `active` 时继续以 `colab_race_status`（`waitSec: 45`、`knownWonCount`、`autoClaim: true`）长轮询，**严禁**用定时器或 `sleep` 循环轮询（停抢需传入匹配的 `raceId`/`owner`）；未被 `autoClaim` 覆盖时再调 `colab_claim_card`（支持单卡或批量 Fast-Path 认领 `1..4` 张卡）。
2. **丢入只读任务池（单卡或多卡分片 + 强制 ETA）**：用户与 Agent 协商确定任务后，调用 `colab_task_create` 上报正数 `estimatedMinutes`、步骤清单及 `assignedEndpoint` 或多卡 `assignedEndpoints` / 步骤级 `assignedEndpoint`，并保存返回的零 Token `taskPingCommand`。
3. **直连执行、权重拉取与零 Token 进度上报**：短平快命令与后台长训练可通过 `colab_exec` / `colab_exec_logs` / `colab_files` / `colab_kernel` 直接在卡内执行；大包上传（`upload --tar`）、HF 权重拉取（`hf-pull`）与跟随日志优先交由零 Token `dist/colab-run.mjs`（支持 `--task-id <id>` 直接回写任务池，纯 OAuth 与老账号通用）；拉取 HuggingFace 私有/受限模型时传 `injectHfToken: true`（或指定 `hfTokenId`），由服务端从 **`🤗 模型凭据`** 静默注入，**严禁**将 `hf_*` Token 写入聊天或提示词。
4. **事件驱动更新、后台热续期与分片提前释放**：运行中的任务通过 `task-ping.mjs` 或 `colab-run.mjs --task-id` 在本地以 **0 LLM Token** 更新任务池；Agent 仅在真实状态跳变时调用 `colab_task_update`，**严禁**设置 5–8 分钟 LLM 定时心跳（ETA 感知防空烧已在 `estimatedFinishAt` 窗口内自动保护忙碌内核）；`proxyToken` 由后台自动续期（过期前约 15 分钟）并同步到 `runtime-sessions.json` / `sessions.json`，手动 `colab_refresh_card_token` 仅作兜底；多卡任务中先跑完的分片可立刻停卡并同步从 `assignedEndpoints` 移除。
5. **善始善终放卡/停卡**：任务完结先更新状态为 `done` / `failed` 并解绑全部卡位（一次 `task-ping.mjs --status done --progress 100 --clear-gpu` 即可），随后对各卡调用 `colab_release_card`（默认 `action: "stop"` 彻底停卡停费，确认 `stopped: true`）。

---

## 常见问题（FAQ）

- **现在支持哪些宿主 / Harness？**
  `v1.3.4` 当前暂时仅支持 **Google Antigravity**。由于核心服务遵循标准 MCP 协议，扩展适配难度很低 —— **只要有用户在 Issues 提出需要支持其他 Harness，就会立刻着手增加支持**。
- **HuggingFace Token 存在哪里、会不会泄露给大模型？**
  在 **`🤗 模型凭据`** 页面保存的 Token 仅写入 `${PLUGIN_DATA}/hub-secrets.json`（文件权限 `0o600`），仅由 `visibility: ['app']` 的 `app_hub_*` 工具读写。大模型侧只能看到 ID、备注名称及掩码预览（`hf_ab...xyz`），且所有 MCP 工具返回与 `colab-run.mjs` 输出均经过 `scrubSecretsFromText` 全量脱敏。
- **需要自己去 Google Cloud Console 申请 OAuth 凭据吗？**
  不需要。开箱即用 Cloud SDK 公共桌面端 OAuth + PKCE 流程；如需使用个人 GCP 凭据，可在 `mcp_config.json` 环境变量中设置 `AGY_COLAB_OAUTH_CLIENT_ID` 与 `AGY_COLAB_OAUTH_CLIENT_SECRET`。
- **更新插件或开关重载会导致已有卡位或账号丢失吗？**
  不会。账号凭据、卡位租约、算力账本、Snooze 与任务池数据全部保存在独立的 `plugin_data/agy-colab` 目录中，安装更新仅覆盖 `~/.gemini/config/plugins/agy-colab` 下的插件代码。

<details>
<summary><strong>常用 CLI 命令与目录结构（点击展开）</strong></summary>

```bash
npm run version:check    # 校验单版本 SSOT 在 package/清单/代码/文档间完全一致
npm run typecheck        # 分别对前端 UI 与后端 MCP Server 执行 TypeScript 校验
npm run build            # 构建单文件 UI 与 ESM Server
npm run test:gates       # 运行 5 项架构/安全/去演示/轻量化资产门禁
npm test                 # 运行全量单元测试与 MCP Stdio 冒烟测试
npm run install:plugin   # 安装到本机 Antigravity 插件目录
npm run update:plugin    # 检查并应用经过 SHA-256 校验的 GitHub Release 更新（支持 -- --check）
npm run package:release  # 打出免依赖便携 .zip / .tar.gz 发布包及 SHA256SUMS.txt
```

</details>

---

## 开源许可、衍生规范与引用

- **开源协议与归属声明（`GPL-3.0-only` + `NOTICE`）**：本项目（`Copyright (C) 2026 Gruu6y`）采用 **[GNU GPL v3.0](../LICENSE)** 开源，并附带第 7 条署名条款 **[`NOTICE`](../NOTICE)**；所有直接开源依赖清单见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)。任何二次分发或衍生作品须同样以 `GPL-3.0` 公开完整源码并保留原仓库署名链接。
- **安全反馈与贡献**：安全漏洞请通过 GitHub **Security Advisories** 私密提交（见 [`.github/SECURITY.md`](../.github/SECURITY.md)）；提交 PR 或提案前请先阅读 [`.github/CONTRIBUTING.md`](../.github/CONTRIBUTING.md) 与 [`ROADMAP.md`](./ROADMAP.md)。
