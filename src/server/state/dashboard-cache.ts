import type { CcuInfo } from '../colab/api.js';
import type { RuntimeKernelSummary, RuntimeResourcesSnapshot } from '../colab/runtime.js';

export type AccountSyncState = 'fresh' | 'stale' | 'error' | 'frozen';

export const ERROR_ESCALATION_THRESHOLD = 3;
export const MIN_COOLDOWN_MS = 3000;
export const RESOURCE_CACHE_MAX_AGE_MS = 5 * 60 * 1000;
export const IDLE_ACCOUNT_CCU_CACHE_MS = 5 * 60 * 1000;

export function isAuthFailureMessage(msg?: string): boolean {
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

function extractErrorMessage(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return String(reason || '未知错误');
}

interface AccountCacheEntry<TRuntime = unknown> {
  lastGoodCcu: CcuInfo | null;
  lastGoodRuntimes: TRuntime[];
  lastSyncedAt?: string;
  lastCcuFetchedAtMs?: number;
  ccuEpoch?: number;
  lastSyncState?: AccountSyncState;
  consecutiveFailures: number;
  lastError?: string;
}

export interface RunCoalescedOptions {
  force?: boolean;
  localOnly?: boolean;
}

export type IdleReason = 'bare_idle' | 'vram_resident' | 'keepalive_idle' | 'ready_timeout';

export interface RuntimeIdleContext {
  leaseState?: 'ready' | 'in_use';
  leaseCreatedAt?: string | null;
  leaseReadySince?: string | null;
  accelerator?: string;
  machineShape?: 'High-RAM' | 'Standard';
  activeTaskUpdatedAt?: string | null;
  activeTaskEstimatedFinishAt?: string | null;
}

interface ResourceBaseline {
  vramUsedGb: number | null;
  ramUsedGb: number | null;
  diskUsedGb: number | null;
}

interface RuntimeTelemetryEntry {
  lastGoodResources: RuntimeResourcesSnapshot | null;
  lastResourcesAtMs: number | null;
  idleSinceMs: number | null;
  baselineResources: ResourceBaseline | null;
  seenCount: number;
  everObservedActive: boolean;
  lastLeaseState?: 'ready' | 'in_use';
}

function hasMetricMoved(cur: number | null | undefined, base: number | null | undefined, minDelta: number): boolean {
  return (
    typeof cur === 'number' &&
    Number.isFinite(cur) &&
    typeof base === 'number' &&
    Number.isFinite(base) &&
    Math.abs(cur - base) >= minDelta
  );
}

function parsePastTimestampMs(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts) || ts > nowMs) return null;
  return ts;
}

export interface ReconciledAccountResult<TRuntime> {
  ccu: CcuInfo | null;
  runtimes: TRuntime[];
  ccuFresh: boolean;
  assignmentsFresh: boolean;
  status: 'ok' | 'error';
  syncState: AccountSyncState;
  consecutiveFailures: number;
  lastSyncedAt?: string;
  lastSyncError?: string;
  error?: string;
}

export interface ReconciledRuntimeTelemetry {
  resources: RuntimeResourcesSnapshot | null;
  idleMinutes: number;
  idleThresholdMinutes: number;
  idleReason: IdleReason | null;
  isSustainedIdle: boolean;
  kernelBusy: boolean;
  lastKernelActivityAt: string | null;
}

