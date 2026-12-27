import type { ColabApiClient, CcuInfo, ListedAssignment } from '../colab/api.js';
import type { AuthManager } from '../colab/auth.js';
import {
  resolveEffectiveKeepAlive,
  type KeepAliveManager,
  type ObservedKeepAliveRuntime,
} from '../colab/keepalive.js';
import type { RaceManager } from '../colab/racer.js';
import {
  extractRegionFromProxyUrl,
  fetchRuntimeKernels,
  fetchRuntimeResources,
  formatShapeLabel,
  type RuntimeResourcesSnapshot,
} from '../colab/runtime.js';
import { formatEndpointTunnelView, type TunnelEndpointPublicView } from '../colab/tunnel.js';
import { globalProxyPool, type ProxyPoolSnapshot } from '../net/proxy-pool.js';
import type { ExpiringBatchSummary } from '../state/balance-ledger.js';
import { DashboardCache, type AccountSyncState, type IdleReason } from '../state/dashboard-cache.js';
import { readLegacySessionMap } from '../state/legacy-sync.js';
import {
  effectiveFinishAt,
  getActiveTaskBoundEndpoints,
  type AccountMeta,
  type DriveAutoMountStatus,
  type HubPublicSummary,
  type LeaseEntry,
  type PluginConfig,
  type PluginStore,
  type PoolTask,
  type RuntimeSessionRecord,
} from '../state/store.js';

function resolveActiveLeaseReservation(
  lease: LeaseEntry | undefined,
  nowMs = Date.now()
): { reservedFor: string | null; reservedUntil: string | null } {
  if (lease?.state === 'ready' && lease.reservedFor && lease.reservedUntil) {
    const resMs = Date.parse(lease.reservedUntil);
    if (Number.isFinite(resMs) && resMs > nowMs) {
      return { reservedFor: lease.reservedFor, reservedUntil: lease.reservedUntil };
    }
  }
  return { reservedFor: null, reservedUntil: null };
}

export const PROTOCOL_VERSION = 3;

export interface BuildLiveDashboardOptions {
  force?: boolean;
  localOnly?: boolean;
  serverBuildId?: string;
  pluginVersion?: string;
  updatePendingVersion?: string | null;
  keepAlive?: KeepAliveManager;
}

export interface AccountDashboardView {
  id: string;
  label: string;
  email: string;
  note: string;
  autoMountDrive?: boolean;
  frozen?: boolean;
  frozenAt?: string;
  activeGpuCount: number;
  rateLimited412?: boolean;
  eligibleGpus?: string[];
  eligibleTpus?: string[];
  detectedTier?: 'Pro+' | 'Pro' | 'Free';
  expiringBatch: ExpiringBatchSummary | null;
  source: 'oauth' | 'imported';
  createdAt: string;
  hasLegacyLink: boolean;
  lockedByActiveGpu: boolean;
  status: 'ok' | 'error';
  syncState?: AccountSyncState;
  lastSyncedAt?: string;
  consecutiveFailures?: number;
  lastSyncError?: string;
  error?: string;
  ccu: CcuInfo | null;
}

export interface RuntimeDashboardView {
  endpoint: string;
  sessionName: string;
  isGhost: boolean;
  accountId: string;
  accountLabel: string;
  accountEmail: string;
  accelerator: string;
  machineShape: 'High-RAM' | 'Standard';
  region: string;
  proxyUrl: string;
  tokenExpiresInSeconds: number;
  leaseState?: 'ready' | 'in_use';
  reservedFor?: string | null;
  reservedUntil?: string | null;
  owner: string;
  ownerNote: string;
  lastExecutionAt: string | null;
  resources: RuntimeResourcesSnapshot | null;
  idleMinutes?: number;
  idleThresholdMinutes?: number;
  idleReason?: IdleReason | null;
  kernelBusy?: boolean;
  lastKernelActivityAt?: string | null;
  snoozeUntil?: string | null;
  keepConfirmed?: boolean;
  keepAliveEnabled?: boolean;
  lastHeartbeatSecAgo?: number | null;
  lastHeartbeatAt?: string | null;
  keepAliveError?: string | null;
  lastKernelPingAt?: string | null;
  kernelActionReason?: string | null;
  kernelPausedIdle?: boolean;
  daemonActive?: boolean;
  daemonPid?: number | null;
  driveMounted?: boolean;
  driveMountPath?: string | null;
  driveMountedAt?: string | null;
  driveAutoMountStatus?: DriveAutoMountStatus | null;
  driveAutoMountNote?: string | null;
  tunnels?: TunnelEndpointPublicView | null;
}

export interface DashboardAlert {
  id: string;
  severity: 'critical' | 'warning';
  code: 'GHOST_GPU' | 'IDLE_BURN' | 'ACCOUNT_ERROR';
  title: string;
  detail: string;
  accountId?: string;
  endpoint?: string;
}

export interface LiveDashboardSnapshot {
  mode: 'live';
  protocolVersion: number;
  serverBuildId: string;
  pluginVersion?: string;
  updatePendingVersion?: string | null;
  config: PluginConfig;
  proxyPoolStatus: ProxyPoolSnapshot;
  accounts: AccountDashboardView[];
  runtimes: RuntimeDashboardView[];
  tasks: PoolTask[];
  hubSummary?: HubPublicSummary;
  alerts: DashboardAlert[];
  totals: {
    totalBalance: number;
    totalHourlyBurn: number;
    activeRuntimeCount: number;
    readyCount: number;
    inUseCount: number;
    idleBurnCount: number;
    ghostCount: number;
  };
  syncSummary?: {
    freshCount: number;
    staleCount: number;
    errorCount: number;
    frozenCount?: number;
  };
  fetchedAt: string;
}

