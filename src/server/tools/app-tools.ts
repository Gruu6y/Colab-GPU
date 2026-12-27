import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import {
  closeTunnelEndpoint,
  closeTunnelPorts,
  listTunnels,
  openTunnelPorts,
  stopTunnelDaemon,
  type TunnelPortInput,
} from '../colab/tunnel.js';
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

const zStr = z.string();
const zReqStr = zStr.min(1);
const zOptStr = zStr.optional();
const zBool = z.boolean();
const zOptBool = zBool.optional();
const zOptNum = z.number().optional();
const proxyNodeInputSchema = z.object({ id: zOptStr, name: zOptStr, url: zStr, enabled: zOptBool });
const proxyPoolStrategySchema = z.enum(['per_account', 'fastest', 'round_robin']);

function getVisibleRacesSafe(racer?: RaceManager): RaceJobSnapshot[] {
  if (!racer) return [];
  const ext = racer as Partial<RaceManager>;
  if (typeof ext.getVisibleSnapshots === 'function') return ext.getVisibleSnapshots();
  const snap = racer.getSnapshot();
  return snap ? [snap] : [];
}

function hasProxyRoutingChanged(prev: PluginConfig, next: PluginConfig): boolean {
  return (
    prev.proxyEnabled !== next.proxyEnabled ||
    prev.proxyUrl !== next.proxyUrl ||
    prev.proxyPoolStrategy !== next.proxyPoolStrategy ||
    prev.proxyPool.length !== next.proxyPool.length ||
    prev.proxyPool.some((a, i) => {
      const b = next.proxyPool[i];
      return a.id !== b.id || a.url !== b.url || a.enabled !== b.enabled || a.name !== b.name;
    })
  );
}

function proxyPoolsMatch(
  incoming: Array<{ id?: string; name?: string; url: string; enabled?: boolean }>,
  saved: ProxyNodeConfig[]
): boolean {
  return (
    incoming.length === saved.length &&
    incoming.every((raw, i) => {
      const s = saved[i];
      const c = validateProxyUrl(raw.url);
      return (
        c.ok &&
        c.normalized === s.url &&
        (typeof raw.enabled === 'boolean' ? raw.enabled : true) === s.enabled &&
        (!raw.id?.trim() || raw.id.trim() === s.id)
      );
    })
  );
}

const ok = (text: string, data: unknown) => ({
  content: [{ type: 'text' as const, text }],
  structuredContent: data as Record<string, unknown>,
});