function classifyRuntimeIdleState(params: {
  effectiveResources: RuntimeResourcesSnapshot | null;
  kernelBusy: boolean;
  idleAlertMinutes: number;
  now: number;
  idleSinceMs: number | null;
  context?: RuntimeIdleContext;
}): {
  idleMinutes: number;
  idleThresholdMinutes: number;
  idleReason: IdleReason | null;
  isSustainedIdle: boolean;
} {
  const { effectiveResources, kernelBusy, idleAlertMinutes, now, idleSinceMs, context } = params;
  const vramUsed = effectiveResources?.vramUsedGb ?? null;
  const isBareVram = vramUsed !== null && vramUsed < 1.0;
  const finishTs = context?.activeTaskEstimatedFinishAt
    ? Date.parse(context.activeTaskEstimatedFinishAt)
    : NaN;
  const taskWithinEta = Number.isFinite(finishTs) && finishTs > now;
  const isReady = context?.leaseState === 'ready';
  const accUpper = (context?.accelerator || '').toUpperCase();
  const isHighCostGpu =
    accUpper.includes('G4') ||
    accUpper.includes('H100') ||
    (accUpper.includes('A100') && context?.machineShape === 'High-RAM');

  const baseThreshold = Math.max(1, idleAlertMinutes || 15);
  let candidateReason: IdleReason | null;
  let effectiveThreshold: number;
  if (isReady) {
    candidateReason = 'ready_timeout';
    effectiveThreshold = isHighCostGpu ? Math.max(baseThreshold, 20) : Math.max(baseThreshold, 30);
  } else if (effectiveResources === null) {
    // Telemetry probe failed and cache expired (>5m): pause idle-burn classification
    // rather than falsely reporting vram_resident while blind.
    candidateReason = null;
    effectiveThreshold = baseThreshold;
  } else if (kernelBusy && isBareVram) {
    candidateReason = 'keepalive_idle';
    effectiveThreshold = Math.max(baseThreshold, 20);
  } else if (isBareVram) {
    candidateReason = 'bare_idle';
    effectiveThreshold = baseThreshold >= 5 ? Math.min(baseThreshold, 10) : baseThreshold;
  } else {
    candidateReason = 'vram_resident';
    effectiveThreshold = taskWithinEta ? Math.max(baseThreshold * 2, 30) : baseThreshold;
  }

  const idleMinutes =
    idleSinceMs !== null ? Math.max(0, Math.floor((now - idleSinceMs) / 60000)) : 0;
  const isSustainedIdle =
    candidateReason !== null && idleSinceMs !== null && idleMinutes >= effectiveThreshold;

  return {
    idleMinutes,
    idleThresholdMinutes: effectiveThreshold,
    idleReason: isSustainedIdle ? candidateReason : null,
    isSustainedIdle,
  };
}

export class DashboardCache {
  private readonly nowFn: () => number;
  private readonly accounts = new Map<string, AccountCacheEntry<unknown>>();
  private readonly runtimeTelemetry = new Map<string, RuntimeTelemetryEntry>();
  private inFlight: { promise: Promise<unknown>; epoch: number } | null = null;
  private lastCompleted: { value: unknown; completedAtMs: number; epoch: number } | null = null;
  private mutationEpoch = 0;

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  now(): number {
    return this.nowFn();
  }

  getLastCompleted<T>(): T | null {
    if (this.lastCompleted && this.lastCompleted.epoch === this.mutationEpoch) {
      return this.lastCompleted.value as T;
    }
    return null;
  }

  getReusableIdleCcu(accountId: string, nowMs?: number): CcuInfo | null {
    const entry = this.accounts.get(accountId);
    if (!entry) return null;
    if (entry.consecutiveFailures > 0 || entry.lastSyncState !== 'fresh') return null;
    if (!entry.lastGoodCcu || entry.lastCcuFetchedAtMs === undefined) return null;
    if (entry.ccuEpoch !== this.mutationEpoch) return null;
    if (entry.lastGoodRuntimes.length > 0) return null;
    if ((entry.lastGoodCcu.assignmentsCount ?? 0) > 0) return null;

    const now = nowMs ?? this.nowFn();
    if (now - entry.lastCcuFetchedAtMs >= IDLE_ACCOUNT_CCU_CACHE_MS) {
      return null;
    }
    return entry.lastGoodCcu;
  }

  async runCoalesced<T>(
    forceOrOptions: boolean | RunCoalescedOptions,
    fn: () => Promise<T>
  ): Promise<T> {
    const force =
      typeof forceOrOptions === 'boolean' ? forceOrOptions : Boolean(forceOrOptions.force);
    const localOnly =
      typeof forceOrOptions === 'boolean' ? false : Boolean(forceOrOptions.localOnly) && !force;
    const startEpoch = this.mutationEpoch;
    const now = this.nowFn();

    if (
      localOnly &&
      this.lastCompleted &&
      this.lastCompleted.epoch === startEpoch
    ) {
      return this.lastCompleted.value as T;
    }

    if (
      !force &&
      this.lastCompleted &&
      this.lastCompleted.epoch === startEpoch &&
      now - this.lastCompleted.completedAtMs < MIN_COOLDOWN_MS
    ) {
      return this.lastCompleted.value as T;
    }

    if (this.inFlight && this.inFlight.epoch === startEpoch) {
      return this.inFlight.promise as Promise<T>;
    }

    const promise = fn()
      .then((res) => {
        if (this.mutationEpoch === startEpoch) {
          this.lastCompleted = { value: res, completedAtMs: this.nowFn(), epoch: startEpoch };
        }
        return res;
      })
      .finally(() => {
        if (this.inFlight?.promise === promise) {
          this.inFlight = null;
        }
      });

    this.inFlight = { promise, epoch: startEpoch };
    return promise;
  }