function enrichTasksWithRuntimes(tasks: PoolTask[], runtimes: RuntimeDashboardView[]): PoolTask[] {
  if (tasks.length === 0 || runtimes.length === 0) return tasks;
  const runtimeByEndpoint = new Map<string, RuntimeDashboardView>(
    runtimes.map((rt) => [rt.endpoint, rt])
  );
  return tasks.map((task) => {
    if (!task.assignedEndpoint) return task;
    const rt = runtimeByEndpoint.get(task.assignedEndpoint);
    if (!rt) return task;
    const inferredGpu =
      task.assignedGpu ||
      `${rt.accelerator}${rt.resources?.vramTotalGb ? ` ${Math.round(rt.resources.vramTotalGb)}G` : ''}`;
    const inferredAccount = task.accountLabel || rt.accountLabel;
    if (inferredGpu === task.assignedGpu && inferredAccount === task.accountLabel) {
      return task;
    }
    return {
      ...task,
      assignedGpu: inferredGpu,
      accountLabel: inferredAccount,
    };
  });
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]);
    }
  });

  await Promise.all(workers);
  return results;
}

function buildActiveTaskEndpointMaps(runningTasks: PoolTask[]): {
  activeTaskUpdatedByEndpoint: Map<string, string>;
  activeTaskEstimatedFinishByEndpoint: Map<string, string>;
} {
  const activeTaskUpdatedByEndpoint = new Map<string, string>();
  const activeTaskUpdatedMsByEndpoint = new Map<string, number>();
  const activeTaskEstimatedFinishByEndpoint = new Map<string, string>();
  const activeTaskEstimatedFinishMsByEndpoint = new Map<string, number>();

  for (const t of runningTasks) {
    // Prefer the zero-token auto-calibrated ETA (tqdm / steps / progress rate / history) over the Agent's guess.
    const finishIso = effectiveFinishAt(t);
    const finishMs = finishIso ? Date.parse(finishIso) : NaN;
    const updatedMs = Date.parse(t.updatedAt);
    for (const ep of getActiveTaskBoundEndpoints(t)) {
      const prevUpdatedMs = activeTaskUpdatedMsByEndpoint.get(ep);
      if (prevUpdatedMs === undefined || updatedMs > prevUpdatedMs) {
        activeTaskUpdatedByEndpoint.set(ep, t.updatedAt);
        activeTaskUpdatedMsByEndpoint.set(ep, updatedMs);
      }
      if (Number.isFinite(finishMs) && finishIso) {
        const prevFinishMs = activeTaskEstimatedFinishMsByEndpoint.get(ep);
        if (prevFinishMs === undefined || finishMs > prevFinishMs) {
          activeTaskEstimatedFinishByEndpoint.set(ep, finishIso);
          activeTaskEstimatedFinishMsByEndpoint.set(ep, finishMs);
        }
      }
    }
  }

  return { activeTaskUpdatedByEndpoint, activeTaskEstimatedFinishByEndpoint };
}

function summarizeDashboard(
  accounts: AccountDashboardView[],
  runtimes: RuntimeDashboardView[],
  hasLegacyStoreByAccountId: Map<string, boolean>
): Pick<LiveDashboardSnapshot, 'alerts' | 'totals' | 'syncSummary'> {
  const alerts: DashboardAlert[] = [];
  let ghostCount = 0;
  let idleBurnCount = 0;
  let readyCount = 0;
  let inUseCount = 0;

  for (const rt of runtimes) {
    if (rt.isGhost) {
      ghostCount += 1;
      const hasLegacyStore = hasLegacyStoreByAccountId.get(rt.accountId) ?? false;
      alerts.push({
        id: `ghost-${rt.endpoint}`,
        severity: 'critical',
        code: 'GHOST_GPU',
        title: `发现无名幽灵卡 [?] ${rt.endpoint}`,
        detail: hasLegacyStore
          ? `账号 ${rt.accountLabel} (${rt.accelerator}) 未在本地 sessions.json 登记，但正在后台计费！`
          : `账号 ${rt.accountLabel} (${rt.accelerator}) 未在本地租约或任务池登记，但正在后台计费！`,
        accountId: rt.accountId,
        endpoint: rt.endpoint,
      });
      continue;
    }

    if (rt.idleReason && !rt.keepConfirmed) {
      idleBurnCount += 1;
      const mins = rt.idleMinutes ?? 0;
      const vramText =
        rt.resources?.vramUsedGb != null && rt.resources?.vramTotalGb != null
          ? `${rt.resources.vramUsedGb}/${rt.resources.vramTotalGb} GB`
          : '未知';

      let title = `${rt.sessionName} 疑似空烧 ${mins} 分钟`;
      let detail = `当前显存 ${vramText} 且持续无波动，请确认「保留 1 小时」或「立即关停」。`;

      if (rt.idleReason === 'bare_idle') {
        title = `${rt.sessionName} 疑似裸机空烧 ${mins} 分钟`;
        detail = `显存近空（${vramText}）且硬件持续无波动，请确认「保留 1 小时」或「立即关停」。`;
      } else if (rt.idleReason === 'vram_resident') {
        title = `${rt.sessionName} 模型驻留闲置 ${mins} 分钟`;
        detail = `显存仍占 ${vramText} 但持续无计算，任务是否已结束？可「保留 1 小时」或「立即关停」。`;
      } else if (rt.idleReason === 'keepalive_idle') {
        title = `${rt.sessionName} 疑似保活空跑 ${mins} 分钟`;
        detail = `Kernel 占用但显存近空（${vramText}）且长期无波动，请核查是否为保活脚本空跑。`;
      } else if (rt.idleReason === 'ready_timeout') {
        title = `${rt.sessionName} 待用超时 ${mins} 分钟（仍在计费）`;
        detail = '待用卡长时间未被 Agent 认领，若暂不需要可立即关停止损。';
      }

      alerts.push({
        id: `idle-${rt.endpoint}`,
        severity: 'warning',
        code: 'IDLE_BURN',
        title,
        detail,
        accountId: rt.accountId,
        endpoint: rt.endpoint,
      });
      continue;
    }

    if (rt.leaseState === 'ready') {
      readyCount += 1;
    } else {
      inUseCount += 1;
    }
  }

  for (const acct of accounts) {
    if (acct.status === 'error') {
      alerts.push({
        id: `acct-err-${acct.id}`,
        severity: 'warning',
        code: 'ACCOUNT_ERROR',
        title: `账号 ${acct.label} 同步受阻${acct.consecutiveFailures ? ` (连续 ${acct.consecutiveFailures} 次)` : ''}`,
        detail: acct.error || acct.lastSyncError || '未知错误',
        accountId: acct.id,
      });
    }
  }

  let totalBalance = 0;
  let totalHourlyBurn = 0;
  let freshCount = 0;
  let staleCount = 0;
  let errorCount = 0;
  let frozenCount = 0;
  for (const a of accounts) {
    totalBalance += a.ccu?.currentBalance ?? 0;
    totalHourlyBurn += a.ccu?.consumptionRateHourly ?? 0;
    if (a.syncState === 'fresh') freshCount += 1;
    else if (a.syncState === 'stale') staleCount += 1;
    if (a.syncState === 'error' || a.status === 'error') errorCount += 1;
    if (a.frozen || a.syncState === 'frozen') frozenCount += 1;
  }

  return {
    alerts,
    totals: {
      totalBalance: Math.round(totalBalance * 100) / 100,
      totalHourlyBurn: Math.round(totalHourlyBurn * 100) / 100,
      activeRuntimeCount: runtimes.length,
      readyCount,
      inUseCount,
      idleBurnCount,
      ghostCount,
    },
    syncSummary: {
      freshCount,
      staleCount,
      errorCount,
      frozenCount,
    },
  };
}

