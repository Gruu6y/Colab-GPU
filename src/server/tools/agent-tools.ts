import path from 'node:path';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ColabApiClient, RefreshedProxyToken } from '../colab/api.js';
import type { AuthManager } from '../colab/auth.js';
import type { RaceManager } from '../colab/racer.js';
import type { DashboardCache } from '../state/dashboard-cache.js';
import { removeLegacySessionByEndpoint } from '../state/legacy-sync.js';
import type { PluginStore } from '../state/store.js';
import type { PluginUpdater } from '../updater/updater.js';
import { buildLiveDashboard } from './dashboard.js';

function inferVramGb(accelerator: string, machineShape: 'High-RAM' | 'Standard'): number {
  const upper = accelerator.toUpperCase();
  if (upper.includes('G4')) return 96;
  if (upper.includes('H100')) return 80;
  if (upper.includes('A100')) return machineShape === 'High-RAM' ? 80 : 40;
  if (upper.includes('L4')) return 24;
  return 16;
}

export function registerAgentTools(
  server: McpServer,
  appUri: string,
  store: PluginStore,
  auth: AuthManager,
  api: ColabApiClient,
  cache?: DashboardCache,
  racer?: RaceManager,
  serverBuildId?: string,
  updater?: PluginUpdater
): void {
  registerAppTool(
    server,
    'colab_open_panel',
    {
      title: 'Colab GPU',
      description:
        'Open or refresh the interactive Colab GPU monitor and control panel in the Antigravity side pane or global view.',
      inputSchema: {},
      _meta: {
        ui: { resourceUri: appUri },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Colab GPU' },
            { type: 'global', title: 'Colab GPU' },
          ],
        },
      },
    },
    async () => {
      const data = await buildLiveDashboard(store, auth, api, cache, racer, {
        serverBuildId,
        pluginVersion: updater?.getCurrentVersion(),
        updatePendingVersion: updater?.getAppliedVersion() ?? null,
      });
      const summary =
        data.accounts.length === 0
          ? 'Colab GPU 面板已打开（当前尚未导入或登录账号，可在面板中一键登录 Google 账号或导入本机账号）。'
          : `Colab GPU：${data.accounts.length} 个账号，总余额 ${data.totals.totalBalance.toFixed(2)} CU，活跃 GPU ${data.totals.activeRuntimeCount} 张（${data.totals.totalHourlyBurn.toFixed(2)} CU/hr）${data.totals.ghostCount > 0 ? `，⚠️ 发现 ${data.totals.ghostCount} 张幽灵卡！` : ''}。`;
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          ...data,
          activeRace: racer?.getSnapshot() ?? null,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_status',
    {
      title: 'Colab Status Summary',
      description: 'Get live CU balances, hourly burn rates, active GPUs, VRAM usage, and any [?] ghost GPUs across accounts.',
      inputSchema: {
        accountId: z.string().optional(),
      },
    },
    async (args) => {
      const data = await buildLiveDashboard(store, auth, api, cache, racer, { serverBuildId });
      const filterAccountId = args.accountId?.trim() || undefined;
      const filteredAccounts = filterAccountId
        ? data.accounts.filter((a) => a.id === filterAccountId)
        : data.accounts;
      const filteredRuntimes = filterAccountId
        ? data.runtimes.filter((r) => r.accountId === filterAccountId)
        : data.runtimes;
      const filteredAlerts = filterAccountId
        ? data.alerts.filter((al) => al.accountId === filterAccountId)
        : data.alerts;

      let totals = data.totals;
      if (filterAccountId) {
        let ghostCount = 0;
        let idleBurnCount = 0;
        let readyCount = 0;
        let inUseCount = 0;
        for (const rt of filteredRuntimes) {
          if (rt.isGhost) {
            ghostCount += 1;
          } else if (rt.idleReason && !rt.keepConfirmed) {
            idleBurnCount += 1;
          } else if (rt.leaseState === 'ready') {
            readyCount += 1;
          } else {
            inUseCount += 1;
          }
        }
        const totalBalance = filteredAccounts.reduce(
          (sum, a) => sum + (a.ccu?.currentBalance ?? 0),
          0
        );
        const totalHourlyBurn = filteredAccounts.reduce(
          (sum, a) => sum + (a.ccu?.consumptionRateHourly ?? 0),
          0
        );
        totals = {
          totalBalance: Math.round(totalBalance * 100) / 100,
          totalHourlyBurn: Math.round(totalHourlyBurn * 100) / 100,
          activeRuntimeCount: filteredRuntimes.length,
          readyCount,
          inUseCount,
          idleBurnCount,
          ghostCount,
        };
      }

      const lines: string[] = [];
      if (filteredAccounts.length === 0) {
        lines.push(
          filterAccountId && data.accounts.length > 0
            ? `Account "${filterAccountId}" not found.`
            : 'No Colab accounts configured yet. Open Colab GPU panel to sign in or import ~/.colab-accounts.'
        );
      } else {
        for (const a of filteredAccounts) {
          if (a.ccu) {
            lines.push(
              `- [${a.label}] (${a.email}): ${a.ccu.currentBalance.toFixed(2)} CU | ${a.ccu.consumptionRateHourly.toFixed(2)} CU/hr | active=${a.ccu.assignmentsCount}`
            );
          } else {
            lines.push(`- [${a.label}] (${a.email}): ERROR ${a.error || 'unknown'}`);
          }
        }
      }
      if (filteredRuntimes.length > 0) {
        lines.push('Active runtimes:');
        for (const r of filteredRuntimes) {
          const vram =
            r.resources?.vramUsedGb != null && r.resources?.vramTotalGb != null
              ? `VRAM ${r.resources.vramUsedGb}/${r.resources.vramTotalGb} GB, GPU ${r.resources.gpuUtilPct ?? '?'}%`
              : 'VRAM probing unavailable';
          const readyTag = r.leaseState === 'ready' ? ' [READY/待用]' : '';
          lines.push(
            `  * ${r.sessionName} (${r.accelerator} ${r.machineShape}, ${r.region}) [${r.accountLabel}] -> ${vram}${readyTag}${r.isGhost ? ' [GHOST]' : ''}`
          );
        }
        const readyCount = filteredRuntimes.filter((r) => r.leaseState === 'ready').length;
        if (readyCount > 0) {
          lines.push(
            `Ready (待用) cards: ${readyCount} available for Agent claim via colab_discover_ready_cards / colab_claim_card.`
          );
        }
      }

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: {
          accounts: filteredAccounts,
          runtimes: filteredRuntimes,
          alerts: filteredAlerts,
          totals,
          fetchedAt: data.fetchedAt,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_discover_ready_cards',
    {
      title: 'Discover Ready Colab GPUs',
      description:
        'List active Colab GPUs in READY (待用) state that are pre-allocated and available for an Agent to claim and run tasks on.',
      inputSchema: {
        minVramGb: z.number().optional(),
        accountId: z.string().optional(),
      },
    },
    async (args) => {
      const data = await buildLiveDashboard(store, auth, api, cache, racer, {
        force: true,
        serverBuildId,
      });
      const [metas, leases] = await Promise.all([store.listAccounts(), store.getLeases()]);
      const metaById = new Map(metas.map((m) => [m.id, m]));

      const readyCards = data.runtimes
        .filter((r) => {
          if (r.leaseState !== 'ready') return false;
          if (args.accountId && r.accountId !== args.accountId) return false;
          const vram = r.resources?.vramTotalGb ?? leases[r.endpoint]?.vramGb ?? inferVramGb(r.accelerator, r.machineShape);
          if (typeof args.minVramGb === 'number' && vram < args.minVramGb) return false;
          return true;
        })
        .map((r) => {
          const meta = metaById.get(r.accountId);
          const legacyConfigDir = meta?.legacySessionsPath ? path.dirname(meta.legacySessionsPath) : null;
          const vramTotalGb =
            r.resources?.vramTotalGb ?? leases[r.endpoint]?.vramGb ?? inferVramGb(r.accelerator, r.machineShape);
          return {
            endpoint: r.endpoint,
            sessionName: r.sessionName,
            accountId: r.accountId,
            accountLabel: r.accountLabel,
            accountEmail: r.accountEmail,
            accelerator: r.accelerator,
            machineShape: r.machineShape,
            vramTotalGb,
            region: r.region,
            proxyUrl: r.proxyUrl,
            tokenExpiresInSeconds: r.tokenExpiresInSeconds,
            legacyConfigDir,
            cliHint: legacyConfigDir
              ? `COLAB_CLI_CONFIG_DIR="${legacyConfigDir}" colab run -s ${r.sessionName} ...`
              : null,
          };
        });

      const lines =
        readyCards.length === 0
          ? ['当前没有处于 READY（待用）状态的 Colab GPU。可在 Colab GPU 面板点击「⚡ 抢卡」按显存梯度抢卡，或直接申请新卡。']
          : readyCards.map(
              (c) =>
                `- [${c.sessionName}] ${c.accelerator} (${c.vramTotalGb}GB, ${c.region}) | account=${c.accountLabel} | endpoint=${c.endpoint}${c.legacyConfigDir ? ` | COLAB_CLI_CONFIG_DIR=${c.legacyConfigDir}` : ''}`
            );

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: {
          readyCards,
          count: readyCards.length,
          fetchedAt: data.fetchedAt,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_claim_card',
    {
      title: 'Claim Ready Colab GPU',
      description:
        'Atomically claim a READY (待用) Colab GPU card for an Agent task, marking it in_use and returning its connection details (sessionName, endpoint, proxyUrl, proxyToken, legacyConfigDir).',
      inputSchema: {
        endpoint: z.string().optional(),
        sessionName: z.string().optional(),
        minVramGb: z.number().optional(),
        owner: z.string(),
        note: z.string().optional(),
      },
    },
    async (args) => {
      const data = await buildLiveDashboard(store, auth, api, cache, racer, {
        force: true,
        serverBuildId,
      });
      const leases = await store.getLeases();
      const readyRuntimes = data.runtimes.filter((r) => r.leaseState === 'ready');

      const isExplicitTarget = Boolean(args.endpoint || args.sessionName);
      let candidates = args.endpoint
        ? readyRuntimes.filter((r) => r.endpoint === args.endpoint)
        : args.sessionName
          ? readyRuntimes.filter((r) => r.sessionName === args.sessionName)
          : [];

      if (!isExplicitTarget) {
        const minVram = typeof args.minVramGb === 'number' ? args.minVramGb : 0;
        candidates = readyRuntimes
          .map((r) => ({
            runtime: r,
            vram:
              r.resources?.vramTotalGb ??
              leases[r.endpoint]?.vramGb ??
              inferVramGb(r.accelerator, r.machineShape),
          }))
          .filter((x) => x.vram >= minVram)
          .sort((a, b) => a.vram - b.vram)
          .map((x) => x.runtime);
      }

      if (candidates.length === 0) {
        throw new Error('没有找到匹配的待用 (READY) Colab GPU，请先调用 colab_discover_ready_cards 查看可用卡。');
      }

      let lastErr: unknown = null;
      for (const target of candidates) {
        const assignments = await api.listAssignments(target.accountId);
        const liveAssignment = assignments.find((a) => a.endpoint === target.endpoint);
        if (!liveAssignment) {
          await store.removeLease(target.endpoint);
          cache?.invalidateAll();
          lastErr = new Error(`目标显卡已不在远端存活 (${target.endpoint})，请重新发现其他待用卡。`);
          if (isExplicitTarget) throw lastErr;
          continue;
        }

        const vramTotalGb =
          target.resources?.vramTotalGb ??
          leases[target.endpoint]?.vramGb ??
          inferVramGb(target.accelerator, target.machineShape);

        try {
          await store.claimReadyCard(target.endpoint, args.owner, args.note, {
            sessionName: target.sessionName,
            accountId: target.accountId,
            accelerator: target.accelerator,
            machineShape: target.machineShape,
            vramGb: vramTotalGb,
          });
        } catch (err) {
          lastErr = err;
          if (isExplicitTarget) throw err;
          continue;
        }

        cache?.invalidateAll();

        const meta = await store.getAccountMeta(target.accountId);
        const legacyConfigDir = meta?.legacySessionsPath ? path.dirname(meta.legacySessionsPath) : null;
        const card = {
          endpoint: target.endpoint,
          sessionName: target.sessionName,
          accountId: target.accountId,
          accountLabel: target.accountLabel,
          accelerator: target.accelerator,
          machineShape: target.machineShape,
          vramTotalGb,
          region: target.region,
          proxyUrl: liveAssignment.runtimeProxyInfo?.url || target.proxyUrl,
          proxyToken: liveAssignment.runtimeProxyInfo?.token || '',
          tokenExpiresInSeconds: Number(
            liveAssignment.runtimeProxyInfo?.tokenExpiresInSeconds ?? target.tokenExpiresInSeconds ?? 0
          ),
          legacyConfigDir,
          owner: args.owner.trim(),
        };

        return {
          content: [
            {
              type: 'text',
              text: `已认领待用卡 [${card.sessionName}] (${card.accelerator} ${card.vramTotalGb}GB · ${card.accountLabel}) -> 归属「${card.owner}」`,
            },
          ],
          structuredContent: { card } as unknown as Record<string, unknown>,
        };
      }

      throw lastErr instanceof Error
        ? lastErr
        : new Error('没有找到可用的待用 (READY) Colab GPU，请重试。');
    }
  );

  server.registerTool(
    'colab_refresh_card_token',
    {
      title: 'Refresh Colab Runtime Proxy Token',
      description:
        'Refresh the runtime proxy token for an active Colab GPU endpoint so long-running Agent sessions (>60m) can renew tokens seamlessly.',
      inputSchema: {
        endpoint: z.string().min(1),
        accountId: z.string().optional(),
      },
    },
    async (args) => {
      const endpoint = args.endpoint.trim();
      if (!endpoint) {
        throw new Error('endpoint 不能为空');
      }

      const explicitAccountId = args.accountId?.trim() || undefined;
      let refreshed: RefreshedProxyToken | null = null;

      if (explicitAccountId) {
        refreshed = await api.refreshRuntimeProxyToken(explicitAccountId, endpoint);
      } else {
        const leases = await store.getLeases();
        const leaseAccountId = leases[endpoint]?.accountId;
        if (leaseAccountId) {
          refreshed = await api.refreshRuntimeProxyToken(leaseAccountId, endpoint).catch(() => null);
        }
        if (!refreshed) {
          const metas = await store.listAccounts();
          for (const m of metas) {
            if (m.id === leaseAccountId) continue;
            const candidate = await api.refreshRuntimeProxyToken(m.id, endpoint).catch(() => null);
            if (candidate) {
              refreshed = candidate;
              break;
            }
          }
        }
      }

      if (!refreshed) {
        throw new Error(
          explicitAccountId
            ? `账号 ${explicitAccountId} 下未找到活跃显卡或无法刷新代理令牌: ${endpoint}`
            : `未在任何账号下找到活跃显卡: ${endpoint}`
        );
      }

      return {
        content: [
          {
            type: 'text',
            text: `已刷新 ${refreshed.endpoint} (${refreshed.accountId}) 的代理令牌（有效期约 ${refreshed.tokenExpiresInSeconds}s）`,
          },
        ],
        structuredContent: {
          endpoint: refreshed.endpoint,
          accountId: refreshed.accountId,
          proxyUrl: refreshed.proxyUrl,
          proxyToken: refreshed.proxyToken,
          tokenExpiresInSeconds: refreshed.tokenExpiresInSeconds,
          refreshedAt: refreshed.refreshedAt,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_release_card',
    {
      title: 'Release or Stop Colab GPU',
      description:
        'Release a claimed Colab GPU card either back to READY (待用) standby pool for another Agent or stop/unassign it completely.',
      inputSchema: {
        endpoint: z.string(),
        action: z.enum(['ready', 'stop']).optional(),
      },
    },
    async (args) => {
      const action = args.action ?? 'ready';
      if (action === 'ready') {
        const updated = await store.releaseCardToReady(args.endpoint);
        cache?.invalidateAll();
        if (!updated) {
          throw new Error(`未找到该显卡租约记录: ${args.endpoint}`);
        }
        return {
          content: [{ type: 'text', text: `已将 ${args.endpoint} 放回 READY（待用）池` }],
          structuredContent: { endpoint: args.endpoint, lease: updated } as unknown as Record<string, unknown>,
        };
      }

      const leases = await store.getLeases();
      let accountId = leases[args.endpoint]?.accountId;
      if (!accountId) {
        const metas = await store.listAccounts();
        for (const m of metas) {
          const active = await api.listAssignments(m.id).catch(() => []);
          if (active.some((a) => a.endpoint === args.endpoint)) {
            accountId = m.id;
            break;
          }
        }
      }
      if (!accountId) {
        throw new Error(`未在任何账号下找到活跃显卡: ${args.endpoint}`);
      }

      const stopped = await api.stopAndVerify(accountId, args.endpoint);
      if (stopped.stopped) {
        await store.removeLease(args.endpoint);
        const meta = await store.getAccountMeta(accountId);
        if (meta?.legacySessionsPath) {
          removeLegacySessionByEndpoint(meta.legacySessionsPath, args.endpoint);
        }
      }
      cache?.invalidateEndpoint(args.endpoint);
      cache?.invalidateAccount(accountId);
      cache?.invalidateAll();

      return {
        content: [
          {
            type: 'text',
            text: stopped.stopped
              ? `已停机并释放 ${args.endpoint}（剩余 ${stopped.remainingCount} 张卡）`
              : `停机核验未归零: ${args.endpoint}`,
          },
        ],
        structuredContent: stopped as unknown as Record<string, unknown>,
      };
    }
  );

  const taskStatusSchema = z.enum(['queued', 'running', 'done', 'failed']);
  const stepStatusSchema = z.enum(['pending', 'running', 'done', 'failed']);

  const taskStepInputSchema = z.object({
    id: z.string().optional(),
    name: z.string().min(1),
    status: stepStatusSchema.optional(),
    note: z.string().optional(),
    minVramGb: z.number().positive().optional(),
    assignedGpu: z.string().optional(),
    estMinutes: z.number().positive().optional(),
  });

  const stepPatchSchema = z.object({
    id: z.string().optional(),
    index: z.number().int().min(0).optional(),
    name: z.string().optional(),
    status: stepStatusSchema.optional(),
    note: z.string().optional(),
    assignedGpu: z.string().optional(),
    estMinutes: z.number().positive().optional(),
  });

  const formatTaskEtaLabel = (task: { estimatedMinutes?: number; estimatedFinishAt?: string }): string => {
    const parts: string[] = [];
    if (task.estimatedMinutes !== undefined) parts.push(`预计 ${task.estimatedMinutes}m`);
    if (task.estimatedFinishAt) parts.push(`ETA ${task.estimatedFinishAt}`);
    return parts.length > 0 ? ` | ${parts.join(' · ')}` : '';
  };

  server.registerTool(
    'colab_task_create',
    {
      title: 'Add Task to Colab Task Pool',
      description:
        'Drop a negotiated task agreed between the user and Agent into the Colab Task Pool for read-only progress display in the panel. REQUIRED: You MUST report estimatedMinutes (positive estimated total duration in minutes) and optionally estimatedFinishAt (ISO 8601). Passing an existing id updates that task.',
      inputSchema: {
        id: z.string().optional(),
        title: z.string().min(1),
        summary: z.string().optional(),
        sourceAgent: z.string().optional(),
        status: taskStatusSchema.optional(),
        progress: z.number().min(0).max(100).optional(),
        statusText: z.string().optional(),
        assignedEndpoint: z.string().optional(),
        assignedGpu: z.string().optional(),
        accountLabel: z.string().optional(),
        estimatedMinutes: z
          .number()
          .positive()
          .describe('REQUIRED: Agent-estimated total duration in minutes (must be > 0).'),
        estimatedFinishAt: z
          .string()
          .optional()
          .describe('Optional ISO 8601 timestamp overriding calculated completion time.'),
        steps: z.array(taskStepInputSchema).optional(),
      },
    },
    async (args) => {
      const task = await store.upsertTask(args);
      return {
        content: [
          {
            type: 'text',
            text: `已写入任务池: [${task.id}] ${task.title} (${task.status}, ${task.progress}%${formatTaskEtaLabel(task)})`,
          },
        ],
        structuredContent: { task } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_task_update',
    {
      title: 'Update Colab Task Pool Progress',
      description:
        'Update progress, status, live statusText, ETA (estimatedMinutes = updated remaining minutes from now, recalculating estimatedFinishAt when running; or pass exact ISO 8601 estimatedFinishAt), bound GPU info, or individual step statuses for a task already in the Colab Task Pool.',
      inputSchema: {
        id: z.string().min(1),
        title: z.string().optional(),
        summary: z.string().optional(),
        sourceAgent: z.string().optional(),
        status: taskStatusSchema.optional(),
        progress: z.number().min(0).max(100).optional(),
        statusText: z.string().optional(),
        assignedEndpoint: z.string().nullable().optional(),
        assignedGpu: z.string().nullable().optional(),
        accountLabel: z.string().nullable().optional(),
        estimatedMinutes: z
          .number()
          .positive()
          .optional()
          .describe(
            'Updated remaining duration in minutes from now (recalculates estimatedFinishAt when running); or provide exact ISO 8601 estimatedFinishAt.'
          ),
        estimatedFinishAt: z
          .string()
          .optional()
          .describe('Exact ISO 8601 expected completion timestamp (overrides estimatedMinutes calculation).'),
        steps: z.array(taskStepInputSchema).optional(),
        stepUpdates: z.array(stepPatchSchema).optional(),
      },
    },
    async (args) => {
      const { id, ...patch } = args;
      const task = await store.updateTask(id, patch);
      if (!task) {
        throw new Error(`未找到任务: ${id}`);
      }
      return {
        content: [
          {
            type: 'text',
            text: `已更新任务 [${task.id}] ${task.title} -> ${task.status} (${task.progress}%)${formatTaskEtaLabel(task)}${task.statusText ? ` · ${task.statusText}` : ''}`,
          },
        ],
        structuredContent: { task } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_task_list',
    {
      title: 'List Colab Task Pool',
      description: 'List tasks currently tracked in the Colab Task Pool, optionally filtered by status.',
      inputSchema: {
        status: taskStatusSchema.optional(),
      },
    },
    async (args) => {
      const tasks = await store.listTasks(args?.status);
      const summary =
        tasks.length === 0
          ? '任务池当前为空。'
          : tasks
              .map(
                (t) =>
                  `- [${t.id}] ${t.title} | ${t.status} (${t.progress}%)${formatTaskEtaLabel(t)}${t.assignedGpu ? ` | ${t.assignedGpu}` : ''}${t.statusText ? ` | ${t.statusText}` : ''}`
              )
              .join('\n');
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: { tasks } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_task_remove',
    {
      title: 'Remove Task from Colab Task Pool',
      description: 'Remove a cancelled or obsolete task from the Colab Task Pool by id.',
      inputSchema: {
        id: z.string().min(1),
      },
    },
    async (args) => {
      const removed = await store.removeTask(args.id);
      return {
        content: [
          {
            type: 'text',
            text: removed ? `已从任务池移除任务 ${args.id}` : `任务池中未找到 ${args.id}`,
          },
        ],
        structuredContent: { removed, id: args.id } as unknown as Record<string, unknown>,
      };
    }
  );
}