  reconcileAccount<TRuntime>(params: {
    accountId: string;
    ccuResult: PromiseSettledResult<CcuInfo>;
    assignmentsResult: PromiseSettledResult<TRuntime[]>;
    ccuReusedFromCache?: boolean;
    nowMs?: number;
  }): ReconciledAccountResult<TRuntime> {
    const nowMs = params.nowMs ?? this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const prev =
      (this.accounts.get(params.accountId) as AccountCacheEntry<TRuntime> | undefined) ?? {
        lastGoodCcu: null,
        lastGoodRuntimes: [],
        consecutiveFailures: 0,
      };

    const ccuOk = params.ccuResult.status === 'fulfilled';
    const ccuReused = Boolean(params.ccuReusedFromCache && ccuOk);
    const ccuFresh = ccuOk && !ccuReused;
    const assignmentsFresh = params.assignmentsResult.status === 'fulfilled';

    const resolvedCcu = params.ccuResult.status === 'fulfilled' ? params.ccuResult.value : prev.lastGoodCcu;
    const resolvedRuntimes =
      params.assignmentsResult.status === 'fulfilled'
        ? params.assignmentsResult.value
        : prev.lastGoodRuntimes;
    const nextCcuFetchedAtMs = ccuFresh ? nowMs : prev.lastCcuFetchedAtMs;
    const nextCcuEpoch = ccuFresh ? this.mutationEpoch : prev.ccuEpoch;

    if (ccuOk && assignmentsFresh) {
      this.accounts.set(params.accountId, {
        lastGoodCcu: resolvedCcu,
        lastGoodRuntimes: resolvedRuntimes,
        lastSyncedAt: nowIso,
        lastCcuFetchedAtMs: nextCcuFetchedAtMs,
        ccuEpoch: nextCcuEpoch,
        lastSyncState: 'fresh',
        consecutiveFailures: 0,
        lastError: undefined,
      });
      return {
        ccu: resolvedCcu,
        runtimes: resolvedRuntimes,
        ccuFresh,
        assignmentsFresh: true,
        status: 'ok',
        syncState: 'fresh',
        consecutiveFailures: 0,
        lastSyncedAt: nowIso,
        lastSyncError: undefined,
      };
    }

    const errors: string[] = [];
    if (params.ccuResult.status === 'rejected') {
      errors.push(extractErrorMessage(params.ccuResult.reason));
    }
    if (params.assignmentsResult.status === 'rejected') {
      errors.push(extractErrorMessage(params.assignmentsResult.reason));
    }
    const errMsg = errors.join('；') || '查询失败';
    const authError = isAuthFailureMessage(errMsg);
    const consecutiveFailures = prev.consecutiveFailures + 1;
    const lastSyncedAt = ccuFresh || assignmentsFresh ? nowIso : prev.lastSyncedAt;

    const hasAnyData = Boolean(resolvedCcu);
    const nextSyncState: AccountSyncState =
      !authError && hasAnyData && consecutiveFailures < ERROR_ESCALATION_THRESHOLD ? 'stale' : 'error';

    this.accounts.set(params.accountId, {
      lastGoodCcu: resolvedCcu,
      lastGoodRuntimes: resolvedRuntimes,
      lastSyncedAt,
      lastCcuFetchedAtMs: nextCcuFetchedAtMs,
      ccuEpoch: nextCcuEpoch,
      lastSyncState: nextSyncState,
      consecutiveFailures,
      lastError: errMsg,
    });

    if (nextSyncState === 'stale') {
      return {
        ccu: resolvedCcu,
        runtimes: resolvedRuntimes,
        ccuFresh,
        assignmentsFresh,
        status: 'ok',
        syncState: 'stale',
        consecutiveFailures,
        lastSyncedAt,
        lastSyncError: errMsg,
      };
    }

    return {
      ccu: resolvedCcu,
      runtimes: resolvedRuntimes,
      ccuFresh,
      assignmentsFresh,
      status: 'error',
      syncState: 'error',
      consecutiveFailures,
      lastSyncedAt,
      lastSyncError: errMsg,
      error: errMsg,
    };
  }

