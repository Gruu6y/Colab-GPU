import type {
  AccountSyncState,
  AccountView,
  ActiveRaceState,
  DashboardAlert,
  DashboardSnapshot,
  DetectedSubscriptionTier,
  ExpiringBatchSummary,
  GpuCandidateId,
  PluginConfig,
  PoolTask,
  PoolTaskStep,
  ProxyNodeHealth,
  ProxyPoolSnapshot,
  ProxyPoolStrategy,
  RuntimeView,
  TaskAutoEta,
  TaskStatus,
  TaskStepStatus,
} from '../types';

const AUTO_ETA_SOURCES = new Set<TaskAutoEta['source']>(['tqdm', 'log', 'steps', 'progress', 'history']);

function normalizeAutoEta(raw: unknown): TaskAutoEta | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<TaskAutoEta>;
  if (typeof r.finishAt !== 'string' || !Number.isFinite(Date.parse(r.finishAt))) return undefined;
  if (typeof r.source !== 'string' || !AUTO_ETA_SOURCES.has(r.source)) return undefined;
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
  const remainingMinutes = num(r.remainingMinutes, 0);
  return {
    finishAt: r.finishAt,
    remainingMinutes,
    lowMinutes: num(r.lowMinutes, remainingMinutes),
    highMinutes: num(r.highMinutes, remainingMinutes),
    source: r.source,
    confidence: Math.min(1, num(r.confidence, 0.5)),
    computedAt:
      typeof r.computedAt === 'string' && Number.isFinite(Date.parse(r.computedAt))
        ? r.computedAt
        : new Date().toISOString(),
  };
}

export interface GpuSpec {
  id: GpuCandidateId;
  accelerator: 'T4' | 'L4' | 'A100' | 'H100' | 'G4';
  highMem: boolean;
  label: string;
  shortLabel: string;
  vramGb: number;
  costTier: 1 | 2 | 3 | 4;
  estCuPerHr: number;
  apiHint: string;
}

export const GPU_CATALOG: Record<GpuCandidateId, GpuSpec> = {
  T4: {
    id: 'T4',
    accelerator: 'T4',
    highMem: false,
    label: 'T4 16G',
    shortLabel: 'T4',
    vramGb: 16,
    costTier: 1,
    estCuPerHr: 1.2,
    apiHint: 'accelerator=T4',
  },
  L4: {
    id: 'L4',
    accelerator: 'L4',
    highMem: false,
    label: 'L4 24G',
    shortLabel: 'L4',
    vramGb: 24,
    costTier: 2,
    estCuPerHr: 2.33,
    apiHint: 'accelerator=L4',
  },
  A100_40: {
    id: 'A100_40',
    accelerator: 'A100',
    highMem: false,
    label: 'A100 40G (标准)',
    shortLabel: 'A100 40G',
    vramGb: 40,
    costTier: 3,
    estCuPerHr: 6.8,
    apiHint: 'accelerator=A100',
  },
  A100_80: {
    id: 'A100_80',
    accelerator: 'A100',
    highMem: true,
    label: 'A100 80G (shape=hm)',
    shortLabel: 'A100 80G',
    vramGb: 80,
    costTier: 4,
    estCuPerHr: 11.8,
    apiHint: 'accelerator=A100&shape=hm',
  },
  H100: {
    id: 'H100',
    accelerator: 'H100',
    highMem: false,
    label: 'H100 80G',
    shortLabel: 'H100',
    vramGb: 80,
    costTier: 4,
    estCuPerHr: 13.8,
    apiHint: 'accelerator=H100',
  },
  G4: {
    id: 'G4',
    accelerator: 'G4',
    highMem: false,
    label: 'G4 96G',
    shortLabel: 'G4',
    vramGb: 96,
    costTier: 4,
    estCuPerHr: 11.2,
    apiHint: 'accelerator=G4',
  },
};

export type RuntimeUsageState = 'in_use' | 'ready' | 'idle_burn' | 'ghost';

export function isRuntimeSnoozed(
  rt: Pick<RuntimeView, 'keepConfirmed' | 'snoozeUntil'>,
  nowMs = Date.now()
): boolean {
  if (rt.snoozeUntil !== undefined) {
    if (!rt.snoozeUntil) return false;
    const ts = Date.parse(rt.snoozeUntil);
    return Number.isFinite(ts) && ts > nowMs;
  }
  return Boolean(rt.keepConfirmed);
}

export function classifyRuntimeUsage(rt: RuntimeView, idleAlertMinutes = 15): RuntimeUsageState {
  if (rt.isGhost) return 'ghost';
  if (rt.idleReason) return 'idle_burn';
  if (rt.leaseState === 'ready') return 'ready';
  if (rt.kernelBusy === true) return 'in_use';
  if (rt.pidAlive === false) return 'idle_burn';
  const gpuUtil = rt.resources?.gpuUtilPct;
  if (gpuUtil !== null && gpuUtil !== undefined && gpuUtil < 5) {
    const threshold = Math.max(1, idleAlertMinutes || 15);
    return typeof rt.idleMinutes === 'number' && rt.idleMinutes >= threshold ? 'idle_burn' : 'in_use';
  }
  return 'in_use';
}

function normalizeExpiringBatch(raw: unknown): ExpiringBatchSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.remainingCu !== 'number' ||
    !Number.isFinite(obj.remainingCu) ||
    typeof obj.grantedAt !== 'string' ||
    typeof obj.expiresAt !== 'string' ||
    typeof obj.daysLeft !== 'number' ||
    !Number.isFinite(obj.daysLeft)
  ) {
    return null;
  }
  return {
    remainingCu: obj.remainingCu,
    grantedAt: obj.grantedAt,
    expiresAt: obj.expiresAt,
    daysLeft: Math.max(0, Math.round(obj.daysLeft)),
    trackedBatchCount:
      typeof obj.trackedBatchCount === 'number' && Number.isFinite(obj.trackedBatchCount)
        ? Math.max(1, Math.round(obj.trackedBatchCount))
        : 1,
  };
}