function applyTunnelStatus(
  runtimes: RuntimeDashboardView[],
  store: PluginStore
): RuntimeDashboardView[] {
  const storeAny = store as Partial<PluginStore>;
  if (typeof storeAny.readTunnelStateSync !== 'function') return runtimes;
  let state;
  try {
    state = storeAny.readTunnelStateSync();
  } catch {
    return runtimes;
  }
  const byEndpoint = state?.endpoints;
  if (!byEndpoint) return runtimes;
  return runtimes.map((rt) => {
    const epState = byEndpoint[rt.endpoint];
    if (!epState || epState.ports.length === 0) {
      if (rt.tunnels) {
        const { tunnels: _prev, ...rest } = rt;
        return rest;
      }
      return rt;
    }
    return {
      ...rt,
      tunnels: formatEndpointTunnelView(epState),
    };
  });
}

function applyKeepAliveStatus(
  runtimes: RuntimeDashboardView[],
  keepAlive?: KeepAliveManager
): RuntimeDashboardView[] {
  if (!keepAlive) return runtimes;
  return runtimes.map((rt) => {
    const status = keepAlive.getStatus(rt.endpoint);
    if (!status) return rt;
    return {
      ...rt,
      keepAliveEnabled: status.enabled,
      lastHeartbeatSecAgo: status.lastHeartbeatSecAgo,
      lastHeartbeatAt: status.lastHeartbeatAt,
      keepAliveError: status.lastError,
      lastKernelPingAt: status.lastKernelPingAt ?? null,
      kernelActionReason: status.kernelActionReason ?? null,
      kernelPausedIdle: Boolean(status.kernelPausedIdle),
      daemonActive: Boolean(status.daemonActive),
      daemonPid: status.daemonPid ?? null,
    };
  });
}

