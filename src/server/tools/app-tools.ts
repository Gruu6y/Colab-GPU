import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ColabApiClient, ListedAssignment } from '../colab/api.js';
import type { AuthManager } from '../colab/auth.js';
import type { KeepAliveManager } from '../colab/keepalive.js';
import { stopKeepAliveDaemon } from '../colab/keepalive-daemon.js';
import { createRaceNotifier, type RaceNotifier } from '../colab/notifier.js';
import { verifyHfToken, type VerifyHfTokenResult } from '../colab/hub.js';
import type { RaceJobSnapshot, RaceManager } from '../colab/racer.js';
import type { RuntimeExecutor } from '../colab/runtime-exec.js';
import { testProxyConnectivity } from '../net/http.js';
import {
  globalProxyPool,
  LEGACY_DEFAULT_NODE_ID,
  normalizeProxyPoolNodes,
  scrubSecretsFromText,
  validateProxyUrl,
  type ProxyNodeConfig,
} from '../net/proxy-pool.js';
import type { DashboardCache } from '../state/dashboard-cache.js';
import {
  importLegacyAccount,
  removeLegacySessionByEndpointAsync,
  scanLegacyAccounts,
} from '../state/legacy-sync.js';
import type { HfTokenPublicView, LeaseEntry, PluginConfig, PluginStore } from '../state/store.js';
import type { PluginUpdater } from '../updater/updater.js';
import {
  buildAdoptedSessionName,
  findLiveAssignmentForEndpoint,
  isGenericSessionName,
  persistAdoptedRuntimeSession,
} from './adopt.js';
import { buildLiveDashboard } from './dashboard.js';

const proxyNodeInputSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  url: z.string(),
  enabled: z.boolean().optional(),
});

const proxyPoolStrategySchema = z.enum(['per_account', 'fastest', 'round_robin']);

function getVisibleRacesSafe(racer?: RaceManager): RaceJobSnapshot[] {
  if (!racer) return [];
  const ext = racer as Partial<RaceManager>;
  if (typeof ext.getVisibleSnapshots === 'function') {
    return ext.getVisibleSnapshots();
  }
  const snap = racer.getSnapshot();
  return snap ? [snap] : [];
}

function hasProxyRoutingChanged(prev: PluginConfig, next: PluginConfig): boolean {
  if (prev.proxyEnabled !== next.proxyEnabled) return true;
  if (prev.proxyUrl !== next.proxyUrl) return true;
  if (prev.proxyPoolStrategy !== next.proxyPoolStrategy) return true;
  if (prev.proxyPool.length !== next.proxyPool.length) return true;
  for (let i = 0; i < prev.proxyPool.length; i += 1) {
    const a = prev.proxyPool[i];
    const b = next.proxyPool[i];
    if (a.id !== b.id || a.url !== b.url || a.enabled !== b.enabled || a.name !== b.name) {
      return true;
    }
  }
  return false;
}

function proxyPoolsMatch(
  incoming: Array<{ id?: string; name?: string; url: string; enabled?: boolean }>,
  saved: ProxyNodeConfig[]
): boolean {
  if (incoming.length !== saved.length) return false;
  for (let i = 0; i < incoming.length; i += 1) {
    const raw = incoming[i];
    const s = saved[i];
    const check = validateProxyUrl(raw.url);
    if (!check.ok || check.normalized !== s.url) return false;
    const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true;
    if (enabled !== s.enabled) return false;
    if (raw.id && raw.id.trim() && raw.id.trim() !== s.id) return false;
  }
  return true;
}