function normalizeSyncState(raw: unknown, status: 'ok' | 'error', frozen = false): AccountSyncState {
  if (frozen) return 'frozen';
  if (raw === 'fresh' || raw === 'stale' || raw === 'error' || raw === 'frozen') return raw;
  return status === 'error' ? 'error' : 'fresh';
}

function normalizeUiDetectedTier(raw: unknown): DetectedSubscriptionTier | undefined {
  return raw === 'Pro+' || raw === 'Pro' || raw === 'Free' ? raw : undefined;
}

function normalizeProxyPoolStrategy(raw: unknown): ProxyPoolStrategy {
  if (raw === 'per_account' || raw === 'fastest' || raw === 'round_robin') {
    return raw;
  }
  return 'per_account';
}

function normalizeProxyPoolStatus(raw: unknown): ProxyPoolSnapshot | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawNodes: unknown[] = Array.isArray(obj.nodes) ? obj.nodes : [];
  const nodes: ProxyNodeHealth[] = rawNodes
    .filter((n): n is Partial<ProxyNodeHealth> => Boolean(n && typeof n === 'object'))
    .map((n, idx) => ({
      id: typeof n.id === 'string' && n.id ? n.id : `proxy-${idx + 1}`,
      name: typeof n.name === 'string' && n.name ? n.name : `节点 ${idx + 1}`,
      url: typeof n.url === 'string' ? n.url : '',
      enabled: n.enabled !== false,
      healthy: Boolean(n.healthy),
      latencyMs:
        typeof n.latencyMs === 'number' && Number.isFinite(n.latencyMs) ? n.latencyMs : null,
      consecutiveFailures:
        typeof n.consecutiveFailures === 'number' && Number.isFinite(n.consecutiveFailures)
          ? n.consecutiveFailures
          : 0,
      successCount:
        typeof n.successCount === 'number' && Number.isFinite(n.successCount) ? n.successCount : 0,
      failureCount:
        typeof n.failureCount === 'number' && Number.isFinite(n.failureCount) ? n.failureCount : 0,
      rateLimit429Count:
        typeof n.rateLimit429Count === 'number' && Number.isFinite(n.rateLimit429Count)
          ? n.rateLimit429Count
          : 0,
      cooldownUntil: typeof n.cooldownUntil === 'string' ? n.cooldownUntil : null,
      lastCheckedAt: typeof n.lastCheckedAt === 'string' ? n.lastCheckedAt : null,
      lastError: typeof n.lastError === 'string' ? n.lastError : null,
    }));

  const enabledCount =
    typeof obj.enabledCount === 'number' && Number.isFinite(obj.enabledCount)
      ? obj.enabledCount
      : nodes.filter((n) => n.enabled).length;
  const healthyCount =
    typeof obj.healthyCount === 'number' && Number.isFinite(obj.healthyCount)
      ? obj.healthyCount
      : nodes.filter((n) => n.enabled && n.healthy).length;

  return {
    enabled: Boolean(obj.enabled),
    strategy: normalizeProxyPoolStrategy(obj.strategy),
    totalCount:
      typeof obj.totalCount === 'number' && Number.isFinite(obj.totalCount)
        ? obj.totalCount
        : nodes.length,
    enabledCount,
    healthyCount,
    nodes,
  };
}

function normalizeActiveRace(raw: ActiveRaceState | null | undefined): ActiveRaceState | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const cleanupWarnings = Array.isArray(raw.cleanupWarnings)
    ? raw.cleanupWarnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
    : undefined;
  return {
    ...raw,
    ...(cleanupWarnings && cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
  };
}

function normalizeActiveRaces(
  raw: ActiveRaceState[] | undefined,
  fallbackSingle?: ActiveRaceState | null
): ActiveRaceState[] | undefined {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => normalizeActiveRace(item))
      .filter((item): item is ActiveRaceState => Boolean(item));
  }
  if (fallbackSingle !== undefined) {
    return fallbackSingle ? [fallbackSingle] : [];
  }
  return undefined;
}

