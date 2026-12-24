import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ColabApiClient, GpuAccelerator } from './api.js';
import type { KeepAliveManager } from './keepalive.js';
import type { RaceNotifier } from './notifier.js';
import { fetchRuntimeResources } from './runtime.js';
import type { DashboardCache } from '../state/dashboard-cache.js';
import { globalProxyPool, scrubProxyCredentialsFromText } from '../net/proxy-pool.js';
import { isPidAlive } from '../state/file-lock.js';
import { readLegacySessionMap, upsertLegacySessionAsync } from '../state/legacy-sync.js';
import type { AccountMeta, PluginConfig, PluginStore } from '../state/store.js';

export type VramTierGb = 16 | 24 | 40 | 80 | 96;
export type RaceGpuSpecId = 'T4' | 'L4' | 'A100_40' | 'A100_80' | 'H100' | 'G4';

export interface RaceGpuSpec {
  id: RaceGpuSpecId;
  accelerator: GpuAccelerator;
  highMem: boolean;
  vramGb: number;
  shortLabel: string;
  verifyMinVramGb?: number;
}

export interface ResolvedRaceSelection {
  specs: RaceGpuSpec[];
  specIds: RaceGpuSpecId[];
  label: string;
  minVramGb: VramTierGb;
}

export interface WonCardSummary {
  endpoint: string;
  sessionName: string;
  accountId: string;
  accountLabel: string;
  accelerator: string;
  machineShape: 'High-RAM' | 'Standard';
  vramGb: number | null;
  reservedFor?: string;
  reservedUntil?: string;
  legacyConfigDir?: string;
}

export interface RaceAccountDiagnostic {
  accountId: string;
  accountLabel: string;
  attempts: number;
  fastRejects: number;
  retiredReason?: 'rate_limited_412' | 'denylisted' | 'soft_risk' | 'not_entitled' | 'auth_error';
}

export interface RaceJobSnapshot {
  id: string;
  status: 'running' | 'cleaning' | 'completed' | 'stopped' | 'failed';
  minVramGb: VramTierGb;
  selectedSpecs: RaceGpuSpecId[];
  tierLabel: string;
  targetCount: number;
  wonCount: number;
  wonCards: WonCardSummary[];
  startedAt: string;
  finishedAt?: string;
  updatedAt?: string;
  totalAttempts: number;
  activeAccountCount: number;
  statusMessage: string;
  cleanupWarnings?: string[];
  owner?: string;
  ownerPid?: number;
  remote?: boolean;
  accountIds?: string[];
  accountLabels?: string[];
  accountStats?: RaceAccountDiagnostic[];
  backendSoundWonCount?: number;
}

export interface PersistedActiveRaceRecord {
  snapshot: RaceJobSnapshot;
  ownerPid: number;
  instanceId: string;
  lockedAccountIds: string[];
  heartbeatAt: string;
  leaseExpiresAt: string;
  stopRequestedAt?: string;
  stopRequestedBy?: string;
}

export interface PersistedPendingOperation {
  accountId: string;
  runtimeName: string;
  operationName?: string;
  createdAt: string;
}

export interface PersistedRaceState {
  activeJobs: Record<string, PersistedActiveRaceRecord>;
  recentJobs: RaceJobSnapshot[];
  rateLimited412Until?: Record<string, number>;
  pendingOperations?: PersistedPendingOperation[];
}

export interface RaceStartInput {
  specs?: string[];
  minVramGb?: number;
  count?: number;
  accountId?: string;
  maxAccounts?: number;
  maxDurationMs?: number;
  owner?: string;
  reserveForOwner?: boolean;
}

export interface RaceStopOptions {
  raceId?: string;
  owner?: string;
  force?: boolean;
  timeoutMs?: number;
}

export interface WaitForRaceUpdateOptions {
  waitMs: number;
  baselineWonCount?: number;
  signal?: AbortSignal;
  remotePollIntervalMs?: number;
}

export interface RaceManagerOptions {
  fetchResourcesFn?: typeof fetchRuntimeResources;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  randomFn?: () => number;
  nowFn?: () => number;
  isPidAliveFn?: (pid: number) => boolean;
  noCapacityDelayRangeMs?: [number, number];
  networkErrorDelayRangeMs?: [number, number];
  rateLimitCooldownsMs?: number[];
  rateLimitWaveWindowMs?: number;
  rateLimited412TtlMs?: number;
  account429BreatherMs?: number;
  downgradeCooldownMs?: number;
  verifyPollIntervalMs?: number;
  cleanupSecondPassDelayMs?: number;
  maxPerAccountConcurrency?: number;
  workersPerSpec?: number;
  aimdRecoveryStreak?: number;
  fastRejectThresholdMs?: number;
  fastRejectStreakThreshold?: number;
  fastRejectRetireThreshold?: number;
  softRiskCooldownMs?: number;
  denylistCooldownMs?: number;
  noCapacityStreakStep?: number;
  noCapacityBackoffStepsMs?: number[];
  softRiskBreatherMs?: number;
  launchStaggerMaxMs?: number;
  accountLaunchStaggerStepMs?: number;
  accountLaunchStaggerCapMs?: number;
  maxDurationMs?: number;
  keepAlive?: KeepAliveManager;
  autoMountDriveFn?: (card: WonCardSummary, accountMeta: AccountMeta) => Promise<void> | void;
  heartbeatIntervalMs?: number;
  leaseTtlMs?: number;
  stopPollIntervalMs?: number;
  reservationTtlMs?: number;
  pendingOperationGraceMs?: number;
  notifier?: RaceNotifier;
  notifyDebounceMs?: number;
}

export const RACE_GPU_SPECS: Record<RaceGpuSpecId, RaceGpuSpec> = {
  T4: { id: 'T4', accelerator: 'T4', highMem: false, vramGb: 16, shortLabel: 'T4' },
  L4: { id: 'L4', accelerator: 'L4', highMem: false, vramGb: 24, shortLabel: 'L4' },
  A100_40: {
    id: 'A100_40',
    accelerator: 'A100',
    highMem: false,
    vramGb: 40,
    shortLabel: 'A100 40G',
  },
  A100_80: {
    id: 'A100_80',
    accelerator: 'A100',
    highMem: true,
    vramGb: 80,
    shortLabel: 'A100 80G',
    verifyMinVramGb: 70,
  },
  H100: { id: 'H100', accelerator: 'H100', highMem: false, vramGb: 80, shortLabel: 'H100' },
  G4: { id: 'G4', accelerator: 'G4', highMem: false, vramGb: 96, shortLabel: 'G4' },
};

const PRIORITY_ORDER: RaceGpuSpecId[] = ['G4', 'H100', 'A100_80', 'A100_40', 'L4', 'T4'];
const MAX_RECENT_JOBS = 16;

function snapVramTier(minGb: number): VramTierGb {
  if (minGb >= 96) return 96;
  if (minGb >= 80) return 80;
  if (minGb >= 40) return 40;
  if (minGb >= 24) return 24;
  return 16;
}

export function resolveSpecsForMinVram(minVramGb: number): RaceGpuSpecId[] {
  const tier = snapVramTier(minVramGb);
  return PRIORITY_ORDER.filter((id) => RACE_GPU_SPECS[id].vramGb >= tier);
}

export function resolveSelectedSpecs(input: {
  specs?: string[];
  minVramGb?: number;
}): ResolvedRaceSelection {
  let chosenIds: RaceGpuSpecId[];

  if (Array.isArray(input.specs)) {
    const validSet = new Set<RaceGpuSpecId>();
    for (const raw of input.specs) {
      if (raw in RACE_GPU_SPECS) {
        validSet.add(raw as RaceGpuSpecId);
      }
    }
    chosenIds = PRIORITY_ORDER.filter((id) => validSet.has(id));
    if (chosenIds.length === 0) {
      throw new Error('请至少选择一种要抢的显卡');
    }
  } else {
    chosenIds = resolveSpecsForMinVram(input.minVramGb ?? 80);
  }

  const specs = chosenIds.map((id) => RACE_GPU_SPECS[id]);
  const label =
    specs.length <= 3
      ? specs.map((s) => s.shortLabel).join(' / ')
      : `${specs
          .slice(0, 2)
          .map((s) => s.shortLabel)
          .join(' / ')} 等${specs.length}种`;
  const minGb = Math.min(...specs.map((s) => s.vramGb));

  return {
    specs,
    specIds: chosenIds,
    label,
    minVramGb: snapVramTier(minGb),
  };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface SemaphoreWaiter {
  wake: () => void;
}

class AdaptiveSemaphore {
  private limit: number;
  private current = 0;
  private readonly waiters: SemaphoreWaiter[] = [];

  constructor(limit: number) {
    this.limit = Math.max(1, Math.round(limit));
  }

  getLimit(): number {
    return this.limit;
  }

  setLimit(nextLimit: number): void {
    this.limit = Math.max(1, Math.round(nextLimit));
    this.drain();
  }

  private drain(): void {
    while (this.current < this.limit && this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.wake();
    }
  }

  async acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (this.current < this.limit) {
      this.current += 1;
      return true;
    }
    return new Promise((resolve) => {
      let settled = false;
      const waiter: SemaphoreWaiter = {
        wake: () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          this.current += 1;
          resolve(true);
        },
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve(false);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  release(): void {
    this.current = Math.max(0, this.current - 1);
    this.drain();
  }
}

interface PreparedAccount {
  meta: AccountMeta;
  baselineEndpoints: Set<string>;
  allowedSpecs: Set<RaceGpuSpecId>;
  balance: number;
  balanceKnown: boolean;
  activeCount: number;
}

interface AccountPacer {
  paceMultiplier: number;
  cleanStreak: number;
  noCapacityStreak: number;
  fastRejectStreak: number;
  softBackoffLevel: number;
  maxLimit: number;
  epoch: number;
}

interface LocalRaceJob {
  id: string;
  owner?: string;
  reserveForOwner: boolean;
  snapshot: RaceJobSnapshot;
  lockedAccountIds: string[];
  abortController: AbortController | null;
  runPromise: Promise<void> | null;
  startDonePromise: Promise<void>;
  starting: boolean;
  userStopped: boolean;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  stopPollTimer: ReturnType<typeof setInterval> | null;
}

function defaultVramForAccelerator(accelerator: string, machineShape: 'High-RAM' | 'Standard'): number {
  const upper = accelerator.toUpperCase();
  if (upper.includes('G4')) return 96;
  if (upper.includes('H100')) return 80;
  if (upper.includes('A100')) return machineShape === 'High-RAM' ? 80 : 40;
  if (upper.includes('L4')) return 24;
  return 16;
}

function normalizeRuntimeSpecShape(raw: unknown): 'SHAPE_HIGHMEM' | 'SHAPE_STANDARD' {
  const upper = String(raw ?? '').trim().toUpperCase();
  if (
    upper === 'SHAPE_HIGHMEM' ||
    upper.includes('HIGHMEM') ||
    upper.includes('HIGH_MEM') ||
    upper === 'HM' ||
    upper === 'HIGH-RAM'
  ) {
    return 'SHAPE_HIGHMEM';
  }
  return 'SHAPE_STANDARD';
}

function parsePendingOperationHash(
  raw: string | undefined
): { runtimeName: string; operationName?: string } | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      runtimeId?: unknown;
      runtimeName?: unknown;
      operationName?: unknown;
    };
    if (!parsed || typeof parsed !== 'object') return null;
    let runtimeName = '';
    if (typeof parsed.runtimeName === 'string' && parsed.runtimeName.trim()) {
      runtimeName = parsed.runtimeName.trim();
    } else if (typeof parsed.runtimeId === 'string' && parsed.runtimeId.trim()) {
      const rid = parsed.runtimeId.trim();
      runtimeName = rid.startsWith('runtimes/') ? rid : `runtimes/${rid}`;
    }
    if (!runtimeName) return null;
    const operationName =
      typeof parsed.operationName === 'string' && parsed.operationName.trim()
        ? parsed.operationName.trim()
        : undefined;
    return { runtimeName, ...(operationName ? { operationName } : {}) };
  } catch {
    return null;
  }
}

function cloneSnapshot(snap: RaceJobSnapshot, remoteOverride?: boolean): RaceJobSnapshot {
  return {
    ...snap,
    selectedSpecs: [...snap.selectedSpecs],
    wonCards: snap.wonCards.map((c) => ({ ...c })),
    statusMessage: scrubProxyCredentialsFromText(snap.statusMessage),
    cleanupWarnings: (snap.cleanupWarnings ?? []).map((w) => scrubProxyCredentialsFromText(w)),
    ...(snap.owner ? { owner: scrubProxyCredentialsFromText(snap.owner) } : {}),
    ...(snap.accountIds ? { accountIds: [...snap.accountIds] } : {}),
    ...(snap.accountLabels ? { accountLabels: [...snap.accountLabels] } : {}),
    ...(snap.accountStats ? { accountStats: snap.accountStats.map((s) => ({ ...s })) } : {}),
    ...(remoteOverride !== undefined ? { remote: remoteOverride } : {}),
  };
}

function emptyPersistedRaceState(): PersistedRaceState {
  return {
    activeJobs: {},
    recentJobs: [],
    rateLimited412Until: {},
  };
}

function normalizePersistedRaceState(raw: unknown): PersistedRaceState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return emptyPersistedRaceState();
  }
  const obj = raw as Partial<PersistedRaceState>;
  const activeJobs: Record<string, PersistedActiveRaceRecord> = {};
  if (obj.activeJobs && typeof obj.activeJobs === 'object' && !Array.isArray(obj.activeJobs)) {
    for (const [id, rec] of Object.entries(obj.activeJobs)) {
      if (rec && typeof rec === 'object' && rec.snapshot && typeof rec.ownerPid === 'number') {
        activeJobs[id] = rec;
      }
    }
  }
  const recentJobs = Array.isArray(obj.recentJobs)
    ? obj.recentJobs.filter((j): j is RaceJobSnapshot => Boolean(j && typeof j === 'object' && j.id))
    : [];
  const rateLimited412Until: Record<string, number> = {};
  if (
    obj.rateLimited412Until &&
    typeof obj.rateLimited412Until === 'object' &&
    !Array.isArray(obj.rateLimited412Until)
  ) {
    for (const [acctId, ts] of Object.entries(obj.rateLimited412Until)) {
      if (typeof ts === 'number' && Number.isFinite(ts)) {
        rateLimited412Until[acctId] = ts;
      }
    }
  }
  const pendingOperations: PersistedPendingOperation[] = Array.isArray(obj.pendingOperations)
    ? obj.pendingOperations
        .filter(
          (op): op is PersistedPendingOperation =>
            Boolean(
              op &&
                typeof op === 'object' &&
                typeof op.accountId === 'string' &&
                op.accountId.trim() &&
                typeof op.runtimeName === 'string' &&
                op.runtimeName.trim() &&
                typeof op.createdAt === 'string' &&
                op.createdAt.trim()
            )
        )
        .map((op) => ({
          accountId: op.accountId.trim(),
          runtimeName: op.runtimeName.trim(),
          ...(typeof op.operationName === 'string' && op.operationName.trim()
            ? { operationName: op.operationName.trim() }
            : {}),
          createdAt: op.createdAt.trim(),
        }))
    : [];
  return {
    activeJobs,
    recentJobs: recentJobs.slice(0, MAX_RECENT_JOBS),
    rateLimited412Until,
    ...(pendingOperations.length > 0 ? { pendingOperations } : {}),
  };
}