async function overlayLocalDashboardState(params: {
  base: Omit<LiveDashboardSnapshot, 'tasks'>;
  store: PluginStore;
  activeCache: DashboardCache;
  racer?: RaceManager;
  serverBuildId: string;
  options?: BuildLiveDashboardOptions;
}): Promise<LiveDashboardSnapshot> {
  const { base, store, activeCache, racer, serverBuildId, options } = params;
  const [config, accountMetas, leases, rawTasks, hubState, runtimeSessions] = await Promise.all([
    store.getConfig(),
    store.listAccounts(),
    store.getLeases(),
    store.listTasks(),
    store.getHubPublicState(),
    store.listRuntimeSessions().catch(() => ({} as Record<string, RuntimeSessionRecord>)),
  ]);
  globalProxyPool.setAffinityAccounts(accountMetas.filter((m) => !m.frozen).map((m) => m.id));

  const expiringBatches = await Promise.all(
    accountMetas.map((m) => store.getAccountExpiringBatch(m.id))
  );

  const runningTasks = rawTasks.filter((t) => t.status === 'running');
  const { activeTaskUpdatedByEndpoint, activeTaskEstimatedFinishByEndpoint } =
    buildActiveTaskEndpointMaps(runningTasks);

  const accountMetaById = new Map<string, AccountMeta>(accountMetas.map((m) => [m.id, m]));
  const hasLegacyStoreByAccountId = new Map<string, boolean>(
    accountMetas.map((m) => [m.id, Boolean(m.legacySessionsPath)])
  );
  const legacyMapByPath = new Map<string, ReturnType<typeof readLegacySessionMap>>();
  const getLegacyMap = (legacyPath?: string) => {
    if (!legacyPath) return {};
    let cached = legacyMapByPath.get(legacyPath);
    if (!cached) {
      cached = readLegacySessionMap(legacyPath);
      legacyMapByPath.set(legacyPath, cached);
    }
    return cached;
  };

  const nowMs = Date.now();
  const retainedRuntimes: RuntimeDashboardView[] = [];
  const runtimeCountByAccountId = new Map<string, number>();

  for (const rt of base.runtimes) {
    const meta = accountMetaById.get(rt.accountId);
    if (!meta || meta.frozen) {
      continue;
    }

    const legacyMap = getLegacyMap(meta.legacySessionsPath);
    const hasLegacyStore = Boolean(meta.legacySessionsPath);
    const legacy = legacyMap[rt.endpoint];
    const lease = leases[rt.endpoint];
    const hasLocalLease = Boolean(lease && (lease.state || lease.sessionName || lease.owner));
    const hasBoundTask = activeTaskUpdatedByEndpoint.has(rt.endpoint);
    const isGhost = hasLegacyStore
      ? !legacy && !hasLocalLease
      : !hasLocalLease && !hasBoundTask;
    const sessionName =
      legacy?.name || lease?.sessionName || (isGhost ? `[?] ${rt.endpoint}` : rt.endpoint);
    const leaseState: 'ready' | 'in_use' = lease?.state === 'ready' ? 'ready' : 'in_use';
    const reservation = resolveActiveLeaseReservation(lease, nowMs);
    const snoozeTs = lease?.snoozeUntil ? Date.parse(lease.snoozeUntil) : NaN;
    const snoozeUntil =
      Number.isFinite(snoozeTs) && snoozeTs > nowMs ? lease!.snoozeUntil! : null;
    const keepAliveEnabled = resolveEffectiveKeepAlive({
      isGhost,
      leaseKeepAlive: lease?.keepAliveEnabled,
      defaultKeepAlive: config.defaultKeepAlive,
    });
    const rtSession = runtimeSessions[rt.endpoint];

    const telemetry = activeCache.recomputeRuntimeIdle(
      rt.endpoint,
      {
        resources: rt.resources,
        kernelBusy: rt.kernelBusy,
        idleMinutes: rt.idleMinutes,
        lastKernelActivityAt: rt.lastKernelActivityAt,
      },
      config.idleAlertMinutes,
      undefined,
      {
        leaseState,
        leaseCreatedAt: lease?.createdAt || lease?.updatedAt || null,
        leaseReadySince: lease?.readySince || lease?.createdAt || lease?.updatedAt || null,
        accelerator: rt.accelerator,
        machineShape: rt.machineShape,
        activeTaskUpdatedAt: activeTaskUpdatedByEndpoint.get(rt.endpoint) ?? null,
        activeTaskEstimatedFinishAt: activeTaskEstimatedFinishByEndpoint.get(rt.endpoint) ?? null,
      }
    );

    const {
      driveMounted: _prevDriveMounted,
      driveMountPath: _prevDriveMountPath,
      driveMountedAt: _prevDriveMountedAt,
      driveAutoMountStatus: _prevDriveAutoStatus,
      driveAutoMountNote: _prevDriveAutoNote,
      ...rtBase
    } = rt;

    retainedRuntimes.push({
      ...rtBase,
      sessionName,
      isGhost,
      accountLabel: meta.label,
      accountEmail: meta.email,
      leaseState,
      reservedFor: reservation.reservedFor,
      reservedUntil: reservation.reservedUntil,
      owner: lease?.owner || (legacy?.name ? `session:${legacy.name}` : '未登记归属'),
      ownerNote: lease?.note || '',
      lastExecutionAt: legacy?.last_execution?.[2] ?? rt.lastExecutionAt,
      resources: telemetry.resources,
      idleMinutes: telemetry.idleMinutes,
      idleThresholdMinutes: telemetry.idleThresholdMinutes,
      idleReason: telemetry.idleReason,
      kernelBusy: telemetry.kernelBusy,
      lastKernelActivityAt: telemetry.lastKernelActivityAt,
      snoozeUntil,
      keepConfirmed: Boolean(snoozeUntil),
      keepAliveEnabled,
      ...(rtSession?.driveMounted
        ? {
            driveMounted: true,
            driveMountPath: rtSession.driveMountPath || '/content/drive',
            driveMountedAt: rtSession.driveMountedAt || null,
          }
        : {}),
      ...(rtSession?.driveAutoMountStatus
        ? {
            driveAutoMountStatus: rtSession.driveAutoMountStatus,
            ...(rtSession.driveAutoMountNote
              ? { driveAutoMountNote: rtSession.driveAutoMountNote }
              : {}),
          }
        : {}),
    });

    runtimeCountByAccountId.set(meta.id, (runtimeCountByAccountId.get(meta.id) ?? 0) + 1);
  }

  const runtimesWithKeepAlive = applyTunnelStatus(
    applyKeepAliveStatus(retainedRuntimes, options?.keepAlive),
    store
  );

  const cachedAccountById = new Map<string, AccountDashboardView>(
    base.accounts.map((a) => [a.id, a])
  );
  const rateLimitedIds = racer?.getRateLimitedAccounts();

  const overlaidAccounts: AccountDashboardView[] = accountMetas.map((meta, idx) => {
    const expiringBatch = expiringBatches[idx];
    if (meta.frozen) {
      return {
        id: meta.id,
        label: meta.label,
        email: meta.email,
        note: typeof meta.note === 'string' ? meta.note : '',
        autoMountDrive: Boolean(meta.autoMountDrive),
        frozen: true,
        ...(meta.frozenAt ? { frozenAt: meta.frozenAt } : {}),
        activeGpuCount: 0,
        rateLimited412: false,
        expiringBatch,
        source: meta.source,
        createdAt: meta.createdAt,
        hasLegacyLink: Boolean(meta.legacyAdcPath),
        lockedByActiveGpu: false,
        status: 'ok',
        syncState: 'frozen',
        consecutiveFailures: 0,
        ccu: null,
      };
    }

    const prev = cachedAccountById.get(meta.id);
    const cachedLive = prev && !prev.frozen && prev.syncState !== 'frozen' ? prev : null;
    const rtCount = runtimeCountByAccountId.get(meta.id) ?? 0;
    const ccu = cachedLive?.ccu ?? null;
    const activeGpuCount = ccu ? Math.max(rtCount, ccu.assignmentsCount) : rtCount;

    return {
      id: meta.id,
      label: meta.label,
      email: meta.email,
      note: typeof meta.note === 'string' ? meta.note : '',
      autoMountDrive: Boolean(meta.autoMountDrive),
      frozen: false,
      activeGpuCount,
      rateLimited412: rateLimitedIds?.has(meta.id) ?? false,
      eligibleGpus: cachedLive?.eligibleGpus ?? ccu?.eligibleGpus,
      eligibleTpus: cachedLive?.eligibleTpus ?? ccu?.eligibleTpus,
      ...(cachedLive?.detectedTier ? { detectedTier: cachedLive.detectedTier } : {}),
      expiringBatch,
      source: meta.source,
      createdAt: meta.createdAt,
      hasLegacyLink: Boolean(meta.legacyAdcPath),
      lockedByActiveGpu: activeGpuCount > 0,
      status: cachedLive?.status ?? 'ok',
      syncState: cachedLive?.syncState ?? 'stale',
      lastSyncedAt: cachedLive?.lastSyncedAt,
      consecutiveFailures: cachedLive?.consecutiveFailures ?? 0,
      lastSyncError: cachedLive?.lastSyncError,
      ...(cachedLive?.error ? { error: cachedLive.error } : {}),
      ccu,
    };
  });

  const summary = summarizeDashboard(
    overlaidAccounts,
    runtimesWithKeepAlive,
    hasLegacyStoreByAccountId
  );

  return {
    mode: 'live',
    protocolVersion: PROTOCOL_VERSION,
    serverBuildId,
    ...(options?.pluginVersion ? { pluginVersion: options.pluginVersion } : {}),
    ...(options?.updatePendingVersion !== undefined
      ? { updatePendingVersion: options.updatePendingVersion }
      : {}),
    config,
    proxyPoolStatus: globalProxyPool.getSnapshot(config),
    accounts: overlaidAccounts,
    runtimes: runtimesWithKeepAlive,
    tasks: enrichTasksWithRuntimes(rawTasks, runtimesWithKeepAlive),
    hubSummary: hubState.summary,
    alerts: summary.alerts,
    totals: summary.totals,
    syncSummary: summary.syncSummary,
    fetchedAt: base.fetchedAt,
  };
}