export function normalizeDashboardSnapshot(
  raw: Partial<DashboardSnapshot> | null | undefined,
  fallbackConfig: PluginConfig
): DashboardSnapshot {
  const rawPoll = raw?.config?.pollIntervalSec;
  const normalizedPoll =
    typeof rawPoll === 'number' && Number.isFinite(rawPoll)
      ? rawPoll === 0
        ? 0
        : rawPoll === 10
          ? 30
          : Math.min(300, Math.max(15, Math.round(rawPoll)))
      : fallbackConfig.pollIntervalSec;

  const rawProxyPool = Array.isArray(raw?.config?.proxyPool)
    ? raw.config.proxyPool
    : fallbackConfig.proxyPool;

  const rawDefaultKeepAlive = raw?.config?.defaultKeepAlive;
  const rawPersistentKeepAlive = raw?.config?.persistentKeepAlive;
  const rawKernelKeepAlive = raw?.config?.kernelKeepAlive;
  const rawRaceNotifyDesktop = raw?.config?.raceNotifyDesktop;
  const rawRaceNotifySound = raw?.config?.raceNotifySound;
  const config: PluginConfig = {
    ...fallbackConfig,
    ...(raw?.config || {}),
    uiMode: 'live',
    defaultKeepAlive:
      typeof rawDefaultKeepAlive === 'boolean'
        ? rawDefaultKeepAlive
        : typeof fallbackConfig.defaultKeepAlive === 'boolean'
          ? fallbackConfig.defaultKeepAlive
          : true,
    persistentKeepAlive:
      typeof rawPersistentKeepAlive === 'boolean'
        ? rawPersistentKeepAlive
        : typeof fallbackConfig.persistentKeepAlive === 'boolean'
          ? fallbackConfig.persistentKeepAlive
          : true,
    kernelKeepAlive:
      typeof rawKernelKeepAlive === 'boolean'
        ? rawKernelKeepAlive
        : typeof fallbackConfig.kernelKeepAlive === 'boolean'
          ? fallbackConfig.kernelKeepAlive
          : true,
    raceNotifyDesktop:
      typeof rawRaceNotifyDesktop === 'boolean'
        ? rawRaceNotifyDesktop
        : typeof fallbackConfig.raceNotifyDesktop === 'boolean'
          ? fallbackConfig.raceNotifyDesktop
          : true,
    raceNotifySound:
      typeof rawRaceNotifySound === 'boolean'
        ? rawRaceNotifySound
        : typeof fallbackConfig.raceNotifySound === 'boolean'
          ? fallbackConfig.raceNotifySound
          : true,
    ...(rawProxyPool !== undefined ? { proxyPool: rawProxyPool } : {}),
    pollIntervalSec: normalizedPoll,
    ...(raw?.config?.proxyPoolStrategy
      ? { proxyPoolStrategy: normalizeProxyPoolStrategy(raw.config.proxyPoolStrategy) }
      : {}),
  };
  const rawRuntimes = Array.isArray(raw?.runtimes) ? raw.runtimes : [];
  const rawAccounts = Array.isArray(raw?.accounts) ? raw.accounts : [];

  // Single pass: normalize runtimes and index them by accountId for O(accounts + runtimes) assembly.
  const runtimes: RuntimeView[] = new Array(rawRuntimes.length);
  const runtimesByAccount = new Map<string, RuntimeView[]>();
  for (let i = 0; i < rawRuntimes.length; i++) {
    const rt = rawRuntimes[i];
    const normalizedRt: RuntimeView = {
      ...rt,
      resources: rt.resources ? { ...rt.resources, stale: Boolean(rt.resources.stale) } : null,
    };
    runtimes[i] = normalizedRt;
    let bucket = runtimesByAccount.get(normalizedRt.accountId);
    if (!bucket) {
      bucket = [];
      runtimesByAccount.set(normalizedRt.accountId, bucket);
    }
    bucket.push(normalizedRt);
  }

  const nowIso = new Date().toISOString();
  const accounts: AccountView[] = new Array(rawAccounts.length);
  const accountById = new Map<string, AccountView>();
  let fallbackTotalBalance = 0;
  let fallbackTotalHourlyBurn = 0;
  let computedFreshCount = 0;
  let computedStaleCount = 0;
  let computedErrorCount = 0;
  let computedFrozenCount = 0;

  for (let i = 0; i < rawAccounts.length; i++) {
    const acct = rawAccounts[i];
    const acctRts = runtimesByAccount.get(acct.id);
    const acctRtCount = acctRts ? acctRts.length : 0;
    const frozen = Boolean(acct.frozen || acct.syncState === 'frozen');
    const ccuEligibleGpus = Array.isArray(acct.ccu?.eligibleGpus) ? acct.ccu.eligibleGpus : undefined;
    const ccuEligibleTpus = Array.isArray(acct.ccu?.eligibleTpus) ? acct.ccu.eligibleTpus : undefined;
    const ccu =
      !frozen && acct.ccu
        ? {
            currentBalance: Number(acct.ccu.currentBalance) || 0,
            consumptionRateHourly: Number(acct.ccu.consumptionRateHourly) || 0,
            assignmentsCount: Number(acct.ccu.assignmentsCount) || 0,
            ...(ccuEligibleGpus ? { eligibleGpus: ccuEligibleGpus } : {}),
            ...(ccuEligibleTpus ? { eligibleTpus: ccuEligibleTpus } : {}),
          }
        : null;
    const activeGpuCount = frozen
      ? 0
      : typeof acct.activeGpuCount === 'number' && Number.isFinite(acct.activeGpuCount)
        ? acct.activeGpuCount
        : Math.max(acctRtCount, ccu?.assignmentsCount ?? 0);

    const eligibleGpus = frozen
      ? undefined
      : Array.isArray(acct.eligibleGpus) && acct.eligibleGpus.length > 0
        ? acct.eligibleGpus
        : ccuEligibleGpus;
    const eligibleTpus = frozen
      ? undefined
      : Array.isArray(acct.eligibleTpus) && acct.eligibleTpus.length > 0
        ? acct.eligibleTpus
        : ccuEligibleTpus;
    const status = frozen ? 'ok' : acct.status === 'error' ? 'error' : 'ok';
    const syncState = normalizeSyncState(acct.syncState, status, frozen);
    const detectedTier = !frozen ? normalizeUiDetectedTier(acct.detectedTier) : undefined;

    const accountView: AccountView = {
      id: acct.id,
      label: acct.label,
      email: acct.email,
      note: typeof acct.note === 'string' ? acct.note : '',
      autoMountDrive: Boolean(acct.autoMountDrive),
      frozen,
      ...(typeof acct.frozenAt === 'string' && acct.frozenAt ? { frozenAt: acct.frozenAt } : {}),
      activeGpuCount,
      rateLimited412: frozen ? false : Boolean(acct.rateLimited412),
      eligibleGpus,
      eligibleTpus,
      ...(detectedTier ? { detectedTier } : {}),
      expiringBatch: normalizeExpiringBatch(acct.expiringBatch),
      source: acct.source === 'oauth' ? 'oauth' : 'imported',
      createdAt: acct.createdAt || nowIso,
      hasLegacyLink: Boolean(acct.hasLegacyLink),
      lockedByActiveGpu: frozen ? false : activeGpuCount > 0,
      status,
      syncState,
      ...(typeof acct.lastSyncedAt === 'string' ? { lastSyncedAt: acct.lastSyncedAt } : {}),
      ...(typeof acct.consecutiveFailures === 'number'
        ? { consecutiveFailures: frozen ? 0 : acct.consecutiveFailures }
        : {}),
      ...(typeof acct.lastSyncError === 'string' && !frozen ? { lastSyncError: acct.lastSyncError } : {}),
      ...(acct.error && !frozen ? { error: acct.error } : {}),
      ccu,
    };
    accounts[i] = accountView;
    if (!accountById.has(accountView.id)) {
      accountById.set(accountView.id, accountView);
    }

    if (ccu) {
      fallbackTotalBalance += ccu.currentBalance;
      fallbackTotalHourlyBurn += ccu.consumptionRateHourly;
    }
    if (frozen || syncState === 'frozen') {
      computedFrozenCount += 1;
    } else if (syncState === 'fresh') {
      computedFreshCount += 1;
    } else if (syncState === 'stale') {
      computedStaleCount += 1;
    } else if (syncState === 'error') {
      computedErrorCount += 1;
    }
  }

  const idleThreshold = Math.max(1, config.idleAlertMinutes || 15);
  const alerts: DashboardAlert[] = [];
  if (Array.isArray(raw?.alerts)) {
    for (const a of raw.alerts) {
      if ((a.code as string) !== 'MULTI_GPU_LIMIT') {
        alerts.push(a);
      }
    }
  }

  const nowMs = Date.now();
  let ghostCount = 0;
  let idleBurnCount = 0;
  let readyCount = 0;
  let inUseCount = 0;
  for (let i = 0; i < runtimes.length; i++) {
    const rt = runtimes[i];
    if (typeof rt.hourlyRate !== 'number' || !Number.isFinite(rt.hourlyRate)) {
      const sameAcctCount = runtimesByAccount.get(rt.accountId)?.length ?? 0;
      if (sameAcctCount === 1) {
        const ownerAcct = accountById.get(rt.accountId);
        if (ownerAcct?.ccu?.consumptionRateHourly) {
          rt.hourlyRate = ownerAcct.ccu.consumptionRateHourly;
        }
      }
    }
    const usage = classifyRuntimeUsage(rt, idleThreshold);
    if (usage === 'ghost') {
      ghostCount += 1;
    } else if (usage === 'idle_burn') {
      if (!isRuntimeSnoozed(rt, nowMs)) {
        idleBurnCount += 1;
      } else if (rt.leaseState === 'ready') {
        readyCount += 1;
      } else {
        inUseCount += 1;
      }
    } else if (usage === 'ready') {
      readyCount += 1;
    } else {
      inUseCount += 1;
    }
  }

  const totalBalance =
    typeof raw?.totals?.totalBalance === 'number' && Number.isFinite(raw.totals.totalBalance)
      ? raw.totals.totalBalance
      : fallbackTotalBalance;
  const totalHourlyBurn =
    typeof raw?.totals?.totalHourlyBurn === 'number' && Number.isFinite(raw.totals.totalHourlyBurn)
      ? raw.totals.totalHourlyBurn
      : fallbackTotalHourlyBurn;

  const syncSummary = raw?.syncSummary
    ? {
        ...raw.syncSummary,
        frozenCount:
          typeof raw.syncSummary.frozenCount === 'number'
            ? raw.syncSummary.frozenCount
            : computedFrozenCount,
      }
    : {
        freshCount: computedFreshCount,
        staleCount: computedStaleCount,
        errorCount: computedErrorCount,
        frozenCount: computedFrozenCount,
      };

  const validTaskStatus = (s: unknown): TaskStatus =>
    s === 'queued' || s === 'running' || s === 'done' || s === 'failed' ? s : 'queued';
  const validStepStatus = (s: unknown): TaskStepStatus =>
    s === 'pending' || s === 'running' || s === 'done' || s === 'failed' ? s : 'pending';

  const tasks: PoolTask[] = [];
  if (Array.isArray(raw?.tasks)) {
    const rawTasks = raw.tasks as unknown[];
    for (let idx = 0; idx < rawTasks.length; idx++) {
      const rawTask = rawTasks[idx];
      if (!rawTask || typeof rawTask !== 'object' || typeof (rawTask as { title?: unknown }).title !== 'string') {
        continue;
      }
      const t = rawTask as Partial<PoolTask>;
      const steps: PoolTaskStep[] = [];
      if (Array.isArray(t.steps)) {
        const rawSteps = t.steps as unknown[];
        for (let sIdx = 0; sIdx < rawSteps.length; sIdx++) {
          const rawStep = rawSteps[sIdx];
          if (!rawStep || typeof rawStep !== 'object' || typeof (rawStep as { name?: unknown }).name !== 'string') {
            continue;
          }
          const s = rawStep as Partial<PoolTaskStep>;
          steps.push({
            id: typeof s.id === 'string' && s.id.trim() ? s.id : `step-${sIdx + 1}`,
            name: s.name || `步骤 ${sIdx + 1}`,
            status: validStepStatus(s.status),
            ...(typeof s.note === 'string' && s.note ? { note: s.note } : {}),
            ...(typeof s.minVramGb === 'number' && Number.isFinite(s.minVramGb)
              ? { minVramGb: s.minVramGb }
              : {}),
            ...(typeof s.assignedGpu === 'string' && s.assignedGpu ? { assignedGpu: s.assignedGpu } : {}),
            ...(typeof s.estMinutes === 'number' && Number.isFinite(s.estMinutes) && s.estMinutes > 0
              ? { estMinutes: Math.max(1, Math.round(s.estMinutes)) }
              : {}),
          });
        }
      }
      const status = validTaskStatus(t.status);
      const rawProg =
        typeof t.progress === 'number' && Number.isFinite(t.progress)
          ? t.progress
          : status === 'done'
            ? 100
            : 0;
      const progress = Math.max(0, Math.min(100, Math.round(rawProg)));
      const autoEta = normalizeAutoEta(t.autoEta);
      tasks.push({
        id: typeof t.id === 'string' && t.id.trim() ? t.id : `task-${idx + 1}`,
        title: t.title || '未命名任务',
        ...(typeof t.summary === 'string' && t.summary ? { summary: t.summary } : {}),
        ...(typeof t.sourceAgent === 'string' && t.sourceAgent ? { sourceAgent: t.sourceAgent } : {}),
        status,
        progress,
        ...(typeof t.statusText === 'string' && t.statusText ? { statusText: t.statusText } : {}),
        ...(typeof t.assignedEndpoint === 'string' && t.assignedEndpoint
          ? { assignedEndpoint: t.assignedEndpoint }
          : {}),
        ...(typeof t.assignedGpu === 'string' && t.assignedGpu ? { assignedGpu: t.assignedGpu } : {}),
        ...(typeof t.accountLabel === 'string' && t.accountLabel ? { accountLabel: t.accountLabel } : {}),
        ...(typeof t.estimatedMinutes === 'number' &&
        Number.isFinite(t.estimatedMinutes) &&
        t.estimatedMinutes > 0
          ? { estimatedMinutes: Math.max(1, Math.round(t.estimatedMinutes)) }
          : {}),
        ...(typeof t.estimatedFinishAt === 'string' && t.estimatedFinishAt
          ? { estimatedFinishAt: t.estimatedFinishAt }
          : {}),
        ...(autoEta ? { autoEta } : {}),
        steps,
        createdAt: typeof t.createdAt === 'string' && t.createdAt ? t.createdAt : nowIso,
        ...(typeof t.startedAt === 'string' && t.startedAt ? { startedAt: t.startedAt } : {}),
        updatedAt: typeof t.updatedAt === 'string' && t.updatedAt ? t.updatedAt : nowIso,
        ...(typeof t.finishedAt === 'string' && t.finishedAt ? { finishedAt: t.finishedAt } : {}),
      });
    }
  }

  const proxyPoolStatus = normalizeProxyPoolStatus(raw?.proxyPoolStatus);
  const activeRace = normalizeActiveRace(raw?.activeRace);
  const activeRaces = normalizeActiveRaces(raw?.activeRaces, activeRace);
  const hasRawReadyCount =
    typeof raw?.totals?.readyCount === 'number' && Number.isFinite(raw.totals.readyCount);

  return {
    ...(typeof raw?.protocolVersion === 'number' && Number.isFinite(raw.protocolVersion)
      ? { protocolVersion: raw.protocolVersion }
      : {}),
    ...(typeof raw?.serverBuildId === 'string' && raw.serverBuildId
      ? { serverBuildId: raw.serverBuildId }
      : {}),
    ...(typeof raw?.pluginVersion === 'string' && raw.pluginVersion
      ? { pluginVersion: raw.pluginVersion }
      : {}),
    ...(raw?.updatePendingVersion !== undefined
      ? { updatePendingVersion: raw.updatePendingVersion }
      : {}),
    ...(proxyPoolStatus !== undefined ? { proxyPoolStatus } : {}),
    mode: 'live',
    config,
    accounts,
    runtimes,
    tasks,
    ...(raw?.hubSummary ? { hubSummary: raw.hubSummary } : {}),
    alerts,
    totals: {
      totalBalance: Math.round(totalBalance * 100) / 100,
      totalHourlyBurn: Math.round(totalHourlyBurn * 100) / 100,
      activeRuntimeCount: runtimes.length,
      inUseCount:
        hasRawReadyCount && typeof raw?.totals?.inUseCount === 'number'
          ? raw.totals.inUseCount
          : inUseCount,
      readyCount: hasRawReadyCount ? raw!.totals!.readyCount! : readyCount,
      idleBurnCount:
        typeof raw?.totals?.idleBurnCount === 'number' ? raw.totals.idleBurnCount : idleBurnCount,
      ghostCount: typeof raw?.totals?.ghostCount === 'number' ? raw.totals.ghostCount : ghostCount,
    },
    syncSummary,
    ...(activeRace !== undefined ? { activeRace } : {}),
    ...(activeRaces !== undefined ? { activeRaces } : {}),
    fetchedAt: raw?.fetchedAt || new Date().toISOString(),
  };
}