  reconcileRuntimeTelemetry(
    endpoint: string,
    resources: RuntimeResourcesSnapshot | null,
    kernelSummary: RuntimeKernelSummary | null,
    idleAlertMinutes: number,
    nowMs?: number,
    context?: RuntimeIdleContext
  ): ReconciledRuntimeTelemetry {
    const now = nowMs ?? this.nowFn();
    const existingEntry = this.runtimeTelemetry.get(endpoint);
    const entry = existingEntry ?? {
      lastGoodResources: null,
      lastResourcesAtMs: null,
      idleSinceMs: null,
      baselineResources: null,
      seenCount: 0,
      everObservedActive: false,
    };

    let effectiveResources: RuntimeResourcesSnapshot | null = null;
    if (resources) {
      effectiveResources = { ...resources, stale: false };
      entry.lastGoodResources = effectiveResources;
      entry.lastResourcesAtMs = now;
    } else if (
      entry.lastGoodResources &&
      entry.lastResourcesAtMs !== null &&
      now - entry.lastResourcesAtMs <= RESOURCE_CACHE_MAX_AGE_MS
    ) {
      effectiveResources = { ...entry.lastGoodResources, stale: true };
    }

    let hardwareMoving = false;
    if (resources) {
      if (!entry.baselineResources) {
        entry.baselineResources = {
          vramUsedGb: resources.vramUsedGb,
          ramUsedGb: resources.ramUsedGb,
          diskUsedGb: resources.diskUsedGb,
        };
      } else {
        hardwareMoving =
          hasMetricMoved(resources.vramUsedGb, entry.baselineResources.vramUsedGb, 0.5) ||
          hasMetricMoved(resources.diskUsedGb, entry.baselineResources.diskUsedGb, 0.3) ||
          hasMetricMoved(resources.ramUsedGb, entry.baselineResources.ramUsedGb, 0.5);
        if (hardwareMoving) {
          entry.baselineResources = {
            vramUsedGb: resources.vramUsedGb,
            ramUsedGb: resources.ramUsedGb,
            diskUsedGb: resources.diskUsedGb,
          };
        }
      }
    }

    const util = effectiveResources?.gpuUtilPct ?? null;
    const vramUsed = effectiveResources?.vramUsedGb ?? null;
    const isBareVram = vramUsed !== null && vramUsed < 1.0;
    const kernelBusy = Boolean(kernelSummary && kernelSummary.busyKernelCount > 0);
    const taskTs = parsePastTimestampMs(context?.activeTaskUpdatedAt, now);
    const taskRecentlyUpdated = taskTs !== null && now - taskTs < 10 * 60_000;
    const finishTs = context?.activeTaskEstimatedFinishAt
      ? Date.parse(context.activeTaskEstimatedFinishAt)
      : NaN;
    const taskWithinEta = Number.isFinite(finishTs) && finishTs > now;
    const isReady = context?.leaseState === 'ready';
    const accUpper = (context?.accelerator || '').toUpperCase();
    const isHighCostGpu =
      accUpper.includes('G4') ||
      accUpper.includes('H100') ||
      (accUpper.includes('A100') && context?.machineShape === 'High-RAM');

    if (
      entry.lastLeaseState &&
      context?.leaseState &&
      entry.lastLeaseState !== context.leaseState
    ) {
      entry.idleSinceMs = null;
    }
    if (context?.leaseState) {
      entry.lastLeaseState = context.leaseState;
    }

    const isActive =
      (util !== null && util >= 5) ||
      hardwareMoving ||
      taskRecentlyUpdated ||
      (kernelBusy && (!isBareVram || taskWithinEta));

    if (isActive) {
      entry.idleSinceMs = null;
      entry.everObservedActive = true;
    } else if (effectiveResources !== null || isReady) {
      if (entry.idleSinceMs === null) {
        let seedMs = now;
        if (isReady) {
          const leaseTs = parsePastTimestampMs(context?.leaseReadySince ?? context?.leaseCreatedAt, now);
          if (leaseTs !== null) seedMs = leaseTs;
        } else if (entry.seenCount === 0 && !entry.everObservedActive && !kernelBusy && isBareVram) {
          const lastActTs = parsePastTimestampMs(kernelSummary?.lastActivityAt, now);
          if (lastActTs !== null) seedMs = lastActTs;
        }
        entry.idleSinceMs = seedMs;
      }
    }

    entry.seenCount += 1;
    if (!existingEntry) {
      this.runtimeTelemetry.set(endpoint, entry);
    }

    const classified = classifyRuntimeIdleState({
      effectiveResources,
      kernelBusy,
      idleAlertMinutes,
      now,
      idleSinceMs: entry.idleSinceMs,
      context,
    });

    return {
      resources: effectiveResources,
      idleMinutes: classified.idleMinutes,
      idleThresholdMinutes: classified.idleThresholdMinutes,
      idleReason: classified.idleReason,
      isSustainedIdle: classified.isSustainedIdle,
      kernelBusy,
      lastKernelActivityAt: kernelSummary?.lastActivityAt ?? null,
    };
  }