const DEFAULT_APP_COLAB_RUN_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'colab-run.mjs');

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
  notifier?: RaceNotifier,
  colabRunScriptPath = DEFAULT_APP_COLAB_RUN_PATH
): void {
  const appMeta = {
    ui: {
      resourceUri: appUri,
      visibility: ['app'] as ('app' | 'model')[],
    },
  };

  const reg = <S extends Record<string, z.ZodTypeAny>>(
    name: string,
    title: string,
    inputSchema: S,
    handler: (args: z.infer<z.ZodObject<S>>) => Promise<ReturnType<typeof ok> | { isError: true; content: { type: 'text'; text: string }[] }>
  ) =>
    registerAppTool(
      server,
      name,
      { title, description: title, inputSchema, _meta: appMeta },
      handler as never
    );

  const syncProxyAffinity = async () => {
    const accounts = await store.listAccounts().catch(() => []);
    globalProxyPool.setAffinityAccounts(accounts.filter((a) => !a.frozen).map((a) => a.id));
  };

  const evictAccount = async (accountId: string) => {
    keepAlive?.untrackAccount(accountId);
    auth.invalidateToken(accountId);
    cache?.invalidateAccount(accountId);
    await racer?.clearRateLimitedAccount?.(accountId);
  };

  const guardActiveGpu = async (accountId: string, verb: '冻结' | '移除', abortVerb: '冻结' | '删除', force: boolean) => {
    if (racer?.isRunning()) throw new Error(`当前有抢卡任务运行中，请先停止抢卡后再${verb}该凭据`);
    let active: ListedAssignment[] | null = null;
    try {
      active = await api.listAssignments(accountId);
    } catch (err) {
      if (!force) {
        const detail = err instanceof Error ? err.message : String(err || '未知错误');
        throw new Error(
          `无法核验该账号是否有在跑 GPU（网络/授权异常），已中止${abortVerb}；若确认无活跃卡请传入 force: true（原因：${detail}）`
        );
      }
    }
    if (active && active.length > 0) {
      throw new Error(`该账号仍有 ${active.length} 张活跃 GPU 运行中，已锁定禁止${verb}，请先停机！`);
    }
  };

  const fetchDashboard = async (opts: { localOnly?: boolean; force?: boolean }, label: string) => {
    const data = await buildLiveDashboard(store, auth, api, cache, racer, {
      ...opts,
      serverBuildId,
      pluginVersion: updater?.getCurrentVersion(),
      updatePendingVersion: updater?.getAppliedVersion() ?? null,
      keepAlive,
    });
    return ok(`${label}: ${data.accounts.length} accounts, ${data.runtimes.length} runtimes`, {
      ...data,
      activeRace: racer?.getSnapshot() ?? null,
      activeRaces: getVisibleRacesSafe(racer),
    });
  };

  reg('app_get_dashboard', 'Get Dashboard', { localOnly: zOptBool, background: zOptBool }, (a) =>
    fetchDashboard({ localOnly: Boolean(a?.localOnly) }, 'Live dashboard')
  );

  reg('app_refresh_dashboard', 'Refresh Dashboard', {}, () =>
    fetchDashboard({ force: true }, 'Live dashboard refreshed')
  );

  reg(
    'app_set_config',
    'Update Config',
    {
      proxyUrl: zOptStr,
      proxyEnabled: zOptBool,
      proxyPool: z.array(proxyNodeInputSchema).optional(),
      proxyPoolStrategy: proxyPoolStrategySchema.optional(),
      pollIntervalSec: zOptNum,
      idleAlertMinutes: zOptNum,
      defaultKeepAlive: zOptBool,
      persistentKeepAlive: zOptBool,
      kernelKeepAlive: zOptBool,
      defaultStrategy: z.enum(['worry_free', 'economy']).optional(),
      defaultUrgency: z.enum(['urgent', 'normal', 'relaxed']).optional(),
      raceNotifyDesktop: zOptBool,
      raceNotifySound: zOptBool,
    },
    async (args) => {
      const prev = await store.getConfig();
      const { proxyPool: rawPool, ...rest } = args;
      const pool = rawPool !== undefined ? normalizeProxyPoolNodes(rawPool, { strict: true }) : undefined;
      const config = await store.updateConfig({ ...rest, ...(pool !== undefined ? { proxyPool: pool } : {}) });
      if (args.proxyEnabled === false) globalProxyPool.recycleNode();
      if (args.persistentKeepAlive === false) void stopKeepAliveDaemon({ store }).catch(() => {});
      keepAlive?.applyConfig({
        defaultKeepAlive: config.defaultKeepAlive,
        persistentKeepAlive: config.persistentKeepAlive,
        kernelKeepAlive: config.kernelKeepAlive,
      });
      if (hasProxyRoutingChanged(prev, config)) cache?.invalidateAll();
      return ok('Config saved.', { config, proxyPoolStatus: globalProxyPool.getSnapshot(config) });
    }
  );

  reg(
    'app_test_proxy_pool',
    'Probe Proxy Pool',
    {
      proxyEnabled: zOptBool,
      proxyUrl: zOptStr,
      proxyPool: z.array(proxyNodeInputSchema).optional(),
      proxyPoolStrategy: proxyPoolStrategySchema.optional(),
    },
    async (args) => {
      const cur = await store.getConfig();
      const enabled = typeof args.proxyEnabled === 'boolean' ? args.proxyEnabled : cur.proxyEnabled;
      const strategy = args.proxyPoolStrategy ?? cur.proxyPoolStrategy;
      const proxyUrl = typeof args.proxyUrl === 'string' ? args.proxyUrl.trim() : cur.proxyUrl;
      const legacy = (): ProxyNodeConfig[] => [{ id: LEGACY_DEFAULT_NODE_ID, name: '默认代理', url: proxyUrl, enabled: true }];

      let overrideNodes: ProxyNodeConfig[] | undefined;
      if (args.proxyPool !== undefined) {
        if (args.proxyPool.length > 0) {
          if (
            !(
              proxyPoolsMatch(args.proxyPool, cur.proxyPool) &&
              proxyUrl === cur.proxyUrl &&
              enabled === cur.proxyEnabled
            )
          ) {
            overrideNodes = args.proxyPool.map((n, i) => ({
              id: n.id?.trim() || `draft-${i + 1}`,
              name: n.name?.trim() || '',
              url: n.url,
              enabled: typeof n.enabled === 'boolean' ? n.enabled : true,
            }));
          }
        } else if (proxyUrl && (proxyUrl !== cur.proxyUrl || cur.proxyPool.length > 0)) {
          overrideNodes = legacy();
        } else if (cur.proxyPool.length > 0 && !proxyUrl) {
          overrideNodes = [];
        }
      } else if (args.proxyUrl !== undefined && proxyUrl !== cur.proxyUrl && cur.proxyPool.length === 0) {
        overrideNodes = proxyUrl ? legacy() : [];
      }

      const result = await globalProxyPool.probeProxyPool(
        { proxyEnabled: enabled, proxyUrl, proxyPool: cur.proxyPool, proxyPoolStrategy: strategy },
        overrideNodes
      );
      return ok(`代理池测速完成：${result.healthyCount}/${result.totalCount} 节点健康`, {
        nodes: result.nodes,
        healthyCount: result.healthyCount,
        enabledCount: result.nodes.filter((n) => n.enabled).length,
        totalCount: result.totalCount,
        strategy,
        enabled,
      });
    }
  );

  reg('app_test_proxy', 'Test Proxy', { proxyUrl: zOptStr, proxyEnabled: zOptBool }, async (args) => {
    const cur = await store.getConfig();
    const proxyEnabled = typeof args.proxyEnabled === 'boolean' ? args.proxyEnabled : cur.proxyEnabled;
    const rawUrl = typeof args.proxyUrl === 'string' ? args.proxyUrl.trim() : cur.proxyUrl;
    let proxyUrl = rawUrl;
    if (proxyEnabled && rawUrl) {
      const check = validateProxyUrl(rawUrl);
      if (!check.ok) throw new Error(check.error);
      proxyUrl = check.normalized;
    }
    const report = await testProxyConnectivity({
      proxyUrl,
      proxyEnabled,
      proxyPool: cur.proxyPool,
      proxyPoolStrategy: cur.proxyPoolStrategy,
    });
    return ok(report.overallOk ? 'Proxy reachable' : 'Proxy probe failed', { report });
  });

  reg('app_oauth_start', 'Start OAuth Login', {}, async () => {
    const s = auth.startOAuthLogin();
    return ok(s.authUrl, s);
  });

  reg(
    'app_oauth_complete',
    'Complete OAuth Login',
    { loginId: zStr, code: zStr, label: zOptStr, note: zOptStr },
    async (args) => {
      const account = await auth.completeOAuthLogin(args);
      await syncProxyAffinity();
      cache?.invalidateAccount(account.id);
      return ok(`Logged in ${account.email}`, { account, ccu: await api.getCcuInfo(account.id).catch(() => null) });
    }
  );

  reg('app_legacy_scan', 'Scan Legacy Accounts', {}, async () => {
    const discovered = scanLegacyAccounts(await store.listAccounts());
    return ok(`Found ${discovered.length} legacy account(s)`, { discovered });
  });

  reg(
    'app_legacy_import',
    'Import Legacy Account',
    { dirPath: zStr, label: zOptStr, note: zOptStr },
    async (args) => {
      const account = await importLegacyAccount(store, auth, args);
      await syncProxyAffinity();
      cache?.invalidateAccount(account.id);
      return ok(`Imported ${account.label}`, { account, ccu: await api.getCcuInfo(account.id).catch(() => null) });
    }
  );

  reg(
    'app_account_update',
    'Update Account',
    { accountId: zStr, label: zOptStr, note: zOptStr, tierTag: zOptStr, autoMountDrive: zOptBool },
    async (args) => {
      const account = await store.updateAccountMeta(args.accountId, {
        label: args.label,
        note: args.note,
        tierTag: args.tierTag,
        autoMountDrive: args.autoMountDrive,
      });
      if (!account) throw new Error(`账号不存在: ${args.accountId}`);
      return ok(`Updated ${account.label}`, { account });
    }
  );

  reg(
    'app_account_set_frozen',
    'Freeze Account',
    { accountId: zReqStr, frozen: zBool, force: zOptBool },
    async (args) => {
      const existing = await store.getAccountMeta(args.accountId);
      if (!existing) throw new Error(`账号不存在: ${args.accountId}`);
      if (args.frozen) {
        if (existing.frozen) {
          await evictAccount(args.accountId);
          return ok(`Frozen ${existing.label}`, { account: existing });
        }
        await guardActiveGpu(args.accountId, '冻结', '冻结', Boolean(args.force));
        const account = await store.setAccountFrozen(args.accountId, true);
        if (!account) throw new Error(`账号不存在: ${args.accountId}`);
        await store.pruneMissingLeases(args.accountId, new Set());
        await syncProxyAffinity();
        await evictAccount(args.accountId);
        return ok(`Frozen ${account.label}`, { account });
      }
      const account = await store.setAccountFrozen(args.accountId, false);
      if (!account) throw new Error(`账号不存在: ${args.accountId}`);
      await syncProxyAffinity();
      cache?.invalidateAccount(args.accountId);
      return ok(`Unfrozen ${account.label}`, { account });
    }
  );

  reg('app_account_remove', 'Remove Account', { accountId: zStr, force: zOptBool }, async (args) => {
    const existing = await store.getAccountMeta(args.accountId);
    const hasCreds = Boolean(await store.getAccountCredentials(args.accountId));
    if (!existing && !hasCreds) {
      const removed = await store.removeAccount(args.accountId);
      await evictAccount(args.accountId);
      return ok(removed ? 'Account removed' : 'Account not found', { removed });
    }
    if (!existing?.frozen) await guardActiveGpu(args.accountId, '移除', '删除', Boolean(args.force));
    const removed = await store.removeAccount(args.accountId);
    await syncProxyAffinity();
    await evictAccount(args.accountId);
    return ok(removed ? 'Account removed' : 'Account not found', { removed });
  });

  reg(
    'app_add_balance_batch',
    'Add Balance Batch',
    { accountId: zReqStr, amountCu: z.number().positive(), grantedAt: zOptStr },
    async (args) => {
      const { batch, summary } = await store.addManualBalanceBatch(args.accountId, args.amountCu, args.grantedAt);
      return ok(`已为账号 ${args.accountId} 录入 ${batch.initialCu} CU 批次（到期 ${batch.expiresAt.slice(0, 10)}）`, {
        batch,
        summary,
      });
    }
  );

  reg('app_stop_runtime', 'Stop Runtime', { accountId: zStr, endpoint: zStr }, async (args) => {
    const [leases, session] = await Promise.all([
      store.getLeases().catch(() => ({} as Record<string, LeaseEntry>)),
      store.getRuntimeSession(args.endpoint).catch(() => null),
    ]);
    const hint = leases[args.endpoint]?.runtimeName || session?.runtimeName;
    const result = hint
      ? await api.stopAndVerify(args.accountId, args.endpoint, hint)
      : await api.stopAndVerify(args.accountId, args.endpoint);
    if (result.stopped) {
      keepAlive?.untrackEndpoint(args.endpoint);
      await closeTunnelEndpoint(store, args.endpoint);
      await store.removeLease(args.endpoint);
      await store.removeRuntimeSession(args.endpoint);
      const meta = await store.getAccountMeta(args.accountId);
      if (meta?.legacySessionsPath) await removeLegacySessionByEndpointAsync(meta.legacySessionsPath, args.endpoint);
    }
    cache?.invalidateEndpoint(args.endpoint);
    cache?.invalidateAccount(args.accountId);
    cache?.invalidateAll();
    return ok(
      result.stopped
        ? `已停机并核验释放 ${args.endpoint}（剩余 ${result.remainingCount} 张卡）`
        : `停机后仍检测到 ${args.endpoint}，请重试`,
      result
    );
  });

  reg(
    'app_update_lease',
    'Update Lease',
    {
      endpoint: zStr,
      owner: zStr,
      note: zOptStr,
      state: z.enum(['in_use', 'ready']).optional(),
      accountId: zOptStr,
      sessionName: zOptStr,
      accelerator: zOptStr,
      machineShape: z.enum(['High-RAM', 'Standard']).optional(),
      vramGb: z.number().nullable().optional(),
    },
    async (args) => {
      const ep = args.endpoint.trim();
      const meta = {
        ...(args.accountId?.trim() ? { accountId: args.accountId.trim() } : {}),
        ...(args.sessionName?.trim() ? { sessionName: args.sessionName.trim() } : {}),
        ...(args.accelerator?.trim() ? { accelerator: args.accelerator.trim() } : {}),
        ...(args.machineShape ? { machineShape: args.machineShape } : {}),
        ...(args.vramGb !== undefined ? { vramGb: args.vramGb } : {}),
      };
      const notifyKa = async (
        lease: Pick<LeaseEntry, 'accountId' | 'keepAliveEnabled' | 'runtimeName'>,
        leaseState: 'ready' | 'in_use',
        ttl: number
      ) => {
        if (!lease.accountId) return;
        await keepAlive
          ?.onLeaseUpdated({
            endpoint: ep,
            accountId: lease.accountId,
            isGhost: false,
            leaseState,
            leaseKeepAlive: lease.keepAliveEnabled,
            ...(lease.runtimeName ? { runtimeName: lease.runtimeName } : {}),
            ...(ttl > 0 ? { tokenExpiresInSeconds: ttl } : {}),
          })
          .catch(() => {});
      };
      const persistLive = async (
        live: NonNullable<Awaited<ReturnType<typeof findLiveAssignmentForEndpoint>>>,
        accountId: string,
        sessionName: string,
        accelerator: string,
        machineShape: 'High-RAM' | 'Standard'
      ) => {
        if (!live.proxyUrl || !live.proxyToken) return { sessionPersisted: false, ttl: 0 };
        const p = await persistAdoptedRuntimeSession(store, {
          endpoint: ep,
          account: live.account,
          accountId,
          sessionName,
          accelerator,
          machineShape,
          ...(live.runtimeName ? { runtimeName: live.runtimeName } : {}),
          proxyUrl: live.proxyUrl,
          proxyToken: live.proxyToken,
          tokenExpiresInSeconds: live.tokenExpiresInSeconds,
        });
        return { sessionPersisted: p.sessionPersisted, ttl: live.tokenExpiresInSeconds };
      };

      if (args.state === 'ready') {
        let lease = await store.releaseCardToReady(ep, meta);
        let adopted = false;
        let sessionPersisted = false;
        let ttl = 0;
        if (!lease) {
          adopted = true;
          const live = await findLiveAssignmentForEndpoint(store, api, ep, meta.accountId);
          const accountId = meta.accountId || live?.account.id;
          if (!accountId) throw new Error('无法确定显卡所属账号，请刷新面板后重试');
          const accelerator = meta.accelerator || live?.accelerator || 'GPU';
          const shape = meta.machineShape || live?.machineShape || 'Standard';
          const sessionName = !isGenericSessionName(meta.sessionName, ep)
            ? meta.sessionName!.trim()
            : live?.legacy?.name || buildAdoptedSessionName(accelerator, ep);
          lease = await store.registerReadyCard({
            endpoint: ep,
            sessionName,
            accountId,
            accelerator,
            machineShape: shape,
            vramGb: meta.vramGb ?? null,
            ...(live?.runtimeName ? { runtimeName: live.runtimeName } : {}),
            note: args.note?.trim() || (live ? '网页/外部显卡接管待用' : '面板手动设为待用'),
          });
          if (live) ({ sessionPersisted, ttl } = await persistLive(live, accountId, sessionName, accelerator, shape));
        }
        await notifyKa(lease, 'ready', ttl);
        return ok(adopted ? `Adopted external GPU ${ep} into READY pool` : `Lease set to READY for ${ep}`, {
          leases: await store.getLeases(),
          lease,
          adopted,
          sessionPersisted,
        });
      }

      const hadExisting = Boolean((await store.getLeases())[ep]);
      let ttl = 0;
      let sessionPersisted = false;
      const eff: Partial<
        Pick<LeaseEntry, 'sessionName' | 'accountId' | 'accelerator' | 'machineShape' | 'vramGb' | 'runtimeName'>
      > = { ...meta };
      const live = !hadExisting && args.owner.trim() ? await findLiveAssignmentForEndpoint(store, api, ep, meta.accountId) : null;
      if (live) {
        eff.accountId = eff.accountId || live.account.id;
        eff.accelerator = eff.accelerator || live.accelerator;
        eff.machineShape = eff.machineShape || live.machineShape;
        if (live.runtimeName) eff.runtimeName = live.runtimeName;
        if (isGenericSessionName(eff.sessionName, ep)) {
          eff.sessionName = live.legacy?.name || buildAdoptedSessionName(live.accelerator, ep);
        }
      }
      const leases = await store.updateLease(ep, args.owner, args.note || '', eff);
      const updated = leases[ep] ?? null;
      if (!hadExisting && live && updated?.accountId) {
        ({ sessionPersisted, ttl } = await persistLive(
          live,
          updated.accountId,
          updated.sessionName || buildAdoptedSessionName(live.accelerator, ep),
          updated.accelerator || live.accelerator,
          updated.machineShape || live.machineShape
        ));
      }
      if (updated) await notifyKa(updated, updated.state === 'ready' ? 'ready' : 'in_use', ttl);
      return ok(`Lease updated for ${ep}`, {
        leases,
        lease: updated,
        adopted: !hadExisting && Boolean(args.owner.trim()),
        sessionPersisted,
      });
    }
  );

  reg(
    'app_snooze_idle',
    'Snooze Idle Alert',
    {
      endpoint: zStr,
      snoozeMinutes: z.number().int().min(0).max(720).nullable().optional(),
      owner: zOptStr,
      sessionName: zOptStr,
      accountId: zOptStr,
    },
    async (args) => {
      const res = await store.setLeaseSnooze(args.endpoint, args.snoozeMinutes === undefined ? 60 : args.snoozeMinutes, {
        owner: args.owner,
        sessionName: args.sessionName,
        accountId: args.accountId,
      });
      return ok(
        res.snoozeUntil ? `Snoozed idle alert for ${args.endpoint} until ${res.snoozeUntil}` : `Resumed idle alert for ${args.endpoint}`,
        { endpoint: args.endpoint, snoozeUntil: res.snoozeUntil, keepConfirmed: Boolean(res.snoozeUntil) }
      );
    }
  );

  reg('app_set_keepalive', 'Toggle Keep-Alive', { endpoint: zReqStr, enabled: zBool, accountId: zOptStr }, async (args) => {
    const endpoint = args.endpoint.trim();
    const existing = (await store.getLeases())[endpoint];
    const accountId = args.accountId?.trim() || existing?.accountId?.trim() || undefined;
    if (args.enabled && accountId && (await store.getAccountMeta(accountId))?.frozen) {
      return {
        isError: true,
        content: [{ type: 'text', text: `账号 ${accountId} 处于冻结状态，无法开启后台保活；请先解冻。` }],
      };
    }
    const isGhost = !(existing && (existing.state || existing.sessionName || existing.owner));
    const leaseState: 'ready' | 'in_use' = existing?.state === 'ready' ? 'ready' : 'in_use';
    const res = await store.setLeaseKeepAlive(endpoint, args.enabled, { accountId });
    keepAlive?.setEndpointEnabled(endpoint, accountId ?? res.lease.accountId, args.enabled, { isGhost, leaseState });
    void keepAlive?.persistStateToStore().catch(() => {});
    return ok(
      res.keepAliveEnabled ? `已为 ${endpoint} 开启 60s 后台保活心跳` : `已为 ${endpoint} 关闭后台保活心跳`,
      { endpoint, keepAliveEnabled: res.keepAliveEnabled, status: keepAlive?.getStatus(endpoint) ?? null }
    );
  });

  const raceRes = (race: RaceJobSnapshot | null) => ({ race, races: getVisibleRacesSafe(racer) });

  reg(
    'app_race_start',
    'Start GPU Race',
    {
      specs: z.array(z.enum(['T4', 'L4', 'A100_40', 'A100_80', 'H100', 'G4'])).min(1).optional(),
      minVramGb: zOptNum,
      count: z.number().int().min(1).max(8).optional(),
      accountId: zOptStr,
    },
    async (args) => {
      if (!racer) throw new Error('抢卡引擎尚未初始化');
      const race = await racer.start({ ...args, owner: 'ui-panel', reserveForOwner: false });
      return ok(race.statusMessage, raceRes(race));
    }
  );

  reg('app_race_status', 'Race Status', { raceId: zOptStr }, async (a) => {
    const race = racer?.getSnapshot(a.raceId?.trim() || undefined) ?? null;
    return ok(race ? race.statusMessage : 'idle', raceRes(race));
  });

  reg('app_race_stop', 'Stop Race', { raceId: zOptStr }, async (a) => {
    const race = racer ? await racer.stop({ raceId: a.raceId?.trim() || undefined, force: true }) : null;
    return ok(race ? race.statusMessage : '已停止', raceRes(race));
  });

  reg('app_race_dismiss', 'Dismiss Race', { raceId: zOptStr }, async (a) => {
    const race = racer ? racer.dismiss(a.raceId?.trim() || undefined) : null;
    return ok('dismissed', raceRes(race));
  });

  reg('app_check_update', 'Check Updates', { force: zOptBool }, async (args) => {
    if (!updater) throw new Error('Plugin updater is not initialized.');
    const result = await updater.checkForUpdate({ force: Boolean(args.force) });
    const summary = result.error
      ? `Update check failed: ${result.error}`
      : result.restartRequired && result.appliedVersion
        ? `Updated to v${result.appliedVersion} on disk; reload plugin to activate.`
        : result.updateAvailable && result.latestVersion
          ? `Update available: v${result.currentVersion} -> v${result.latestVersion}`
          : `Up to date (v${result.currentVersion})`;
    return ok(summary, result);
  });

  reg(
    'app_apply_update',
    'Apply Update',
    { targetTag: zStr.min(1).max(64).optional(), force: zOptBool },
    async (args) => {
      if (!updater) throw new Error('Plugin updater is not initialized.');
      const result = await updater.applyUpdate({ targetTag: args.targetTag, force: Boolean(args.force) });
      const hotReloadSupported = updater.isHotReloadSupported();
      let finalResult = { ...result, hotReloadSupported, hotReloadScheduled: false };
      if (result.updated && hotReloadSupported) {
        finalResult = {
          ...result,
          hotReloadSupported: true,
          hotReloadScheduled: true,
          message: `Updated agy-colab from v${result.fromVersion} to v${result.toVersion} (SHA-256 verified). Automatic zero-restart hot-reload scheduled.`,
        };
        setTimeout(() => updater.requestHotReload('update_applied'), 80);
      }
      return ok(finalResult.message, finalResult);
    }
  );

  registerAppTool(
    server,
    'app_reload_server',
    {
      title: 'Hot-Reload MCP Server',
      description: 'Zero-restart hot-swap of supervised MCP worker from disk.',
      inputSchema: { force: zOptBool },
      _meta: appMeta,
    },
    async (args) => {
      if (!args.force && racer?.isRunning()) {
        throw new Error('当前有抢卡任务运行中，请先停止抢卡后再热重载服务端（或传入 force: true）。 / Active GPU race running; stop it before reloading.');
      }
      const previousVersion = updater?.getCurrentVersion() ?? 'unknown';
      const disk = updater?.getDiskState() ?? { diskVersion: null, diskBuildId: null };
      const diskVersion = disk.diskVersion ?? previousVersion;
      const previousBuildId = serverBuildId ?? updater?.getServerBuildId() ?? 'unknown';
      const diskBuildId = disk.diskBuildId ?? previousBuildId;
      const supervised = Boolean(updater?.isHotReloadSupported());

      if (!supervised) {
        const message = '当前为非托管进程模式，不支持无感热重载；请在 Plugins Manager 开关插件或重启宿主一次以启用热重载。';
        return ok(message, {
          reloading: false,
          supervised: false,
          previousVersion,
          diskVersion,
          previousBuildId,
          diskBuildId,
          pid: process.pid,
          message,
        });
      }

      setTimeout(() => updater?.requestHotReload('manual_ui_reload'), 60);
      const message = `正在无感热重载 MCP 服务端（v${previousVersion} -> v${diskVersion}），无需重启宿主。`;
      return ok(message, {
        reloading: true,
        supervised: true,
        previousVersion,
        diskVersion,
        previousBuildId,
        diskBuildId,
        pid: process.pid,
        message,
      });
    }
  );

  const getHubWithSyncs = async () => {
    const [hub, sessions, leases] = await Promise.all([
      store.getHubPublicState(),
      store.listRuntimeSessions(),
      store.getLeases(),
    ]);
    const runtimeSyncs = Array.from(new Set([...Object.keys(sessions), ...Object.keys(leases)])).map((ep) => {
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
    return { ...hub, runtimeSyncs };
  };

  const verifyAndSaveHf = async (id: string, token: string): Promise<{ verification: VerifyHfTokenResult; updated: Awaited<ReturnType<PluginStore['updateHfTokenVerification']>> }> => {
    const [config, vault] = await Promise.all([store.getConfig(), store.getHubVaultRaw()]);
    const verification = await verifyHfToken(token, config, {
      mirrorEndpoint: vault.settings.defaultMirrorEndpoint || undefined,
    });
    const updated = await store.updateHfTokenVerification(id, {
      ok: verification.ok,
      username: verification.username,
      fullname: verification.fullname,
      tokenType: verification.tokenType,
      error: verification.error,
      checkedAt: verification.checkedAt,
    });
    return { verification, updated };
  };

  reg('app_hub_get', 'Get Model Hub', {}, async () => {
    const hub = await getHubWithSyncs();
    return ok(`Model Hub: ${hub.tokens.length} token(s)`, hub);
  });

  reg(
    'app_hub_save_token',
    'Save HF Token',
    { id: zOptStr, label: zReqStr, token: zOptStr, note: zOptStr, isDefault: zOptBool, verify: zOptBool },
    async (args) => {
      let saved = await store.saveHfToken(args);
      let verification: VerifyHfTokenResult | undefined;
      if (args.verify !== false && (!args.id || Boolean(args.token?.trim()))) {
        const res = await verifyAndSaveHf(saved.id, saved.token);
        verification = res.verification;
        if (res.updated) saved = res.updated;
      }
      const { token: _secret, ...publicToken } = saved;
      return ok(`Saved HF token profile "${publicToken.label}" (${publicToken.maskedToken})`, {
        token: publicToken as HfTokenPublicView,
        ...(verification ? { verification } : {}),
        hub: await getHubWithSyncs(),
      });
    }
  );

  reg('app_hub_delete_token', 'Delete HF Token', { id: zReqStr }, async (args) => {
    const deleted = await store.deleteHfToken(args.id);
    return ok(deleted ? `Deleted HF token ${args.id}` : `HF token not found: ${args.id}`, {
      deleted,
      hub: await getHubWithSyncs(),
    });
  });

  reg('app_hub_verify_token', 'Verify HF Token', { id: zReqStr }, async (args) => {
    const rawRec = await store.getHfTokenRawById(args.id);
    if (!rawRec) throw new Error(`未找到 HuggingFace Token: ${args.id}`);
    const { verification, updated } = await verifyAndSaveHf(rawRec.id, rawRec.token);
    const { token: _secret, ...publicToken } = updated ?? rawRec;
    return ok(
      verification.ok
        ? `Verified ${publicToken.label}: @${verification.username || 'unknown'}`
        : `Verification failed for ${publicToken.label}: ${verification.error || 'unknown error'}`,
      { verification, token: publicToken as HfTokenPublicView, hub: await getHubWithSyncs() }
    );
  });

  reg(
    'app_hub_save_settings',
    'Save Hub Settings',
    { autoInjectOnExec: zOptBool, hfHomeDir: zOptStr, enableHfTransfer: zOptBool, defaultMirrorEndpoint: zOptStr },
    async (args) => ok('Updated Model Hub injection settings', { settings: await store.updateHubSettings(args), hub: await getHubWithSyncs() })
  );

  reg('app_hub_sync_runtime', 'Sync HF Token', { endpoint: zOptStr, hfProfile: zOptStr }, async (args) => {
    if (!executor) throw new Error('RuntimeExecutor 尚未初始化。');
    const targets = args.endpoint?.trim()
      ? [args.endpoint.trim()]
      : Array.from(
          new Set([
            ...Object.keys(await store.listRuntimeSessions()),
            ...Object.keys(await store.getLeases()),
          ])
        );
    const results = [];
    for (const ep of targets) {
      results.push(await executor.syncHfToRuntime(ep, { hfProfile: args.hfProfile, force: true }));
    }
    const okCount = results.filter((r) => r.ok).length;
    return ok(
      targets.length === 0
        ? '当前没有运行中的 Colab GPU 实例可同步。'
        : `已向 ${okCount}/${targets.length} 张运行中 GPU 同步 HuggingFace 凭据。`,
      { results, hub: await getHubWithSyncs() }
    );
  });

  const runDriveMount = async <T extends { message: string; status?: string }>(
    fn: (exec: RuntimeExecutor) => Promise<T>,
    invalidateOnMount = false
  ) => {
    if (!executor) throw new Error('RuntimeExecutor 尚未初始化。');
    const secrets = await store.listHubSecretValues().catch(() => []);
    try {
      const res = await fn(executor);
      if (invalidateOnMount && res.status === 'mounted') cache?.invalidateAll();
      return ok(scrubSecretsFromText(res.message, secrets), res);
    } catch (err) {
      throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
    }
  };

  reg(
    'app_drive_mount_start',
    'Start Drive Mount',
    { endpoint: zReqStr, mountPath: zOptStr, forceRemount: zOptBool, timeoutSec: z.number().int().min(15).max(300).optional() },
    (a) => runDriveMount((e) => e.startDriveMount(a.endpoint, a), true)
  );

  reg(
    'app_drive_mount_confirm',
    'Confirm Drive Mount',
    { authSessionId: zReqStr, timeoutSec: z.number().int().min(15).max(300).optional() },
    (a) => runDriveMount((e) => e.confirmDriveMount(a.authSessionId, { timeoutSec: a.timeoutSec }), true)
  );

  reg('app_drive_mount_cancel', 'Cancel Drive Mount', { authSessionId: zReqStr }, (a) =>
    runDriveMount((e) => e.cancelDriveMount(a.authSessionId))
  );

  const appTunnelPortSchema = z.union([
    z.number().int().min(1).max(65535),
    z.object({
      remotePort: z.number().int().min(1).max(65535),
      localPort: z.number().int().min(1).max(65535).optional(),
      label: z.string().max(40).optional(),
    }),
  ]);

  reg(
    'app_tunnel_manage',
    'Manage Local Port Forwarding Tunnels',
    {
      action: z.enum(['open', 'close', 'list', 'stop_daemon']),
      endpoint: zOptStr,
      ports: z.array(appTunnelPortSchema).max(16).optional(),
      force: zOptBool,
    },
    async (args) => {
      const secrets = await store.listHubSecretValues().catch(() => []);
      try {
        if (args.action === 'stop_daemon') {
          const stopRes = await stopTunnelDaemon({ store });
          cache?.invalidateAll();
          return ok(
            stopRes.alreadyStopped
              ? '后台端口转发守护进程未运行'
              : `已停止后台端口转发守护进程 (pid=${stopRes.previousPid ?? 'unknown'})`,
            stopRes
          );
        }
        if (args.action === 'list') {
          const res = await listTunnels(store, args.endpoint);
          return ok(scrubSecretsFromText(res.message, secrets), res);
        }
        const endpoint = args.endpoint?.trim();
        if (!endpoint) throw new Error('endpoint 不能为空');
        if (args.action === 'close') {
          const res = await closeTunnelPorts(store, {
            endpoint,
            ...(args.ports ? { ports: args.ports as TunnelPortInput[] } : {}),
          });
          cache?.invalidateAll();
          return ok(scrubSecretsFromText(res.message, secrets), res);
        }
        if (!args.ports || args.ports.length === 0) {
          throw new Error('请至少指定一个转发端口');
        }
        const res = await openTunnelPorts(
          {
            store,
            executor,
            colabRunScriptPath,
          },
          {
            endpoint,
            ports: args.ports as TunnelPortInput[],
            force: args.force,
          }
        );
        cache?.invalidateAll();
        return ok(scrubSecretsFromText(res.message, secrets), res);
      } catch (err) {
        throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
      }
    }
  );

  reg(
    'app_test_race_notify',
    'Test Race Notify',
    { desktop: zOptBool, sound: zOptBool, locale: z.enum(['zh', 'en']).optional() },
    async (args) => {
      const cfg = await store.getConfig();
      const isEn = args.locale === 'en';
      const result = await (notifier ?? createRaceNotifier()).notify({
        title: isEn ? 'Colab GPU · Alert Test' : 'Colab GPU · 抢卡提醒测试',
        body: isEn ? 'GPU claimed alert popup and chime are working!' : '后台抢到显卡后将以此弹窗与和弦提示音提醒您！',
        desktop: args.desktop ?? cfg.raceNotifyDesktop,
        sound: args.sound ?? cfg.raceNotifySound,
      });
      return ok(
        isEn
          ? `Alert test (${result.platform}): desktop=${result.desktopSent ? 'sent' : 'skipped'}, sound=${result.soundPlayed ? 'played' : 'skipped'}`
          : `抢卡提醒测试 (${result.platform})：桌面弹窗=${result.desktopSent ? '已发送' : '未发送'}，提示音=${result.soundPlayed ? '已播放' : '已跳过'}`,
        { desktopSent: result.desktopSent, soundPlayed: result.soundPlayed, platform: result.platform }
      );
    }
  );
}
