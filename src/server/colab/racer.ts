import type { ColabApiClient, GpuAccelerator } from './api.js';
import type { KeepAliveManager } from './keepalive.js';
import { fetchRuntimeResources } from './runtime.js';
import type { DashboardCache } from '../state/dashboard-cache.js';
import { upsertLegacySession } from '../state/legacy-sync.js';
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
  totalAttempts: number;
  activeAccountCount: number;
  statusMessage: string;
  cleanupWarnings?: string[];
}

export interface RaceManagerOptions {
  fetchResourcesFn?: typeof fetchRuntimeResources;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  randomFn?: () => number;
  nowFn?: () => number;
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
  aimdRecoveryStreak?: number;
  launchStaggerMaxMs?: number;
  maxDurationMs?: number;
  keepAlive?: KeepAliveManager;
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
  priority: number;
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
      let bestIdx = 0;
      for (let i = 1; i < this.waiters.length; i += 1) {
        if (this.waiters[i].priority < this.waiters[bestIdx].priority) {
          bestIdx = i;
        }
      }
      const [waiter] = this.waiters.splice(bestIdx, 1);
      waiter.wake();
    }
  }

  async acquire(signal?: AbortSignal, priority = 0): Promise<boolean> {
    if (signal?.aborted) return false;
    if (this.current < this.limit) {
      this.current += 1;
      return true;
    }
    return new Promise((resolve) => {
      let settled = false;
      const waiter: SemaphoreWaiter = {
        priority,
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
  maxLimit: number;
  epoch: number;
}

function defaultVramForAccelerator(accelerator: string, machineShape: 'High-RAM' | 'Standard'): number {
  const upper = accelerator.toUpperCase();
  if (upper.includes('G4')) return 96;
  if (upper.includes('H100')) return 80;
  if (upper.includes('A100')) return machineShape === 'High-RAM' ? 80 : 40;
  if (upper.includes('L4')) return 24;
  return 16;
}

export class RaceManager {
  private readonly store: PluginStore;
  private readonly api: ColabApiClient;
  private readonly cache?: DashboardCache;
  private readonly fetchResourcesFn: typeof fetchRuntimeResources;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;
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
  private readonly aimdRecoveryStreak: number;
  private readonly launchStaggerMaxMs: number;
  private readonly maxDurationMs: number;
  private readonly keepAlive?: KeepAliveManager;

  private snapshot: RaceJobSnapshot | null = null;
  private abortController: AbortController | null = null;
  private runPromise: Promise<void> | null = null;
  private startDonePromise: Promise<void> | null = null;
  private starting = false;
  private userStopped = false;
  private readonly rateLimited412Until = new Map<string, number>();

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
    this.noCapacityDelayRangeMs = options.noCapacityDelayRangeMs ?? [450, 900];
    this.networkErrorDelayRangeMs = options.networkErrorDelayRangeMs ?? [2000, 4000];
    this.rateLimitCooldownsMs = options.rateLimitCooldownsMs ?? [6000, 14000, 28000];
    this.rateLimitWaveWindowMs = Math.max(0, options.rateLimitWaveWindowMs ?? 1500);
    this.rateLimited412TtlMs = Math.max(1000, options.rateLimited412TtlMs ?? 10 * 60 * 1000);
    this.account429BreatherMs = options.account429BreatherMs ?? 2000;
    this.downgradeCooldownMs = options.downgradeCooldownMs ?? 15000;
    this.verifyPollIntervalMs = options.verifyPollIntervalMs ?? 1200;
    this.cleanupSecondPassDelayMs = options.cleanupSecondPassDelayMs ?? 1500;
    this.maxPerAccountConcurrency = Math.max(1, options.maxPerAccountConcurrency ?? 4);
    this.aimdRecoveryStreak = Math.max(2, options.aimdRecoveryStreak ?? 12);
    this.launchStaggerMaxMs = Math.max(0, options.launchStaggerMaxMs ?? 180);
    this.maxDurationMs = options.maxDurationMs ?? 15 * 60 * 1000;
    this.keepAlive = options.keepAlive;
  }

  getSnapshot(): RaceJobSnapshot | null {
    if (!this.snapshot) return null;
    return {
      ...this.snapshot,
      selectedSpecs: [...this.snapshot.selectedSpecs],
      wonCards: [...this.snapshot.wonCards],
      cleanupWarnings: [...(this.snapshot.cleanupWarnings ?? [])],
    };
  }

  getRateLimitedAccounts(): Map<string, number> {
    const now = this.nowFn();
    const active = new Map<string, number>();
    for (const [accountId, expiresAt] of this.rateLimited412Until.entries()) {
      if (expiresAt > now) {
        active.set(accountId, expiresAt);
      } else {
        this.rateLimited412Until.delete(accountId);
      }
    }
    return active;
  }

  isRunning(): boolean {
    return (
      this.starting ||
      (this.snapshot !== null &&
        (this.snapshot.status === 'running' || this.snapshot.status === 'cleaning'))
    );
  }

  dismiss(): RaceJobSnapshot | null {
    if (!this.isRunning()) {
      this.snapshot = null;
    }
    return this.getSnapshot();
  }

  async stop(): Promise<RaceJobSnapshot | null> {
    if (!this.isRunning()) {
      return this.getSnapshot();
    }
    this.userStopped = true;
    if (this.snapshot && (this.snapshot.status === 'running' || this.snapshot.status === 'cleaning')) {
      this.snapshot.status = 'cleaning';
      this.snapshot.statusMessage = '正在停止并核验清尾…';
    }
    this.abortController?.abort();
    if (this.startDonePromise) {
      await this.startDonePromise.catch(() => {});
    }
    if (this.runPromise) {
      await this.runPromise.catch(() => {});
    }
    return this.getSnapshot();
  }

  async stopAndWait(timeoutMs = 15000): Promise<RaceJobSnapshot | null> {
    if (!this.isRunning()) {
      return this.getSnapshot();
    }
    const stopPromise = this.stop();
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return stopPromise;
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
    return this.getSnapshot();
  }

  async start(input: {
    specs?: string[];
    minVramGb?: number;
    count?: number;
    accountId?: string;
    maxDurationMs?: number;
  }): Promise<RaceJobSnapshot> {
    if (this.starting || this.isRunning()) {
      throw new Error('已有抢卡任务运行中，请先停抢');
    }

    this.starting = true;
    this.userStopped = false;
    let resolveStartDone!: () => void;
    const startDone = new Promise<void>((resolve) => {
      resolveStartDone = resolve;
    });
    this.startDonePromise = startDone;

    try {
      const selection = resolveSelectedSpecs({
        specs: input.specs,
        minVramGb: input.minVramGb,
      });
      const targetCount = Math.min(8, Math.max(1, Math.round(input.count ?? 1)));
      const effectiveMaxDurationMs =
        typeof input.maxDurationMs === 'number' &&
        Number.isFinite(input.maxDurationMs) &&
        input.maxDurationMs > 0
          ? Math.min(this.maxDurationMs, Math.max(1, Math.round(input.maxDurationMs)))
          : this.maxDurationMs;
      const [config, allAccounts] = await Promise.all([
        this.store.getConfig(),
        this.store.listAccounts(),
      ]);

      const selectedAccounts = input.accountId
        ? allAccounts.filter((a) => a.id === input.accountId)
        : allAccounts;

      if (selectedAccounts.length === 0) {
        throw new Error(
          input.accountId ? `账号不存在: ${input.accountId}` : '账号池为空，请先登录或导入账号'
        );
      }

      const preparedAll: PreparedAccount[] = [];
      const preflightWarnings: string[] = [];
      let preflightFailureCount = 0;

      await Promise.all(
        selectedAccounts.map(async (meta) => {
          const [ccuSettled, assignmentsSettled] = await Promise.allSettled([
            this.api.getCcuInfo(meta.id),
            this.api.listAssignments(meta.id),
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

          const eligibleUpper =
            ccu?.eligibleGpus && ccu.eligibleGpus.length > 0
              ? new Set(ccu.eligibleGpus.map((g) => g.toUpperCase()))
              : null;

          const allowedSpecs = new Set<RaceGpuSpecId>();
          for (const spec of selection.specs) {
            if (!eligibleUpper || eligibleUpper.has(spec.accelerator.toUpperCase())) {
              allowedSpecs.add(spec.id);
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

      if (this.userStopped) {
        const jobId = `race-${this.nowFn()}`;
        const stoppedAt = new Date(this.nowFn()).toISOString();
        this.snapshot = {
          id: jobId,
          status: 'stopped',
          minVramGb: selection.minVramGb,
          selectedSpecs: [...selection.specIds],
          tierLabel: selection.label,
          targetCount,
          wonCount: 0,
          wonCards: [],
          startedAt: stoppedAt,
          finishedAt: stoppedAt,
          totalAttempts: 0,
          activeAccountCount: 0,
          statusMessage: '已停止抢卡',
          cleanupWarnings: [...preflightWarnings],
        };
        return this.getSnapshot()!;
      }

      if (preparedAll.length > 0 && preparedAll.every((p) => p.balanceKnown && p.balance <= 0)) {
        throw new Error('可用账号余额均为 0 CU，请充值或更换账号');
      }

      const funded = preparedAll.filter((p) => p.balanceKnown && p.balance > 0);
      const unknownBalance = preparedAll.filter((p) => !p.balanceKnown);
      const activeAccounts = (funded.length > 0 ? funded : unknownBalance).sort((a, b) => {
        if (a.activeCount !== b.activeCount) return a.activeCount - b.activeCount;
        return b.balance - a.balance;
      });

      const jobId = `race-${this.nowFn()}`;
      const startedAt = new Date(this.nowFn()).toISOString();

      if (activeAccounts.length === 0) {
        const reason =
          preflightFailureCount === selectedAccounts.length
            ? '所选账号预检或授权检查失败，请检查代理或账号登录状态'
            : preflightFailureCount > 0
              ? `当前没有支持 ${selection.label} 且可用的账号（另有 ${preflightFailureCount} 个账号基线预检失败已跳过）`
              : `当前没有支持 ${selection.label} 且可用的账号`;
        this.snapshot = {
          id: jobId,
          status: 'failed',
          minVramGb: selection.minVramGb,
          selectedSpecs: [...selection.specIds],
          tierLabel: selection.label,
          targetCount,
          wonCount: 0,
          wonCards: [],
          startedAt,
          finishedAt: startedAt,
          totalAttempts: 0,
          activeAccountCount: 0,
          statusMessage: reason,
          cleanupWarnings: [...preflightWarnings],
        };
        return this.getSnapshot()!;
      }

      this.abortController = new AbortController();
      this.snapshot = {
        id: jobId,
        status: 'running',
        minVramGb: selection.minVramGb,
        selectedSpecs: [...selection.specIds],
        tierLabel: selection.label,
        targetCount,
        wonCount: 0,
        wonCards: [],
        startedAt,
        totalAttempts: 0,
        activeAccountCount: activeAccounts.length,
        statusMessage:
          preflightWarnings.length > 0
            ? `正全速并发抢 ${selection.label}（保留 ${targetCount} 张，已跳过 ${preflightWarnings.length} 个基线异常账号）…`
            : `正全速并发抢 ${selection.label}（保留 ${targetCount} 张）…`,
        cleanupWarnings: [...preflightWarnings],
      };

      this.runPromise = this.executeRace({
        selection,
        targetCount,
        accounts: activeAccounts,
        config,
        controller: this.abortController,
        maxDurationMs: effectiveMaxDurationMs,
      }).catch((err) => {
        if (this.snapshot) {
          this.snapshot.status = this.snapshot.wonCards.length > 0 ? 'completed' : 'failed';
          this.snapshot.statusMessage =
            err instanceof Error ? err.message : String(err || '抢卡异常终止');
          this.snapshot.finishedAt = new Date(this.nowFn()).toISOString();
        }
      });

      return this.getSnapshot()!;
    } finally {
      this.starting = false;
      if (this.startDonePromise === startDone) {
        this.startDonePromise = null;
      }
      resolveStartDone();
    }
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
    selection: ResolvedRaceSelection;
    targetCount: number;
    accounts: PreparedAccount[];
    config: PluginConfig;
    controller: AbortController;
    maxDurationMs: number;
  }): Promise<void> {
    const { selection, targetCount, accounts, config, controller, maxDurationMs } = params;
    const { signal } = controller;
    const allowDowngradedA100 = selection.specIds.includes('A100_40');

    const semaphores = new Map<string, AdaptiveSemaphore>();
    const pacers = new Map<string, AccountPacer>();
    const baselineByAccount = new Map<string, Set<string>>();

    for (const acct of accounts) {
      const allowedCount = selection.specs.filter((s) => acct.allowedSpecs.has(s.id)).length;
      const workersPerSpec = allowedCount <= 2 ? 2 : 1;
      const totalWorkers = Math.max(1, allowedCount * workersPerSpec);
      const initialLimit = Math.min(this.maxPerAccountConcurrency, totalWorkers);
      semaphores.set(acct.meta.id, new AdaptiveSemaphore(initialLimit));
      pacers.set(acct.meta.id, {
        paceMultiplier: 1.0,
        cleanStreak: 0,
        maxLimit: initialLimit,
        epoch: 0,
      });
      baselineByAccount.set(acct.meta.id, acct.baselineEndpoints);
    }

    const accountLabelById = new Map<string, string>(
      accounts.map((a) => [a.meta.id, a.meta.label])
    );
    const retiredAccounts = new Set<string>();
    const rateLimited412Accounts = new Set<string>();
    const notEntitledAccounts = new Set<string>();
    const authErrorAccounts = new Set<string>();
    const disabledLanes = new Set<string>();
    const laneCooldownUntil = new Map<string, number>();
    const lane429Streak = new Map<string, number>();
    const laneLast429At = new Map<string, number>();
    const accountBreatherUntil = new Map<string, number>();
    const touchedAccounts = new Set<string>();
    const keptEndpoints = new Set<string>();
    const usedSessionNames = new Set<string>();
    const unreleasedEndpoints = new Set<string>();

    let claimedCount = 0;
    let timedOut = false;
    let networkErrorCount = 0;
    let cleanupListFailedCount = 0;
    let persistChain: Promise<void> = Promise.resolve();

    const wallTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, maxDurationMs);

    const addWarning = (msg: string) => {
      if (!this.snapshot) return;
      if (!this.snapshot.cleanupWarnings) {
        this.snapshot.cleanupWarnings = [];
      }
      if (!this.snapshot.cleanupWarnings.includes(msg)) {
        this.snapshot.cleanupWarnings.push(msg);
      }
    };

    const releaseExtraEndpoint = async (
      accountId: string,
      endpoint: string,
      reason: string
    ): Promise<boolean> => {
      const label = accountLabelById.get(accountId) ?? accountId;
      try {
        const stopRes = await this.api.stopAndVerify(accountId, endpoint);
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
      if (!this.snapshot) return;
      this.snapshot.activeAccountCount = accounts.filter(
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
      workerIndex: number
    ): Promise<void> => {
      const accountId = acct.meta.id;
      const laneKey = `${accountId}:${spec.id}`;
      const sem = semaphores.get(accountId)!;
      const pacer = pacers.get(accountId)!;
      const priority = Math.max(0, PRIORITY_ORDER.indexOf(spec.id));

      const stagger =
        workerIndex === 0 && this.launchStaggerMaxMs === 0
          ? 0
          : this.jittered(workerIndex * 40, Math.max(workerIndex * 40, this.launchStaggerMaxMs));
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

        const acquired = await sem.acquire(signal, priority);
        if (!acquired || signal.aborted || claimedCount >= targetCount) {
          if (acquired) sem.release();
          break;
        }

        let result;
        let attemptEpoch = pacer.epoch;
        try {
          if (retiredAccounts.has(accountId) || disabledLanes.has(laneKey) || signal.aborted) {
            break;
          }
          attemptEpoch = pacer.epoch;
          touchedAccounts.add(accountId);
          if (this.snapshot) {
            this.snapshot.totalAttempts += 1;
          }
          result = await this.api.assignGpu(accountId, {
            accelerator: spec.accelerator,
            highMem: spec.highMem,
            signal,
          });
        } finally {
          sem.release();
        }

        if (!result.ok) {
          if (signal.aborted || claimedCount >= targetCount) {
            break;
          }

          if (result.code === 'TOO_MANY_ASSIGNMENTS') {
            this.rateLimited412Until.set(accountId, this.nowFn() + this.rateLimited412TtlMs);
            rateLimited412Accounts.add(accountId);
            retiredAccounts.add(accountId);
            updateActiveAccountCount();
            if (this.snapshot) {
              this.snapshot.statusMessage =
                accounts.length - retiredAccounts.size > 0
                  ? `${acct.meta.label} 达到 412 配额限流/并发上限，已自动切换其余账号…`
                  : '可用账号均已达到 412 配额限流/并发上限';
            }
            break;
          }

          if (result.code === 'AUTH_ERROR') {
            authErrorAccounts.add(accountId);
            retiredAccounts.add(accountId);
            updateActiveAccountCount();
            if (this.snapshot) {
              this.snapshot.statusMessage = `${acct.meta.label} 授权失效，已跳过并继续其余账号…`;
            }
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
              updateActiveAccountCount();
              if (this.snapshot && !signal.aborted) {
                this.snapshot.statusMessage =
                  accounts.length - retiredAccounts.size > 0
                    ? `${acct.meta.label} 无权使用该卡型，已自动切换其余账号…`
                    : `可用账号均无权使用该卡型 (${selection.label})`;
              }
            }
            break;
          }

          if (result.code === 'RATE_LIMITED') {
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
            if (this.snapshot && !signal.aborted) {
              this.snapshot.statusMessage = '部分通道触发限流，已自动调速并保持高强度重抢…';
            }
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
            if (this.snapshot && !signal.aborted) {
              this.snapshot.statusMessage = '检测到代理或网络异常，已自动退避重试…';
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

          // NO_CAPACITY (503)
          lane429Streak.set(laneKey, 0);
          laneLast429At.delete(laneKey);
          recordCleanOutcome(accountId, attemptEpoch);
          const [minDelay, maxDelay] = this.noCapacityDelayRangeMs;
          const delay = this.jittered(
            Math.round(minDelay * pacer.paceMultiplier),
            Math.round(maxDelay * pacer.paceMultiplier)
          );
          await this.sleepFn(delay, signal);
          continue;
        }

        // Allocation succeeded
        this.rateLimited412Until.delete(accountId);
        lane429Streak.set(laneKey, 0);
        laneLast429At.delete(laneKey);
        recordCleanOutcome(accountId, attemptEpoch);

        if (signal.aborted || claimedCount >= targetCount) {
          await releaseExtraEndpoint(accountId, result.endpoint, '多余并发');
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
          await releaseExtraEndpoint(accountId, result.endpoint, '多余并发');
          break;
        }

        if (!verified.accepted) {
          const released = await releaseExtraEndpoint(accountId, result.endpoint, '降级');
          laneCooldownUntil.set(laneKey, this.nowFn() + this.downgradeCooldownMs);
          if (this.snapshot && !signal.aborted) {
            this.snapshot.statusMessage = released
              ? `检测到 ${spec.accelerator} 仅分配 ${verified.vramGb}G（降级卡），已自动退回并重抢…`
              : `检测到 ${spec.accelerator} 仅分配 ${verified.vramGb}G（降级卡），退回失败已记入告警，继续重抢…`;
          }
          continue;
        }

        // Synchronous atomic reservation guard before async disk I/O
        if (signal.aborted || claimedCount >= targetCount) {
          await releaseExtraEndpoint(accountId, result.endpoint, '多余并发');
          break;
        }

        claimedCount += 1;
        keptEndpoints.add(result.endpoint);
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

        const persistTask = persistChain.then(async () => {
          try {
            await this.store.registerReadyCard({
              endpoint: result.endpoint,
              sessionName,
              accountId,
              accelerator: result.accelerator,
              machineShape: result.machineShape,
              vramGb: resolvedVram,
              note: cardNote,
            });
            void this.keepAlive?.onLeaseUpdated({
              endpoint: result.endpoint,
              accountId,
              isGhost: false,
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err || '未知错误');
            addWarning(`登记待用卡租约失败 (${result.endpoint}): ${errMsg}`);
          }

          if (acct.meta.legacySessionsPath) {
            try {
              upsertLegacySession(acct.meta.legacySessionsPath, {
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

        const card: WonCardSummary = {
          endpoint: result.endpoint,
          sessionName,
          accountId,
          accountLabel: acct.meta.label,
          accelerator: result.accelerator,
          machineShape: result.machineShape,
          vramGb: resolvedVram,
        };

        if (this.snapshot) {
          this.snapshot.wonCards.push(card);
          this.snapshot.wonCount = this.snapshot.wonCards.length;
          this.snapshot.statusMessage =
            this.snapshot.wonCount < targetCount
              ? `已到位 ${this.snapshot.wonCount}/${targetCount} 张，继续全速抢剩余卡…`
              : '已抢齐目标卡数，正在清退多余并发占位…';
        }
        this.cache?.invalidateAll();

        if (claimedCount >= targetCount) {
          break;
        }
      }
    };

    try {
      const workerPromises: Array<Promise<void>> = [];

      for (const acct of accounts) {
        const allowedList = selection.specs.filter((s) => acct.allowedSpecs.has(s.id));
        const workersPerSpec = allowedList.length <= 2 ? 2 : 1;
        for (const spec of allowedList) {
          for (let w = 0; w < workersPerSpec; w += 1) {
            workerPromises.push(runLane(acct, spec, w));
          }
        }
      }

      await Promise.allSettled(workerPromises);
      await persistChain;
    } finally {
      clearTimeout(wallTimer);
    }

    // Double-pass orphan cleanup across all touched accounts
    if (this.snapshot) {
      this.snapshot.status = 'cleaning';
      this.snapshot.statusMessage = '正在双轮核验清尾…';
    }

    for (let pass = 0; pass < 2; pass += 1) {
      if (pass > 0 && this.cleanupSecondPassDelayMs > 0) {
        await this.sleepFn(this.cleanupSecondPassDelayMs);
      }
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
        for (const item of active) {
          if (!baseline.has(item.endpoint) && !keptEndpoints.has(item.endpoint)) {
            await releaseExtraEndpoint(accountId, item.endpoint, '残留');
          }
        }
      }
    }

    const buildExhaustedReason = (): string => {
      const parts: string[] = [];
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

    if (this.snapshot) {
      const wonCount = this.snapshot.wonCards.length;
      if (wonCount >= targetCount) {
        this.snapshot.status = 'completed';
        this.snapshot.statusMessage = `已抢到 ${wonCount} 张待用卡，Agent 可直接发现使用`;
      } else if (this.userStopped) {
        this.snapshot.status = 'stopped';
        this.snapshot.statusMessage =
          wonCount > 0 ? `已停止抢卡（已保留 ${wonCount} 张待用卡）` : '已停止抢卡';
      } else if (timedOut) {
        this.snapshot.status = wonCount > 0 ? 'completed' : 'failed';
        this.snapshot.statusMessage =
          wonCount > 0
            ? `已达最长等待时间，已保留 ${wonCount} 张待用卡`
            : networkErrorCount > 0 && networkErrorCount >= Math.max(1, this.snapshot.totalAttempts * 0.5)
              ? '等待超时（期间持续出现网络异常，请检查代理连接）'
              : '等待超时暂未有卡，请稍后再试';
      } else {
        this.snapshot.status = wonCount > 0 ? 'completed' : 'failed';
        const reason = buildExhaustedReason();
        this.snapshot.statusMessage =
          wonCount > 0 ? `已保留 ${wonCount} 张待用卡（${reason}）` : reason;
      }

      if (unreleasedEndpoints.size > 0) {
        this.snapshot.statusMessage += `（⚠️ ${unreleasedEndpoints.size} 张多余卡未能自动释放，请在面板核查停机）`;
      } else if (cleanupListFailedCount > 0) {
        this.snapshot.statusMessage += `（⚠️ ${cleanupListFailedCount} 个账号清尾核验失败，请在面板确认无残留卡）`;
      }

      this.snapshot.finishedAt = new Date(this.nowFn()).toISOString();
    }

    this.cache?.invalidateAll();
  }
}