  /**
   * Pure read-only re-evaluation of idle-burn classification using cached telemetry
   * with fresh local config / lease / task context (used during localOnly & cooldown overlays).
   */
  recomputeRuntimeIdle(
    endpoint: string,
    fallback: {
      resources: RuntimeResourcesSnapshot | null;
      kernelBusy?: boolean;
      idleMinutes?: number;
      lastKernelActivityAt?: string | null;
    },
    idleAlertMinutes: number,
    nowMs?: number,
    context?: RuntimeIdleContext
  ): ReconciledRuntimeTelemetry {
    const now = nowMs ?? this.nowFn();
    const entry = this.runtimeTelemetry.get(endpoint);
    const effectiveResources = fallback.resources;
    const util = effectiveResources?.gpuUtilPct ?? null;
    const vramUsed = effectiveResources?.vramUsedGb ?? null;
    const isBareVram = vramUsed !== null && vramUsed < 1.0;
    const kernelBusy = Boolean(fallback.kernelBusy);
    const taskTs = parsePastTimestampMs(context?.activeTaskUpdatedAt, now);
    const taskRecentlyUpdated = taskTs !== null && now - taskTs < 10 * 60_000;
    const finishTs = context?.activeTaskEstimatedFinishAt
      ? Date.parse(context.activeTaskEstimatedFinishAt)
      : NaN;
    const taskWithinEta = Number.isFinite(finishTs) && finishTs > now;
    const isReady = context?.leaseState === 'ready';

    const isActive =
      (util !== null && util >= 5) ||
      taskRecentlyUpdated ||
      (kernelBusy && (!isBareVram || taskWithinEta));

    let idleSinceMs: number | null = null;
    if (!isActive && (effectiveResources !== null || isReady)) {
      const leaseStateChanged = Boolean(
        entry?.lastLeaseState && context?.leaseState && entry.lastLeaseState !== context.leaseState
      );
      if (leaseStateChanged) {
        if (isReady) {
          idleSinceMs = parsePastTimestampMs(context?.leaseReadySince ?? context?.leaseCreatedAt, now) ?? now;
        } else {
          idleSinceMs = now;
        }
      } else if (entry) {
        idleSinceMs = entry.idleSinceMs;
      } else if (isReady) {
        idleSinceMs = parsePastTimestampMs(context?.leaseReadySince ?? context?.leaseCreatedAt, now) ?? now;
      } else if (typeof fallback.idleMinutes === 'number' && fallback.idleMinutes > 0) {
        idleSinceMs = now - fallback.idleMinutes * 60000;
      }
    }

    const classified = classifyRuntimeIdleState({
      effectiveResources,
      kernelBusy,
      idleAlertMinutes,
      now,
      idleSinceMs,
      context,
    });

    return {
      resources: effectiveResources,
      idleMinutes: classified.idleMinutes,
      idleThresholdMinutes: classified.idleThresholdMinutes,
      idleReason: classified.idleReason,
      isSustainedIdle: classified.isSustainedIdle,
      kernelBusy,
      lastKernelActivityAt: fallback.lastKernelActivityAt ?? null,
    };
  }

  pruneMissingEndpoints(activeEndpoints: Set<string>): void {
    for (const ep of this.runtimeTelemetry.keys()) {
      if (!activeEndpoints.has(ep)) {
        this.runtimeTelemetry.delete(ep);
      }
    }
  }

  invalidateAccount(accountId: string): void {
    this.accounts.delete(accountId);
    this.mutationEpoch += 1;
    this.lastCompleted = null;
  }

  invalidateEndpoint(endpoint: string): void {
    this.runtimeTelemetry.delete(endpoint);
    this.mutationEpoch += 1;
    this.lastCompleted = null;
  }

  invalidateAll(): void {
    this.mutationEpoch += 1;
    this.lastCompleted = null;
  }
}