function extractEligibleAcceleratorsFromSpecs(
  specs: Array<{ eligible: boolean; variant: string; accelerator: string; shape: string }> | null | undefined
): { eligibleGpus?: string[]; eligibleTpus?: string[] } {
  if (!Array.isArray(specs) || specs.length === 0) return {};
  const gpus = new Set<string>();
  const tpus = new Set<string>();
  for (const item of specs) {
    if (!item || !item.eligible) continue;
    const accel = typeof item.accelerator === 'string' ? item.accelerator.trim().toUpperCase() : '';
    if (!accel || accel === 'NONE' || accel === 'CPU') continue;
    const variant = typeof item.variant === 'string' ? item.variant.trim().toUpperCase() : '';
    if (variant.includes('TPU')) {
      tpus.add(accel);
    } else if (!variant || variant.includes('GPU')) {
      gpus.add(accel);
    }
  }
  return {
    ...(gpus.size > 0 ? { eligibleGpus: Array.from(gpus) } : {}),
    ...(tpus.size > 0 ? { eligibleTpus: Array.from(tpus) } : {}),
  };
}

function normalizeDetectedTier(
  sub: { tier?: string; detectedTier?: 'Pro+' | 'Pro' | 'Free' } | null | undefined
): 'Pro+' | 'Pro' | 'Free' | undefined {
  if (!sub) return undefined;
  if (sub.detectedTier === 'Pro+' || sub.detectedTier === 'Pro' || sub.detectedTier === 'Free') {
    return sub.detectedTier;
  }
  const raw = typeof sub.tier === 'string' ? sub.tier.trim().toUpperCase() : '';
  if (!raw) return undefined;
  if (raw.includes('PRO_PLUS') || raw.includes('PRO+')) return 'Pro+';
  if (raw.includes('PRO')) return 'Pro';
  if (raw.includes('FREE') || raw.includes('NONE') || raw.includes('UNSPECIFIED')) return 'Free';
  return undefined;
}