export function registerAppOnlyTools(
  server: McpServer,
  appUri: string,
  store: PluginStore,
  auth: AuthManager,
  api: ColabApiClient,
  cache?: DashboardCache,
  racer?: RaceManager,
  serverBuildId?: string,
  updater?: PluginUpdater,
  keepAlive?: KeepAliveManager,
  executor?: RuntimeExecutor,
  notifier?: RaceNotifier
): void {
  const appMeta = {
    ui: {
      resourceUri: appUri,
      visibility: ['app'] as ('app' | 'model')[],
    },
  };

  const syncProxyAffinityAccounts = async (): Promise<void> => {
    const accounts = await store.listAccounts().catch(() => []);
    globalProxyPool.setAffinityAccounts(accounts.filter((a) => !a.frozen).map((a) => a.id));
  };

  registerAppTool(
    server,
    'app_get_dashboard',
    {
      title: 'Get Colab Dashboard State',
      description: 'Aggregated dashboard state for the Colab GPU UI.',
      inputSchema: {
        localOnly: z.boolean().optional(),
        background: z.boolean().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const data = await buildLiveDashboard(store, auth, api, cache, racer, {
        localOnly: Boolean(args?.localOnly),
        serverBuildId,
        pluginVersion: updater?.getCurrentVersion(),
        updatePendingVersion: updater?.getAppliedVersion() ?? null,
        keepAlive,
      });
      return {
        content: [{ type: 'text', text: `Live dashboard: ${data.accounts.length} accounts, ${data.runtimes.length} runtimes` }],
        structuredContent: {
          ...data,
          activeRace: racer?.getSnapshot() ?? null,
          activeRaces: getVisibleRacesSafe(racer),
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_refresh_dashboard',
    {
      title: 'Force Refresh Colab Dashboard State',
      description: 'Force a fresh aggregated dashboard fetch bypassing the 3-second cooldown cache.',
      inputSchema: {},
      _meta: appMeta,
    },
    async () => {
      const data = await buildLiveDashboard(store, auth, api, cache, racer, {
        force: true,
        serverBuildId,
        pluginVersion: updater?.getCurrentVersion(),
        updatePendingVersion: updater?.getAppliedVersion() ?? null,
        keepAlive,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Live dashboard refreshed: ${data.accounts.length} accounts, ${data.runtimes.length} runtimes`,
          },
        ],
        structuredContent: {
          ...data,
          activeRace: racer?.getSnapshot() ?? null,
          activeRaces: getVisibleRacesSafe(racer),
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_set_config',
    {
      title: 'Update Plugin Config',
      description: 'Persist proxy pool, UI mode, and guardrail settings immediately.',
      inputSchema: {
        proxyUrl: z.string().optional(),
        proxyEnabled: z.boolean().optional(),
        proxyPool: z.array(proxyNodeInputSchema).optional(),
        proxyPoolStrategy: proxyPoolStrategySchema.optional(),
        pollIntervalSec: z.number().optional(),
        idleAlertMinutes: z.number().optional(),
        defaultKeepAlive: z.boolean().optional(),
        persistentKeepAlive: z.boolean().optional(),
        kernelKeepAlive: z.boolean().optional(),
        defaultStrategy: z.enum(['worry_free', 'economy']).optional(),
        defaultUrgency: z.enum(['urgent', 'normal', 'relaxed']).optional(),
        raceNotifyDesktop: z.boolean().optional(),
        raceNotifySound: z.boolean().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const prevConfig = await store.getConfig();
      const { proxyPool: rawProxyPool, ...restArgs } = args;
      const normalizedPool =
        rawProxyPool !== undefined
          ? normalizeProxyPoolNodes(rawProxyPool, { strict: true })
          : undefined;
      const config = await store.updateConfig({
        ...restArgs,
        ...(normalizedPool !== undefined ? { proxyPool: normalizedPool } : {}),
      });
      if (args.proxyEnabled === false) {
        globalProxyPool.recycleNode();
      }
      if (args.persistentKeepAlive === false) {
        void stopKeepAliveDaemon({ store }).catch(() => {});
      }
      keepAlive?.applyConfig({
        defaultKeepAlive: config.defaultKeepAlive,
        persistentKeepAlive: config.persistentKeepAlive,
        kernelKeepAlive: config.kernelKeepAlive,
      });
      if (hasProxyRoutingChanged(prevConfig, config)) {
        cache?.invalidateAll();
      }
      const proxyPoolStatus = globalProxyPool.getSnapshot(config);
      return {
        content: [{ type: 'text', text: 'Config saved.' }],
        structuredContent: { config, proxyPoolStatus } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_test_proxy_pool',
    {
      title: 'Probe Proxy Pool Health',
      description: 'Probe all proxy pool nodes concurrently via isolated ephemeral proxy agents.',
      inputSchema: {
        proxyEnabled: z.boolean().optional(),
        proxyUrl: z.string().optional(),
        proxyPool: z.array(proxyNodeInputSchema).optional(),
        proxyPoolStrategy: proxyPoolStrategySchema.optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const current = await store.getConfig();
      const enabled = typeof args.proxyEnabled === 'boolean' ? args.proxyEnabled : current.proxyEnabled;
      const strategy = args.proxyPoolStrategy ?? current.proxyPoolStrategy;
      const proxyUrl = typeof args.proxyUrl === 'string' ? args.proxyUrl.trim() : current.proxyUrl;

      let overrideNodes: ProxyNodeConfig[] | undefined;
      if (args.proxyPool !== undefined) {
        if (args.proxyPool.length > 0) {
          const matchesSaved =
            proxyPoolsMatch(args.proxyPool, current.proxyPool) &&
            proxyUrl === current.proxyUrl &&
            enabled === current.proxyEnabled;
          if (!matchesSaved) {
            overrideNodes = args.proxyPool.map((n, idx) => ({
              id: n.id?.trim() || `draft-${idx + 1}`,
              name: n.name?.trim() || '',
              url: n.url,
              enabled: typeof n.enabled === 'boolean' ? n.enabled : true,
            }));
          }
        } else if (proxyUrl && (proxyUrl !== current.proxyUrl || current.proxyPool.length > 0)) {
          overrideNodes = [
            {
              id: LEGACY_DEFAULT_NODE_ID,
              name: '默认代理',
              url: proxyUrl,
              enabled: true,
            },
          ];
        } else if (current.proxyPool.length > 0 && !proxyUrl) {
          overrideNodes = [];
        }
      } else if (args.proxyUrl !== undefined && proxyUrl !== current.proxyUrl && current.proxyPool.length === 0) {
        overrideNodes = proxyUrl
          ? [
              {
                id: LEGACY_DEFAULT_NODE_ID,
                name: '默认代理',
                url: proxyUrl,
                enabled: true,
              },
            ]
          : [];
      }

      const probeConfig = {
        proxyEnabled: enabled,
        proxyUrl,
        proxyPool: current.proxyPool,
        proxyPoolStrategy: strategy,
      };
      const result = await globalProxyPool.probeProxyPool(probeConfig, overrideNodes);
      const enabledCount = result.nodes.filter((n) => n.enabled).length;

      return {
        content: [
          {
            type: 'text',
            text: `代理池测速完成：${result.healthyCount}/${result.totalCount} 节点健康`,
          },
        ],
        structuredContent: {
          nodes: result.nodes,
          healthyCount: result.healthyCount,
          enabledCount,
          totalCount: result.totalCount,
          strategy,
          enabled,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_test_proxy',
    {
      title: 'Test Proxy Connectivity',
      description: 'Probe Google OAuth2, Colab /tun/m, and Colab Public API (v1beta) latency via an isolated ephemeral proxy agent.',
      inputSchema: {
        proxyUrl: z.string().optional(),
        proxyEnabled: z.boolean().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const current = await store.getConfig();
      const proxyEnabled =
        typeof args.proxyEnabled === 'boolean' ? args.proxyEnabled : current.proxyEnabled;
      const rawProxyUrl = typeof args.proxyUrl === 'string' ? args.proxyUrl.trim() : current.proxyUrl;
      let normalizedProxyUrl = rawProxyUrl;
      if (proxyEnabled && rawProxyUrl) {
        const validation = validateProxyUrl(rawProxyUrl);
        if (!validation.ok) {
          throw new Error(validation.error);
        }
        normalizedProxyUrl = validation.normalized;
      }
      const target = {
        proxyUrl: normalizedProxyUrl,
        proxyEnabled,
        proxyPool: current.proxyPool,
        proxyPoolStrategy: current.proxyPoolStrategy,
      };
      const report = await testProxyConnectivity(target);
      return {
        content: [{ type: 'text', text: report.overallOk ? 'Proxy reachable' : 'Proxy probe failed' }],
        structuredContent: { report } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_oauth_start',
    {
      title: 'Start Google OAuth Login',
      description: 'Generate PKCE Google OAuth authorization URL without GCP console setup.',
      inputSchema: {},
      _meta: appMeta,
    },
    async () => {
      const session = auth.startOAuthLogin();
      return {
        content: [{ type: 'text', text: session.authUrl }],
        structuredContent: session as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_oauth_complete',
    {
      title: 'Complete Google OAuth Login',
      description: 'Exchange pasted authorization code for isolated credentials and verify CCU balance.',
      inputSchema: {
        loginId: z.string(),
        code: z.string(),
        label: z.string().optional(),
        note: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const account = await auth.completeOAuthLogin(args);
      await syncProxyAffinityAccounts();
      cache?.invalidateAccount(account.id);
      const ccu = await api.getCcuInfo(account.id).catch(() => null);
      return {
        content: [{ type: 'text', text: `Logged in ${account.email}` }],
        structuredContent: { account, ccu } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_legacy_scan',
    {
      title: 'Scan Legacy Colab Accounts',
      description: 'Discover existing ~/.colab-accounts and ~/.colab-cinema ADC credentials.',
      inputSchema: {},
      _meta: appMeta,
    },
    async () => {
      const existing = await store.listAccounts();
      const discovered = scanLegacyAccounts(existing);
      return {
        content: [{ type: 'text', text: `Found ${discovered.length} legacy account(s)` }],
        structuredContent: { discovered } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_legacy_import',
    {
      title: 'Import Legacy Colab Account',
      description: 'Import an existing isolated ADC account folder into agy-colab.',
      inputSchema: {
        dirPath: z.string(),
        label: z.string().optional(),
        note: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const account = await importLegacyAccount(store, auth, args);
      await syncProxyAffinityAccounts();
      cache?.invalidateAccount(account.id);
      const ccu = await api.getCcuInfo(account.id).catch(() => null);
      return {
        content: [{ type: 'text', text: `Imported ${account.label}` }],
        structuredContent: { account, ccu } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_account_update',
    {
      title: 'Update Account Metadata',
      description: 'Update account display label, tier tag, personal note, or silent Drive auto-mount setting.',
      inputSchema: {
        accountId: z.string(),
        label: z.string().optional(),
        note: z.string().optional(),
        tierTag: z.string().optional(),
        autoMountDrive: z.boolean().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const account = await store.updateAccountMeta(args.accountId, {
        label: args.label,
        note: args.note,
        tierTag: args.tierTag,
        autoMountDrive: args.autoMountDrive,
      });
      if (!account) {
        throw new Error(`账号不存在: ${args.accountId}`);
      }
      return {
        content: [{ type: 'text', text: `Updated ${account.label}` }],
        structuredContent: { account } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_account_set_frozen',
    {
      title: 'Freeze or Unfreeze Account',
      description:
        'Freeze or unfreeze an account credential in agy-colab (fail-closed on freeze if active GPU exists or live check fails unless force=true).',
      inputSchema: {
        accountId: z.string().min(1),
        frozen: z.boolean(),
        force: z.boolean().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const existing = await store.getAccountMeta(args.accountId);
      if (!existing) {
        throw new Error(`账号不存在: ${args.accountId}`);
      }

      if (args.frozen) {
        if (existing.frozen) {
          keepAlive?.untrackAccount(args.accountId);
          auth.invalidateToken(args.accountId);
          cache?.invalidateAccount(args.accountId);
          await racer?.clearRateLimitedAccount?.(args.accountId);
          return {
            content: [{ type: 'text', text: `Frozen ${existing.label}` }],
            structuredContent: { account: existing } as unknown as Record<string, unknown>,
          };
        }
        if (racer?.isRunning()) {
          throw new Error('当前有抢卡任务运行中，请先停止抢卡后再冻结该凭据');
        }

        const force = Boolean(args.force);
        let active: ListedAssignment[] | null = null;
        try {
          active = await api.listAssignments(args.accountId);
        } catch (err) {
          if (!force) {
            const detail = err instanceof Error ? err.message : String(err || '未知错误');
            throw new Error(
              `无法核验该账号是否有在跑 GPU（网络/授权异常），已中止冻结；若确认无活跃卡请传入 force: true（原因：${detail}）`
            );
          }
        }
        if (active && active.length > 0) {
          throw new Error(`该账号仍有 ${active.length} 张活跃 GPU 运行中，已锁定禁止冻结，请先停机！`);
        }

        const account = await store.setAccountFrozen(args.accountId, true);
        if (!account) {
          throw new Error(`账号不存在: ${args.accountId}`);
        }
        await store.pruneMissingLeases(args.accountId, new Set());
        await syncProxyAffinityAccounts();
        keepAlive?.untrackAccount(args.accountId);
        auth.invalidateToken(args.accountId);
        cache?.invalidateAccount(args.accountId);
        await racer?.clearRateLimitedAccount?.(args.accountId);
        return {
          content: [{ type: 'text', text: `Frozen ${account.label}` }],
          structuredContent: { account } as unknown as Record<string, unknown>,
        };
      }

      const account = await store.setAccountFrozen(args.accountId, false);
      if (!account) {
        throw new Error(`账号不存在: ${args.accountId}`);
      }
      await syncProxyAffinityAccounts();
      cache?.invalidateAccount(args.accountId);
      return {
        content: [{ type: 'text', text: `Unfrozen ${account.label}` }],
        structuredContent: { account } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_account_remove',
    {
      title: 'Remove Account',
      description: 'Remove an account from agy-colab (fail-closed if active GPU exists or live check fails unless force=true).',
      inputSchema: {
        accountId: z.string(),
        force: z.boolean().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const existing = await store.getAccountMeta(args.accountId);
      const hasCreds = Boolean(await store.getAccountCredentials(args.accountId));
      if (!existing && !hasCreds) {
        const removed = await store.removeAccount(args.accountId);
        keepAlive?.untrackAccount(args.accountId);
        auth.invalidateToken(args.accountId);
        cache?.invalidateAccount(args.accountId);
        await racer?.clearRateLimitedAccount?.(args.accountId);
        return {
          content: [{ type: 'text', text: removed ? 'Account removed' : 'Account not found' }],
          structuredContent: { removed } as unknown as Record<string, unknown>,
        };
      }

      if (!existing?.frozen) {
        if (racer?.isRunning()) {
          throw new Error('当前有抢卡任务运行中，请先停止抢卡后再移除该凭据');
        }
        const force = Boolean(args.force);
        let active: ListedAssignment[] | null = null;
        try {
          active = await api.listAssignments(args.accountId);
        } catch (err) {
          if (!force) {
            const detail = err instanceof Error ? err.message : String(err || '未知错误');
            throw new Error(
              `无法核验该账号是否有在跑 GPU（网络/授权异常），已中止删除；若确认无活跃卡请传入 force: true（原因：${detail}）`
            );
          }
        }
        if (active && active.length > 0) {
          throw new Error(`该账号仍有 ${active.length} 张活跃 GPU 运行中，已锁定禁止移除，请先停机！`);
        }
      }

      const removed = await store.removeAccount(args.accountId);
      await syncProxyAffinityAccounts();
      keepAlive?.untrackAccount(args.accountId);
      auth.invalidateToken(args.accountId);
      cache?.invalidateAccount(args.accountId);
      await racer?.clearRateLimitedAccount?.(args.accountId);
      return {
        content: [{ type: 'text', text: removed ? 'Account removed' : 'Account not found' }],
        structuredContent: { removed } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_add_balance_batch',
    {
      title: 'Record Manual CU Balance Batch',
      description: 'Manually add a 90-day CU credit batch for an account in the local balance ledger.',
      inputSchema: {
        accountId: z.string().min(1),
        amountCu: z.number().positive(),
        grantedAt: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const { batch, summary } = await store.addManualBalanceBatch(
        args.accountId,
        args.amountCu,
        args.grantedAt
      );
      return {
        content: [
          {
            type: 'text',
            text: `已为账号 ${args.accountId} 录入 ${batch.initialCu} CU 批次（到期 ${batch.expiresAt.slice(0, 10)}）`,
          },
        ],
        structuredContent: { batch, summary } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_stop_runtime',
    {
      title: 'Stop and Verify Runtime',
      description: 'Unassign a named or [?] ghost endpoint directly via Colab API and verify removal.',
      inputSchema: {
        accountId: z.string(),
        endpoint: z.string(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const [leases, existingSession] = await Promise.all([
        store.getLeases().catch(() => ({} as Record<string, LeaseEntry>)),
        store.getRuntimeSession(args.endpoint).catch(() => null),
      ]);
      const runtimeNameHint = leases[args.endpoint]?.runtimeName || existingSession?.runtimeName;
      const result = runtimeNameHint
        ? await api.stopAndVerify(args.accountId, args.endpoint, runtimeNameHint)
        : await api.stopAndVerify(args.accountId, args.endpoint);
      if (result.stopped) {
        keepAlive?.untrackEndpoint(args.endpoint);
        await store.removeLease(args.endpoint);
        await store.removeRuntimeSession(args.endpoint);
        const meta = await store.getAccountMeta(args.accountId);
        if (meta?.legacySessionsPath) {
          await removeLegacySessionByEndpointAsync(meta.legacySessionsPath, args.endpoint);
        }
      }
      cache?.invalidateEndpoint(args.endpoint);
      cache?.invalidateAccount(args.accountId);
      cache?.invalidateAll();
      return {
        content: [
          {
            type: 'text',
            text: result.stopped
              ? `已停机并核验释放 ${args.endpoint}（剩余 ${result.remainingCount} 张卡）`
              : `停机后仍检测到 ${args.endpoint}，请重试`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_update_lease',
    {
      title: 'Update Runtime Lease Owner',
      description:
        'Persist session/project owner tag or move an active runtime endpoint into READY standby state (UI-only).',
      inputSchema: {
        endpoint: z.string(),
        owner: z.string(),
        note: z.string().optional(),
        state: z.enum(['in_use', 'ready']).optional(),
        accountId: z.string().optional(),
        sessionName: z.string().optional(),
        accelerator: z.string().optional(),
        machineShape: z.enum(['High-RAM', 'Standard']).optional(),
        vramGb: z.number().nullable().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const cleanEndpoint = args.endpoint.trim();
      const fallbackMeta = {
        ...(args.accountId?.trim() ? { accountId: args.accountId.trim() } : {}),
        ...(args.sessionName?.trim() ? { sessionName: args.sessionName.trim() } : {}),
        ...(args.accelerator?.trim() ? { accelerator: args.accelerator.trim() } : {}),
        ...(args.machineShape ? { machineShape: args.machineShape } : {}),
        ...(args.vramGb !== undefined ? { vramGb: args.vramGb } : {}),
      };

      if (args.state === 'ready') {
        let lease = await store.releaseCardToReady(cleanEndpoint, fallbackMeta);
        let adopted = false;
        let sessionPersisted = false;
        let adoptedTokenExpiresInSeconds = 0;

        if (!lease) {
          adopted = true;
          const live = await findLiveAssignmentForEndpoint(
            store,
            api,
            cleanEndpoint,
            fallbackMeta.accountId
          );

          const resolvedAccountId = fallbackMeta.accountId || live?.account.id;
          if (!resolvedAccountId) {
            throw new Error('无法确定显卡所属账号，请刷新面板后重试');
          }

          const resolvedAccelerator =
            fallbackMeta.accelerator || live?.accelerator || 'GPU';
          const resolvedShape = fallbackMeta.machineShape || live?.machineShape || 'Standard';
          const resolvedSessionName = !isGenericSessionName(fallbackMeta.sessionName, cleanEndpoint)
            ? fallbackMeta.sessionName!.trim()
            : live?.legacy?.name || buildAdoptedSessionName(resolvedAccelerator, cleanEndpoint);

          lease = await store.registerReadyCard({
            endpoint: cleanEndpoint,
            sessionName: resolvedSessionName,
            accountId: resolvedAccountId,
            accelerator: resolvedAccelerator,
            machineShape: resolvedShape,
            vramGb: fallbackMeta.vramGb ?? null,
            ...(live?.runtimeName ? { runtimeName: live.runtimeName } : {}),
            note: args.note?.trim() || (live ? '网页/外部显卡接管待用' : '面板手动设为待用'),
          });

          if (live && live.proxyUrl && live.proxyToken) {
            const persisted = await persistAdoptedRuntimeSession(store, {
              endpoint: cleanEndpoint,
              account: live.account,
              accountId: resolvedAccountId,
              sessionName: resolvedSessionName,
              accelerator: resolvedAccelerator,
              machineShape: resolvedShape,
              ...(live.runtimeName ? { runtimeName: live.runtimeName } : {}),
              proxyUrl: live.proxyUrl,
              proxyToken: live.proxyToken,
              tokenExpiresInSeconds: live.tokenExpiresInSeconds,
            });
            sessionPersisted = persisted.sessionPersisted;
            adoptedTokenExpiresInSeconds = live.tokenExpiresInSeconds;
          }
        }

        if (lease.accountId) {
          await keepAlive
            ?.onLeaseUpdated({
              endpoint: cleanEndpoint,
              accountId: lease.accountId,
              isGhost: false,
              leaseState: 'ready',
              leaseKeepAlive: lease.keepAliveEnabled,
              ...(lease.runtimeName ? { runtimeName: lease.runtimeName } : {}),
              ...(adoptedTokenExpiresInSeconds > 0
                ? { tokenExpiresInSeconds: adoptedTokenExpiresInSeconds }
                : {}),
            })
            .catch(() => {});
        }
        const leases = await store.getLeases();
        return {
          content: [
            {
              type: 'text',
              text: adopted
                ? `Adopted external GPU ${cleanEndpoint} into READY pool`
                : `Lease set to READY for ${cleanEndpoint}`,
            },
          ],
          structuredContent: {
            leases,
            lease,
            adopted,
            sessionPersisted,
          } as unknown as Record<string, unknown>,
        };
      }

      const existingBeforeUpdate = await store.getLeases();
      const hadExistingLease = Boolean(existingBeforeUpdate[cleanEndpoint]);
      let adoptedTokenExpiresInSeconds = 0;
      let sessionPersisted = false;
      const effectiveMeta: Partial<
        Pick<LeaseEntry, 'sessionName' | 'accountId' | 'accelerator' | 'machineShape' | 'vramGb' | 'runtimeName'>
      > = { ...fallbackMeta };
      let liveForOwnerAdopt: Awaited<ReturnType<typeof findLiveAssignmentForEndpoint>> = null;

      if (!hadExistingLease && args.owner.trim()) {
        liveForOwnerAdopt = await findLiveAssignmentForEndpoint(
          store,
          api,
          cleanEndpoint,
          fallbackMeta.accountId
        );
        if (liveForOwnerAdopt) {
          effectiveMeta.accountId = effectiveMeta.accountId || liveForOwnerAdopt.account.id;
          effectiveMeta.accelerator = effectiveMeta.accelerator || liveForOwnerAdopt.accelerator;
          effectiveMeta.machineShape = effectiveMeta.machineShape || liveForOwnerAdopt.machineShape;
          if (liveForOwnerAdopt.runtimeName) {
            effectiveMeta.runtimeName = liveForOwnerAdopt.runtimeName;
          }
          if (isGenericSessionName(effectiveMeta.sessionName, cleanEndpoint)) {
            effectiveMeta.sessionName =
              liveForOwnerAdopt.legacy?.name ||
              buildAdoptedSessionName(liveForOwnerAdopt.accelerator, cleanEndpoint);
          }
        }
      }

      const leases = await store.updateLease(cleanEndpoint, args.owner, args.note || '', effectiveMeta);
      const updatedLease = leases[cleanEndpoint] ?? null;

      if (
        !hadExistingLease &&
        liveForOwnerAdopt &&
        liveForOwnerAdopt.proxyUrl &&
        liveForOwnerAdopt.proxyToken &&
        updatedLease?.accountId
      ) {
        const persisted = await persistAdoptedRuntimeSession(store, {
          endpoint: cleanEndpoint,
          account: liveForOwnerAdopt.account,
          accountId: updatedLease.accountId,
          sessionName:
            updatedLease.sessionName ||
            buildAdoptedSessionName(liveForOwnerAdopt.accelerator, cleanEndpoint),
          accelerator: updatedLease.accelerator || liveForOwnerAdopt.accelerator,
          machineShape: updatedLease.machineShape || liveForOwnerAdopt.machineShape,
          ...(liveForOwnerAdopt.runtimeName ? { runtimeName: liveForOwnerAdopt.runtimeName } : {}),
          proxyUrl: liveForOwnerAdopt.proxyUrl,
          proxyToken: liveForOwnerAdopt.proxyToken,
          tokenExpiresInSeconds: liveForOwnerAdopt.tokenExpiresInSeconds,
        });
        sessionPersisted = persisted.sessionPersisted;
        adoptedTokenExpiresInSeconds = liveForOwnerAdopt.tokenExpiresInSeconds;
      }

      if (updatedLease?.accountId) {
        await keepAlive
          ?.onLeaseUpdated({
            endpoint: cleanEndpoint,
            accountId: updatedLease.accountId,
            isGhost: false,
            leaseState: updatedLease.state === 'ready' ? 'ready' : 'in_use',
            leaseKeepAlive: updatedLease.keepAliveEnabled,
            ...(updatedLease.runtimeName ? { runtimeName: updatedLease.runtimeName } : {}),
            ...(adoptedTokenExpiresInSeconds > 0
              ? { tokenExpiresInSeconds: adoptedTokenExpiresInSeconds }
              : {}),
          })
          .catch(() => {});
      }
      return {
        content: [{ type: 'text', text: `Lease updated for ${cleanEndpoint}` }],
        structuredContent: {
          leases,
          lease: updatedLease,
          adopted: !hadExistingLease && Boolean(args.owner.trim()),
          sessionPersisted,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_snooze_idle',
    {
      title: 'Snooze or Resume Idle-Burn Alert',
      description: 'Persist a temporary idle-burn snooze window (default 60 minutes) for a runtime in leases.json.',
      inputSchema: {
        endpoint: z.string(),
        snoozeMinutes: z.number().int().min(0).max(720).nullable().optional(),
        owner: z.string().optional(),
        sessionName: z.string().optional(),
        accountId: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const minutes = args.snoozeMinutes === undefined ? 60 : args.snoozeMinutes;
      const res = await store.setLeaseSnooze(args.endpoint, minutes, {
        owner: args.owner,
        sessionName: args.sessionName,
        accountId: args.accountId,
      });
      return {
        content: [
          {
            type: 'text',
            text: res.snoozeUntil
              ? `Snoozed idle alert for ${args.endpoint} until ${res.snoozeUntil}`
              : `Resumed idle alert for ${args.endpoint}`,
          },
        ],
        structuredContent: {
          endpoint: args.endpoint,
          snoozeUntil: res.snoozeUntil,
          keepConfirmed: Boolean(res.snoozeUntil),
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_set_keepalive',
    {
      title: 'Toggle Runtime Background Keep-Alive',
      description: 'Enable or disable backend 60s Colab TFE keep-alive heartbeats for an endpoint (UI-only).',
      inputSchema: {
        endpoint: z.string().min(1),
        enabled: z.boolean(),
        accountId: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const endpoint = args.endpoint.trim();
      const leases = await store.getLeases();
      const existingLease = leases[endpoint];
      const resolvedAccountId = args.accountId?.trim() || existingLease?.accountId?.trim() || undefined;
      if (args.enabled && resolvedAccountId) {
        const meta = await store.getAccountMeta(resolvedAccountId);
        if (meta?.frozen) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `账号 ${resolvedAccountId} 处于冻结状态，无法开启后台保活；请先解冻。`,
              },
            ],
          };
        }
      }
      const isGhost = !Boolean(
        existingLease && (existingLease.state || existingLease.sessionName || existingLease.owner)
      );
      const leaseState: 'ready' | 'in_use' = existingLease?.state === 'ready' ? 'ready' : 'in_use';

      const res = await store.setLeaseKeepAlive(endpoint, args.enabled, {
        accountId: resolvedAccountId,
      });
      keepAlive?.setEndpointEnabled(
        endpoint,
        resolvedAccountId ?? res.lease.accountId,
        args.enabled,
        { isGhost, leaseState }
      );
      void keepAlive?.persistStateToStore().catch(() => {});

      return {
        content: [
          {
            type: 'text',
            text: res.keepAliveEnabled
              ? `已为 ${endpoint} 开启 60s 后台保活心跳`
              : `已为 ${endpoint} 关闭后台保活心跳`,
          },
        ],
        structuredContent: {
          endpoint,
          keepAliveEnabled: res.keepAliveEnabled,
          status: keepAlive?.getStatus(endpoint) ?? null,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_race_start',
    {
      title: 'Start Emergency GPU Race',
      description: 'Start backend risk-controlled concurrent GPU grab job for selected cards and count.',
      inputSchema: {
        specs: z.array(z.enum(['T4', 'L4', 'A100_40', 'A100_80', 'H100', 'G4'])).min(1).optional(),
        minVramGb: z.number().optional(),
        count: z.number().int().min(1).max(8).optional(),
        accountId: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      if (!racer) {
        throw new Error('抢卡引擎尚未初始化');
      }
      const race = await racer.start({
        specs: args.specs,
        minVramGb: args.minVramGb,
        count: args.count,
        accountId: args.accountId,
        owner: 'ui-panel',
        reserveForOwner: false,
      });
      return {
        content: [{ type: 'text', text: race.statusMessage }],
        structuredContent: {
          race,
          races: getVisibleRacesSafe(racer),
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_race_status',
    {
      title: 'Get Emergency GPU Race Status',
      description: 'Poll the current backend GPU grab job snapshot.',
      inputSchema: {
        raceId: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const raceId = args.raceId?.trim() || undefined;
      const race = racer?.getSnapshot(raceId) ?? null;
      return {
        content: [{ type: 'text', text: race ? race.statusMessage : 'idle' }],
        structuredContent: {
          race,
          races: getVisibleRacesSafe(racer),
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_race_stop',
    {
      title: 'Stop Emergency GPU Race',
      description: 'Abort the running GPU grab job and run double-pass orphan cleanup.',
      inputSchema: {
        raceId: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const raceId = args.raceId?.trim() || undefined;
      const race = racer ? await racer.stop({ raceId, force: true }) : null;
      return {
        content: [{ type: 'text', text: race ? race.statusMessage : '已停止' }],
        structuredContent: {
          race,
          races: getVisibleRacesSafe(racer),
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_race_dismiss',
    {
      title: 'Dismiss Finished Race Banner',
      description: 'Clear finished race snapshot when idle.',
      inputSchema: {
        raceId: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const raceId = args.raceId?.trim() || undefined;
      const race = racer ? racer.dismiss(raceId) : null;
      return {
        content: [{ type: 'text', text: 'dismissed' }],
        structuredContent: {
          race,
          races: getVisibleRacesSafe(racer),
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_check_update',
    {
      title: 'Check for Colab GPU Plugin Updates',
      description: 'Check GitHub Releases for a newer version of the agy-colab plugin without modifying local files.',
      inputSchema: {
        force: z.boolean().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      if (!updater) {
        throw new Error('Plugin updater is not initialized.');
      }
      const result = await updater.checkForUpdate({ force: Boolean(args.force) });
      const summary = result.error
        ? `Update check failed: ${result.error}`
        : result.restartRequired && result.appliedVersion
          ? `Updated to v${result.appliedVersion} on disk; reload plugin to activate.`
          : result.updateAvailable && result.latestVersion
            ? `Update available: v${result.currentVersion} -> v${result.latestVersion}`
            : `Up to date (v${result.currentVersion})`;
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_apply_update',
    {
      title: 'Download and Apply Verified Plugin Update',
      description:
        'Download the latest GitHub Release portable bundle, verify SHA-256 checksums, and atomically update the plugin installation with automatic rollback while preserving plugin_data.',
      inputSchema: {
        targetTag: z.string().min(1).max(64).optional(),
        force: z.boolean().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      if (!updater) {
        throw new Error('Plugin updater is not initialized.');
      }
      const result = await updater.applyUpdate({
        targetTag: args.targetTag,
        force: Boolean(args.force),
      });
      return {
        content: [{ type: 'text', text: result.message }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  // ---- HuggingFace Model Hub Credential Vault (UI-Only, Never Exposed to LLM) ----

  const buildRuntimeSyncList = async () => {
    const [sessions, leases] = await Promise.all([
      store.listRuntimeSessions(),
      store.getLeases(),
    ]);
    const endpoints = Array.from(new Set([...Object.keys(sessions), ...Object.keys(leases)]));
    return endpoints.map((ep) => {
      const s = sessions[ep];
      const l = leases[ep];
      return {
        endpoint: ep,
        sessionName: s?.sessionName || l?.sessionName || ep,
        accelerator: s?.accelerator || l?.accelerator || 'GPU',
        accountId: s?.accountId || l?.accountId || '',
        hfInjectedAt: s?.hfInjectedAt || null,
        hfInjectedHash: s?.hfInjectedHash || null,
        synced: Boolean(s?.hfInjectedHash),
      };
    });
  };

  registerAppTool(
    server,
    'app_hub_get',
    {
      title: 'Get Model Hub Credential Vault State',
      description: 'Return masked HuggingFace tokens, injection settings, and runtime sync states (UI-only).',
      inputSchema: {},
      _meta: appMeta,
    },
    async () => {
      const [hub, runtimeSyncs] = await Promise.all([
        store.getHubPublicState(),
        buildRuntimeSyncList(),
      ]);
      return {
        content: [{ type: 'text', text: `Model Hub: ${hub.tokens.length} token(s)` }],
        structuredContent: {
          ...hub,
          runtimeSyncs,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_hub_save_token',
    {
      title: 'Save HuggingFace Token Profile',
      description: 'Create or update a named HuggingFace token in hub-secrets.json with optional whoami verification (UI-only).',
      inputSchema: {
        id: z.string().optional(),
        label: z.string().min(1),
        token: z.string().optional(),
        note: z.string().optional(),
        isDefault: z.boolean().optional(),
        verify: z.boolean().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const hadNewSecret = Boolean(args.token?.trim());
      let saved = await store.saveHfToken({
        id: args.id,
        label: args.label,
        token: args.token,
        note: args.note,
        isDefault: args.isDefault,
      });
      let verification: VerifyHfTokenResult | undefined;
      if (args.verify !== false && (!args.id || hadNewSecret)) {
        const config = await store.getConfig();
        const vault = await store.getHubVaultRaw();
        verification = await verifyHfToken(saved.token, config, {
          mirrorEndpoint: vault.settings.defaultMirrorEndpoint || undefined,
        });
        const updated = await store.updateHfTokenVerification(saved.id, {
          ok: verification.ok,
          username: verification.username,
          fullname: verification.fullname,
          tokenType: verification.tokenType,
          error: verification.error,
          checkedAt: verification.checkedAt,
        });
        if (updated) saved = updated;
      }
      const { token: _secret, ...publicToken } = saved;
      const [hub, runtimeSyncs] = await Promise.all([
        store.getHubPublicState(),
        buildRuntimeSyncList(),
      ]);
      return {
        content: [{ type: 'text', text: `Saved HF token profile "${publicToken.label}" (${publicToken.maskedToken})` }],
        structuredContent: {
          token: publicToken as HfTokenPublicView,
          ...(verification ? { verification } : {}),
          hub: { ...hub, runtimeSyncs },
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_hub_delete_token',
    {
      title: 'Delete HuggingFace Token Profile',
      description: 'Delete a saved HuggingFace token profile from hub-secrets.json (UI-only).',
      inputSchema: {
        id: z.string().min(1),
      },
      _meta: appMeta,
    },
    async (args) => {
      const deleted = await store.deleteHfToken(args.id);
      const [hub, runtimeSyncs] = await Promise.all([
        store.getHubPublicState(),
        buildRuntimeSyncList(),
      ]);
      return {
        content: [{ type: 'text', text: deleted ? `Deleted HF token ${args.id}` : `HF token not found: ${args.id}` }],
        structuredContent: {
          deleted,
          hub: { ...hub, runtimeSyncs },
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_hub_verify_token',
    {
      title: 'Verify HuggingFace Token Online',
      description: 'Verify a stored HuggingFace token against /api/whoami-v2 through the configured proxy pool (UI-only).',
      inputSchema: {
        id: z.string().min(1),
      },
      _meta: appMeta,
    },
    async (args) => {
      const rawRec = await store.getHfTokenRawById(args.id);
      if (!rawRec) {
        throw new Error(`未找到 HuggingFace Token: ${args.id}`);
      }
      const [config, vault] = await Promise.all([
        store.getConfig(),
        store.getHubVaultRaw(),
      ]);
      const verification = await verifyHfToken(rawRec.token, config, {
        mirrorEndpoint: vault.settings.defaultMirrorEndpoint || undefined,
      });
      const updated =
        (await store.updateHfTokenVerification(rawRec.id, {
          ok: verification.ok,
          username: verification.username,
          fullname: verification.fullname,
          tokenType: verification.tokenType,
          error: verification.error,
          checkedAt: verification.checkedAt,
        })) ?? rawRec;
      const { token: _secret, ...publicToken } = updated;
      const [hub, runtimeSyncs] = await Promise.all([
        store.getHubPublicState(),
        buildRuntimeSyncList(),
      ]);
      return {
        content: [
          {
            type: 'text',
            text: verification.ok
              ? `Verified ${publicToken.label}: @${verification.username || 'unknown'}`
              : `Verification failed for ${publicToken.label}: ${verification.error || 'unknown error'}`,
          },
        ],
        structuredContent: {
          verification,
          token: publicToken as HfTokenPublicView,
          hub: { ...hub, runtimeSyncs },
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_hub_save_settings',
    {
      title: 'Save Model Hub Injection Settings',
      description: 'Update auto-injection, HF_HOME, hf_transfer, and mirror settings (UI-only).',
      inputSchema: {
        autoInjectOnExec: z.boolean().optional(),
        hfHomeDir: z.string().optional(),
        enableHfTransfer: z.boolean().optional(),
        defaultMirrorEndpoint: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const settings = await store.updateHubSettings(args);
      const [hub, runtimeSyncs] = await Promise.all([
        store.getHubPublicState(),
        buildRuntimeSyncList(),
      ]);
      return {
        content: [{ type: 'text', text: 'Updated Model Hub injection settings' }],
        structuredContent: {
          settings,
          hub: { ...hub, runtimeSyncs },
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_hub_sync_runtime',
    {
      title: 'Sync HuggingFace Token to Active GPUs',
      description: 'Silently inject the selected or default HuggingFace token into one or all active Colab GPUs (UI-only).',
      inputSchema: {
        endpoint: z.string().optional(),
        hfProfile: z.string().optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      if (!executor) {
        throw new Error('RuntimeExecutor 尚未初始化。');
      }
      let targets: string[] = [];
      if (args.endpoint?.trim()) {
        targets = [args.endpoint.trim()];
      } else {
        const [sessions, leases] = await Promise.all([
          store.listRuntimeSessions(),
          store.getLeases(),
        ]);
        targets = Array.from(new Set([...Object.keys(sessions), ...Object.keys(leases)]));
      }

      const results = [];
      for (const ep of targets) {
        results.push(
          await executor.syncHfToRuntime(ep, {
            hfProfile: args.hfProfile,
            force: true,
          })
        );
      }

      const [hub, runtimeSyncs] = await Promise.all([
        store.getHubPublicState(),
        buildRuntimeSyncList(),
      ]);
      const okCount = results.filter((r) => r.ok).length;
      return {
        content: [
          {
            type: 'text',
            text:
              targets.length === 0
                ? '当前没有运行中的 Colab GPU 实例可同步。'
                : `已向 ${okCount}/${targets.length} 张运行中 GPU 同步 HuggingFace 凭据。`,
          },
        ],
        structuredContent: {
          results,
          hub: { ...hub, runtimeSyncs },
        } as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    'app_drive_mount_start',
    {
      title: 'Start Native Google Drive Mount',
      description:
        'Start mounting the owning Google account\'s Google Drive onto a Colab runtime (UI-only). Returns mounted immediately if already mounted or previously authorized, or auth_required with a browser authorization link.',
      inputSchema: {
        endpoint: z.string().min(1),
        mountPath: z.string().optional(),
        forceRemount: z.boolean().optional(),
        timeoutSec: z.number().int().min(15).max(300).optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      if (!executor) {
        throw new Error('RuntimeExecutor 尚未初始化。');
      }
      const secrets = await store.listHubSecretValues().catch(() => []);
      try {
        const res = await executor.startDriveMount(args.endpoint, {
          mountPath: args.mountPath,
          forceRemount: args.forceRemount,
          timeoutSec: args.timeoutSec,
        });
        if (res.status === 'mounted') {
          cache?.invalidateAll();
        }
        return {
          content: [{ type: 'text', text: scrubSecretsFromText(res.message, secrets) }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      } catch (err) {
        throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
      }
    }
  );

  registerAppTool(
    server,
    'app_drive_mount_confirm',
    {
      title: 'Confirm Native Google Drive Mount Authorization',
      description:
        'Complete a pending Google Drive mount after the user approves the authorization URL in their browser (UI-only).',
      inputSchema: {
        authSessionId: z.string().min(1),
        timeoutSec: z.number().int().min(15).max(300).optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      if (!executor) {
        throw new Error('RuntimeExecutor 尚未初始化。');
      }
      const secrets = await store.listHubSecretValues().catch(() => []);
      try {
        const res = await executor.confirmDriveMount(args.authSessionId, {
          timeoutSec: args.timeoutSec,
        });
        if (res.status === 'mounted') {
          cache?.invalidateAll();
        }
        return {
          content: [{ type: 'text', text: scrubSecretsFromText(res.message, secrets) }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      } catch (err) {
        throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
      }
    }
  );

  registerAppTool(
    server,
    'app_drive_mount_cancel',
    {
      title: 'Cancel Pending Google Drive Mount',
      description:
        'Cancel a pending Google Drive mount authorization session and unblock the remote kernel (UI-only).',
      inputSchema: {
        authSessionId: z.string().min(1),
      },
      _meta: appMeta,
    },
    async (args) => {
      if (!executor) {
        throw new Error('RuntimeExecutor 尚未初始化。');
      }
      const secrets = await store.listHubSecretValues().catch(() => []);
      try {
        const res = await executor.cancelDriveMount(args.authSessionId);
        return {
          content: [{ type: 'text', text: scrubSecretsFromText(res.message, secrets) }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      } catch (err) {
        throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
      }
    }
  );

  registerAppTool(
    server,
    'app_test_race_notify',
    {
      title: 'Test Race Completion Notification',
      description: 'Trigger a test OS desktop popup and chime alert for background GPU race completion (UI-only).',
      inputSchema: {
        desktop: z.boolean().optional(),
        sound: z.boolean().optional(),
        locale: z.enum(['zh', 'en']).optional(),
      },
      _meta: appMeta,
    },
    async (args) => {
      const cfg = await store.getConfig();
      const desktop = args.desktop ?? cfg.raceNotifyDesktop;
      const sound = args.sound ?? cfg.raceNotifySound;
      const isEn = args.locale === 'en';
      const activeNotifier = notifier ?? createRaceNotifier();
      const result = await activeNotifier.notify({
        title: isEn ? 'Colab GPU · Alert Test' : 'Colab GPU · 抢卡提醒测试',
        body: isEn
          ? 'GPU claimed alert popup and chime are working!'
          : '后台抢到显卡后将以此弹窗与和弦提示音提醒您！',
        desktop,
        sound,
      });
      const text = isEn
        ? `Alert test (${result.platform}): desktop=${result.desktopSent ? 'sent' : 'skipped'}, sound=${result.soundPlayed ? 'played' : 'skipped'}`
        : `抢卡提醒测试 (${result.platform})：桌面弹窗=${result.desktopSent ? '已发送' : '未发送'}，提示音=${result.soundPlayed ? '已播放' : '未播放'}`;
      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          desktopSent: result.desktopSent,
          soundPlayed: result.soundPlayed,
          platform: result.platform,
        } as unknown as Record<string, unknown>,
      };
    }
  );
}