export interface ClientSyncTracker {
  failureStreaks: Record<string, number>;
  idleSinceMs: Record<string, number>;
  lastResourcesAtMs: Record<string, number>;
}

export function createClientSyncTracker(): ClientSyncTracker {
  return {
    failureStreaks: {},
    idleSinceMs: {},
    lastResourcesAtMs: {},
  };
}

const CLIENT_ERROR_THRESHOLD = 3;
const CLIENT_RESOURCE_MAX_AGE_MS = 5 * 60 * 1000;

export function isLiveCheckForceableError(msg?: string): boolean {
  if (!msg) return false;
  if (msg.includes('活跃 GPU 运行中') || msg.includes('抢卡任务运行中')) {
    return false;
  }
  return msg.includes('无法核验该账号是否有在跑 GPU') || msg.includes('force: true');
}

export function isClientAuthError(msg?: string): boolean {
  if (!msg) return false;
  const lower = msg.toLowerCase();
  return (
    lower.includes('invalid_grant') ||
    lower.includes('(401)') ||
    lower.includes(' 401') ||
    lower.includes('unauthorized_client') ||
    lower.includes('缺少 refresh_token') ||
    lower.includes('授权已过期') ||
    lower.includes('重新登录')
  );
}

export function mergeLiveSnapshotWithGuard(
  prev: DashboardSnapshot | null,
  incoming: DashboardSnapshot,
  tracker: ClientSyncTracker,
  nowMs = Date.now()
): DashboardSnapshot {
  const idleThreshold = Math.max(1, incoming.config?.idleAlertMinutes || 15);
  const restoredRuntimeAccountIds = new Set<string>();
  const carryForwardErrorRuntimeAccountIds = new Set<string>();

  const prevAcctById = new Map<string, AccountView>();
  if (prev?.accounts) {
    for (const a of prev.accounts) {
      if (!prevAcctById.has(a.id)) prevAcctById.set(a.id, a);
    }
  }
  const prevRtByEp = new Map<string, RuntimeView>();
  if (prev?.runtimes) {
    for (const r of prev.runtimes) {
      if (!prevRtByEp.has(r.endpoint)) prevRtByEp.set(r.endpoint, r);
    }
  }
  const incomingRuntimeAcctIds = new Set<string>();
  for (const r of incoming.runtimes) {
    incomingRuntimeAcctIds.add(r.accountId);
  }

  const mergedAccounts: AccountView[] = incoming.accounts.map((rawAcct) => {
    const { tierTag: _ignoredTierTag, ...acct } = rawAcct as AccountView & { tierTag?: unknown };
    const prevAcct = prevAcctById.get(acct.id);
    const hasIncomingRuntimes = incomingRuntimeAcctIds.has(acct.id);
    const incomingDetectedTier = normalizeUiDetectedTier(acct.detectedTier);
    const prevLiveDetectedTier =
      prevAcct && !prevAcct.frozen && prevAcct.syncState !== 'frozen'
        ? normalizeUiDetectedTier(prevAcct.detectedTier)
        : undefined;

    if (acct.frozen || acct.syncState === 'frozen') {
      tracker.failureStreaks[acct.id] = 0;
      return {
        ...acct,
        detectedTier: undefined,
        frozen: true,
        activeGpuCount: 0,
        rateLimited412: false,
        eligibleGpus: undefined,
        eligibleTpus: undefined,
        expiringBatch: acct.expiringBatch ?? prevAcct?.expiringBatch ?? null,
        lockedByActiveGpu: false,
        status: 'ok',
        syncState: 'frozen',
        consecutiveFailures: 0,
        lastSyncError: undefined,
        error: undefined,
        ccu: null,
      };
    }

    // Explicitly fresh from server
    if (acct.status === 'ok' && acct.syncState !== 'stale') {
      tracker.failureStreaks[acct.id] = 0;
      return {
        ...acct,
        detectedTier: incomingDetectedTier ?? prevLiveDetectedTier,
        status: 'ok',
        syncState: 'fresh',
        consecutiveFailures: 0,
        lastSyncedAt: acct.lastSyncedAt || incoming.fetchedAt,
      };
    }

    // Server already applied stale-while-revalidate fallback
    if (acct.status === 'ok' && acct.syncState === 'stale') {
      const streak = acct.consecutiveFailures ?? (tracker.failureStreaks[acct.id] || 0) + 1;
      tracker.failureStreaks[acct.id] = streak;
      return {
        ...acct,
        detectedTier: incomingDetectedTier ?? prevLiveDetectedTier,
        status: 'ok',
        syncState: 'stale',
        consecutiveFailures: streak,
        ccu: acct.ccu ?? prevAcct?.ccu ?? null,
        eligibleGpus: acct.eligibleGpus ?? prevAcct?.eligibleGpus,
        eligibleTpus: acct.eligibleTpus ?? prevAcct?.eligibleTpus,
        expiringBatch: acct.expiringBatch ?? prevAcct?.expiringBatch ?? null,
        lastSyncedAt: acct.lastSyncedAt ?? prevAcct?.lastSyncedAt ?? prev?.fetchedAt,
      };
    }

    // Error state (either escalated by server, or raw error from pre-restart server)
    const streak =
      typeof acct.consecutiveFailures === 'number'
        ? acct.consecutiveFailures
        : (tracker.failureStreaks[acct.id] || 0) + 1;
    tracker.failureStreaks[acct.id] = streak;

    const errMsg = acct.error || acct.lastSyncError || '查询失败';
    const authErr = isClientAuthError(errMsg);
    const preservedCcu = acct.ccu ?? prevAcct?.ccu ?? null;

    if (!authErr && preservedCcu && streak < CLIENT_ERROR_THRESHOLD) {
      if (!hasIncomingRuntimes && prevAcct) {
        restoredRuntimeAccountIds.add(acct.id);
      }
      return {
        ...acct,
        note: acct.note || prevAcct?.note || '',
        detectedTier: incomingDetectedTier ?? prevLiveDetectedTier,
        status: 'ok',
        syncState: 'stale',
        consecutiveFailures: streak,
        lastSyncError: errMsg,
        error: undefined,
        ccu: preservedCcu,
        eligibleGpus: acct.eligibleGpus ?? prevAcct?.eligibleGpus,
        eligibleTpus: acct.eligibleTpus ?? prevAcct?.eligibleTpus,
        expiringBatch: acct.expiringBatch ?? prevAcct?.expiringBatch ?? null,
        lastSyncedAt: acct.lastSyncedAt ?? prevAcct?.lastSyncedAt ?? prev?.fetchedAt,
      };
    }

    if (!hasIncomingRuntimes && acct.ccu === null && prevAcct) {
      carryForwardErrorRuntimeAccountIds.add(acct.id);
    }

    return {
      ...acct,
      note: acct.note || prevAcct?.note || '',
      detectedTier: incomingDetectedTier ?? prevLiveDetectedTier,
      status: 'error',
      syncState: 'error',
      consecutiveFailures: streak,
      lastSyncError: errMsg,
      error: errMsg,
      ccu: preservedCcu,
      eligibleGpus: acct.eligibleGpus ?? prevAcct?.eligibleGpus,
      eligibleTpus: acct.eligibleTpus ?? prevAcct?.eligibleTpus,
      expiringBatch: acct.expiringBatch ?? prevAcct?.expiringBatch ?? null,
      lastSyncedAt: acct.lastSyncedAt ?? prevAcct?.lastSyncedAt ?? prev?.fetchedAt,
    };
  });

  const combinedRawRuntimes: RuntimeView[] = [...incoming.runtimes];
  if (prev?.runtimes && (restoredRuntimeAccountIds.size > 0 || carryForwardErrorRuntimeAccountIds.size > 0)) {
    for (const r of prev.runtimes) {
      if (restoredRuntimeAccountIds.has(r.accountId) || carryForwardErrorRuntimeAccountIds.has(r.accountId)) {
        combinedRawRuntimes.push({
          ...r,
          resources: r.resources ? { ...r.resources, stale: true } : null,
        });
      }
    }
  }

  const activeEpSet = new Set<string>();
  const mergedRuntimeCountByAcct = new Map<string, number>();
  const runtimeByEp = new Map<string, RuntimeView>();
  const mergedRuntimes: RuntimeView[] = combinedRawRuntimes.map((rt) => {
    const prevRt = prevRtByEp.get(rt.endpoint);

    let effectiveResources = rt.resources ? { ...rt.resources } : null;
    if (effectiveResources && !effectiveResources.stale) {
      tracker.lastResourcesAtMs[rt.endpoint] = nowMs;
    } else if (!effectiveResources && prevRt?.resources) {
      const lastResAt = tracker.lastResourcesAtMs[rt.endpoint] ?? nowMs;
      if (nowMs - lastResAt <= CLIENT_RESOURCE_MAX_AGE_MS) {
        effectiveResources = { ...prevRt.resources, stale: true };
      }
    }

    let idleMinutes = rt.idleMinutes;
    if (typeof idleMinutes === 'number') {
      const util = effectiveResources?.gpuUtilPct;
      if (rt.kernelBusy === true || (util !== null && util !== undefined && util >= 5)) {
        delete tracker.idleSinceMs[rt.endpoint];
      }
    } else {
      const util = effectiveResources?.gpuUtilPct;
      if (rt.kernelBusy === true || (util !== null && util !== undefined && util >= 5)) {
        delete tracker.idleSinceMs[rt.endpoint];
        idleMinutes = 0;
      } else if (util !== null && util !== undefined && util < 5) {
        tracker.idleSinceMs[rt.endpoint] = tracker.idleSinceMs[rt.endpoint] ?? nowMs;
        idleMinutes = Math.max(0, Math.floor((nowMs - tracker.idleSinceMs[rt.endpoint]) / 60000));
      } else {
        idleMinutes = prevRt?.idleMinutes ?? 0;
      }
    }

    let snoozeUntil: string | null | undefined;
    let keepConfirmed: boolean | undefined;
    if (rt.snoozeUntil !== undefined) {
      const ts = rt.snoozeUntil ? Date.parse(rt.snoozeUntil) : NaN;
      snoozeUntil = Number.isFinite(ts) && ts > nowMs ? rt.snoozeUntil : null;
      keepConfirmed = Boolean(snoozeUntil);
    } else if (rt.keepConfirmed === false) {
      snoozeUntil = null;
      keepConfirmed = false;
    } else if (prevRt?.snoozeUntil !== undefined) {
      const prevTs = prevRt.snoozeUntil ? Date.parse(prevRt.snoozeUntil) : NaN;
      snoozeUntil = Number.isFinite(prevTs) && prevTs > nowMs ? prevRt.snoozeUntil : null;
      keepConfirmed = Boolean(snoozeUntil);
    } else {
      snoozeUntil = undefined;
      keepConfirmed = rt.keepConfirmed ?? prevRt?.keepConfirmed;
    }

    const mergedRt: RuntimeView = {
      ...rt,
      resources: effectiveResources,
      idleMinutes,
      snoozeUntil,
      keepConfirmed,
      keepAliveEnabled:
        typeof rt.keepAliveEnabled === 'boolean' ? rt.keepAliveEnabled : prevRt?.keepAliveEnabled,
      lastHeartbeatSecAgo:
        rt.lastHeartbeatSecAgo !== undefined ? rt.lastHeartbeatSecAgo : prevRt?.lastHeartbeatSecAgo,
      lastHeartbeatAt:
        rt.lastHeartbeatAt !== undefined ? rt.lastHeartbeatAt : prevRt?.lastHeartbeatAt,
      keepAliveError:
        rt.keepAliveError !== undefined ? rt.keepAliveError : prevRt?.keepAliveError,
      lastKernelPingAt:
        rt.lastKernelPingAt !== undefined ? rt.lastKernelPingAt : prevRt?.lastKernelPingAt,
      kernelActionReason:
        rt.kernelActionReason !== undefined ? rt.kernelActionReason : prevRt?.kernelActionReason,
      kernelPausedIdle:
        rt.kernelPausedIdle !== undefined ? rt.kernelPausedIdle : prevRt?.kernelPausedIdle,
      daemonActive: rt.daemonActive !== undefined ? rt.daemonActive : prevRt?.daemonActive,
      daemonPid: rt.daemonPid !== undefined ? rt.daemonPid : prevRt?.daemonPid,
    };
    activeEpSet.add(mergedRt.endpoint);
    runtimeByEp.set(mergedRt.endpoint, mergedRt);
    mergedRuntimeCountByAcct.set(
      mergedRt.accountId,
      (mergedRuntimeCountByAcct.get(mergedRt.accountId) ?? 0) + 1
    );
    return mergedRt;
  });

  for (const ep of Object.keys(tracker.idleSinceMs)) {
    if (!activeEpSet.has(ep)) delete tracker.idleSinceMs[ep];
  }
  for (const ep of Object.keys(tracker.lastResourcesAtMs)) {
    if (!activeEpSet.has(ep)) delete tracker.lastResourcesAtMs[ep];
  }

  const accountById = new Map<string, AccountView>();
  let totalBalance = 0;
  let totalHourlyBurn = 0;
  let freshCount = 0;
  let staleCount = 0;
  let errorCount = 0;
  let frozenCount = 0;

  const finalAccounts = mergedAccounts.map((acct) => {
    let finalAcct: AccountView;
    if (acct.frozen || acct.syncState === 'frozen') {
      finalAcct = {
        ...acct,
        frozen: true,
        activeGpuCount: 0,
        lockedByActiveGpu: false,
      };
    } else {
      const acctRtCount = mergedRuntimeCountByAcct.get(acct.id) ?? 0;
      const activeGpuCount = acct.ccu
        ? Math.max(acctRtCount, acct.ccu.assignmentsCount)
        : acctRtCount;
      finalAcct = {
        ...acct,
        activeGpuCount,
        lockedByActiveGpu: activeGpuCount > 0,
      };
    }
    accountById.set(finalAcct.id, finalAcct);
    if (finalAcct.ccu) {
      totalBalance += finalAcct.ccu.currentBalance;
      totalHourlyBurn += finalAcct.ccu.consumptionRateHourly;
    }
    if (finalAcct.frozen || finalAcct.syncState === 'frozen') {
      frozenCount += 1;
    } else if (finalAcct.syncState === 'fresh') {
      freshCount += 1;
    } else if (finalAcct.syncState === 'stale') {
      staleCount += 1;
    } else if (finalAcct.syncState === 'error') {
      errorCount += 1;
    }
    return finalAcct;
  });

  for (const id of Object.keys(tracker.failureStreaks)) {
    if (!accountById.has(id)) {
      delete tracker.failureStreaks[id];
    }
  }

  const filteredAlerts: DashboardAlert[] = [];
  const errorAlertAccountIds = new Set<string>();
  for (const alert of incoming.alerts) {
    if (alert.code === 'ACCOUNT_ERROR') {
      const acct = alert.accountId ? accountById.get(alert.accountId) : undefined;
      if (acct && acct.status === 'error') {
        filteredAlerts.push(alert);
        errorAlertAccountIds.add(acct.id);
      }
    } else if (alert.code === 'IDLE_BURN') {
      const rt = alert.endpoint ? runtimeByEp.get(alert.endpoint) : undefined;
      if (rt && !isRuntimeSnoozed(rt, nowMs) && classifyRuntimeUsage(rt, idleThreshold) === 'idle_burn') {
        filteredAlerts.push(alert);
      }
    } else {
      filteredAlerts.push(alert);
    }
  }

  for (const acct of finalAccounts) {
    if (acct.status === 'error' && !errorAlertAccountIds.has(acct.id)) {
      filteredAlerts.push({
        id: `acct-err-${acct.id}`,
        severity: 'warning',
        code: 'ACCOUNT_ERROR',
        title: `账号 ${acct.label} 同步受阻${acct.consecutiveFailures ? ` (连续 ${acct.consecutiveFailures} 次)` : ''}`,
        detail: acct.error || acct.lastSyncError || '未知错误',
        accountId: acct.id,
      });
    }
  }

  let ghostCount = 0;
  let idleBurnCount = 0;
  let readyCount = 0;
  let inUseCount = 0;
  for (const rt of mergedRuntimes) {
    const usage = classifyRuntimeUsage(rt, idleThreshold);
    if (usage === 'ghost') {
      ghostCount += 1;
    } else if (usage === 'idle_burn') {
      if (!isRuntimeSnoozed(rt, nowMs)) {
        idleBurnCount += 1;
      } else if (rt.leaseState === 'ready') {
        readyCount += 1;
      } else {
        inUseCount += 1;
      }
    } else if (usage === 'ready') {
      readyCount += 1;
    } else {
      inUseCount += 1;
    }
  }

  return {
    ...incoming,
    accounts: finalAccounts,
    runtimes: mergedRuntimes,
    alerts: filteredAlerts,
    totals: {
      totalBalance: Math.round(totalBalance * 100) / 100,
      totalHourlyBurn: Math.round(totalHourlyBurn * 100) / 100,
      activeRuntimeCount: mergedRuntimes.length,
      inUseCount,
      readyCount,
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