export async function buildLiveDashboard(
  store: PluginStore,
  _auth: AuthManager,
  api: ColabApiClient,
  cache?: DashboardCache,
  racer?: RaceManager,
  options?: BuildLiveDashboardOptions
): Promise<LiveDashboardSnapshot> {
  const activeCache = cache ?? new DashboardCache();
  const force = Boolean(options?.force);
  const localOnly = Boolean(options?.localOnly) && !force;
  const serverBuildId = options?.serverBuildId ?? 'dev';
  const prevSnapshot = activeCache.getLastCompleted<Omit<LiveDashboardSnapshot, 'tasks'>>();
  const prevAccountById = new Map<string, AccountDashboardView>(
    (prevSnapshot?.accounts ?? []).map((a) => [a.id, a])
  );

  let fetchedLive = false;
  const base = await activeCache.runCoalesced<Omit<LiveDashboardSnapshot, 'tasks'>>(
    { force, localOnly },
    async () => {
      fetchedLive = true;
      const [config, accountMetas, runningTasks, runtimeSessions] = await Promise.all([
        store.getConfig(),
        store.listAccounts(),
        store.listTasks('running'),
        store.listRuntimeSessions().catch(() => ({} as Record<string, RuntimeSessionRecord>)),
      ]);
      globalProxyPool.setAffinityAccounts(accountMetas.filter((m) => !m.frozen).map((m) => m.id));

      const rateLimitedIds = racer?.getRateLimitedAccounts();
      const hasLegacyStoreByAccountId = new Map<string, boolean>(
        accountMetas.map((m) => [m.id, Boolean(m.legacySessionsPath)])
      );

      const { activeTaskUpdatedByEndpoint, activeTaskEstimatedFinishByEndpoint } =
        buildActiveTaskEndpointMaps(runningTasks);

    const enabledNodes = globalProxyPool.getEnabledNodeCount(config);
    const accountConcurrency = Math.min(6, Math.max(3, enabledNodes * 2));
    const perAccount = await mapWithConcurrency(accountMetas, accountConcurrency, async (meta: AccountMeta) => {
      if (meta.frozen) {
        options?.keepAlive?.untrackAccount(meta.id);
        const expiringBatch = await store.getAccountExpiringBatch(meta.id);
        const accountView: AccountDashboardView = {
          id: meta.id,
          label: meta.label,
          email: meta.email,
          note: typeof meta.note === 'string' ? meta.note : '',
          autoMountDrive: Boolean(meta.autoMountDrive),
          frozen: true,
          ...(meta.frozenAt ? { frozenAt: meta.frozenAt } : {}),
          activeGpuCount: 0,
          rateLimited412: false,
          expiringBatch,
          source: meta.source,
          createdAt: meta.createdAt,
          hasLegacyLink: Boolean(meta.legacyAdcPath),
          lockedByActiveGpu: false,
          status: 'ok',
          syncState: 'frozen',
          consecutiveFailures: 0,
          ccu: null,
        };
        return { accountView, runtimes: [] as RuntimeDashboardView[] };
      }

      // Capture per-account lease timestamps BEFORE listAssignments so any brand-new
      // or updated lease written concurrently (e.g. by RaceManager) is never pruned as stale.
      const preListLeases = await store.getLeases();
      const eligibleUpdatedAt: Record<string, string> = {};
      for (const [ep, entry] of Object.entries(preListLeases)) {
        if (!entry || !entry.accountId) continue;
        if (entry.accountId === meta.id) {
          eligibleUpdatedAt[ep] = entry.updatedAt || entry.createdAt || '';
        }
      }

      const reusableIdleCcu = !force ? activeCache.getReusableIdleCcu(meta.id) : null;
      const apiExt = api as Partial<ColabApiClient>;
      const hasGetSubscription = typeof apiExt.getSubscription === 'function';
      const hasListRuntimeSpecs = typeof apiExt.listRuntimeSpecs === 'function';
      let ccuResult: PromiseSettledResult<CcuInfo>;
      let ccuReusedFromCache = false;
      let assignmentsSettled: PromiseSettledResult<ListedAssignment[]>;
      let subscriptionSettled: PromiseSettledResult<{ tier: string; detectedTier?: 'Pro+' | 'Pro' | 'Free' } | null> = {
        status: 'fulfilled',
        value: null,
      };
      let runtimeSpecsSettled: PromiseSettledResult<
        Array<{ eligible: boolean; variant: string; accelerator: string; shape: string }> | null
      > = {
        status: 'fulfilled',
        value: null,
      };

      if (reusableIdleCcu) {
        [assignmentsSettled, subscriptionSettled, runtimeSpecsSettled] = await Promise.allSettled([
          api.listAssignments(meta.id),
          hasGetSubscription ? apiExt.getSubscription!(meta.id) : Promise.resolve(null),
          hasListRuntimeSpecs ? apiExt.listRuntimeSpecs!(meta.id) : Promise.resolve(null),
        ]);
        if (assignmentsSettled.status === 'fulfilled' && assignmentsSettled.value.length > 0) {
          [ccuResult] = await Promise.allSettled([api.getCcuInfo(meta.id)]);
        } else {
          ccuResult = { status: 'fulfilled', value: reusableIdleCcu };
          ccuReusedFromCache = true;
        }
      } else {
        [ccuResult, assignmentsSettled, subscriptionSettled, runtimeSpecsSettled] =
          await Promise.allSettled([
            api.getCcuInfo(meta.id),
            api.listAssignments(meta.id),
            hasGetSubscription ? apiExt.getSubscription!(meta.id) : Promise.resolve(null),
            hasListRuntimeSpecs ? apiExt.listRuntimeSpecs!(meta.id) : Promise.resolve(null),
          ]);
      }

      const latestLeases = await store.getLeases();
      let runtimeResult: PromiseSettledResult<RuntimeDashboardView[]>;
      if (assignmentsSettled.status === 'fulfilled') {
        const legacyMap = readLegacySessionMap(meta.legacySessionsPath);
        const hasLegacyStore = Boolean(meta.legacySessionsPath);
        const freshRuntimes: RuntimeDashboardView[] = await Promise.all(
          assignmentsSettled.value.map(async (a: ListedAssignment) => {
            const legacy = legacyMap[a.endpoint];
            const lease = latestLeases[a.endpoint];
            const hasLocalLease = Boolean(lease && (lease.state || lease.sessionName || lease.owner));
            const hasBoundTask = activeTaskUpdatedByEndpoint.has(a.endpoint);
            const isGhost = hasLegacyStore
              ? !legacy && !hasLocalLease
              : !hasLocalLease && !hasBoundTask;
            const sessionName =
              legacy?.name || lease?.sessionName || (isGhost ? `[?] ${a.endpoint}` : a.endpoint);
            const leaseState: 'ready' | 'in_use' = lease?.state === 'ready' ? 'ready' : 'in_use';
            const proxyUrl = a.runtimeProxyInfo?.url || '';
            const proxyToken = a.runtimeProxyInfo?.token || '';

            const [rawResources, kernelSummary] = await Promise.all([
              fetchRuntimeResources(proxyUrl, proxyToken, config, { accountId: meta.id }),
              fetchRuntimeKernels(proxyUrl, proxyToken, config, { accountId: meta.id }),
            ]);

            const telemetry = activeCache.reconcileRuntimeTelemetry(
              a.endpoint,
              rawResources,
              kernelSummary,
              config.idleAlertMinutes,
              undefined,
              {
                leaseState,
                leaseCreatedAt: lease?.createdAt || lease?.updatedAt || null,
                leaseReadySince: lease?.readySince || lease?.createdAt || lease?.updatedAt || null,
                accelerator: String(a.accelerator || 'GPU'),
                machineShape: formatShapeLabel(a.machineShape),
                activeTaskUpdatedAt: activeTaskUpdatedByEndpoint.get(a.endpoint) ?? null,
                activeTaskEstimatedFinishAt: activeTaskEstimatedFinishByEndpoint.get(a.endpoint) ?? null,
              }
            );

            const snoozeTs = lease?.snoozeUntil ? Date.parse(lease.snoozeUntil) : NaN;
            const snoozeUntil =
              Number.isFinite(snoozeTs) && snoozeTs > Date.now() ? lease!.snoozeUntil! : null;
            const keepAliveEnabled = resolveEffectiveKeepAlive({
              isGhost,
              leaseKeepAlive: lease?.keepAliveEnabled,
              defaultKeepAlive: config.defaultKeepAlive,
            });
            const reservation = resolveActiveLeaseReservation(lease);
            const rtSession = runtimeSessions[a.endpoint];

            return {
              endpoint: a.endpoint,
              sessionName,
              isGhost,
              accountId: meta.id,
              accountLabel: meta.label,
              accountEmail: meta.email,
              accelerator: String(a.accelerator || 'GPU'),
              machineShape: formatShapeLabel(a.machineShape),
              region: extractRegionFromProxyUrl(proxyUrl),
              proxyUrl,
              tokenExpiresInSeconds: Number(a.runtimeProxyInfo?.tokenExpiresInSeconds ?? 0),
              leaseState,
              reservedFor: reservation.reservedFor,
              reservedUntil: reservation.reservedUntil,
              owner: lease?.owner || (legacy?.name ? `session:${legacy.name}` : '未登记归属'),
              ownerNote: lease?.note || '',
              lastExecutionAt: legacy?.last_execution?.[2] || null,
              resources: telemetry.resources,
              idleMinutes: telemetry.idleMinutes,
              idleThresholdMinutes: telemetry.idleThresholdMinutes,
              idleReason: telemetry.idleReason,
              kernelBusy: telemetry.kernelBusy,
              lastKernelActivityAt: telemetry.lastKernelActivityAt,
              snoozeUntil,
              keepConfirmed: Boolean(snoozeUntil),
              keepAliveEnabled,
              ...(rtSession?.driveMounted
                ? {
                    driveMounted: true,
                    driveMountPath: rtSession.driveMountPath || '/content/drive',
                    driveMountedAt: rtSession.driveMountedAt || null,
                  }
                : {}),
              ...(rtSession?.driveAutoMountStatus
                ? {
                    driveAutoMountStatus: rtSession.driveAutoMountStatus,
                    ...(rtSession.driveAutoMountNote
                      ? { driveAutoMountNote: rtSession.driveAutoMountNote }
                      : {}),
                  }
                : {}),
            };
          })
        );
        runtimeResult = { status: 'fulfilled', value: freshRuntimes };
      } else {
        runtimeResult = { status: 'rejected', reason: assignmentsSettled.reason };
      }

      const reconciled = activeCache.reconcileAccount<RuntimeDashboardView>({
        accountId: meta.id,
        ccuResult,
        assignmentsResult: runtimeResult,
        ccuReusedFromCache,
      });

      if (reconciled.assignmentsFresh && assignmentsSettled.status === 'fulfilled') {
        const liveSet = new Set(assignmentsSettled.value.map((a) => a.endpoint));
        const runtimeNameByEndpoint = new Map<string, string>();
        for (const a of assignmentsSettled.value) {
          if (typeof a.runtimeName === 'string' && a.runtimeName.trim()) {
            runtimeNameByEndpoint.set(a.endpoint, a.runtimeName.trim());
          }
        }
        const needsPrune =
          Object.keys(eligibleUpdatedAt).some((ep) => !liveSet.has(ep)) ||
          Object.entries(latestLeases).some(
            ([ep, entry]) => entry?.accountId === meta.id && !liveSet.has(ep)
          );
        let postPruneLeases = latestLeases;
        if (needsPrune) {
          const prunedCount = await store.pruneMissingLeases(meta.id, liveSet, { eligibleUpdatedAt });
          if (prunedCount > 0) {
            postPruneLeases = await store.getLeases();
          }
        }
        const observedForAccount: ObservedKeepAliveRuntime[] = reconciled.runtimes.map((rt) => {
          const rn = runtimeNameByEndpoint.get(rt.endpoint) || postPruneLeases[rt.endpoint]?.runtimeName;
          return {
            endpoint: rt.endpoint,
            accountId: rt.accountId,
            isGhost: rt.isGhost,
            leaseState: rt.leaseState,
            leaseKeepAlive: postPruneLeases[rt.endpoint]?.keepAliveEnabled,
            ...(rn ? { runtimeName: rn } : {}),
            tokenExpiresInSeconds: rt.tokenExpiresInSeconds,
          };
        });
        options?.keepAlive?.syncAccountRuntimes(meta.id, observedForAccount, config.defaultKeepAlive);
      }

      const runtimes = reconciled.assignmentsFresh
        ? reconciled.runtimes
        : reconciled.runtimes.map((rt) => {
            const lease = latestLeases[rt.endpoint];
            const hasLocalLease = Boolean(lease && (lease.state || lease.sessionName || lease.owner));
            const leaseState: 'ready' | 'in_use' = lease?.state === 'ready' ? 'ready' : 'in_use';
            const snoozeTs = lease?.snoozeUntil ? Date.parse(lease.snoozeUntil) : NaN;
            const snoozeUntil =
              Number.isFinite(snoozeTs) && snoozeTs > Date.now() ? lease!.snoozeUntil! : null;
            const isGhost = hasLocalLease ? false : rt.isGhost;
            const reservation = resolveActiveLeaseReservation(lease);
            const rtSession = runtimeSessions[rt.endpoint];
            return {
              ...rt,
              isGhost,
              leaseState,
              reservedFor: reservation.reservedFor,
              reservedUntil: reservation.reservedUntil,
              owner: lease?.owner || rt.owner,
              ownerNote: lease?.note ?? rt.ownerNote,
              snoozeUntil,
              keepConfirmed: Boolean(snoozeUntil),
              keepAliveEnabled: resolveEffectiveKeepAlive({
                isGhost,
                leaseKeepAlive: lease?.keepAliveEnabled,
                defaultKeepAlive: config.defaultKeepAlive,
              }),
              ...(rtSession?.driveMounted
                ? {
                    driveMounted: true,
                    driveMountPath: rtSession.driveMountPath || '/content/drive',
                    driveMountedAt: rtSession.driveMountedAt || null,
                  }
                : {}),
              ...(rtSession?.driveAutoMountStatus
                ? {
                    driveAutoMountStatus: rtSession.driveAutoMountStatus,
                    ...(rtSession.driveAutoMountNote
                      ? { driveAutoMountNote: rtSession.driveAutoMountNote }
                      : {}),
                  }
                : {}),
              resources: rt.resources ? { ...rt.resources, stale: true } : null,
            };
          });

      const ccu = reconciled.ccu;
      const activeGpuCount = ccu
        ? Math.max(runtimes.length, ccu.assignmentsCount)
        : runtimes.length;

      const expiringBatch =
        reconciled.ccuFresh && ccu
          ? await store.recordAccountBalance(meta.id, ccu.currentBalance, Date.now(), {
              balanceKnown: ccu.balanceKnown,
            })
          : await store.getAccountExpiringBatch(meta.id);

      const prevAccount = prevAccountById.get(meta.id);
      const prevLiveAccount =
        prevAccount && !prevAccount.frozen && prevAccount.syncState !== 'frozen'
          ? prevAccount
          : undefined;
      const freshDetectedTier =
        subscriptionSettled.status === 'fulfilled'
          ? normalizeDetectedTier(subscriptionSettled.value)
          : undefined;
      const specEligible =
        runtimeSpecsSettled.status === 'fulfilled'
          ? extractEligibleAcceleratorsFromSpecs(runtimeSpecsSettled.value)
          : {};
      const resolvedDetectedTier = freshDetectedTier ?? prevLiveAccount?.detectedTier;
      const resolvedEligibleGpus =
        (ccu?.eligibleGpus && ccu.eligibleGpus.length > 0 ? ccu.eligibleGpus : undefined) ??
        specEligible.eligibleGpus ??
        prevLiveAccount?.eligibleGpus;
      const resolvedEligibleTpus =
        (ccu?.eligibleTpus && ccu.eligibleTpus.length > 0 ? ccu.eligibleTpus : undefined) ??
        specEligible.eligibleTpus ??
        prevLiveAccount?.eligibleTpus;

      const accountView: AccountDashboardView = {
        id: meta.id,
        label: meta.label,
        email: meta.email,
        note: typeof meta.note === 'string' ? meta.note : '',
        autoMountDrive: Boolean(meta.autoMountDrive),
        frozen: false,
        activeGpuCount,
        rateLimited412: rateLimitedIds?.has(meta.id) ?? false,
        eligibleGpus: resolvedEligibleGpus,
        eligibleTpus: resolvedEligibleTpus,
        ...(resolvedDetectedTier ? { detectedTier: resolvedDetectedTier } : {}),
        expiringBatch,
        source: meta.source,
        createdAt: meta.createdAt,
        hasLegacyLink: Boolean(meta.legacyAdcPath),
        lockedByActiveGpu: activeGpuCount > 0,
        status: reconciled.status,
        syncState: reconciled.syncState,
        lastSyncedAt: reconciled.lastSyncedAt,
        consecutiveFailures: reconciled.consecutiveFailures,
        lastSyncError: reconciled.lastSyncError,
        ...(reconciled.error ? { error: reconciled.error } : {}),
        ccu,
      };

      return { accountView, runtimes };
    });

    const accounts = perAccount.map((x) => x.accountView);
    const runtimes = perAccount.flatMap((x) => x.runtimes);
    activeCache.pruneMissingEndpoints(new Set(runtimes.map((r) => r.endpoint)));

    const summary = summarizeDashboard(accounts, runtimes, hasLegacyStoreByAccountId);

    return {
      mode: 'live',
      protocolVersion: PROTOCOL_VERSION,
      serverBuildId,
      config,
      proxyPoolStatus: globalProxyPool.getSnapshot(config),
      accounts,
      runtimes,
      alerts: summary.alerts,
      totals: summary.totals,
      syncSummary: summary.syncSummary,
      fetchedAt: new Date().toISOString(),
    };
  });

  if (!fetchedLive) {
    return overlayLocalDashboardState({
      base,
      store,
      activeCache,
      racer,
      serverBuildId,
      options,
    });
  }

  const [rawTasks, hubState] = await Promise.all([
    store.listTasks(),
    store.getHubPublicState(),
  ]);
  const runtimesWithKeepAlive = applyTunnelStatus(
    applyKeepAliveStatus(base.runtimes, options?.keepAlive),
    store
  );

  return {
    ...base,
    runtimes: runtimesWithKeepAlive,
    protocolVersion: PROTOCOL_VERSION,
    serverBuildId,
    ...(options?.pluginVersion ? { pluginVersion: options.pluginVersion } : {}),
    ...(options?.updatePendingVersion !== undefined
      ? { updatePendingVersion: options.updatePendingVersion }
      : {}),
    proxyPoolStatus: globalProxyPool.getSnapshot(base.config),
    tasks: enrichTasksWithRuntimes(rawTasks, runtimesWithKeepAlive),
    hubSummary: hubState.summary,
  };
}