export class RaceManager {
  private readonly store: PluginStore;
  private readonly api: ColabApiClient;
  private readonly cache?: DashboardCache;
  private readonly fetchResourcesFn: typeof fetchRuntimeResources;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private readonly noCapacityDelayRangeMs: [number, number];
  private readonly networkErrorDelayRangeMs: [number, number];
  private readonly rateLimitCooldownsMs: number[];
  private readonly rateLimitWaveWindowMs: number;
  private readonly rateLimited412TtlMs: number;
  private readonly account429BreatherMs: number;
  private readonly downgradeCooldownMs: number;
  private readonly verifyPollIntervalMs: number;
  private readonly cleanupSecondPassDelayMs: number;
  private readonly maxPerAccountConcurrency: number;
  private readonly workersPerSpec: number;
  private readonly aimdRecoveryStreak: number;
  private readonly fastRejectThresholdMs: number;
  private readonly fastRejectStreakThreshold: number;
  private readonly fastRejectRetireThreshold: number;
  private readonly softRiskCooldownMs: number;
  private readonly denylistCooldownMs: number;
  private readonly noCapacityStreakStep: number;
  private readonly noCapacityBackoffStepsMs: number[];
  private readonly softRiskBreatherMs: number;
  private readonly launchStaggerMaxMs: number;
  private readonly accountLaunchStaggerStepMs: number;
  private readonly accountLaunchStaggerCapMs: number;
  private readonly maxDurationMs: number;
  private readonly keepAlive?: KeepAliveManager;
  private readonly autoMountDriveFn?: (
    card: WonCardSummary,
    accountMeta: AccountMeta
  ) => Promise<void> | void;
  private readonly heartbeatIntervalMs: number;
  private readonly leaseTtlMs: number;
  private readonly stopPollIntervalMs: number;
  private readonly reservationTtlMs: number;
  private readonly pendingOperationGraceMs: number;
  private readonly notifier?: RaceNotifier;
  private readonly notifyDebounceMs: number;

  private readonly instanceId = crypto.randomUUID();
  private readonly localJobs = new Map<string, LocalRaceJob>();
  private readonly sessionJobIds = new Set<string>();
  private readonly seenActiveIds = new Set<string>();
  private readonly dismissedJobIds = new Set<string>();
  private readonly rateLimited412Until = new Map<string, number>();
  private readonly changeListeners = new Set<(raceId: string) => void>();
  private pruneInFlight = false;
  private persistedStateCache: {
    mtimeMs: number;
    size: number;
    state: PersistedRaceState;
  } | null = null;

  constructor(
    store: PluginStore,
    api: ColabApiClient,
    cache?: DashboardCache,
    options: RaceManagerOptions = {}
  ) {
    this.store = store;
    this.api = api;
    this.cache = cache;
    this.fetchResourcesFn = options.fetchResourcesFn ?? fetchRuntimeResources;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.randomFn = options.randomFn ?? Math.random;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
    this.noCapacityDelayRangeMs = options.noCapacityDelayRangeMs ?? [1200, 2200];
    this.networkErrorDelayRangeMs = options.networkErrorDelayRangeMs ?? [2000, 4000];
    this.rateLimitCooldownsMs = options.rateLimitCooldownsMs ?? [6000, 14000, 28000];
    this.rateLimitWaveWindowMs = Math.max(0, options.rateLimitWaveWindowMs ?? 1500);
    this.rateLimited412TtlMs = Math.max(1000, options.rateLimited412TtlMs ?? 10 * 60 * 1000);
    this.account429BreatherMs = options.account429BreatherMs ?? 2500;
    this.downgradeCooldownMs = options.downgradeCooldownMs ?? 15000;
    this.verifyPollIntervalMs = options.verifyPollIntervalMs ?? 1200;
    this.cleanupSecondPassDelayMs = options.cleanupSecondPassDelayMs ?? 1500;
    this.maxPerAccountConcurrency = Math.max(1, options.maxPerAccountConcurrency ?? 2);
    this.workersPerSpec = Math.max(1, Math.round(options.workersPerSpec ?? 1));
    this.aimdRecoveryStreak = Math.max(2, options.aimdRecoveryStreak ?? 12);
    this.fastRejectThresholdMs = Math.max(0, options.fastRejectThresholdMs ?? 2500);
    this.fastRejectStreakThreshold = Math.max(1, Math.round(options.fastRejectStreakThreshold ?? 4));
    this.fastRejectRetireThreshold =
      options.fastRejectRetireThreshold !== undefined
        ? Math.max(0, Math.round(options.fastRejectRetireThreshold))
        : this.fastRejectStreakThreshold * 3;
    this.softRiskCooldownMs = Math.max(1000, options.softRiskCooldownMs ?? 20 * 60 * 1000);
    this.denylistCooldownMs = Math.max(1000, options.denylistCooldownMs ?? 30 * 60 * 1000);
    this.noCapacityStreakStep = Math.max(1, Math.round(options.noCapacityStreakStep ?? 6));
    const customNoCapRange = Boolean(options.noCapacityDelayRangeMs);
    const baseNoCapMax = Math.max(1, this.noCapacityDelayRangeMs[1]);
    this.noCapacityBackoffStepsMs =
      options.noCapacityBackoffStepsMs && options.noCapacityBackoffStepsMs.length > 0
        ? options.noCapacityBackoffStepsMs.map((ms) => Math.max(0, Math.round(ms)))
        : customNoCapRange
          ? [
              Math.round(baseNoCapMax * 1.5),
              Math.round(baseNoCapMax * 2.5),
              Math.round(baseNoCapMax * 4),
              Math.round(baseNoCapMax * 6),
            ]
          : [2200, 4000, 6500, 10000];
    this.softRiskBreatherMs =
      options.softRiskBreatherMs !== undefined
        ? Math.max(0, options.softRiskBreatherMs)
        : customNoCapRange
          ? Math.min(8000, Math.round(baseNoCapMax * 4))
          : 8000;
    this.launchStaggerMaxMs = Math.max(0, options.launchStaggerMaxMs ?? 400);
    this.accountLaunchStaggerStepMs =
      options.accountLaunchStaggerStepMs !== undefined
        ? Math.max(0, Math.round(options.accountLaunchStaggerStepMs))
        : options.launchStaggerMaxMs !== undefined
          ? this.launchStaggerMaxMs === 0
            ? 0
            : Math.min(2500, this.launchStaggerMaxMs * 2)
          : 2500;
    this.accountLaunchStaggerCapMs = Math.max(0, Math.round(options.accountLaunchStaggerCapMs ?? 8000));
    this.maxDurationMs = options.maxDurationMs ?? 15 * 60 * 1000;
    this.keepAlive = options.keepAlive;
    this.autoMountDriveFn = options.autoMountDriveFn;
    this.heartbeatIntervalMs = Math.max(100, options.heartbeatIntervalMs ?? 2000);
    this.leaseTtlMs = Math.max(500, options.leaseTtlMs ?? 15000);
    this.stopPollIntervalMs = Math.max(50, options.stopPollIntervalMs ?? 500);
    this.reservationTtlMs = Math.max(1000, options.reservationTtlMs ?? 120_000);
    this.pendingOperationGraceMs = Math.max(0, options.pendingOperationGraceMs ?? 240_000);
    this.notifier = options.notifier;
    this.notifyDebounceMs = Math.max(0, options.notifyDebounceMs ?? 3000);
  }

  private readPersistedStateSync(bypassCache = false): PersistedRaceState {
    const filePath = this.store.raceStatePath;
    if (!bypassCache && filePath) {
      try {
        const st = fs.statSync(filePath);
        if (
          this.persistedStateCache &&
          this.persistedStateCache.mtimeMs === st.mtimeMs &&
          this.persistedStateCache.size === st.size
        ) {
          return this.persistedStateCache.state;
        }
        const normalized = normalizePersistedRaceState(
          this.store.readRaceStateSync<PersistedRaceState>()
        );
        this.persistedStateCache = {
          mtimeMs: st.mtimeMs,
          size: st.size,
          state: normalized,
        };
        return normalized;
      } catch {
        this.persistedStateCache = null;
      }
    }
    return normalizePersistedRaceState(this.store.readRaceStateSync<PersistedRaceState>());
  }

  private persistStateSync(state: PersistedRaceState): void {
    this.store.writeRaceState(state);
    const filePath = this.store.raceStatePath;
    if (!filePath) {
      this.persistedStateCache = null;
      return;
    }
    try {
      const st = fs.statSync(filePath);
      this.persistedStateCache = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        state: normalizePersistedRaceState(state),
      };
    } catch {
      this.persistedStateCache = null;
    }
  }

  private isRecordLive(rec: PersistedActiveRaceRecord, nowMs = this.nowFn()): boolean {
    if (rec.instanceId === this.instanceId && this.localJobs.has(rec.snapshot.id)) {
      return true;
    }
    if (!this.isPidAliveFn(rec.ownerPid)) {
      return false;
    }
    const expMs = Date.parse(rec.leaseExpiresAt);
    return Number.isFinite(expMs) && expMs > nowMs;
  }

  private pruneStalePersistedJobs(state: PersistedRaceState, nowMs = this.nowFn()): boolean {
    let changed = false;
    const nowIso = new Date(nowMs).toISOString();

    for (const [jobId, rec] of Object.entries(state.activeJobs)) {
      if (this.isRecordLive(rec, nowMs)) continue;
      changed = true;
      delete state.activeJobs[jobId];
      const warnMsg = `所属抢卡进程 (PID ${rec.ownerPid}) 已异常退出或心跳超时，已自动回收账号锁，请核查 colab_status 确认无残留计费卡`;
      const prevWarnings = Array.isArray(rec.snapshot.cleanupWarnings)
        ? [...rec.snapshot.cleanupWarnings]
        : [];
      if (!prevWarnings.includes(warnMsg)) {
        prevWarnings.push(warnMsg);
      }
      const finalized: RaceJobSnapshot = {
        ...cloneSnapshot(rec.snapshot),
        status: rec.snapshot.wonCards.length > 0 ? 'completed' : 'failed',
        finishedAt: rec.snapshot.finishedAt || nowIso,
        updatedAt: nowIso,
        statusMessage: `进程异常退出已自动回收锁（${rec.snapshot.statusMessage}）`,
        cleanupWarnings: prevWarnings,
      };
      this.prependRecentJob(state, finalized);
    }

    if (state.rateLimited412Until) {
      for (const [acctId, exp] of Object.entries(state.rateLimited412Until)) {
        if (!Number.isFinite(exp) || exp <= nowMs) {
          delete state.rateLimited412Until[acctId];
          changed = true;
        }
      }
    }

    return changed;
  }

  private prependRecentJob(state: PersistedRaceState, snap: RaceJobSnapshot): void {
    const clean = cloneSnapshot(snap);
    delete clean.remote;
    state.recentJobs = [clean, ...state.recentJobs.filter((j) => j.id !== clean.id)].slice(
      0,
      MAX_RECENT_JOBS
    );
  }

  private syncRateLimitedIntoState(state: PersistedRaceState, nowMs = this.nowFn()): void {
    const merged: Record<string, number> = { ...(state.rateLimited412Until ?? {}) };
    for (const [acctId, exp] of this.rateLimited412Until.entries()) {
      if (exp > nowMs) {
        merged[acctId] = Math.max(merged[acctId] ?? 0, exp);
      } else {
        this.rateLimited412Until.delete(acctId);
      }
    }
    for (const [acctId, exp] of Object.entries(merged)) {
      if (!Number.isFinite(exp) || exp <= nowMs) {
        delete merged[acctId];
      }
    }
    state.rateLimited412Until = merged;
  }

  private async mutateRaceState<T>(fn: (state: PersistedRaceState, nowMs: number) => Promise<T> | T): Promise<T> {
    await this.store.ensureInitialized();
    return this.store.withDomainLock('race', async () => {
      const nowMs = this.nowFn();
      const state = this.readPersistedStateSync(true);
      this.pruneStalePersistedJobs(state, nowMs);
      const result = await fn(state, nowMs);
      this.syncRateLimitedIntoState(state, nowMs);
      this.persistStateSync(state);
      return result;
    });
  }

  private async trackPendingOperation(
    accountId: string,
    runtimeName: string,
    operationName?: string
  ): Promise<void> {
    const cleanAccountId = accountId.trim();
    const cleanRuntimeName = runtimeName.trim();
    if (!cleanAccountId || !cleanRuntimeName) return;
    await this.mutateRaceState((state, nowMs) => {
      const current = Array.isArray(state.pendingOperations) ? [...state.pendingOperations] : [];
      const key = `${cleanAccountId}:${cleanRuntimeName}`;
      const filtered = current.filter((op) => `${op.accountId}:${op.runtimeName}` !== key);
      filtered.push({
        accountId: cleanAccountId,
        runtimeName: cleanRuntimeName,
        ...(operationName?.trim() ? { operationName: operationName.trim() } : {}),
        createdAt: new Date(nowMs).toISOString(),
      });
      state.pendingOperations = filtered.slice(-64);
    }).catch(() => {});
  }

  private async untrackPendingOperation(
    accountId: string,
    runtimeName: string | undefined
  ): Promise<void> {
    const cleanAccountId = accountId.trim();
    const cleanRuntimeName = runtimeName?.trim();
    if (!cleanAccountId || !cleanRuntimeName) return;
    await this.mutateRaceState((state) => {
      if (!Array.isArray(state.pendingOperations) || state.pendingOperations.length === 0) return;
      const next = state.pendingOperations.filter(
        (op) => !(op.accountId === cleanAccountId && op.runtimeName === cleanRuntimeName)
      );
      if (next.length > 0) {
        state.pendingOperations = next;
      } else {
        delete state.pendingOperations;
      }
    }).catch(() => {});
  }

  async reconcileStalePendingOperations(options?: {
    graceWindowMs?: number;
    ignoreJobId?: string;
  }): Promise<number> {
    const apiExt = this.api as Partial<ColabApiClient>;
    if (typeof apiExt.unassignByRuntimeName !== 'function') {
      return 0;
    }
    const initialState = this.readPersistedStateSync(true);
    const pending = initialState.pendingOperations ?? [];
    if (pending.length === 0) {
      return 0;
    }

    const nowMs = this.nowFn();
    const graceMs = Math.max(0, options?.graceWindowMs ?? this.pendingOperationGraceMs);

    const liveLockedAccounts = new Set<string>();
    for (const [jid, rec] of Object.entries(initialState.activeJobs)) {
      if (options?.ignoreJobId && jid === options.ignoreJobId) continue;
      if (!this.isRecordLive(rec, nowMs)) continue;
      for (const aid of rec.lockedAccountIds) {
        liveLockedAccounts.add(aid);
      }
    }

    const [leases, sessions] = await Promise.all([
      this.store.getLeases().catch(() => ({} as Record<string, { runtimeName?: string }>)),
      typeof this.store.listRuntimeSessions === 'function'
        ? this.store.listRuntimeSessions().catch(() => ({} as Record<string, { runtimeName?: string }>))
        : Promise.resolve({} as Record<string, { runtimeName?: string }>),
    ]);

    const activeRuntimeNamesInLeases = new Set<string>();
    for (const [ep, lease] of Object.entries(leases)) {
      if (lease?.runtimeName) {
        activeRuntimeNamesInLeases.add(lease.runtimeName);
      }
      const sessRn = sessions[ep]?.runtimeName;
      if (sessRn) {
        activeRuntimeNamesInLeases.add(sessRn);
      }
    }

    const toDropKeys = new Set<string>();
    let cleanedCount = 0;

    for (const op of pending) {
      const key = `${op.accountId}:${op.runtimeName}`;
      const createdMs = Date.parse(op.createdAt);
      const ageMs = Number.isFinite(createdMs) ? nowMs - createdMs : Number.POSITIVE_INFINITY;
      const shortId = op.runtimeName.replace(/^runtimes\//, '');

      if (
        activeRuntimeNamesInLeases.has(op.runtimeName) ||
        op.runtimeName in leases ||
        shortId in leases
      ) {
        toDropKeys.add(key);
        continue;
      }

      if (ageMs < graceMs) {
        continue;
      }
      if (liveLockedAccounts.has(op.accountId) && ageMs < Math.max(graceMs, 240_000)) {
        continue;
      }

      const meta = await this.store.getAccountMeta(op.accountId).catch(() => null);
      if (!meta) {
        toDropKeys.add(key);
        continue;
      }
      if (meta.frozen) {
        continue;
      }

      try {
        await apiExt.unassignByRuntimeName(op.accountId, op.runtimeName);
        cleanedCount += 1;
        toDropKeys.add(key);
      } catch {
        if (ageMs > 24 * 60 * 60 * 1000) {
          toDropKeys.add(key);
        }
      }
    }

    if (toDropKeys.size > 0) {
      await this.mutateRaceState((state) => {
        if (!Array.isArray(state.pendingOperations) || state.pendingOperations.length === 0) return;
        const next = state.pendingOperations.filter(
          (op) => !toDropKeys.has(`${op.accountId}:${op.runtimeName}`)
        );
        if (next.length > 0) {
          state.pendingOperations = next;
        } else {
          delete state.pendingOperations;
        }
      }).catch(() => {});
    }

    return cleanedCount;
  }

  private buildActiveSnapshots(state: PersistedRaceState, nowMs: number): RaceJobSnapshot[] {
    const byId = new Map<string, RaceJobSnapshot>();

    for (const job of this.localJobs.values()) {
      this.seenActiveIds.add(job.id);
      byId.set(job.id, cloneSnapshot(job.snapshot, false));
    }

    for (const rec of Object.values(state.activeJobs)) {
      if (byId.has(rec.snapshot.id)) continue;
      if (!this.isRecordLive(rec, nowMs)) continue;
      this.seenActiveIds.add(rec.snapshot.id);
      byId.set(rec.snapshot.id, cloneSnapshot(rec.snapshot, true));
    }

    return Array.from(byId.values()).sort(
      (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)
    );
  }

  getActiveSnapshots(): RaceJobSnapshot[] {
    const nowMs = this.nowFn();
    const state = this.readPersistedStateSync();
    return this.buildActiveSnapshots(state, nowMs);
  }

  getVisibleSnapshots(): RaceJobSnapshot[] {
    const nowMs = this.nowFn();
    const state = this.readPersistedStateSync();
    const active = this.buildActiveSnapshots(state, nowMs);
    const activeIds = new Set(active.map((j) => j.id));
    const visibleFinished: RaceJobSnapshot[] = [];
    const recentIds = new Set<string>();

    for (const rec of state.recentJobs) {
      recentIds.add(rec.id);
      if (activeIds.has(rec.id)) continue;
      if (this.dismissedJobIds.has(rec.id)) continue;
      if (!this.sessionJobIds.has(rec.id) && !this.seenActiveIds.has(rec.id)) {
        continue;
      }
      visibleFinished.push(cloneSnapshot(rec, false));
    }

    let hasStaleActive = false;
    for (const [jobId, rec] of Object.entries(state.activeJobs)) {
      if (activeIds.has(jobId) || this.isRecordLive(rec, nowMs)) {
        continue;
      }
      hasStaleActive = true;
      if (
        !recentIds.has(jobId) &&
        (this.sessionJobIds.has(jobId) || this.seenActiveIds.has(jobId)) &&
        !this.dismissedJobIds.has(jobId)
      ) {
        const nowIso = new Date(nowMs).toISOString();
        const warnMsg = `所属抢卡进程 (PID ${rec.ownerPid}) 已异常退出或心跳超时，已自动回收账号锁，请核查 colab_status 确认无残留计费卡`;
        const prevWarnings = Array.isArray(rec.snapshot.cleanupWarnings)
          ? [...rec.snapshot.cleanupWarnings]
          : [];
        if (!prevWarnings.includes(warnMsg)) {
          prevWarnings.push(warnMsg);
        }
        visibleFinished.push(
          cloneSnapshot(
            {
              ...rec.snapshot,
              status: rec.snapshot.wonCards.length > 0 ? 'completed' : 'failed',
              finishedAt: rec.snapshot.finishedAt || nowIso,
              updatedAt: nowIso,
              statusMessage: `进程异常退出已自动回收锁（${rec.snapshot.statusMessage}）`,
              cleanupWarnings: prevWarnings,
            },
            false
          )
        );
      }
    }

    if (hasStaleActive && !this.pruneInFlight) {
      this.pruneInFlight = true;
      void this.mutateRaceState(() => {
        // prunes stale activeJobs into recentJobs under lock
      })
        .catch(() => {})
        .finally(() => {
          this.pruneInFlight = false;
        });
    }

    return [...active, ...visibleFinished].sort(
      (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)
    );
  }

  getSnapshot(raceId?: string): RaceJobSnapshot | null {
    const cleanId = raceId?.trim();
    if (!cleanId) {
      const visible = this.getVisibleSnapshots();
      return visible[0] ?? null;
    }

    const local = this.localJobs.get(cleanId);
    if (local) {
      return cloneSnapshot(local.snapshot, false);
    }

    const nowMs = this.nowFn();
    const state = this.readPersistedStateSync();
    const activeRec = state.activeJobs[cleanId];
    if (activeRec && this.isRecordLive(activeRec, nowMs)) {
      return cloneSnapshot(activeRec.snapshot, activeRec.instanceId !== this.instanceId);
    }

    const recent = state.recentJobs.find((j) => j.id === cleanId);
    if (recent) {
      return cloneSnapshot(recent, false);
    }
    return null;
  }

  getRateLimitedAccounts(): Map<string, number> {
    const now = this.nowFn();
    const active = new Map<string, number>();
    const state = this.readPersistedStateSync();

    if (state.rateLimited412Until) {
      for (const [accountId, expiresAt] of Object.entries(state.rateLimited412Until)) {
        if (Number.isFinite(expiresAt) && expiresAt > now) {
          active.set(accountId, expiresAt);
        }
      }
    }

    for (const [accountId, expiresAt] of this.rateLimited412Until.entries()) {
      if (expiresAt > now) {
        active.set(accountId, Math.max(active.get(accountId) ?? 0, expiresAt));
      } else {
        this.rateLimited412Until.delete(accountId);
      }
    }
    return active;
  }

  async clearRateLimitedAccount(accountId: string): Promise<void> {
    const cleanId = accountId.trim();
    if (!cleanId) return;
    this.rateLimited412Until.delete(cleanId);
    await this.mutateRaceState((state) => {
      if (state.rateLimited412Until) {
        delete state.rateLimited412Until[cleanId];
      }
    });
  }

  isRunning(raceId?: string): boolean {
    const cleanId = raceId?.trim();
    if (cleanId) {
      return this.getActiveSnapshots().some((j) => j.id === cleanId);
    }
    return this.getActiveSnapshots().length > 0;
  }

  private notifyJobChanged(raceId: string): void {
    for (const listener of this.changeListeners) {
      try {
        listener(raceId);
      } catch {
        // ignore listener errors
      }
    }
  }

  async waitForUpdate(
    raceId: string,
    options: WaitForRaceUpdateOptions
  ): Promise<RaceJobSnapshot | null> {
    const cleanId = raceId.trim();
    const waitMs = Math.max(0, Math.round(options.waitMs));
    const initial = this.getSnapshot(cleanId);
    const isActive = (snap: RaceJobSnapshot | null): boolean =>
      Boolean(snap && (snap.status === 'running' || snap.status === 'cleaning'));

    if (!cleanId || waitMs <= 0 || !isActive(initial)) {
      return initial;
    }

    const baselineWonCount = options.baselineWonCount ?? initial!.wonCount;
    if (initial!.wonCount > baselineWonCount || options.signal?.aborted) {
      return initial;
    }

    const remotePollMs = Math.max(50, Math.round(options.remotePollIntervalMs ?? 500));

    return await new Promise<RaceJobSnapshot | null>((resolve) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let pollHandle: ReturnType<typeof setInterval> | null = null;

      const finish = (snap: RaceJobSnapshot | null) => {
        if (settled) return;
        settled = true;
        this.changeListeners.delete(onChanged);
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (pollHandle !== null) {
          clearInterval(pollHandle);
          pollHandle = null;
        }
        options.signal?.removeEventListener('abort', onAbort);
        resolve(snap);
      };

      const checkNow = () => {
        if (settled) return;
        const current = this.getSnapshot(cleanId);
        if (!isActive(current) || (current && current.wonCount > baselineWonCount)) {
          finish(current);
        }
      };

      const onChanged = (changedId: string) => {
        if (changedId === cleanId) {
          checkNow();
        }
      };

      const onAbort = () => {
        finish(this.getSnapshot(cleanId));
      };

      this.changeListeners.add(onChanged);
      options.signal?.addEventListener('abort', onAbort, { once: true });

      timeoutHandle = setTimeout(() => {
        finish(this.getSnapshot(cleanId));
      }, waitMs);
      timeoutHandle.unref?.();

      pollHandle = setInterval(checkNow, remotePollMs);
      pollHandle.unref?.();

      // Re-check immediately in case state transitioned before listener registration.
      checkNow();
    });
  }

  dismiss(raceId?: string): RaceJobSnapshot | null {
    const cleanId = raceId?.trim();
    if (cleanId) {
      if (!this.isRunning(cleanId)) {
        this.dismissedJobIds.add(cleanId);
      }
      return this.getSnapshot();
    }

    const state = this.readPersistedStateSync();
    for (const j of state.recentJobs) {
      if (!this.isRunning(j.id)) {
        this.dismissedJobIds.add(j.id);
      }
    }
    return this.getSnapshot();
  }

  private async stopLocalJob(job: LocalRaceJob): Promise<RaceJobSnapshot | null> {
    job.userStopped = true;
    if (job.snapshot.status === 'running' || job.snapshot.status === 'cleaning') {
      job.snapshot.status = 'cleaning';
      job.snapshot.statusMessage = '正在停止并核验清尾…';
      job.snapshot.updatedAt = new Date(this.nowFn()).toISOString();
    }
    job.abortController?.abort();
    await job.startDonePromise.catch(() => {});
    if (job.runPromise) {
      await job.runPromise.catch(() => {});
    }
    return this.getSnapshot(job.id);
  }

  private async stopRemoteJob(
    raceId: string,
    requestedBy?: string,
    timeoutMs = 8000
  ): Promise<RaceJobSnapshot | null> {
    let foundActive = false;
    await this.mutateRaceState((state, nowMs) => {
      const rec = state.activeJobs[raceId];
      if (!rec) return;
      foundActive = true;
      if (!rec.stopRequestedAt) {
        rec.stopRequestedAt = new Date(nowMs).toISOString();
        if (requestedBy) {
          rec.stopRequestedBy = requestedBy;
        }
      }
      if (rec.snapshot.status === 'running') {
        rec.snapshot.status = 'cleaning';
        rec.snapshot.statusMessage = '收到跨进程停抢信号，正在停止并核验清尾…';
        rec.snapshot.updatedAt = new Date(nowMs).toISOString();
      }
    });

    if (!foundActive) {
      return this.getSnapshot(raceId);
    }

    const deadline = Date.now() + Math.max(500, timeoutMs);
    while (Date.now() < deadline) {
      const state = this.readPersistedStateSync();
      const rec = state.activeJobs[raceId];
      if (!rec || !this.isRecordLive(rec, this.nowFn())) {
        if (rec && !this.isRecordLive(rec, this.nowFn())) {
          await this.mutateRaceState(() => {
            // prunes stale job into recentJobs
          });
        }
        return this.getSnapshot(raceId);
      }
      await defaultSleep(80);
    }

    return this.getSnapshot(raceId);
  }

  private async stopOneSnapshot(
    target: RaceJobSnapshot,
    requestedBy?: string,
    timeoutMs = 8000
  ): Promise<RaceJobSnapshot | null> {
    const local = this.localJobs.get(target.id);
    if (local) {
      return this.stopLocalJob(local);
    }
    return this.stopRemoteJob(target.id, requestedBy, timeoutMs);
  }

  async stop(options: RaceStopOptions = {}): Promise<RaceJobSnapshot | null> {
    const cleanRaceId = options.raceId?.trim() || undefined;
    const cleanOwner = options.owner?.trim() || undefined;
    const force = Boolean(options.force);
    const timeoutMs = options.timeoutMs ?? 8000;

    const active = this.getActiveSnapshots();

    if (cleanRaceId) {
      const activeTarget = active.find((j) => j.id === cleanRaceId);
      if (!activeTarget) {
        const recentTarget = this.getSnapshot(cleanRaceId);
        if (recentTarget) {
          return recentTarget;
        }
        throw new Error(`未找到指定的抢卡任务: ${cleanRaceId}`);
      }
      if (!force && activeTarget.owner && activeTarget.owner !== cleanOwner) {
        if (cleanOwner) {
          throw new Error(
            `抢卡任务 [${activeTarget.id}] 归属于「${activeTarget.owner}」，不可由「${cleanOwner}」中止（如用户明确同意强停请传 force: true）`
          );
        }
        throw new Error(
          `抢卡任务 [${activeTarget.id}] 归属于「${activeTarget.owner}」，请传入匹配的 owner 或经用户明确同意后传 force: true`
        );
      }
      return this.stopOneSnapshot(activeTarget, cleanOwner, timeoutMs);
    }

    if (active.length === 0) {
      return this.getSnapshot();
    }

    if (cleanOwner) {
      const matched = active.filter((j) => j.owner === cleanOwner);
      if (matched.length === 1) {
        return this.stopOneSnapshot(matched[0], cleanOwner, timeoutMs);
      }
      if (matched.length > 1) {
        if (!force) {
          throw new Error(
            `当前有多个属于「${cleanOwner}」的抢卡任务（${matched.map((j) => j.id).join(', ')}），请指定 raceId`
          );
        }
        const results = await Promise.all(
          matched.map((j) => this.stopOneSnapshot(j, cleanOwner, timeoutMs))
        );
        return results[0] ?? null;
      }
      if (force && active.length === 1) {
        return this.stopOneSnapshot(active[0], cleanOwner, timeoutMs);
      }
      throw new Error(`没有找到属于「${cleanOwner}」的运行中抢卡任务`);
    }

    if (force) {
      const results = await Promise.all(
        active.map((j) => this.stopOneSnapshot(j, undefined, timeoutMs))
      );
      return results[0] ?? null;
    }

    if (active.length > 1) {
      throw new Error(
        `当前有 ${active.length} 个抢卡任务并发运行中（${active.map((j) => j.id).join(', ')}），请指定要停止的 raceId`
      );
    }

    if (active[0].owner) {
      throw new Error(
        `当前抢卡任务 [${active[0].id}] 归属于「${active[0].owner}」，请传入匹配的 owner（及可选 raceId），或经用户明确同意后传 force: true`
      );
    }

    return this.stopOneSnapshot(active[0], undefined, timeoutMs);
  }

  async stopAndWait(timeoutMs = 15000): Promise<RaceJobSnapshot | null> {
    const locals = Array.from(this.localJobs.values());
    if (locals.length === 0) {
      return this.getSnapshot();
    }
    const firstId = locals[0].id;
    const stopPromise = Promise.all(locals.map((job) => this.stopLocalJob(job)));
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      await stopPromise;
      return this.getSnapshot(firstId);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        stopPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
    return this.getSnapshot(firstId);
  }

  async start(input: RaceStartInput): Promise<RaceJobSnapshot> {
    const selection = resolveSelectedSpecs({
      specs: input.specs,
      minVramGb: input.minVramGb,
    });
    const targetCount = Math.min(8, Math.max(1, Math.round(input.count ?? 1)));
    let maxAccounts: number | undefined;
    if (input.maxAccounts !== undefined) {
      if (!Number.isInteger(input.maxAccounts) || input.maxAccounts < 1) {
        throw new Error(`maxAccounts 必须为正整数（收到: ${String(input.maxAccounts)}）`);
      }
      maxAccounts = input.maxAccounts;
    }
    const effectiveMaxDurationMs =
      typeof input.maxDurationMs === 'number' &&
      Number.isFinite(input.maxDurationMs) &&
      input.maxDurationMs > 0
        ? Math.min(this.maxDurationMs, Math.max(1, Math.round(input.maxDurationMs)))
        : this.maxDurationMs;
    const cleanOwner = input.owner?.trim() || undefined;
    const reserveForOwner = Boolean(input.reserveForOwner && cleanOwner);

    const [config, allAccounts] = await Promise.all([
      this.store.getConfig(),
      this.store.listAccounts(),
    ]);
    globalProxyPool.setAffinityAccounts(allAccounts.filter((a) => !a.frozen).map((a) => a.id));

    const matchedAccounts = input.accountId
      ? allAccounts.filter((a) => a.id === input.accountId)
      : allAccounts;

    if (matchedAccounts.length === 0) {
      throw new Error(
        input.accountId ? `账号不存在: ${input.accountId}` : '账号池为空，请先登录或导入账号'
      );
    }

    if (input.accountId && matchedAccounts[0].frozen) {
      throw new Error(`账号「${matchedAccounts[0].label}」凭据已冻结，无法参与抢卡；请先解冻后再试`);
    }

    const candidateAccounts = matchedAccounts.filter((a) => !a.frozen);
    if (candidateAccounts.length === 0) {
      throw new Error('账号池中的所有凭据均已冻结，请先解冻至少一个账号后再抢卡');
    }

    const activeLeaseCountByAccount = new Map<string, number>();
    if (!input.accountId && maxAccounts !== undefined) {
      const leasesSnapshot = await this.store.getLeases().catch(() => ({}));
      for (const entry of Object.values(leasesSnapshot)) {
        if (!entry?.accountId) continue;
        activeLeaseCountByAccount.set(
          entry.accountId,
          (activeLeaseCountByAccount.get(entry.accountId) ?? 0) + 1
        );
      }
    }

    const startNowMs = this.nowFn();
    const jobId = `race-${startNowMs}-${crypto.randomBytes(2).toString('hex')}`;
    const startedAtIso = new Date(startNowMs).toISOString();

    let resolveStartDone!: () => void;
    const startDonePromise = new Promise<void>((resolve) => {
      resolveStartDone = resolve;
    });

    let reservedCandidates: AccountMeta[] = [];
    const busySkippedLabels: string[] = [];

    const initialSnapshot: RaceJobSnapshot = {
      id: jobId,
      status: 'running',
      minVramGb: selection.minVramGb,
      selectedSpecs: [...selection.specIds],
      tierLabel: selection.label,
      targetCount,
      wonCount: 0,
      wonCards: [],
      startedAt: startedAtIso,
      updatedAt: startedAtIso,
      totalAttempts: 0,
      activeAccountCount: candidateAccounts.length,
      statusMessage: `正准备抢 ${selection.label}（保留 ${targetCount} 张）…`,
      cleanupWarnings: [],
      ...(cleanOwner ? { owner: cleanOwner } : {}),
      ownerPid: process.pid,
      remote: false,
      accountIds: candidateAccounts.map((a) => a.id),
      accountLabels: candidateAccounts.map((a) => a.label),
    };

    const localJob: LocalRaceJob = {
      id: jobId,
      owner: cleanOwner,
      reserveForOwner,
      snapshot: initialSnapshot,
      lockedAccountIds: [],
      abortController: null,
      runPromise: null,
      startDonePromise,
      starting: true,
      userStopped: false,
      heartbeatTimer: null,
      stopPollTimer: null,
    };

    // Atomically check & reserve disjoint accounts across processes
    await this.mutateRaceState((state, nowMs) => {
      const busyByAccountId = new Map<string, PersistedActiveRaceRecord>();
      for (const rec of Object.values(state.activeJobs)) {
        for (const acctId of rec.lockedAccountIds) {
          busyByAccountId.set(acctId, rec);
        }
      }
      for (const runningLocal of this.localJobs.values()) {
        for (const acctId of runningLocal.lockedAccountIds) {
          if (!busyByAccountId.has(acctId)) {
            busyByAccountId.set(acctId, {
              snapshot: runningLocal.snapshot,
              ownerPid: process.pid,
              instanceId: this.instanceId,
              lockedAccountIds: runningLocal.lockedAccountIds,
              heartbeatAt: new Date(nowMs).toISOString(),
              leaseExpiresAt: new Date(nowMs + this.leaseTtlMs).toISOString(),
            });
          }
        }
      }

      if (input.accountId) {
        const target = candidateAccounts[0];
        const blocker = busyByAccountId.get(target.id);
        if (blocker) {
          const ownerHint = blocker.snapshot.owner ? `（发起方=${blocker.snapshot.owner}）` : '';
          throw new Error(
            `已有抢卡任务运行中 [${blocker.snapshot.id}]${ownerHint}，账号 ${target.label} 已被占用，请更换其他空闲账号或先停抢`
          );
        }
        reservedCandidates = [target];
      } else {
        const free: AccountMeta[] = [];
        for (const acct of candidateAccounts) {
          if (busyByAccountId.has(acct.id)) {
            busySkippedLabels.push(acct.label);
          } else {
            free.push(acct);
          }
        }
        if (free.length === 0) {
          const firstBlocker = busyByAccountId.get(candidateAccounts[0].id);
          const ownerHint = firstBlocker?.snapshot.owner
            ? `（发起方=${firstBlocker.snapshot.owner}）`
            : '';
          const idHint = firstBlocker ? ` [${firstBlocker.snapshot.id}]` : '';
          throw new Error(
            `已有抢卡任务运行中${idHint}${ownerHint}，当前可用账号均被占用，请等待对方完成或由发起方停抢（多会话并行抢卡时可传 accountId 或 maxAccounts: 1 避免占满全部账号）`
          );
        }
        if (maxAccounts !== undefined && free.length > maxAccounts) {
          const ranked = free
            .map((acct, origIndex) => {
              const rateLimitUntil = state.rateLimited412Until?.[acct.id] ?? 0;
              const isRateLimited412 = rateLimitUntil > nowMs ? 1 : 0;
              const activeLeases = activeLeaseCountByAccount.get(acct.id) ?? 0;
              return { acct, isRateLimited412, activeLeases, origIndex };
            })
            .sort((a, b) => {
              if (a.isRateLimited412 !== b.isRateLimited412) {
                return a.isRateLimited412 - b.isRateLimited412;
              }
              if (a.activeLeases !== b.activeLeases) {
                return a.activeLeases - b.activeLeases;
              }
              return a.origIndex - b.origIndex;
            });
          reservedCandidates = ranked.slice(0, maxAccounts).map((item) => item.acct);
        } else {
          reservedCandidates = free;
        }
      }

      const lockedIds = reservedCandidates.map((a) => a.id);
      localJob.lockedAccountIds = lockedIds;
      initialSnapshot.accountIds = [...lockedIds];
      initialSnapshot.accountLabels = reservedCandidates.map((a) => a.label);
      initialSnapshot.activeAccountCount = reservedCandidates.length;
      if (busySkippedLabels.length > 0) {
        initialSnapshot.cleanupWarnings = [
          `已自动避让正在被其他抢卡任务占用的账号：${busySkippedLabels.join('、')}`,
        ];
      }

      this.sessionJobIds.add(jobId);
      this.seenActiveIds.add(jobId);
      this.localJobs.set(jobId, localJob);

      const nowIso = new Date(nowMs).toISOString();
      state.activeJobs[jobId] = {
        snapshot: cloneSnapshot(initialSnapshot),
        ownerPid: process.pid,
        instanceId: this.instanceId,
        lockedAccountIds: [...lockedIds],
        heartbeatAt: nowIso,
        leaseExpiresAt: new Date(nowMs + this.leaseTtlMs).toISOString(),
      };
    });

    let launchedExecution = false;
    try {
      const preparedAll: PreparedAccount[] = [];
      const preflightWarnings: string[] = [...(initialSnapshot.cleanupWarnings ?? [])];
      let preflightFailureCount = 0;
      const triedAccountIds = new Set<string>(reservedCandidates.map((a) => a.id));
      let totalCheckedCount = reservedCandidates.length;

      const apiExt = this.api as Partial<ColabApiClient>;
      const hasListRuntimeSpecs = typeof apiExt.listRuntimeSpecs === 'function';

      await this.reconcileStalePendingOperations({ ignoreJobId: jobId }).catch(() => 0);

      const preflightBatch = async (batch: AccountMeta[]): Promise<void> => {
        await Promise.all(
          batch.map(async (meta) => {
            const [ccuSettled, assignmentsSettled, specsSettled] = await Promise.allSettled([
              this.api.getCcuInfo(meta.id),
              this.api.listAssignments(meta.id),
              hasListRuntimeSpecs ? apiExt.listRuntimeSpecs!(meta.id) : Promise.resolve(null),
            ]);

            // P0-1: Never fall back to an empty baseline when listAssignments fails;
            // doing so would allow cleanup to unassign existing production GPUs.
            if (assignmentsSettled.status === 'rejected') {
              preflightFailureCount += 1;
              const errMsg =
                assignmentsSettled.reason instanceof Error
                  ? assignmentsSettled.reason.message
                  : String(assignmentsSettled.reason || '未知错误');
              preflightWarnings.push(
                `跳过账号 ${meta.label}：预检活跃显卡基线失败（${errMsg}），为保护已有 GPU 已排除`
              );
              return;
            }

            const ccu = ccuSettled.status === 'fulfilled' ? ccuSettled.value : null;
            const assignments = assignmentsSettled.value;
            const baselineEndpoints = new Set(assignments.map((a) => a.endpoint));

            const rawSpecs =
              specsSettled.status === 'fulfilled' && Array.isArray(specsSettled.value)
                ? specsSettled.value
                : null;
            const gpuRuntimeSpecs = rawSpecs
              ? rawSpecs.filter((item) => {
                  if (!item || typeof item.accelerator !== 'string') return false;
                  const accel = item.accelerator.trim().toUpperCase();
                  if (!accel || accel === 'NONE' || accel === 'CPU') return false;
                  const variant =
                    typeof item.variant === 'string' ? item.variant.trim().toUpperCase() : '';
                  return !variant || variant.includes('GPU');
                })
              : [];

            const allowedSpecs = new Set<RaceGpuSpecId>();
            if (gpuRuntimeSpecs.length > 0) {
              const eligibleSpecKeys = new Set<string>();
              for (const item of gpuRuntimeSpecs) {
                if (!item.eligible) continue;
                const accel = item.accelerator.trim().toUpperCase();
                const shape = normalizeRuntimeSpecShape(item.shape);
                eligibleSpecKeys.add(`${accel}:${shape}`);
              }
              for (const spec of selection.specs) {
                const requiredShape = spec.highMem ? 'SHAPE_HIGHMEM' : 'SHAPE_STANDARD';
                if (eligibleSpecKeys.has(`${spec.accelerator.toUpperCase()}:${requiredShape}`)) {
                  allowedSpecs.add(spec.id);
                }
              }
            } else {
              const eligibleUpper =
                ccu?.eligibleGpus && ccu.eligibleGpus.length > 0
                  ? new Set(ccu.eligibleGpus.map((g) => g.toUpperCase()))
                  : null;

              for (const spec of selection.specs) {
                if (!eligibleUpper || eligibleUpper.has(spec.accelerator.toUpperCase())) {
                  allowedSpecs.add(spec.id);
                }
              }
            }

            if (allowedSpecs.size === 0) {
              return;
            }

            const activeCount = ccu
              ? Math.max(assignments.length, ccu.assignmentsCount)
              : assignments.length;
            const balanceKnown =
              ccu !== null &&
              ccu.balanceKnown !== false &&
              typeof ccu.currentBalance === 'number' &&
              Number.isFinite(ccu.currentBalance);
            const balance = balanceKnown ? ccu!.currentBalance : 0;

            preparedAll.push({
              meta,
              baselineEndpoints,
              allowedSpecs,
              balance,
              balanceKnown,
              activeCount,
            });
          })
        );
      };

      const isUsablePrepared = (p: PreparedAccount): boolean => !p.balanceKnown || p.balance > 0;

      await preflightBatch(reservedCandidates);

      // Progressive preflight backfill when maxAccounts sliced before balance/entitlement checks:
      // if any initially reserved accounts turned out to be 0-CU, non-entitled, or failed preflight,
      // release their locks immediately and reserve replacements from remaining free accounts.
      while (!localJob.userStopped && maxAccounts !== undefined && !input.accountId) {
        const usablePrepared = preparedAll.filter(isUsablePrepared);
        if (usablePrepared.length >= maxAccounts) {
          break;
        }
        const needed = maxAccounts - usablePrepared.length;
        const usableIds = usablePrepared.map((p) => p.meta.id);
        let nextBatch: AccountMeta[] = [];

        await this.mutateRaceState((state, nowMs) => {
          const rec = state.activeJobs[jobId];
          if (rec?.stopRequestedAt) {
            localJob.userStopped = true;
            return;
          }

          const busyByOthers = new Set<string>();
          for (const [otherId, otherRec] of Object.entries(state.activeJobs)) {
            if (otherId === jobId) continue;
            for (const acctId of otherRec.lockedAccountIds) {
              busyByOthers.add(acctId);
            }
          }
          for (const [otherId, runningLocal] of this.localJobs.entries()) {
            if (otherId === jobId) continue;
            for (const acctId of runningLocal.lockedAccountIds) {
              busyByOthers.add(acctId);
            }
          }

          const untriedFree = candidateAccounts.filter(
            (a) => !triedAccountIds.has(a.id) && !busyByOthers.has(a.id)
          );
          if (untriedFree.length > 0) {
            const rankedNext = untriedFree
              .map((acct, origIndex) => {
                const rateLimitUntil = state.rateLimited412Until?.[acct.id] ?? 0;
                const isRateLimited412 = rateLimitUntil > nowMs ? 1 : 0;
                const activeLeases = activeLeaseCountByAccount.get(acct.id) ?? 0;
                return { acct, isRateLimited412, activeLeases, origIndex };
              })
              .sort((a, b) => {
                if (a.isRateLimited412 !== b.isRateLimited412) {
                  return a.isRateLimited412 - b.isRateLimited412;
                }
                if (a.activeLeases !== b.activeLeases) {
                  return a.activeLeases - b.activeLeases;
                }
                return a.origIndex - b.origIndex;
              });
            nextBatch = rankedNext.slice(0, needed).map((item) => item.acct);
          }

          const nextLockedIds = [...usableIds, ...nextBatch.map((a) => a.id)];
          localJob.lockedAccountIds = nextLockedIds;
          if (rec) {
            rec.lockedAccountIds = [...nextLockedIds];
            rec.heartbeatAt = new Date(nowMs).toISOString();
            rec.leaseExpiresAt = new Date(nowMs + this.leaseTtlMs).toISOString();
          }
        });

        if (nextBatch.length === 0 || localJob.userStopped) {
          break;
        }
        for (const meta of nextBatch) {
          triedAccountIds.add(meta.id);
        }
        totalCheckedCount += nextBatch.length;
        await preflightBatch(nextBatch);
      }

      if (localJob.userStopped) {
        const stoppedIso = new Date(this.nowFn()).toISOString();
        localJob.snapshot = {
          ...initialSnapshot,
          status: 'stopped',
          wonCount: 0,
          wonCards: [],
          finishedAt: stoppedIso,
          updatedAt: stoppedIso,
          totalAttempts: 0,
          activeAccountCount: 0,
          statusMessage: '已停止抢卡',
          cleanupWarnings: [...preflightWarnings],
        };
        await this.finalizeJobInState(localJob);
        return cloneSnapshot(localJob.snapshot, false);
      }

      if (preparedAll.length > 0 && preparedAll.every((p) => p.balanceKnown && p.balance <= 0)) {
        throw new Error('可用账号余额均为 0 CU，请充值或更换账号');
      }

      const funded = preparedAll.filter((p) => p.balanceKnown && p.balance > 0);
      const unknownBalance = preparedAll.filter((p) => !p.balanceKnown);
      const sortedQualified = (funded.length > 0 ? funded : unknownBalance).sort((a, b) => {
        if (a.activeCount !== b.activeCount) return a.activeCount - b.activeCount;
        return b.balance - a.balance;
      });
      const activeAccounts =
        maxAccounts !== undefined && !input.accountId && sortedQualified.length > maxAccounts
          ? sortedQualified.slice(0, maxAccounts)
          : sortedQualified;

      if (activeAccounts.length === 0) {
        const failedIso = new Date(this.nowFn()).toISOString();
        const reason =
          preflightFailureCount === totalCheckedCount
            ? '所选账号预检或授权检查失败，请检查代理或账号登录状态'
            : preflightFailureCount > 0
              ? `当前没有支持 ${selection.label} 且可用的账号（另有 ${preflightFailureCount} 个账号基线预检失败已跳过）`
              : `当前没有支持 ${selection.label} 且可用的账号`;
        localJob.snapshot = {
          ...initialSnapshot,
          status: 'failed',
          wonCount: 0,
          wonCards: [],
          finishedAt: failedIso,
          updatedAt: failedIso,
          totalAttempts: 0,
          activeAccountCount: 0,
          statusMessage: reason,
          cleanupWarnings: [...preflightWarnings],
        };
        await this.finalizeJobInState(localJob);
        return cloneSnapshot(localJob.snapshot, false);
      }

      // Shrink lockedAccountIds to only activeAccounts so skipped accounts are immediately available
      const finalLockedIds = activeAccounts.map((a) => a.meta.id);
      const skippedCount = preflightWarnings.length - (busySkippedLabels.length > 0 ? 1 : 0);
      const liveNowIso = new Date(this.nowFn()).toISOString();

      localJob.lockedAccountIds = finalLockedIds;
      localJob.abortController = new AbortController();
      localJob.snapshot = {
        ...initialSnapshot,
        status: 'running',
        updatedAt: liveNowIso,
        activeAccountCount: activeAccounts.length,
        accountIds: finalLockedIds,
        accountLabels: activeAccounts.map((a) => a.meta.label),
        statusMessage:
          skippedCount > 0
            ? `正在并发抢 ${selection.label}（保留 ${targetCount} 张，已跳过 ${skippedCount} 个基线异常账号）…`
            : `正在并发抢 ${selection.label}（保留 ${targetCount} 张）…`,
        cleanupWarnings: [...preflightWarnings],
      };

      await this.mutateRaceState((state, nowMs) => {
        const rec = state.activeJobs[jobId];
        if (rec) {
          rec.lockedAccountIds = [...finalLockedIds];
          rec.snapshot = cloneSnapshot(localJob.snapshot);
          rec.heartbeatAt = new Date(nowMs).toISOString();
          rec.leaseExpiresAt = new Date(nowMs + this.leaseTtlMs).toISOString();
          if (rec.stopRequestedAt) {
            localJob.userStopped = true;
            localJob.abortController?.abort();
          }
        }
      });

      this.startJobTimers(localJob);

      launchedExecution = true;
      localJob.runPromise = this.executeRace({
        job: localJob,
        selection,
        targetCount,
        accounts: activeAccounts,
        config,
        controller: localJob.abortController,
        maxDurationMs: effectiveMaxDurationMs,
      })
        .catch((err) => {
          localJob.snapshot.status = localJob.snapshot.wonCards.length > 0 ? 'completed' : 'failed';
          localJob.snapshot.statusMessage =
            err instanceof Error ? err.message : String(err || '抢卡异常终止');
          const finishedIso = new Date(this.nowFn()).toISOString();
          localJob.snapshot.finishedAt = finishedIso;
          localJob.snapshot.updatedAt = finishedIso;
        })
        .finally(async () => {
          this.stopJobTimers(localJob);
          await this.finalizeJobInState(localJob).catch(() => {});
        });

      return cloneSnapshot(localJob.snapshot, false);
    } catch (err) {
      if (!launchedExecution) {
        this.stopJobTimers(localJob);
        this.localJobs.delete(jobId);
        await this.mutateRaceState((state) => {
          delete state.activeJobs[jobId];
        }).catch(() => {});
        this.notifyJobChanged(jobId);
      }
      throw err;
    } finally {
      localJob.starting = false;
      resolveStartDone();
    }
  }

  private async renewJobWonReservations(job: LocalRaceJob): Promise<void> {
    if (!job.reserveForOwner || !job.owner || job.snapshot.wonCards.length === 0) {
      return;
    }
    const nextReservedUntil = new Date(this.nowFn() + this.reservationTtlMs).toISOString();
    const endpoints = job.snapshot.wonCards.map((c) => c.endpoint);
    const renewed = await this.store
      .renewReadyReservations(endpoints, job.owner, nextReservedUntil, this.nowFn())
      .catch(() => []);
    if (renewed.length === 0) return;
    const renewedSet = new Set(renewed);
    for (const card of job.snapshot.wonCards) {
      if (renewedSet.has(card.endpoint)) {
        card.reservedUntil = nextReservedUntil;
      }
    }
  }

  private startJobTimers(job: LocalRaceJob): void {
    let heartbeatInFlight = false;
    job.heartbeatTimer = setInterval(() => {
      if (heartbeatInFlight || !this.localJobs.has(job.id)) return;
      heartbeatInFlight = true;
      void (async () => {
        if (job.snapshot.wonCards.length > 0 && job.reserveForOwner && job.owner) {
          await this.renewJobWonReservations(job);
        }
        await this.mutateRaceState((state, nowMs) => {
          const rec = state.activeJobs[job.id];
          if (!rec) return;
          const nowIso = new Date(nowMs).toISOString();
          job.snapshot.updatedAt = nowIso;
          rec.snapshot = cloneSnapshot(job.snapshot);
          rec.heartbeatAt = nowIso;
          rec.leaseExpiresAt = new Date(nowMs + this.leaseTtlMs).toISOString();
          if (rec.stopRequestedAt && !job.userStopped) {
            job.userStopped = true;
            job.abortController?.abort();
          }
        });
      })()
        .catch(() => {})
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, this.heartbeatIntervalMs);
    job.heartbeatTimer.unref?.();

    job.stopPollTimer = setInterval(() => {
      if (!this.localJobs.has(job.id)) return;
      const state = this.readPersistedStateSync();
      const rec = state.activeJobs[job.id];
      if (rec?.stopRequestedAt && !job.userStopped) {
        job.userStopped = true;
        if (job.snapshot.status === 'running') {
          job.snapshot.status = 'cleaning';
          job.snapshot.statusMessage = '收到停抢指令，正在停止并核验清尾…';
          job.snapshot.updatedAt = new Date(this.nowFn()).toISOString();
        }
        job.abortController?.abort();
      }
    }, this.stopPollIntervalMs);
    job.stopPollTimer.unref?.();
  }

  private stopJobTimers(job: LocalRaceJob): void {
    if (job.heartbeatTimer !== null) {
      clearInterval(job.heartbeatTimer);
      job.heartbeatTimer = null;
    }
    if (job.stopPollTimer !== null) {
      clearInterval(job.stopPollTimer);
      job.stopPollTimer = null;
    }
  }

  private async finalizeJobInState(job: LocalRaceJob): Promise<void> {
    this.localJobs.delete(job.id);
    await this.mutateRaceState((state) => {
      delete state.activeJobs[job.id];
      this.prependRecentJob(state, job.snapshot);
    });
    this.notifyJobChanged(job.id);
  }

  private async pushJobSnapshotMilestone(job: LocalRaceJob): Promise<void> {
    await this.mutateRaceState((state, nowMs) => {
      const rec = state.activeJobs[job.id];
      if (!rec) return;
      const nowIso = new Date(nowMs).toISOString();
      job.snapshot.updatedAt = nowIso;
      rec.snapshot = cloneSnapshot(job.snapshot);
      rec.heartbeatAt = nowIso;
      rec.leaseExpiresAt = new Date(nowMs + this.leaseTtlMs).toISOString();
    }).catch(() => {});
    this.notifyJobChanged(job.id);
  }

  private jittered(minMs: number, maxMs: number): number {
    if (maxMs <= minMs) return Math.max(0, Math.round(minMs));
    return Math.max(0, Math.round(minMs + this.randomFn() * (maxMs - minMs)));
  }

  private async verifyHighMemVram(
    spec: RaceGpuSpec,
    proxyUrl: string,
    proxyToken: string,
    config: PluginConfig,
    signal: AbortSignal,
    allowDowngradedA100: boolean,
    accountId?: string
  ): Promise<{ accepted: boolean; vramGb: number | null; verified: boolean; aborted?: boolean }> {
    if (!spec.verifyMinVramGb) {
      return { accepted: true, vramGb: spec.vramGb, verified: true };
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (signal.aborted) {
        return { accepted: true, vramGb: null, verified: false, aborted: true };
      }
      if (attempt > 0) {
        try {
          await this.sleepFn(this.verifyPollIntervalMs, signal);
        } catch {
          return { accepted: true, vramGb: null, verified: false, aborted: true };
        }
        if (signal.aborted) {
          return { accepted: true, vramGb: null, verified: false, aborted: true };
        }
      }
      const res = await this.fetchResourcesFn(proxyUrl, proxyToken, config, {
        signal,
        accountId,
      }).catch(() => null);
      if (signal.aborted) {
        return { accepted: true, vramGb: null, verified: false, aborted: true };
      }
      if (res && typeof res.vramTotalGb === 'number' && res.vramTotalGb > 0) {
        if (res.vramTotalGb < spec.verifyMinVramGb && !allowDowngradedA100) {
          return { accepted: false, vramGb: res.vramTotalGb, verified: true };
        }
        return { accepted: true, vramGb: res.vramTotalGb, verified: true };
      }
    }

    return { accepted: true, vramGb: null, verified: false };
  }

  private allocateSessionName(
    accelerator: string,
    endpoint: string,
    usedNames: Set<string>
  ): string {
    const suffix =
      endpoint
        .replace(/[^a-z0-9]/gi, '')
        .slice(-4)
        .toLowerCase() || Math.floor(1000 + this.randomFn() * 9000).toString();
    const base = `ready-${accelerator.toLowerCase()}-${suffix}`;
    let candidate = base;
    let idx = 2;
    while (usedNames.has(candidate)) {
      candidate = `${base}-${idx}`;
      idx += 1;
    }
    usedNames.add(candidate);
    return candidate;
  }

  private async executeRace(params: {
    job: LocalRaceJob;
    selection: ResolvedRaceSelection;
    targetCount: number;
    accounts: PreparedAccount[];
    config: PluginConfig;
    controller: AbortController;
    maxDurationMs: number;
  }): Promise<void> {
    const { job, selection, targetCount, accounts, config, controller, maxDurationMs } = params;
    const { signal } = controller;
    const allowDowngradedA100 = selection.specIds.includes('A100_40');

    const semaphores = new Map<string, AdaptiveSemaphore>();
    const pacers = new Map<string, AccountPacer>();
    const baselineByAccount = new Map<string, Set<string>>();
    const accountMetaById = new Map<string, AccountMeta>();

    for (const acct of accounts) {
      const allowedCount = selection.specs.filter((s) => acct.allowedSpecs.has(s.id)).length;
      const totalWorkers = Math.max(1, allowedCount * this.workersPerSpec);
      const initialLimit = Math.min(this.maxPerAccountConcurrency, totalWorkers);
      semaphores.set(acct.meta.id, new AdaptiveSemaphore(initialLimit));
      pacers.set(acct.meta.id, {
        paceMultiplier: 1.0,
        cleanStreak: 0,
        noCapacityStreak: 0,
        fastRejectStreak: 0,
        softBackoffLevel: 0,
        maxLimit: initialLimit,
        epoch: 0,
      });
      baselineByAccount.set(acct.meta.id, acct.baselineEndpoints);
      accountMetaById.set(acct.meta.id, acct.meta);
    }

    const accountLabelById = new Map<string, string>(
      accounts.map((a) => [a.meta.id, a.meta.label])
    );
    const accountStatsById = new Map<string, RaceAccountDiagnostic>();
    job.snapshot.accountStats = accounts.map((a) => {
      const stat: RaceAccountDiagnostic = {
        accountId: a.meta.id,
        accountLabel: a.meta.label,
        attempts: 0,
        fastRejects: 0,
      };
      accountStatsById.set(a.meta.id, stat);
      return stat;
    });
    const retiredAccounts = new Set<string>();
    const rateLimited412Accounts = new Set<string>();
    const denylistedAccounts = new Set<string>();
    const softRiskRetiredAccounts = new Set<string>();
    const softRiskAccounts = new Set<string>();
    const notEntitledAccounts = new Set<string>();
    const authErrorAccounts = new Set<string>();
    const disabledLanes = new Set<string>();
    const laneCooldownUntil = new Map<string, number>();
    const lane429Streak = new Map<string, number>();
    const laneLast429At = new Map<string, number>();
    const accountBreatherUntil = new Map<string, number>();
    const touchedAccounts = new Set<string>();
    const keptEndpoints = new Set<string>();
    const keptRuntimeNames = new Set<string>();
    const discardedByThisRace = new Set<string>();
    const ambiguousPostAccounts = new Set<string>();
    const ambiguousPendingOps = new Map<string, { accountId: string; runtimeName: string }>();
    const usedSessionNames = new Set<string>();
    const unreleasedEndpoints = new Set<string>();

    let claimedCount = 0;
    let timedOut = false;
    let networkErrorCount = 0;
    let upstreamTimeoutCount = 0;
    let rateLimited429Count = 0;
    let softRiskBackoffCount = 0;
    let cleanupListFailedCount = 0;
    const allAccountsHaveActiveGpu = accounts.every((a) => a.activeCount > 0);
    let persistChain: Promise<void> = Promise.resolve();
    let lastNotifiedWonCount = 0;
    let notifyTimer: ReturnType<typeof setTimeout> | null = null;
    let notifyInFlight: Promise<void> = Promise.resolve();

    const formatCardDesc = (c: WonCardSummary): string =>
      `${c.accelerator}${c.vramGb ? ` ${c.vramGb}G` : ''}`;

    const flushWonNotification = async (): Promise<void> => {
      const latestCfg = await this.store.getConfig().catch(() => config);
      const wantDesktop = latestCfg.raceNotifyDesktop ?? true;
      const wantSound = latestCfg.raceNotifySound ?? true;
      const newCards = job.snapshot.wonCards.slice(lastNotifiedWonCount);
      lastNotifiedWonCount = job.snapshot.wonCards.length;
      if (newCards.length === 0 || !this.notifier || (!wantDesktop && !wantSound)) {
        return;
      }

      let title: string;
      let body: string;
      if (newCards.length === 1 && targetCount === 1) {
        const c = newCards[0];
        title = 'Colab GPU · 抢卡成功';
        body = `已抢到 ${formatCardDesc(c)} (${c.accountLabel}) · 待用卡已就绪`;
      } else {
        title =
          job.snapshot.wonCount >= targetCount
            ? 'Colab GPU · 已抢齐目标显卡'
            : 'Colab GPU · 新显卡已到位';
        const cardList = newCards
          .map((c) => `${formatCardDesc(c)}·${c.accountLabel}`)
          .join(', ');
        body = `已到位 ${job.snapshot.wonCount}/${targetCount} 张 (${cardList})`;
      }

      try {
        const res = await this.notifier.notify({
          title: scrubProxyCredentialsFromText(title),
          body: scrubProxyCredentialsFromText(body),
          desktop: wantDesktop,
          sound: wantSound,
        });
        if (res.soundPlayed) {
          job.snapshot.backendSoundWonCount = Math.max(
            job.snapshot.backendSoundWonCount ?? 0,
            lastNotifiedWonCount
          );
          void this.pushJobSnapshotMilestone(job).catch(() => {});
        }
      } catch {
        // notification errors must never interrupt race execution
      }
    };

    const wallTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, maxDurationMs);
    wallTimer.unref?.();

    const addWarning = (msg: string) => {
      if (!job.snapshot.cleanupWarnings) {
        job.snapshot.cleanupWarnings = [];
      }
      if (!job.snapshot.cleanupWarnings.includes(msg)) {
        job.snapshot.cleanupWarnings.push(msg);
      }
    };

    const releaseExtraEndpoint = async (
      accountId: string,
      endpoint: string,
      reason: string,
      runtimeName?: string
    ): Promise<boolean> => {
      const label = accountLabelById.get(accountId) ?? accountId;
      try {
        const stopRes = runtimeName
          ? await this.api.stopAndVerify(accountId, endpoint, runtimeName)
          : await this.api.stopAndVerify(accountId, endpoint);
        if (!stopRes.stopped) {
          unreleasedEndpoints.add(endpoint);
          addWarning(`释放${reason}卡 ${endpoint} (${label}) 失败：远端仍检测到残留实例`);
          return false;
        }
        unreleasedEndpoints.delete(endpoint);
        return true;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err || '未知错误');
        unreleasedEndpoints.add(endpoint);
        addWarning(`释放${reason}卡 ${endpoint} (${label}) 失败：${errMsg}`);
        return false;
      }
    };

    const updateActiveAccountCount = () => {
      job.snapshot.activeAccountCount = accounts.filter(
        (a) => !retiredAccounts.has(a.meta.id)
      ).length;
    };

    const recordCleanOutcome = (accountId: string, attemptEpoch: number) => {
      const pacer = pacers.get(accountId);
      const sem = semaphores.get(accountId);
      if (!pacer || !sem || attemptEpoch !== pacer.epoch) return;
      pacer.cleanStreak += 1;
      if (pacer.cleanStreak >= this.aimdRecoveryStreak) {
        pacer.cleanStreak = 0;
        pacer.paceMultiplier = Math.max(1.0, Number((pacer.paceMultiplier * 0.85).toFixed(2)));
        if (sem.getLimit() < pacer.maxLimit) {
          sem.setLimit(sem.getLimit() + 1);
        }
      }
    };

    const runLane = async (
      acct: PreparedAccount,
      spec: RaceGpuSpec,
      workerIndex: number,
      specIndex: number,
      accountIndex: number
    ): Promise<void> => {
      const accountId = acct.meta.id;
      const laneKey = `${accountId}:${spec.id}`;
      const sem = semaphores.get(accountId)!;
      const pacer = pacers.get(accountId)!;
      const accountStat = accountStatsById.get(accountId)!;
      let pendingNotebookHash: string | undefined;
      let lanePendingRuntimeName: string | undefined;

      // Preserve PRIORITY_ORDER on initial launch while fanning accounts across the queue window
      const specBaseStagger =
        this.launchStaggerMaxMs === 0
          ? 0
          : Math.min(this.launchStaggerMaxMs, (specIndex * this.workersPerSpec + workerIndex) * 60);
      const accountBaseStagger =
        accountIndex === 0 || this.accountLaunchStaggerStepMs === 0
          ? 0
          : Math.min(this.accountLaunchStaggerCapMs, accountIndex * this.accountLaunchStaggerStepMs);
      const stagger =
        accountBaseStagger > 0
          ? this.jittered(Math.round(accountBaseStagger * 0.8), Math.round(accountBaseStagger * 1.2)) +
            specBaseStagger
          : specBaseStagger > 0
            ? this.jittered(
                specBaseStagger,
                Math.max(specBaseStagger, Math.min(this.launchStaggerMaxMs, specBaseStagger + 120))
              )
            : 0;
      if (stagger > 0) {
        await this.sleepFn(stagger, signal);
      }

      while (
        !signal.aborted &&
        claimedCount < targetCount &&
        !retiredAccounts.has(accountId) &&
        !disabledLanes.has(laneKey)
      ) {
        const now = this.nowFn();
        const waitUntil = Math.max(
          laneCooldownUntil.get(laneKey) ?? 0,
          accountBreatherUntil.get(accountId) ?? 0
        );
        if (waitUntil > now) {
          await this.sleepFn(waitUntil - now, signal);
          continue;
        }

        const acquired = await sem.acquire(signal);
        if (!acquired || signal.aborted || claimedCount >= targetCount) {
          if (acquired) sem.release();
          break;
        }

        let result;
        let attemptEpoch = pacer.epoch;
        let attemptElapsedMs = 0;
        try {
          if (retiredAccounts.has(accountId) || disabledLanes.has(laneKey) || signal.aborted) {
            break;
          }
          attemptEpoch = pacer.epoch;
          touchedAccounts.add(accountId);
          job.snapshot.totalAttempts += 1;
          accountStat.attempts += 1;
          const attemptStartMs = this.nowFn();
          result = await this.api.assignGpu(accountId, {
            accelerator: spec.accelerator,
            highMem: spec.highMem,
            ...(pendingNotebookHash ? { notebookHash: pendingNotebookHash } : {}),
            signal,
          });
          attemptElapsedMs = Math.max(0, this.nowFn() - attemptStartMs);
        } finally {
          sem.release();
        }

        if (!result.ok) {
          if (
            (result.code === 'UPSTREAM_TIMEOUT' || result.code === 'NETWORK_ERROR') &&
            result.pendingNotebookHash
          ) {
            pendingNotebookHash = result.pendingNotebookHash;
            const parsedPending = parsePendingOperationHash(result.pendingNotebookHash);
            if (parsedPending) {
              lanePendingRuntimeName = parsedPending.runtimeName;
              ambiguousPendingOps.set(`${accountId}:${parsedPending.runtimeName}`, {
                accountId,
                runtimeName: parsedPending.runtimeName,
              });
              void this.trackPendingOperation(
                accountId,
                parsedPending.runtimeName,
                parsedPending.operationName
              );
            }
          } else {
            if (lanePendingRuntimeName) {
              ambiguousPendingOps.delete(`${accountId}:${lanePendingRuntimeName}`);
              void this.untrackPendingOperation(accountId, lanePendingRuntimeName);
              lanePendingRuntimeName = undefined;
            }
            pendingNotebookHash = undefined;
          }
          if (
            (result.code === 'NETWORK_ERROR' || result.code === 'UPSTREAM_TIMEOUT') &&
            result.ambiguousPost !== false
          ) {
            ambiguousPostAccounts.add(accountId);
          }

          if (signal.aborted || claimedCount >= targetCount) {
            break;
          }

          if (result.code === 'DENYLISTED') {
            this.rateLimited412Until.set(accountId, this.nowFn() + this.denylistCooldownMs);
            denylistedAccounts.add(accountId);
            retiredAccounts.add(accountId);
            accountStat.retiredReason = 'denylisted';
            updateActiveAccountCount();
            job.snapshot.statusMessage =
              accounts.length - retiredAccounts.size > 0
                ? `${acct.meta.label} 触发 Colab 风控/黑名单拦截 (DENYLISTED)，已熔断冷却并跳过，其余账号继续…`
                : '可用账号均触发 Colab 风控/黑名单拦截 (DENYLISTED)，已自动熔断冷却，请检查网页端状态后再试';
            break;
          }

          if (result.code === 'TOO_MANY_ASSIGNMENTS') {
            this.rateLimited412Until.set(accountId, this.nowFn() + this.rateLimited412TtlMs);
            rateLimited412Accounts.add(accountId);
            retiredAccounts.add(accountId);
            accountStat.retiredReason = 'rate_limited_412';
            updateActiveAccountCount();
            job.snapshot.statusMessage =
              accounts.length - retiredAccounts.size > 0
                ? `${acct.meta.label} 达到 412 配额限流/并发上限，已自动切换其余账号…`
                : '可用账号均已达到 412 配额限流/并发上限';
            break;
          }

          if (result.code === 'AUTH_ERROR') {
            authErrorAccounts.add(accountId);
            retiredAccounts.add(accountId);
            accountStat.retiredReason = 'auth_error';
            updateActiveAccountCount();
            job.snapshot.statusMessage = `${acct.meta.label} 授权失效，已跳过并继续其余账号…`;
            break;
          }

          if (result.code === 'NOT_ENTITLED') {
            disabledLanes.add(laneKey);
            const remainingSpecs = selection.specs.filter(
              (s) => acct.allowedSpecs.has(s.id) && !disabledLanes.has(`${accountId}:${s.id}`)
            );
            if (remainingSpecs.length === 0) {
              notEntitledAccounts.add(accountId);
              retiredAccounts.add(accountId);
              accountStat.retiredReason = 'not_entitled';
              updateActiveAccountCount();
              if (!signal.aborted) {
                job.snapshot.statusMessage =
                  accounts.length - retiredAccounts.size > 0
                    ? `${acct.meta.label} 无权使用该卡型，已自动切换其余账号…`
                    : `可用账号均无权使用该卡型 (${selection.label})`;
              }
            }
            break;
          }

          if (result.code === 'RATE_LIMITED') {
            rateLimited429Count += 1;
            const ts = this.nowFn();
            if (attemptEpoch === pacer.epoch) {
              const nextLimit = Math.max(1, Math.floor(sem.getLimit() / 2));
              sem.setLimit(nextLimit);
              pacer.paceMultiplier = Math.min(4.0, Number((pacer.paceMultiplier * 1.6).toFixed(2)));
              pacer.cleanStreak = 0;
              pacer.epoch += 1;
            }

            // Deduplicate concurrent workers hitting 429 in the same wave so streak is incremented once per wave
            const prev429At = laneLast429At.get(laneKey);
            const sameWave =
              prev429At !== undefined && ts - prev429At < this.rateLimitWaveWindowMs;
            const prevStreak = lane429Streak.get(laneKey) ?? 0;
            const streak = sameWave ? Math.max(1, prevStreak) : prevStreak + 1;
            lane429Streak.set(laneKey, streak);
            if (!sameWave) {
              laneLast429At.set(laneKey, ts);
            }

            let cooldownMs: number;
            if (result.retryAfterMs && result.retryAfterMs > 0) {
              cooldownMs = Math.min(45000, Math.max(3000, result.retryAfterMs));
            } else {
              const idx = Math.min(streak - 1, this.rateLimitCooldownsMs.length - 1);
              const baseCd = this.rateLimitCooldownsMs[Math.max(0, idx)] ?? 6000;
              cooldownMs = this.jittered(Math.round(baseCd * 0.8), Math.round(baseCd * 1.2));
            }

            const existingLaneCd = laneCooldownUntil.get(laneKey) ?? 0;
            laneCooldownUntil.set(laneKey, Math.max(existingLaneCd, ts + cooldownMs));
            const existingBreather = accountBreatherUntil.get(accountId) ?? 0;
            accountBreatherUntil.set(accountId, Math.max(existingBreather, ts + this.account429BreatherMs));
            if (!signal.aborted) {
              job.snapshot.statusMessage = '部分通道触发 429 限流，已自动降速退避等待…';
            }
            continue;
          }

          if (result.code === 'UPSTREAM_TIMEOUT') {
            upstreamTimeoutCount += 1;
            const [netMin, netMax] = this.networkErrorDelayRangeMs;
            const retryDelay = this.jittered(
              Math.min(8000, Math.round(netMin * Math.max(1, pacer.paceMultiplier))),
              Math.min(12000, Math.round(netMax * Math.max(1, pacer.paceMultiplier)))
            );
            if (!signal.aborted) {
              job.snapshot.statusMessage =
                acct.activeCount > 0
                  ? `${acct.meta.label} 代理已连通，但分配请求上游超时（该账号当前已有在用卡，可能触发并发/配额限制）`
                  : '代理已连通，但 Google 分配请求响应超时，已自动重试…';
            }
            await this.sleepFn(retryDelay, signal);
            continue;
          }

          if (result.code === 'NETWORK_ERROR') {
            networkErrorCount += 1;
            // Do NOT reset lane429Streak, call recordCleanOutcome, or shorten cooldown
            const [netMin, netMax] = this.networkErrorDelayRangeMs;
            const netDelay = this.jittered(
              Math.min(8000, Math.round(netMin * Math.max(1, pacer.paceMultiplier))),
              Math.min(12000, Math.round(netMax * Math.max(1, pacer.paceMultiplier)))
            );
            if (!signal.aborted) {
              job.snapshot.statusMessage = '检测到代理或网络异常，已自动退避重试…';
            }
            await this.sleepFn(netDelay, signal);
            continue;
          }

          if (result.code === 'ERROR') {
            const [minDelay, maxDelay] = this.noCapacityDelayRangeMs;
            const errDelay = this.jittered(
              Math.round(minDelay * Math.max(1, pacer.paceMultiplier)),
              Math.round(maxDelay * Math.max(1, pacer.paceMultiplier))
            );
            await this.sleepFn(errDelay, signal);
            continue;
          }

          // NO_CAPACITY (503 / empty outcome): separate normal ~31s queueing from fast-reject soft risk-control
          lane429Streak.set(laneKey, 0);
          laneLast429At.delete(laneKey);

          const isFastReject =
            this.fastRejectThresholdMs > 0 && attemptElapsedMs < this.fastRejectThresholdMs;
          pacer.noCapacityStreak += 1;

          const [minDelay, maxDelay] = this.noCapacityDelayRangeMs;

          if (isFastReject) {
            pacer.fastRejectStreak += 1;
            accountStat.fastRejects += 1;
            pacer.cleanStreak = 0;

            // Sustained consecutive fast-rejects indicate account-level soft lock: circuit-break this account
            if (
              this.fastRejectRetireThreshold > 0 &&
              pacer.fastRejectStreak >= this.fastRejectRetireThreshold
            ) {
              softRiskBackoffCount += 1;
              softRiskAccounts.add(accountId);
              softRiskRetiredAccounts.add(accountId);
              retiredAccounts.add(accountId);
              accountStat.retiredReason = 'soft_risk';
              this.rateLimited412Until.set(accountId, this.nowFn() + this.softRiskCooldownMs);
              updateActiveAccountCount();
              if (!signal.aborted && job.snapshot.wonCount === 0) {
                job.snapshot.statusMessage =
                  accounts.length - retiredAccounts.size > 0
                    ? `${acct.meta.label} 连续快速无卡（疑似 Colab 软风控），已熔断冷却并跳过，其余账号继续…`
                    : '可用账号均连续触发高频快速无卡（疑似 Colab 软风控），已自动熔断冷却，建议稍后再试';
              }
              break;
            }

            const fastLevel = Math.floor(pacer.fastRejectStreak / this.fastRejectStreakThreshold);
            const maxStepLevel = Math.max(1, this.noCapacityBackoffStepsMs.length);
            const targetBackoffLevel = Math.min(maxStepLevel, fastLevel);
            const hitFastRejectMilestone =
              pacer.fastRejectStreak >= this.fastRejectStreakThreshold &&
              pacer.fastRejectStreak % this.fastRejectStreakThreshold === 0;

            if (targetBackoffLevel > pacer.softBackoffLevel) {
              pacer.softBackoffLevel = targetBackoffLevel;
              pacer.cleanStreak = 0;
              if (sem.getLimit() > 1) {
                sem.setLimit(1);
              }
              const steppedMultiplier = Math.min(
                4.0,
                Number((1.0 + targetBackoffLevel * 0.65).toFixed(2))
              );
              pacer.paceMultiplier = Math.max(pacer.paceMultiplier, steppedMultiplier);
              pacer.epoch += 1;
            } else if (pacer.fastRejectStreak >= 2) {
              pacer.paceMultiplier = Math.max(pacer.paceMultiplier, 1.3);
            }

            if (hitFastRejectMilestone) {
              softRiskBackoffCount += 1;
              softRiskAccounts.add(accountId);
              if (sem.getLimit() > 1) {
                sem.setLimit(1);
              }
              if (this.softRiskBreatherMs > 0) {
                const ts = this.nowFn();
                const breatherLevel = Math.max(1, pacer.softBackoffLevel, fastLevel);
                const breatherBase = Math.min(
                  this.softRiskBreatherMs * 3,
                  Math.round(this.softRiskBreatherMs * (1 + (breatherLevel - 1) * 0.5))
                );
                const breatherMs = this.jittered(
                  Math.round(breatherBase * 0.8),
                  Math.round(breatherBase * 1.2)
                );
                const existingBreather = accountBreatherUntil.get(accountId) ?? 0;
                accountBreatherUntil.set(accountId, Math.max(existingBreather, ts + breatherMs));
              }
              if (!signal.aborted && job.snapshot.wonCount === 0) {
                job.snapshot.statusMessage =
                  `${acct.meta.label} 检测到高频快速无卡（疑似 Colab 软风控），已自动降速退避等待…`;
              }
              if (this.softRiskBreatherMs > 0) {
                continue;
              }
            }

            const stepFloorMs =
              pacer.softBackoffLevel > 0
                ? this.noCapacityBackoffStepsMs[
                    Math.min(pacer.softBackoffLevel - 1, this.noCapacityBackoffStepsMs.length - 1)
                  ] ?? 0
                : 0;
            const delayMin = Math.max(
              Math.round(minDelay * pacer.paceMultiplier),
              Math.round(stepFloorMs * 0.85)
            );
            const delayMax = Math.max(
              delayMin,
              Math.max(Math.round(maxDelay * pacer.paceMultiplier), Math.round(stepFloorMs * 1.15))
            );
            const delay = this.jittered(delayMin, delayMax);
            await this.sleepFn(delay, signal);
            continue;
          }

          // Normal slow-503 (~31s server-side queue): preserve per-account concurrency & only gently smooth delay
          pacer.fastRejectStreak = Math.max(0, pacer.fastRejectStreak - 1);
          const slowLevel = Math.floor(pacer.noCapacityStreak / this.noCapacityStreakStep);

          if (pacer.softBackoffLevel === 0 && pacer.fastRejectStreak === 0) {
            recordCleanOutcome(accountId, attemptEpoch);
          }

          if (
            slowLevel >= 2 &&
            softRiskBackoffCount === 0 &&
            denylistedAccounts.size === 0 &&
            !signal.aborted &&
            job.snapshot.wonCount === 0
          ) {
            job.snapshot.statusMessage = `连续尝试暂未释放 ${selection.label} 库存，持续排队等待中…`;
          }

          const slowFactor = 1 + Math.min(3, slowLevel) * 0.2;
          const stepFloorMs =
            pacer.softBackoffLevel > 0
              ? this.noCapacityBackoffStepsMs[
                  Math.min(pacer.softBackoffLevel - 1, this.noCapacityBackoffStepsMs.length - 1)
                ] ?? 0
              : 0;
          const effectiveMultiplier = Math.max(pacer.paceMultiplier, slowFactor);
          const delayMin = Math.max(
            Math.round(minDelay * effectiveMultiplier),
            Math.round(stepFloorMs * 0.85)
          );
          const delayMax = Math.max(
            delayMin,
            Math.max(Math.round(maxDelay * effectiveMultiplier), Math.round(stepFloorMs * 1.15))
          );
          const delay = this.jittered(delayMin, delayMax);
          await this.sleepFn(delay, signal);
          continue;
        }

        // Allocation succeeded
        const resolvedPendingRn = result.runtimeName || lanePendingRuntimeName;
        if (resolvedPendingRn) {
          ambiguousPendingOps.delete(`${accountId}:${resolvedPendingRn}`);
          void this.untrackPendingOperation(accountId, resolvedPendingRn);
        }
        lanePendingRuntimeName = undefined;
        pendingNotebookHash = undefined;
        this.rateLimited412Until.delete(accountId);
        lane429Streak.set(laneKey, 0);
        laneLast429At.delete(laneKey);
        pacer.noCapacityStreak = 0;
        pacer.fastRejectStreak = 0;
        pacer.softBackoffLevel = 0;
        recordCleanOutcome(accountId, attemptEpoch);

        if (signal.aborted || claimedCount >= targetCount) {
          discardedByThisRace.add(result.endpoint);
          await releaseExtraEndpoint(accountId, result.endpoint, '多余并发', result.runtimeName);
          break;
        }

        const verified = await this.verifyHighMemVram(
          spec,
          result.runtimeProxyInfo.url,
          result.runtimeProxyInfo.token,
          config,
          signal,
          allowDowngradedA100,
          accountId
        );

        if (verified.aborted || signal.aborted || claimedCount >= targetCount) {
          discardedByThisRace.add(result.endpoint);
          await releaseExtraEndpoint(accountId, result.endpoint, '多余并发', result.runtimeName);
          break;
        }

        if (!verified.accepted) {
          discardedByThisRace.add(result.endpoint);
          const released = await releaseExtraEndpoint(accountId, result.endpoint, '降级', result.runtimeName);
          laneCooldownUntil.set(laneKey, this.nowFn() + this.downgradeCooldownMs);
          if (!signal.aborted) {
            job.snapshot.statusMessage = released
              ? `检测到 ${spec.accelerator} 仅分配 ${verified.vramGb}G（降级卡），已自动退回并重抢…`
              : `检测到 ${spec.accelerator} 仅分配 ${verified.vramGb}G（降级卡），退回失败已记入告警，继续重抢…`;
          }
          continue;
        }

        // Synchronous atomic reservation guard before async disk I/O
        if (signal.aborted || claimedCount >= targetCount) {
          discardedByThisRace.add(result.endpoint);
          await releaseExtraEndpoint(accountId, result.endpoint, '多余并发', result.runtimeName);
          break;
        }

        claimedCount += 1;
        keptEndpoints.add(result.endpoint);
        if (result.runtimeName) {
          keptRuntimeNames.add(result.runtimeName);
        }
        if (claimedCount >= targetCount) {
          controller.abort();
        }

        const sessionName = this.allocateSessionName(
          result.accelerator,
          result.endpoint,
          usedSessionNames
        );
        const resolvedVram = verified.verified
          ? (verified.vramGb ?? defaultVramForAccelerator(result.accelerator, result.machineShape))
          : null;
        const cardNote = verified.verified
          ? `${selection.label} 并发抢卡待用`
          : `${selection.label} 并发抢卡待用（显存未确认，请核实是否为 ${spec.vramGb}G）`;

        if (!verified.verified) {
          addWarning(
            `卡 ${result.endpoint} (${acct.meta.label} · ${spec.shortLabel}) 连续 3 次显存探针无响应，未能确认是否为 ${spec.vramGb}G`
          );
        }

        const reservedFor = job.reserveForOwner && job.owner ? job.owner : undefined;
        const reservedUntil = reservedFor
          ? new Date(this.nowFn() + this.reservationTtlMs).toISOString()
          : undefined;

        const persistTask = persistChain.then(async () => {
          let leasePersisted = false;
          let lastLeaseErr: unknown = null;
          const retryDelaysMs = [100, 300];
          for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
            try {
              await this.store.registerReadyCard({
                endpoint: result.endpoint,
                sessionName,
                accountId,
                accelerator: result.accelerator,
                machineShape: result.machineShape,
                vramGb: resolvedVram,
                ...(result.runtimeName ? { runtimeName: result.runtimeName } : {}),
                note: cardNote,
                ...(reservedFor && reservedUntil ? { reservedFor, reservedUntil } : {}),
              });
              leasePersisted = true;
              break;
            } catch (err) {
              lastLeaseErr = err;
              if (attempt < retryDelaysMs.length) {
                await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
              }
            }
          }

          if (leasePersisted) {
            void this.keepAlive?.onLeaseUpdated({
              endpoint: result.endpoint,
              accountId,
              isGhost: false,
              ...(result.runtimeName ? { runtimeName: result.runtimeName } : {}),
              tokenExpiresInSeconds: result.runtimeProxyInfo.tokenExpiresInSeconds,
            });
          } else {
            const errMsg = lastLeaseErr instanceof Error ? lastLeaseErr.message : String(lastLeaseErr || '未知错误');
            addWarning(
              `登记待用卡租约失败 (${result.endpoint}): ${errMsg}；请调用 colab_release_card(endpoint="${result.endpoint}", action="ready") 或在面板点击「转待用」修复`
            );
          }

          try {
            await this.store.upsertRuntimeSession(result.endpoint, {
              accountId,
              proxyUrl: result.runtimeProxyInfo.url,
              proxyToken: result.runtimeProxyInfo.token,
              tokenExpiresAt:
                result.runtimeProxyInfo.tokenExpiresInSeconds > 0
                  ? new Date(this.nowFn() + result.runtimeProxyInfo.tokenExpiresInSeconds * 1000).toISOString()
                  : undefined,
              accelerator: result.accelerator,
              machineShape: result.machineShape,
              ...(result.runtimeName ? { runtimeName: result.runtimeName } : {}),
              sessionName,
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err || '未知错误');
            addWarning(`同步 runtime-sessions.json 失败 (${result.endpoint}): ${errMsg}`);
          }

          if (acct.meta.legacySessionsPath) {
            try {
              await upsertLegacySessionAsync(acct.meta.legacySessionsPath, {
                name: sessionName,
                token: result.runtimeProxyInfo.token,
                url: result.runtimeProxyInfo.url,
                endpoint: result.endpoint,
                tokenExpiresInSeconds: result.runtimeProxyInfo.tokenExpiresInSeconds,
                accelerator: result.accelerator,
                machineShape: result.machineShape,
              });
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err || '未知错误');
              addWarning(`同步旧版 sessions.json 失败 (${result.endpoint}): ${errMsg}`);
            }
          }
        });
        persistChain = persistTask;
        await persistTask;

        const legacyConfigDir = acct.meta.legacySessionsPath
          ? path.dirname(acct.meta.legacySessionsPath)
          : undefined;
        const card: WonCardSummary = {
          endpoint: result.endpoint,
          sessionName,
          accountId,
          accountLabel: acct.meta.label,
          accelerator: result.accelerator,
          machineShape: result.machineShape,
          vramGb: resolvedVram,
          ...(reservedFor && reservedUntil ? { reservedFor, reservedUntil } : {}),
          ...(legacyConfigDir ? { legacyConfigDir } : {}),
        };

        job.snapshot.wonCards.push(card);
        job.snapshot.wonCount = job.snapshot.wonCards.length;
        if (job.snapshot.wonCards.length > 1) {
          await this.renewJobWonReservations(job);
        }
        job.snapshot.statusMessage =
          job.snapshot.wonCount < targetCount
            ? `已到位 ${job.snapshot.wonCount}/${targetCount} 张，继续全速抢剩余卡…`
            : '已抢齐目标卡数，正在清退多余并发占位…';
        this.cache?.invalidateAll();
        await this.pushJobSnapshotMilestone(job);

        if (this.notifier) {
          if (job.snapshot.wonCount >= targetCount) {
            if (notifyTimer !== null) {
              clearTimeout(notifyTimer);
              notifyTimer = null;
            }
            notifyInFlight = notifyInFlight.then(() => flushWonNotification());
          } else if (notifyTimer === null) {
            notifyTimer = setTimeout(() => {
              notifyTimer = null;
              notifyInFlight = notifyInFlight.then(() => flushWonNotification());
            }, this.notifyDebounceMs);
            notifyTimer.unref?.();
          }
        }

        if (this.autoMountDriveFn) {
          const latestMeta = (await this.store.getAccountMeta(accountId).catch(() => null)) ?? acct.meta;
          if (latestMeta.autoMountDrive) {
            void Promise.resolve()
              .then(() => this.autoMountDriveFn!(card, latestMeta))
              .then(() => {
                this.cache?.invalidateAll();
              })
              .catch(() => {
                this.cache?.invalidateAll();
              });
          }
        }

        if (claimedCount >= targetCount) {
          break;
        }
      }
    };

    try {
      const workerPromises: Array<Promise<void>> = [];

      for (let acctIdx = 0; acctIdx < accounts.length; acctIdx += 1) {
        const acct = accounts[acctIdx];
        const allowedList = selection.specs.filter((s) => acct.allowedSpecs.has(s.id));
        for (let specIdx = 0; specIdx < allowedList.length; specIdx += 1) {
          const spec = allowedList[specIdx];
          for (let w = 0; w < this.workersPerSpec; w += 1) {
            workerPromises.push(runLane(acct, spec, w, specIdx, acctIdx));
          }
        }
      }

      await Promise.allSettled(workerPromises);
      await persistChain;
    } finally {
      clearTimeout(wallTimer);
      if (notifyTimer !== null) {
        clearTimeout(notifyTimer);
        notifyTimer = null;
      }
    }

    if (this.notifier && job.snapshot.wonCards.length > lastNotifiedWonCount) {
      notifyInFlight = notifyInFlight.then(() => flushWonNotification());
    }
    if (this.notifier && job.snapshot.wonCards.length > 0) {
      await Promise.race([
        notifyInFlight,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 800);
          t.unref?.();
        }),
      ]);
    }

    // Double-pass orphan cleanup across all touched accounts (with anti-friendly-fire guards)
    job.snapshot.status = 'cleaning';
    job.snapshot.statusMessage = '正在双轮核验清尾…';
    await this.pushJobSnapshotMilestone(job);

    for (let pass = 0; pass < 2; pass += 1) {
      if (pass > 0 && this.cleanupSecondPassDelayMs > 0) {
        await this.sleepFn(this.cleanupSecondPassDelayMs);
      }
      const latestLeases = await this.store.getLeases().catch(() => ({}));
      for (const accountId of touchedAccounts) {
        let active;
        try {
          active = await this.api.listAssignments(accountId);
        } catch (err) {
          if (pass === 1) {
            cleanupListFailedCount += 1;
            const label = accountLabelById.get(accountId) ?? accountId;
            const errMsg = err instanceof Error ? err.message : String(err || '未知错误');
            addWarning(`清尾核验查询账号 ${label} 活跃卡失败：${errMsg}`);
          }
          continue;
        }
        const baseline = baselineByAccount.get(accountId) ?? new Set<string>();
        const meta = accountMetaById.get(accountId);
        const legacyMap = meta?.legacySessionsPath ? readLegacySessionMap(meta.legacySessionsPath) : {};

        for (const item of active) {
          if (baseline.has(item.endpoint) || keptEndpoints.has(item.endpoint)) {
            continue;
          }
          if (discardedByThisRace.has(item.endpoint)) {
            await releaseExtraEndpoint(accountId, item.endpoint, '残留', item.runtimeName);
            continue;
          }
          if (item.endpoint in latestLeases || item.endpoint in legacyMap) {
            continue;
          }
          if (ambiguousPostAccounts.has(accountId)) {
            await releaseExtraEndpoint(accountId, item.endpoint, '超时残留', item.runtimeName);
            continue;
          }
          if (pass === 1) {
            const label = accountLabelById.get(accountId) ?? accountId;
            addWarning(
              `检测到账号 ${label} 出现非本轮分配的外部显卡 ${item.endpoint}，已保护未自动关停，请在面板核查`
            );
          }
        }
      }

      if (pass === 1 && ambiguousPendingOps.size > 0) {
        const apiExt = this.api as Partial<ColabApiClient>;
        if (typeof apiExt.unassignByRuntimeName === 'function') {
          const leasedRuntimeNames = new Set<string>();
          for (const lease of Object.values(latestLeases)) {
            if (lease?.runtimeName) leasedRuntimeNames.add(lease.runtimeName);
          }
          for (const op of ambiguousPendingOps.values()) {
            const shortId = op.runtimeName.replace(/^runtimes\//, '');
            if (
              keptRuntimeNames.has(op.runtimeName) ||
              leasedRuntimeNames.has(op.runtimeName) ||
              op.runtimeName in latestLeases ||
              shortId in latestLeases
            ) {
              await this.untrackPendingOperation(op.accountId, op.runtimeName);
              continue;
            }
            try {
              await apiExt.unassignByRuntimeName(op.accountId, op.runtimeName);
              await this.untrackPendingOperation(op.accountId, op.runtimeName);
            } catch {
              // Keep in persisted pendingOperations for post-grace stale reconciliation
            }
          }
        }
      }
    }

    const buildExhaustedReason = (): string => {
      const parts: string[] = [];
      if (denylistedAccounts.size > 0) {
        const labels = Array.from(denylistedAccounts)
          .map((id) => accountLabelById.get(id) ?? id)
          .join('、');
        parts.push(`${denylistedAccounts.size} 个账号触发 Colab 风控/黑名单拦截 (${labels})`);
      }
      if (softRiskRetiredAccounts.size > 0) {
        const labels = Array.from(softRiskRetiredAccounts)
          .map((id) => accountLabelById.get(id) ?? id)
          .join('、');
        parts.push(`${softRiskRetiredAccounts.size} 个账号持续快速无卡触发疑似软风控已熔断冷却 (${labels})`);
      }
      if (rateLimited412Accounts.size > 0) {
        parts.push(`${rateLimited412Accounts.size} 个账号达到 412 配额限流`);
      }
      if (notEntitledAccounts.size > 0) {
        parts.push(`${notEntitledAccounts.size} 个账号无权使用该卡型`);
      }
      if (authErrorAccounts.size > 0) {
        parts.push(`${authErrorAccounts.size} 个账号授权失效`);
      }
      if (parts.length === 0 && networkErrorCount > 0) {
        return '网络异常导致抢卡中止，请检查代理连接';
      }
      if (parts.length === 1) {
        if (denylistedAccounts.size === accounts.length) {
          return '可用账号均触发 Colab 风控/黑名单拦截 (DENYLISTED)，已自动熔断冷却，请检查网页端状态后再试';
        }
        if (softRiskRetiredAccounts.size === accounts.length) {
          return '可用账号均连续触发高频快速无卡（疑似 Colab 软风控），已自动熔断冷却，建议稍后再试';
        }
        if (rateLimited412Accounts.size === accounts.length) {
          return '可用账号均达到 412 配额限流/并发上限';
        }
        if (notEntitledAccounts.size === accounts.length) {
          return `可用账号均无权使用该卡型 (${selection.label})`;
        }
        if (authErrorAccounts.size === accounts.length) {
          return '可用账号均授权失效，请重新登录';
        }
      }
      if (parts.length > 0) {
        return networkErrorCount > 0
          ? `${parts.join('，')}（期间出现网络异常）`
          : parts.join('，');
      }
      return '可用账号均暂不可用';
    };

    if (job.snapshot.wonCards.length > 0) {
      await this.renewJobWonReservations(job);
    }

    const wonCount = job.snapshot.wonCards.length;
    if (wonCount >= targetCount) {
      job.snapshot.status = 'completed';
      job.snapshot.statusMessage = `已抢到 ${wonCount} 张待用卡，Agent 可直接发现使用`;
    } else if (job.userStopped) {
      job.snapshot.status = 'stopped';
      job.snapshot.statusMessage =
        wonCount > 0 ? `已停止抢卡（已保留 ${wonCount} 张待用卡）` : '已停止抢卡';
    } else if (timedOut) {
      job.snapshot.status = wonCount > 0 ? 'completed' : 'failed';
      if (wonCount > 0) {
        job.snapshot.statusMessage = `已达最长等待时间，已保留 ${wonCount} 张待用卡`;
      } else if (
        upstreamTimeoutCount > 0 &&
        upstreamTimeoutCount >= Math.max(1, job.snapshot.totalAttempts * 0.5)
      ) {
        job.snapshot.statusMessage = allAccountsHaveActiveGpu
          ? '等待超时（代理可连通，但选中账号均已有在用卡且分配请求上游持续超时，可能受单账号并发/配额限制，请增加账号或先停用闲置卡）'
          : '等待超时（代理已连通，但 Google Colab 分配接口上游持续响应超时，请稍后重试）';
      } else if (
        rateLimited429Count > 0 &&
        rateLimited429Count >= Math.max(1, job.snapshot.totalAttempts * 0.5)
      ) {
        job.snapshot.statusMessage = allAccountsHaveActiveGpu
          ? '等待超时（选中账号均已有在用卡且持续触发 429 限流，可能受并发/配额限制）'
          : '等待超时（Google 分配接口持续触发 429 限流，请稍后再试）';
      } else if (
        networkErrorCount > 0 &&
        networkErrorCount >= Math.max(1, job.snapshot.totalAttempts * 0.5)
      ) {
        job.snapshot.statusMessage = '等待超时（期间持续出现网络异常，请检查代理连接）';
      } else if (
        softRiskBackoffCount > 0 ||
        softRiskRetiredAccounts.size > 0 ||
        denylistedAccounts.size > 0
      ) {
        const flaggedLabels = Array.from(
          new Set([...denylistedAccounts, ...softRiskRetiredAccounts, ...softRiskAccounts])
        ).map((id) => accountLabelById.get(id) ?? id);
        const labelPart = flaggedLabels.length > 0 ? `（异常账号：${flaggedLabels.join('、')}）` : '';
        job.snapshot.statusMessage =
          `等待超时暂未有卡${labelPart}（期间检测到高频快速无卡/疑似 Colab 软风控，已自动降速退避或熔断冷却，建议冷却几分钟后再试）`;
      } else {
        job.snapshot.statusMessage = '等待超时暂未有卡，请稍后再试';
      }
    } else {
      job.snapshot.status = wonCount > 0 ? 'completed' : 'failed';
      const reason = buildExhaustedReason();
      job.snapshot.statusMessage =
        wonCount > 0 ? `已保留 ${wonCount} 张待用卡（${reason}）` : reason;
    }

    if (unreleasedEndpoints.size > 0) {
      job.snapshot.statusMessage += `（⚠️ ${unreleasedEndpoints.size} 张多余卡未能自动释放，请在面板核查停机）`;
    } else if (cleanupListFailedCount > 0) {
      job.snapshot.statusMessage += `（⚠️ ${cleanupListFailedCount} 个账号清尾核验失败，请在面板确认无残留卡）`;
    }

    const finishedIso = new Date(this.nowFn()).toISOString();
    job.snapshot.finishedAt = finishedIso;
    job.snapshot.updatedAt = finishedIso;

    this.cache?.invalidateAll();
  }
}
