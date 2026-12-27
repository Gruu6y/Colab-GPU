import fs from 'node:fs';
import path from 'node:path';
import { scrubProxyCredentialsFromText } from '../net/proxy-pool.js';
import { isPidAlive } from '../state/file-lock.js';
import {
  readLegacySessionMap,
  refreshLegacySessionTokenAsync,
  type LegacySessionRecord,
} from '../state/legacy-sync.js';
import {
  effectiveFinishAt,
  getActiveTaskBoundEndpoints,
  type PersistedKeepAliveDaemonInfo,
  type PersistedKeepAliveEndpointStatus,
  type PersistedKeepAliveState,
  type PluginStore,
} from '../state/store.js';
import type { ColabApiClient, KeepAlivePingResult } from './api.js';
import {
  formatShapeLabel,
  type RuntimeKernelSummary,
  type RuntimeResourcesSnapshot,
} from './runtime.js';
import { closeTunnelEndpoint } from './tunnel.js';

export const KEEP_ALIVE_INTERVAL_MS = 60_000;
export const KEEP_ALIVE_TICK_MS = 10_000;
export const KEEP_ALIVE_BACKOFF_INTERVAL_MS = 120_000;
export const KEEP_ALIVE_AUTH_BACKOFF_MS = 5 * 60_000;
export const KEEP_ALIVE_NOT_FOUND_LIMIT = 2;
export const KEEP_ALIVE_MAX_CONCURRENCY = 4;
export const TOKEN_REFRESH_LEAD_MS = 15 * 60_000;
export const TOKEN_REFRESH_FALLBACK_INTERVAL_MS = 40 * 60_000;
export const TOKEN_REFRESH_MIN_RETRY_MS = 5 * 60_000;

export const KERNEL_KEEP_ALIVE_INTERVAL_MS = 180_000;
export const KERNEL_IDLE_RECHECK_INTERVAL_MS = 5 * 60_000;
export const KERNEL_ACTIVITY_FRESH_MS = 150_000;
export const KERNEL_IDLE_PAUSE_PROBES = 3;
export const KERNEL_VRAM_ACTIVE_GB = 0.5;
export const KERNEL_GPU_UTIL_ACTIVE_PCT = 5;
export const DAEMON_HEALTHY_STALE_MS = 90_000;
export const DAEMON_ENSURE_DEBOUNCE_MS = 20_000;

export const REMOTE_ACTIVE_PROBE_PYTHON = [
  '# agy_keepalive_probe',
  'import glob as _g, json as _j, os as _o',
  '_act = False',
  "for _mp in _g.glob('/tmp/agy_jobs/*/meta.json'):",
  '    try:',
  '        with open(_mp, "r", encoding="utf-8") as _f:',
  '            _d = _j.load(_f)',
  "        _pid = int(_d.get('pid') or 0)",
  "        if _d.get('status') == 'running' and _pid > 0 and _o.path.exists(f'/proc/{_pid}'):",
  '            _act = True',
  '            break',
  '    except Exception:',
  '        pass',
  'if not _act:',
  "    _pats = ('pip ', 'pip3 ', 'uv ', 'huggingface', 'hf_hub', 'git clone', 'wget ', 'curl ', 'aria2c', 'torchrun', 'accelerate', 'deepspeed', 'train_')",
  "    for _cp in _g.glob('/proc/[0-9]*/cmdline'):",
  '        try:',
  "            with open(_cp, 'rb') as _cf:",
  "                _cmd = _cf.read().replace(b'\\x00', b' ').decode('utf-8', 'ignore').lower()",
  "            if 'agy_keepalive_probe' in _cmd:",
  '                continue',
  '            if any(_p in _cmd for _p in _pats):',
  '                _act = True',
  '                break',
  '        except Exception:',
  '            pass',
  "print('__AGY_KA__:ACTIVE' if _act else '__AGY_KA__:IDLE')",
].join('\n');

export type KernelHeartbeatAction = 'skip' | 'noop' | 'probe';

export interface KernelHeartbeatDecision {
  action: KernelHeartbeatAction;
  reason: string;
  resetIdle: boolean;
}

export interface KernelHeartbeatContext {
  enabled: boolean;
  isGhost: boolean;
  leaseState?: 'ready' | 'in_use';
  kernelKeepAlive: boolean;
  lastKernelPingAtMs: number | null;
  kernelPausedIdle: boolean;
  lastKernelPausedAtMs: number | null;
  consecutiveIdleProbes: number;
  resources: RuntimeResourcesSnapshot | null;
  kernels: RuntimeKernelSummary | null;
  hasShellKernel: boolean;
  proxyReady: boolean;
  hasActiveTask: boolean;
  nowMs: number;
  kernelIntervalMs?: number;
  kernelActivityFreshMs?: number;
  idlePauseThreshold?: number;
  vramActiveGb?: number;
  gpuUtilActivePct?: number;
}

/**
 * Pure decision function for companion `shell`-kernel keep-alive.
 * Keeps `in_use` detached background jobs alive while auto-pausing when genuinely idle
 * and never touching `ready` or `ghost` cards.
 */
export function decideKernelHeartbeat(ctx: KernelHeartbeatContext): KernelHeartbeatDecision {
  if (!ctx.enabled || ctx.isGhost || ctx.leaseState === 'ready' || !ctx.kernelKeepAlive) {
    return { action: 'skip', reason: 'not_eligible', resetIdle: false };
  }

  const intervalMs = Math.max(1_000, ctx.kernelIntervalMs ?? KERNEL_KEEP_ALIVE_INTERVAL_MS);
  const freshMs = Math.max(1_000, ctx.kernelActivityFreshMs ?? KERNEL_ACTIVITY_FRESH_MS);
  const idlePauseThreshold = Math.max(1, ctx.idlePauseThreshold ?? KERNEL_IDLE_PAUSE_PROBES);
  const vramThreshold = ctx.vramActiveGb ?? KERNEL_VRAM_ACTIVE_GB;
  const gpuThreshold = ctx.gpuUtilActivePct ?? KERNEL_GPU_UTIL_ACTIVE_PCT;

  if (ctx.lastKernelPingAtMs !== null && ctx.nowMs - ctx.lastKernelPingAtMs < intervalMs) {
    return { action: 'skip', reason: 'cooldown', resetIdle: false };
  }

  if (ctx.kernels && ctx.kernels.busyKernelCount > 0) {
    return { action: 'skip', reason: 'kernel_busy', resetIdle: true };
  }

  const lastActMs = ctx.kernels?.lastActivityAt ? Date.parse(ctx.kernels.lastActivityAt) : NaN;
  const resumedExternally =
    ctx.kernelPausedIdle &&
    Number.isFinite(lastActMs) &&
    ctx.lastKernelPausedAtMs !== null &&
    lastActMs > ctx.lastKernelPausedAtMs;

  if (Number.isFinite(lastActMs) && ctx.nowMs - lastActMs < freshMs) {
    return { action: 'skip', reason: 'activity_fresh', resetIdle: resumedExternally };
  }

  const vramActive = ctx.resources?.vramUsedGb != null && ctx.resources.vramUsedGb >= vramThreshold;
  const gpuActive = ctx.resources?.gpuUtilPct != null && ctx.resources.gpuUtilPct >= gpuThreshold;

  if (vramActive || gpuActive || ctx.hasActiveTask) {
    const reason = vramActive ? 'vram_active' : gpuActive ? 'gpu_active' : 'task_active';
    return { action: 'noop', reason, resetIdle: true };
  }

  if (ctx.kernelPausedIdle && ctx.consecutiveIdleProbes >= idlePauseThreshold && !resumedExternally) {
    return { action: 'skip', reason: 'paused_idle', resetIdle: false };
  }

  if (!ctx.proxyReady || (ctx.resources === null && ctx.kernels === null)) {
    return { action: 'skip', reason: 'telemetry_unavailable', resetIdle: false };
  }

  if (!ctx.hasShellKernel && ctx.kernels !== null && ctx.kernels.kernelCount === 0) {
    return { action: 'skip', reason: 'no_kernel_to_probe', resetIdle: false };
  }

  return { action: 'probe', reason: 'check_bg_jobs', resetIdle: resumedExternally };
}

export interface KeepAliveKernelInspection {
  resources: RuntimeResourcesSnapshot | null;
  kernels: RuntimeKernelSummary | null;
  hasShellKernel: boolean;
  proxyReady: boolean;
}

export interface KeepAliveKernelBridge {
  inspectRuntimeForKeepAlive(endpoint: string, signal?: AbortSignal): Promise<KeepAliveKernelInspection>;
  runShellKeepAlive(
    endpoint: string,
    mode: 'noop' | 'probe'
  ): Promise<{ ok: boolean; active?: boolean; error?: string }>;
}

/**
 * Resolve effective keep-alive state from explicit per-endpoint override,
 * ghost status, and global default. Ghost GPUs are never auto-enabled.
 */
export function resolveEffectiveKeepAlive(params: {
  isGhost: boolean;
  leaseKeepAlive?: boolean;
  defaultKeepAlive: boolean;
}): boolean {
  if (typeof params.leaseKeepAlive === 'boolean') return params.leaseKeepAlive;
  if (params.isGhost) return false;
  return params.defaultKeepAlive;
}

export interface ObservedKeepAliveRuntime {
  endpoint: string;
  accountId: string;
  isGhost: boolean;
  leaseState?: 'ready' | 'in_use';
  leaseKeepAlive?: boolean;
  runtimeName?: string;
  tokenExpiresInSeconds?: number;
  tokenRefreshed?: boolean;
}

export interface RuntimeKeepAliveStatus {
  enabled: boolean;
  lastHeartbeatAt: string | null;
  lastHeartbeatSecAgo: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  lastTokenRefreshAt?: string | null;
  lastKernelPingAt?: string | null;
  kernelActionReason?: string | null;
  kernelPausedIdle?: boolean;
  daemonPid?: number | null;
  daemonActive?: boolean;
}

export interface KeepAliveManagerOptions {
  intervalMs?: number;
  tickIntervalMs?: number;
  backoffIntervalMs?: number;
  authBackoffIntervalMs?: number;
  notFoundLimit?: number;
  maxConcurrency?: number;
  tokenRefreshLeadMs?: number;
  tokenRefreshFallbackIntervalMs?: number;
  tokenRefreshMinRetryMs?: number;
  kernelIntervalMs?: number;
  kernelInspectIntervalMs?: number;
  kernelIdleRecheckIntervalMs?: number;
  kernelActivityFreshMs?: number;
  kernelIdlePauseProbes?: number;
  daemonHealthyStaleMs?: number;
  isPidAliveFn?: (pid: number) => boolean;
  ensureDaemonFn?: () => Promise<void> | void;
  isDaemonProcess?: boolean;
  kernelBridge?: KeepAliveKernelBridge | null;
  now?: () => number;
}

interface TrackedEntry {
  endpoint: string;
  accountId: string;
  isGhost: boolean;
  leaseState?: 'ready' | 'in_use';
  leaseKeepAlive?: boolean;
  runtimeName?: string;
  enabled: boolean;
  inFlight: boolean;
  lastAttemptAtMs: number | null;
  lastSuccessAtMs: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  consecutiveNotFound: number;
  authError: boolean;
  tokenExpiresAtMs: number | null;
  trackedSinceMs: number;
  lastTokenRefreshAttemptAtMs: number | null;
  lastTokenRefreshSuccessAtMs: number | null;
  tokenRefreshInFlight: boolean;
  kernelInFlight: boolean;
  lastKernelAttemptAtMs: number | null;
  lastKernelPingAtMs: number | null;
  kernelActionReason: string | null;
  kernelPausedIdle: boolean;
  lastKernelPausedAtMs: number | null;
  consecutiveIdleProbes: number;
}

function isAuthFailureMessage(msg?: string): boolean {
  if (!msg) return false;
  const lower = msg.toLowerCase();
  return (
    lower.includes('invalid_grant') ||
    lower.includes('revoked') ||
    lower.includes('unauthorized_client') ||
    lower.includes('(401)') ||
    lower.includes(' 401') ||
    lower.includes('缺少 refresh_token') ||
    lower.includes('授权已过期') ||
    lower.includes('授权已失效') ||
    lower.includes('重新登录')
  );
}

/**
 * Maintains background 60s Colab Tunnel Frontend (TFE) keep-alive heartbeats
 * independently of whether the panel UI is open.
 */
export class KeepAliveManager {
  private readonly store: PluginStore;
  private readonly api: ColabApiClient;
  private readonly intervalMs: number;
  private readonly tickIntervalMs: number;
  private readonly backoffIntervalMs: number;
  private readonly authBackoffIntervalMs: number;
  private readonly notFoundLimit: number;
  private readonly maxConcurrency: number;
  private readonly tokenRefreshLeadMs: number;
  private readonly tokenRefreshFallbackIntervalMs: number;
  private readonly tokenRefreshMinRetryMs: number;
  private readonly kernelIntervalMs: number;
  private readonly kernelInspectIntervalMs: number;
  private readonly kernelIdleRecheckIntervalMs: number;
  private readonly kernelActivityFreshMs: number;
  private readonly kernelIdlePauseProbes: number;
  private readonly daemonHealthyStaleMs: number;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private readonly ensureDaemonFn?: () => Promise<void> | void;
  private readonly isDaemonProcess: boolean;
  private readonly now: () => number;

  private readonly entries = new Map<string, TrackedEntry>();
  private kernelBridge: KeepAliveKernelBridge | null = null;
  private defaultKeepAlive = true;
  private persistentKeepAlive = true;
  private kernelKeepAlive = true;
  private lastDaemonEnsureAtMs: number | null = null;
  private daemonEnsureInFlight = false;
  private timer: NodeJS.Timeout | null = null;
  private abortController: AbortController | null = null;
  private started = false;
  private hydrated = false;
  private lastDiskFingerprint: string | null = null;

  constructor(store: PluginStore, api: ColabApiClient, options: KeepAliveManagerOptions = {}) {
    this.store = store;
    this.api = api;
    this.intervalMs = Math.max(1_000, options.intervalMs ?? KEEP_ALIVE_INTERVAL_MS);
    this.tickIntervalMs = Math.max(50, options.tickIntervalMs ?? KEEP_ALIVE_TICK_MS);
    this.backoffIntervalMs = Math.max(this.intervalMs, options.backoffIntervalMs ?? KEEP_ALIVE_BACKOFF_INTERVAL_MS);
    this.authBackoffIntervalMs = Math.max(
      this.backoffIntervalMs,
      options.authBackoffIntervalMs ?? KEEP_ALIVE_AUTH_BACKOFF_MS
    );
    this.notFoundLimit = Math.max(1, options.notFoundLimit ?? KEEP_ALIVE_NOT_FOUND_LIMIT);
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? KEEP_ALIVE_MAX_CONCURRENCY);
    this.tokenRefreshLeadMs = Math.max(60_000, options.tokenRefreshLeadMs ?? TOKEN_REFRESH_LEAD_MS);
    this.tokenRefreshFallbackIntervalMs = Math.max(
      this.tokenRefreshLeadMs,
      options.tokenRefreshFallbackIntervalMs ?? TOKEN_REFRESH_FALLBACK_INTERVAL_MS
    );
    this.tokenRefreshMinRetryMs = Math.max(1_000, options.tokenRefreshMinRetryMs ?? TOKEN_REFRESH_MIN_RETRY_MS);
    this.kernelIntervalMs = Math.max(1_000, options.kernelIntervalMs ?? KERNEL_KEEP_ALIVE_INTERVAL_MS);
    this.kernelInspectIntervalMs = Math.max(
      1_000,
      options.kernelInspectIntervalMs ?? Math.min(this.kernelIntervalMs, KEEP_ALIVE_INTERVAL_MS)
    );
    this.kernelIdleRecheckIntervalMs = Math.max(
      1_000,
      options.kernelIdleRecheckIntervalMs ?? KERNEL_IDLE_RECHECK_INTERVAL_MS
    );
    this.kernelActivityFreshMs = Math.max(1_000, options.kernelActivityFreshMs ?? KERNEL_ACTIVITY_FRESH_MS);
    this.kernelIdlePauseProbes = Math.max(1, options.kernelIdlePauseProbes ?? KERNEL_IDLE_PAUSE_PROBES);
    this.daemonHealthyStaleMs = Math.max(10_000, options.daemonHealthyStaleMs ?? DAEMON_HEALTHY_STALE_MS);
    this.isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
    this.ensureDaemonFn = options.ensureDaemonFn;
    this.isDaemonProcess = Boolean(options.isDaemonProcess);
    this.kernelBridge = options.kernelBridge ?? null;
    this.now = options.now ?? (() => Date.now());
  }

  setKernelBridge(bridge: KeepAliveKernelBridge | null): void {
    this.kernelBridge = bridge;
  }

  hasEnabledEntries(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.enabled) return true;
    }
    return false;
  }

  hasTrackedAccount(accountId: string): boolean {
    const cleanId = accountId.trim();
    if (!cleanId) return false;
    for (const entry of this.entries.values()) {
      if (entry.accountId === cleanId) return true;
    }
    return false;
  }

  getTrackedAccountIds(): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.accountId) ids.add(entry.accountId);
    }
    return ids;
  }

  private resetKernelIdlePause(entry: TrackedEntry, clearLastAttempt = false): void {
    if (clearLastAttempt && entry.kernelPausedIdle) {
      entry.lastKernelAttemptAtMs = null;
    }
    entry.kernelPausedIdle = false;
    entry.lastKernelPausedAtMs = null;
    entry.consecutiveIdleProbes = 0;
    if (entry.kernelActionReason === 'paused_idle') {
      entry.kernelActionReason = null;
    }
  }

  private parseTimestampMs(raw: string | null | undefined): number | null {
    if (!raw || typeof raw !== 'string') return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }

  private resolveExpiresAtMs(tokenExpiresInSeconds: number | undefined, nowMs: number): number | null {
    if (typeof tokenExpiresInSeconds === 'number' && Number.isFinite(tokenExpiresInSeconds) && tokenExpiresInSeconds > 0) {
      return nowMs + tokenExpiresInSeconds * 1000;
    }
    return null;
  }

  private createEntry(params: {
    endpoint: string;
    accountId: string;
    isGhost: boolean;
    leaseState?: 'ready' | 'in_use';
    leaseKeepAlive?: boolean;
    runtimeName?: string;
    enabled: boolean;
    tokenExpiresAtMs: number | null;
    nowMs: number;
  }): TrackedEntry {
    return {
      endpoint: params.endpoint,
      accountId: params.accountId,
      isGhost: params.isGhost,
      leaseState: params.leaseState,
      leaseKeepAlive: params.leaseKeepAlive,
      ...(params.runtimeName ? { runtimeName: params.runtimeName } : {}),
      enabled: params.enabled,
      inFlight: false,
      lastAttemptAtMs: null,
      lastSuccessAtMs: null,
      lastError: null,
      consecutiveFailures: 0,
      consecutiveNotFound: 0,
      authError: false,
      tokenExpiresAtMs: params.tokenExpiresAtMs,
      trackedSinceMs: params.nowMs,
      lastTokenRefreshAttemptAtMs: null,
      lastTokenRefreshSuccessAtMs: null,
      tokenRefreshInFlight: false,
      kernelInFlight: false,
      lastKernelAttemptAtMs: null,
      lastKernelPingAtMs: null,
      kernelActionReason: null,
      kernelPausedIdle: false,
      lastKernelPausedAtMs: null,
      consecutiveIdleProbes: 0,
    };
  }

  recordTokenFreshness(endpoint: string, tokenExpiresInSeconds?: number): void {
    const entry = this.entries.get(endpoint.trim());
    if (!entry) return;
    const nowMs = this.now();
    entry.lastTokenRefreshSuccessAtMs = nowMs;
    const nextExp = this.resolveExpiresAtMs(tokenExpiresInSeconds, nowMs);
    if (nextExp !== null) {
      entry.tokenExpiresAtMs = nextExp;
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.abortController = new AbortController();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    this.timer.unref?.();
    void this.hydrateFromStore();
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  private readPersistedStateSafe(): PersistedKeepAliveState | null {
    const storeAny = this.store as Partial<PluginStore>;
    if (typeof storeAny.readKeepAliveStateSync !== 'function') {
      return null;
    }
    try {
      return storeAny.readKeepAliveStateSync();
    } catch {
      return null;
    }
  }

  isExternalDaemonHealthy(nowMs = this.now()): {
    healthy: boolean;
    daemon: PersistedKeepAliveDaemonInfo | null;
    state: PersistedKeepAliveState | null;
  } {
    if (this.isDaemonProcess) {
      return { healthy: false, daemon: null, state: null };
    }
    const state = this.readPersistedStateSafe();
    const daemon = state?.daemon ?? null;
    if (!state || !daemon || daemon.pid === process.pid) {
      return { healthy: false, daemon: null, state };
    }
    if (state.stopRequestedAt) {
      const stopMs = this.parseTimestampMs(state.stopRequestedAt);
      const startedMs = this.parseTimestampMs(daemon.startedAt);
      if (stopMs !== null && (startedMs === null || stopMs >= startedMs)) {
        return { healthy: false, daemon, state };
      }
    }
    const updatedMs = this.parseTimestampMs(daemon.updatedAt);
    if (updatedMs === null || nowMs - updatedMs > this.daemonHealthyStaleMs) {
      return { healthy: false, daemon, state };
    }
    if (!this.isPidAliveFn(daemon.pid)) {
      return { healthy: false, daemon, state };
    }
    return { healthy: true, daemon, state };
  }

  private maybeEnsureDaemon(force = false): void {
    if (this.isDaemonProcess || !this.started || !this.persistentKeepAlive || !this.ensureDaemonFn) {
      return;
    }
    if (!this.hasEnabledEntries()) {
      return;
    }
    const nowMs = this.now();
    if (this.daemonEnsureInFlight) return;
    if (!force && this.lastDaemonEnsureAtMs !== null && nowMs - this.lastDaemonEnsureAtMs < DAEMON_ENSURE_DEBOUNCE_MS) {
      return;
    }
    const ext = this.isExternalDaemonHealthy(nowMs);
    if (ext.healthy) {
      return;
    }

    this.daemonEnsureInFlight = true;
    this.lastDaemonEnsureAtMs = nowMs;
    Promise.resolve()
      .then(() => this.ensureDaemonFn?.())
      .catch(() => {
        // Ignore background daemon launch failures; in-process KeepAliveManager remains active fallback
      })
      .finally(() => {
        this.daemonEnsureInFlight = false;
      });
  }

  private maxNullableMs(a: number | null, b: number | null): number | null {
    if (a === null) return b;
    if (b === null) return a;
    return Math.max(a, b);
  }

  private toPersistedEndpointStatus(entry: TrackedEntry, nowIso: string): PersistedKeepAliveEndpointStatus {
    return {
      endpoint: entry.endpoint,
      accountId: entry.accountId,
      isGhost: entry.isGhost,
      ...(entry.leaseState ? { leaseState: entry.leaseState } : {}),
      enabled: entry.enabled,
      lastHeartbeatAt: entry.lastSuccessAtMs !== null ? new Date(entry.lastSuccessAtMs).toISOString() : null,
      lastAttemptAt: entry.lastAttemptAtMs !== null ? new Date(entry.lastAttemptAtMs).toISOString() : null,
      lastError: entry.lastError ? scrubProxyCredentialsFromText(entry.lastError) : null,
      consecutiveFailures: entry.consecutiveFailures,
      lastTokenRefreshAt:
        entry.lastTokenRefreshSuccessAtMs !== null
          ? new Date(entry.lastTokenRefreshSuccessAtMs).toISOString()
          : null,
      lastKernelPingAt: entry.lastKernelPingAtMs !== null ? new Date(entry.lastKernelPingAtMs).toISOString() : null,
      kernelActionReason: entry.kernelActionReason ? scrubProxyCredentialsFromText(entry.kernelActionReason) : null,
      kernelPausedIdle: entry.kernelPausedIdle,
      consecutiveIdleProbes: entry.consecutiveIdleProbes,
      updatedAt: nowIso,
    };
  }

  async persistStateToStore(options?: { pruneUntracked?: boolean }): Promise<void> {
    const storeAny = this.store as Partial<PluginStore>;
    if (typeof storeAny.mutateKeepAliveState !== 'function') {
      return;
    }
    const nowIso = new Date(this.now()).toISOString();
    await storeAny.mutateKeepAliveState((current) => {
      const nextEndpoints: Record<string, PersistedKeepAliveEndpointStatus> = options?.pruneUntracked
        ? {}
        : { ...current.endpoints };
      for (const entry of this.entries.values()) {
        const prev = current.endpoints[entry.endpoint];
        const candidate = this.toPersistedEndpointStatus(entry, nowIso);
        if (prev && !this.isDaemonProcess) {
          const prevHb = this.parseTimestampMs(prev.lastHeartbeatAt);
          const nextHb = this.parseTimestampMs(candidate.lastHeartbeatAt);
          const mergedHb = this.maxNullableMs(prevHb, nextHb);
          if (mergedHb !== null) {
            candidate.lastHeartbeatAt = new Date(mergedHb).toISOString();
          }
          const prevRef = this.parseTimestampMs(prev.lastTokenRefreshAt);
          const nextRef = this.parseTimestampMs(candidate.lastTokenRefreshAt);
          const mergedRef = this.maxNullableMs(prevRef, nextRef);
          if (mergedRef !== null) {
            candidate.lastTokenRefreshAt = new Date(mergedRef).toISOString();
          }
          const prevKern = this.parseTimestampMs(prev.lastKernelPingAt);
          const nextKern = this.parseTimestampMs(candidate.lastKernelPingAt);
          const mergedKern = this.maxNullableMs(prevKern, nextKern);
          if (mergedKern !== null) {
            candidate.lastKernelPingAt = new Date(mergedKern).toISOString();
          }
        }
        nextEndpoints[entry.endpoint] = candidate;
      }
      return {
        next: {
          ...current,
          endpoints: nextEndpoints,
          updatedAt: nowIso,
        },
        result: undefined,
      };
    });
  }

  private computeDiskFingerprint(): string | null {
    const storeAny = this.store as Partial<PluginStore>;
    const dataDir = storeAny.dataDir;
    if (!dataDir || typeof dataDir !== 'string') {
      return null;
    }
    const statPart = (filePath: string): string => {
      try {
        const st = fs.statSync(filePath);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return 'missing';
      }
    };
    const configPath = storeAny.configPath || path.join(dataDir, 'config.json');
    const leasesPath = storeAny.leasesPath || path.join(dataDir, 'leases.json');
    const accountsDir = storeAny.accountsDir || path.join(dataDir, 'accounts');

    let accountsPart = 'missing';
    try {
      const names = fs.readdirSync(accountsDir).sort();
      accountsPart = names
        .map((name) => {
          const entryDir = path.join(accountsDir, name);
          const metaPath = path.join(entryDir, 'meta.json');
          try {
            const st = fs.statSync(metaPath);
            return `${name}:${st.mtimeMs}:${st.size}`;
          } catch {
            try {
              const dirSt = fs.statSync(entryDir);
              return `${name}:d:${dirSt.mtimeMs}:${dirSt.size}`;
            } catch {
              return `${name}:missing`;
            }
          }
        })
        .join(',');
    } catch {
      accountsPart = 'missing';
    }

    return `${statPart(configPath)}|${statPart(leasesPath)}|${accountsPart}`;
  }

  private async syncFromDiskIfChanged(): Promise<void> {
    if (!this.hydrated) return;
    const fp = this.computeDiskFingerprint();
    if (!fp || fp === this.lastDiskFingerprint) return;

    try {
      const storeAny = this.store as Partial<PluginStore>;
      const runtimeSessionsPromise: Promise<Record<string, { tokenExpiresAt?: string; runtimeName?: string }>> =
        typeof storeAny.listRuntimeSessions === 'function'
          ? storeAny
              .listRuntimeSessions()
              .catch(() => ({} as Record<string, { tokenExpiresAt?: string; runtimeName?: string }>))
          : Promise.resolve({});
      const [config, leases, accounts, runtimeSessions] = await Promise.all([
        this.store.getConfig(),
        this.store.getLeases(),
        this.store.listAccounts(),
        runtimeSessionsPromise,
      ]);

      this.lastDiskFingerprint = fp;
      this.defaultKeepAlive = config.defaultKeepAlive;
      this.persistentKeepAlive = config.persistentKeepAlive ?? true;
      this.kernelKeepAlive = config.kernelKeepAlive ?? true;

      const persistedState = this.readPersistedStateSafe();
      const activeAccountById = new Map(accounts.filter((a) => !a.frozen).map((a) => [a.id, a]));
      const legacyMapCache = new Map<string, Record<string, LegacySessionRecord>>();
      const nowMs = this.now();

      for (const [endpoint, entry] of this.entries.entries()) {
        const lease = leases[endpoint];
        if (!lease || !activeAccountById.has(entry.accountId)) {
          this.entries.delete(endpoint);
          continue;
        }
        const leaseAccountId = lease.accountId?.trim();
        if (leaseAccountId && !activeAccountById.has(leaseAccountId)) {
          this.entries.delete(endpoint);
          continue;
        }
        if (leaseAccountId) {
          entry.accountId = leaseAccountId;
        }
        const nextRuntimeName = runtimeSessions[endpoint]?.runtimeName || lease.runtimeName;
        if (nextRuntimeName) {
          entry.runtimeName = nextRuntimeName;
        }
        const isGhost = !Boolean(lease.state || lease.sessionName || lease.owner);
        const leaseState: 'ready' | 'in_use' = lease.state === 'ready' ? 'ready' : 'in_use';
        const wasDisabled = !entry.enabled;
        const prevLeaseState = entry.leaseState;
        entry.isGhost = isGhost;
        entry.leaseState = leaseState;
        entry.leaseKeepAlive = lease.keepAliveEnabled;
        entry.enabled = resolveEffectiveKeepAlive({
          isGhost,
          leaseKeepAlive: lease.keepAliveEnabled,
          defaultKeepAlive: this.defaultKeepAlive,
        });
        if (wasDisabled && entry.enabled) {
          entry.lastError = null;
          entry.consecutiveFailures = 0;
          entry.consecutiveNotFound = 0;
          entry.authError = false;
          this.resetKernelIdlePause(entry, true);
        }
        if (prevLeaseState !== entry.leaseState && entry.leaseState === 'in_use') {
          this.resetKernelIdlePause(entry, true);
        }
      }

      for (const [endpoint, lease] of Object.entries(leases)) {
        const accountId = lease?.accountId?.trim();
        if (!accountId || this.entries.has(endpoint)) continue;
        const meta = activeAccountById.get(accountId);
        if (!meta) continue;
        const isGhost = !Boolean(lease.state || lease.sessionName || lease.owner);
        const leaseState: 'ready' | 'in_use' = lease.state === 'ready' ? 'ready' : 'in_use';
        const enabled = resolveEffectiveKeepAlive({
          isGhost,
          leaseKeepAlive: lease.keepAliveEnabled,
          defaultKeepAlive: this.defaultKeepAlive,
        });

        let tokenExpiresAtMs: number | null = null;
        if (meta.legacySessionsPath) {
          let legacyMap = legacyMapCache.get(accountId);
          if (!legacyMap) {
            legacyMap = readLegacySessionMap(meta.legacySessionsPath);
            legacyMapCache.set(accountId, legacyMap);
          }
          const expIso = legacyMap[endpoint]?.token_expires_at;
          if (expIso) {
            const parsed = Date.parse(expIso);
            if (Number.isFinite(parsed)) {
              tokenExpiresAtMs = parsed;
            }
          }
        }
        const rtSessionExp = runtimeSessions[endpoint]?.tokenExpiresAt;
        if (tokenExpiresAtMs === null && rtSessionExp) {
          const parsed = Date.parse(rtSessionExp);
          if (Number.isFinite(parsed)) {
            tokenExpiresAtMs = parsed;
          }
        }

        const entry = this.createEntry({
          endpoint,
          accountId,
          isGhost,
          leaseState,
          leaseKeepAlive: lease.keepAliveEnabled,
          runtimeName: runtimeSessions[endpoint]?.runtimeName || lease.runtimeName,
          enabled,
          tokenExpiresAtMs,
          nowMs,
        });
        const persisted = persistedState?.endpoints[endpoint];
        if (persisted && persisted.accountId === accountId) {
          entry.lastKernelPingAtMs = this.parseTimestampMs(persisted.lastKernelPingAt);
          entry.kernelActionReason = persisted.kernelActionReason;
          entry.kernelPausedIdle = Boolean(persisted.kernelPausedIdle);
          if (entry.kernelPausedIdle && entry.lastKernelPingAtMs !== null) {
            entry.lastKernelPausedAtMs = entry.lastKernelPingAtMs;
          }
          entry.consecutiveIdleProbes = persisted.consecutiveIdleProbes;
          const persistedTokenRef = this.parseTimestampMs(persisted.lastTokenRefreshAt);
          if (persistedTokenRef !== null) {
            entry.lastTokenRefreshSuccessAtMs = persistedTokenRef;
          }
        }
        this.entries.set(endpoint, entry);
      }
    } catch {
      // ignore transient disk read failures; next tick will retry
    }
  }

  async hydrateFromStore(): Promise<void> {
    try {
      const fpBefore = this.computeDiskFingerprint();
      const storeAny = this.store as Partial<PluginStore>;
      const runtimeSessionsPromise: Promise<Record<string, { tokenExpiresAt?: string; runtimeName?: string }>> =
        typeof storeAny.listRuntimeSessions === 'function'
          ? storeAny
              .listRuntimeSessions()
              .catch(() => ({} as Record<string, { tokenExpiresAt?: string; runtimeName?: string }>))
          : Promise.resolve({});
      const [config, leases, accounts, runtimeSessions] = await Promise.all([
        this.store.getConfig(),
        this.store.getLeases(),
        this.store.listAccounts(),
        runtimeSessionsPromise,
      ]);
      this.defaultKeepAlive = config.defaultKeepAlive;
      this.persistentKeepAlive = config.persistentKeepAlive ?? true;
      this.kernelKeepAlive = config.kernelKeepAlive ?? true;
      const persistedState = this.readPersistedStateSafe();
      const activeAccountById = new Map(accounts.filter((a) => !a.frozen).map((a) => [a.id, a]));
      const legacyMapCache = new Map<string, Record<string, LegacySessionRecord>>();
      const nowMs = this.now();

      for (const [endpoint, lease] of Object.entries(leases)) {
        const accountId = lease?.accountId?.trim();
        if (!accountId || this.entries.has(endpoint)) continue;
        const meta = activeAccountById.get(accountId);
        if (!meta) continue;
        const isGhost = !Boolean(lease.state || lease.sessionName || lease.owner);
        const leaseState: 'ready' | 'in_use' = lease.state === 'ready' ? 'ready' : 'in_use';
        const enabled = resolveEffectiveKeepAlive({
          isGhost,
          leaseKeepAlive: lease.keepAliveEnabled,
          defaultKeepAlive: this.defaultKeepAlive,
        });

        let tokenExpiresAtMs: number | null = null;
        if (meta.legacySessionsPath) {
          let legacyMap = legacyMapCache.get(accountId);
          if (!legacyMap) {
            legacyMap = readLegacySessionMap(meta.legacySessionsPath);
            legacyMapCache.set(accountId, legacyMap);
          }
          const expIso = legacyMap[endpoint]?.token_expires_at;
          if (expIso) {
            const parsed = Date.parse(expIso);
            if (Number.isFinite(parsed)) {
              tokenExpiresAtMs = parsed;
            }
          }
        }
        const rtSessionExp = runtimeSessions[endpoint]?.tokenExpiresAt;
        if (tokenExpiresAtMs === null && rtSessionExp) {
          const parsed = Date.parse(rtSessionExp);
          if (Number.isFinite(parsed)) {
            tokenExpiresAtMs = parsed;
          }
        }

        const entry = this.createEntry({
          endpoint,
          accountId,
          isGhost,
          leaseState,
          leaseKeepAlive: lease.keepAliveEnabled,
          runtimeName: runtimeSessions[endpoint]?.runtimeName || lease.runtimeName,
          enabled,
          tokenExpiresAtMs,
          nowMs,
        });
        const persisted = persistedState?.endpoints[endpoint];
        if (persisted && persisted.accountId === accountId) {
          entry.lastKernelPingAtMs = this.parseTimestampMs(persisted.lastKernelPingAt);
          entry.kernelActionReason = persisted.kernelActionReason;
          entry.kernelPausedIdle = Boolean(persisted.kernelPausedIdle);
          if (entry.kernelPausedIdle && entry.lastKernelPingAtMs !== null) {
            entry.lastKernelPausedAtMs = entry.lastKernelPingAtMs;
          }
          entry.consecutiveIdleProbes = persisted.consecutiveIdleProbes;
          const persistedTokenRef = this.parseTimestampMs(persisted.lastTokenRefreshAt);
          if (persistedTokenRef !== null) {
            entry.lastTokenRefreshSuccessAtMs = persistedTokenRef;
          }
        }
        this.entries.set(endpoint, entry);
      }

      this.hydrated = true;
      this.lastDiskFingerprint = fpBefore;

      if (this.started) {
        this.maybeEnsureDaemon();
        void this.tick();
      }
    } catch {
      // ignore hydration errors on startup; next dashboard sync will populate runtimes
    }
  }

  syncAccountRuntimes(
    accountId: string,
    runtimes: ObservedKeepAliveRuntime[],
    defaultKeepAlive: boolean
  ): void {
    this.defaultKeepAlive = defaultKeepAlive;
    const activeSet = new Set(runtimes.map((r) => r.endpoint));
    const nowMs = this.now();

    for (const [endpoint, entry] of this.entries.entries()) {
      if (entry.accountId === accountId && !activeSet.has(endpoint)) {
        this.entries.delete(endpoint);
      }
    }

    for (const rt of runtimes) {
      const nextEnabled = resolveEffectiveKeepAlive({
        isGhost: rt.isGhost,
        leaseKeepAlive: rt.leaseKeepAlive,
        defaultKeepAlive,
      });
      const nextExpiresAtMs = this.resolveExpiresAtMs(rt.tokenExpiresInSeconds, nowMs);
      const existing = this.entries.get(rt.endpoint);
      if (existing) {
        const wasDisabled = !existing.enabled;
        const prevLeaseState = existing.leaseState;
        existing.accountId = rt.accountId;
        existing.isGhost = rt.isGhost;
        if (rt.leaseState) {
          existing.leaseState = rt.leaseState;
        }
        existing.leaseKeepAlive = rt.leaseKeepAlive;
        if (rt.runtimeName) {
          existing.runtimeName = rt.runtimeName;
        }
        existing.enabled = nextEnabled;
        existing.consecutiveNotFound = 0;
        if (nextExpiresAtMs !== null) {
          if (
            existing.tokenExpiresAtMs === null ||
            (rt.tokenRefreshed && nextExpiresAtMs > existing.tokenExpiresAtMs)
          ) {
            existing.tokenExpiresAtMs = nextExpiresAtMs;
            if (rt.tokenRefreshed) {
              existing.lastTokenRefreshSuccessAtMs = nowMs;
            }
          }
        }
        if (prevLeaseState !== existing.leaseState && existing.leaseState === 'in_use') {
          this.resetKernelIdlePause(existing, true);
        }

        if (nextEnabled && (wasDisabled || existing.lastAttemptAtMs === null)) {
          if (wasDisabled) {
            existing.lastError = null;
            existing.authError = false;
            existing.consecutiveFailures = 0;
            this.resetKernelIdlePause(existing, true);
          }
          if (this.started && !this.isExternalDaemonHealthy(nowMs).healthy) {
            void this.pingEndpoint(rt.endpoint);
          }
        }
      } else {
        const created = this.createEntry({
          endpoint: rt.endpoint,
          accountId: rt.accountId,
          isGhost: rt.isGhost,
          leaseState: rt.leaseState,
          leaseKeepAlive: rt.leaseKeepAlive,
          runtimeName: rt.runtimeName,
          enabled: nextEnabled,
          tokenExpiresAtMs: nextExpiresAtMs,
          nowMs,
        });
        if (rt.tokenRefreshed && nextExpiresAtMs !== null) {
          created.lastTokenRefreshSuccessAtMs = nowMs;
        }
        this.entries.set(rt.endpoint, created);
        if (nextEnabled && this.started && !this.isExternalDaemonHealthy(nowMs).healthy) {
          void this.pingEndpoint(rt.endpoint);
        }
      }
    }
    this.maybeEnsureDaemon();
  }

  async onLeaseUpdated(params: {
    endpoint: string;
    accountId: string;
    isGhost: boolean;
    leaseState?: 'ready' | 'in_use';
    leaseKeepAlive?: boolean;
    runtimeName?: string;
    tokenExpiresInSeconds?: number;
  }): Promise<void> {
    let defaultKeepAlive = this.defaultKeepAlive;
    try {
      const cfg = await this.store.getConfig();
      defaultKeepAlive = cfg.defaultKeepAlive;
      this.defaultKeepAlive = defaultKeepAlive;
      this.persistentKeepAlive = cfg.persistentKeepAlive ?? true;
      this.kernelKeepAlive = cfg.kernelKeepAlive ?? true;
    } catch {
      // fall back to cached defaultKeepAlive
    }

    const nowMs = this.now();
    const nextEnabled = resolveEffectiveKeepAlive({
      isGhost: params.isGhost,
      leaseKeepAlive: params.leaseKeepAlive,
      defaultKeepAlive,
    });
    const nextExpiresAtMs = this.resolveExpiresAtMs(params.tokenExpiresInSeconds, nowMs);
    const existing = this.entries.get(params.endpoint);
    if (existing) {
      const wasDisabled = !existing.enabled;
      const prevLeaseState = existing.leaseState;
      existing.accountId = params.accountId;
      existing.isGhost = params.isGhost;
      if (params.leaseState) {
        existing.leaseState = params.leaseState;
      }
      existing.leaseKeepAlive = params.leaseKeepAlive;
      if (params.runtimeName) {
        existing.runtimeName = params.runtimeName;
      }
      existing.enabled = nextEnabled;
      existing.consecutiveNotFound = 0;
      if (nextExpiresAtMs !== null) {
        existing.tokenExpiresAtMs = nextExpiresAtMs;
      }
      if (prevLeaseState !== existing.leaseState && existing.leaseState === 'in_use') {
        this.resetKernelIdlePause(existing, true);
      }
      if (nextEnabled && (wasDisabled || existing.lastAttemptAtMs === null)) {
        if (wasDisabled) {
          existing.lastError = null;
          existing.authError = false;
          existing.consecutiveFailures = 0;
          this.resetKernelIdlePause(existing, true);
        }
        if (this.started && !this.isExternalDaemonHealthy(nowMs).healthy) {
          void this.pingEndpoint(params.endpoint);
        }
      }
      this.maybeEnsureDaemon(nextEnabled);
      return;
    }

    this.entries.set(
      params.endpoint,
      this.createEntry({
        endpoint: params.endpoint,
        accountId: params.accountId,
        isGhost: params.isGhost,
        leaseState: params.leaseState,
        leaseKeepAlive: params.leaseKeepAlive,
        runtimeName: params.runtimeName,
        enabled: nextEnabled,
        tokenExpiresAtMs: nextExpiresAtMs,
        nowMs,
      })
    );
    if (nextEnabled && this.started && !this.isExternalDaemonHealthy(nowMs).healthy) {
      void this.pingEndpoint(params.endpoint);
    }
    this.maybeEnsureDaemon(nextEnabled);
  }

  setEndpointEnabled(
    endpoint: string,
    accountId: string | undefined,
    enabled: boolean,
    options?: { isGhost?: boolean; leaseState?: 'ready' | 'in_use' }
  ): void {
    const cleanEndpoint = endpoint.trim();
    if (!cleanEndpoint) return;
    const cleanAccount = accountId?.trim();
    const existing = this.entries.get(cleanEndpoint);

    if (existing) {
      if (cleanAccount) {
        existing.accountId = cleanAccount;
      }
      if (typeof options?.isGhost === 'boolean') {
        existing.isGhost = options.isGhost;
      }
      if (options?.leaseState) {
        existing.leaseState = options.leaseState;
      }
      existing.leaseKeepAlive = enabled;
      existing.enabled = enabled;
      existing.lastError = null;
      existing.consecutiveFailures = 0;
      existing.consecutiveNotFound = 0;
      existing.authError = false;
      this.resetKernelIdlePause(existing, true);
      if (enabled) {
        this.maybeEnsureDaemon(true);
        if (this.started) {
          void this.pingEndpoint(cleanEndpoint);
        }
      }
      return;
    }

    if (!cleanAccount) return;

    this.entries.set(
      cleanEndpoint,
      this.createEntry({
        endpoint: cleanEndpoint,
        accountId: cleanAccount,
        isGhost: Boolean(options?.isGhost),
        leaseState: options?.leaseState,
        leaseKeepAlive: enabled,
        enabled,
        tokenExpiresAtMs: null,
        nowMs: this.now(),
      })
    );
    if (enabled) {
      this.maybeEnsureDaemon(true);
      if (this.started) {
        void this.pingEndpoint(cleanEndpoint);
      }
    }
  }

  applyConfig(patch: {
    defaultKeepAlive?: boolean;
    persistentKeepAlive?: boolean;
    kernelKeepAlive?: boolean;
  }): void {
    if (typeof patch.persistentKeepAlive === 'boolean') {
      this.persistentKeepAlive = patch.persistentKeepAlive;
    }
    if (typeof patch.kernelKeepAlive === 'boolean') {
      this.kernelKeepAlive = patch.kernelKeepAlive;
    }
    if (typeof patch.defaultKeepAlive === 'boolean') {
      this.applyDefaultKeepAlive(patch.defaultKeepAlive);
    } else if (this.persistentKeepAlive) {
      this.maybeEnsureDaemon(true);
    }
  }

  applyDefaultKeepAlive(defaultKeepAlive: boolean): void {
    this.defaultKeepAlive = defaultKeepAlive;
    for (const entry of this.entries.values()) {
      const wasDisabled = !entry.enabled;
      const nextEnabled = resolveEffectiveKeepAlive({
        isGhost: entry.isGhost,
        leaseKeepAlive: entry.leaseKeepAlive,
        defaultKeepAlive,
      });
      entry.enabled = nextEnabled;
      if (wasDisabled && nextEnabled) {
        entry.lastError = null;
        entry.consecutiveFailures = 0;
        entry.consecutiveNotFound = 0;
        entry.authError = false;
        this.resetKernelIdlePause(entry, true);
        if (this.started && !this.isExternalDaemonHealthy().healthy) {
          void this.pingEndpoint(entry.endpoint);
        }
      }
    }
    this.maybeEnsureDaemon();
  }

  untrackEndpoint(endpoint: string): void {
    this.entries.delete(endpoint);
  }

  untrackAccount(accountId: string): void {
    const cleanId = accountId.trim();
    if (!cleanId) return;
    for (const [endpoint, entry] of this.entries.entries()) {
      if (entry.accountId === cleanId) {
        this.entries.delete(endpoint);
      }
    }
  }

  private getDueIntervalMs(entry: TrackedEntry): number {
    if (entry.authError) return this.authBackoffIntervalMs;
    if (entry.consecutiveFailures >= 3) return this.backoffIntervalMs;
    return this.intervalMs;
  }

  private isTokenRefreshDue(entry: TrackedEntry, nowMs: number): boolean {
    if (typeof (this.api as Partial<ColabApiClient>).refreshRuntimeProxyToken !== 'function') {
      return false;
    }
    if (entry.isGhost || !entry.enabled || entry.authError || entry.tokenRefreshInFlight) {
      return false;
    }
    if (
      entry.lastTokenRefreshAttemptAtMs !== null &&
      nowMs - entry.lastTokenRefreshAttemptAtMs < this.tokenRefreshMinRetryMs
    ) {
      return false;
    }
    if (entry.tokenExpiresAtMs !== null) {
      return entry.tokenExpiresAtMs - nowMs <= this.tokenRefreshLeadMs;
    }
    const anchorMs = entry.lastTokenRefreshSuccessAtMs ?? entry.trackedSinceMs;
    return nowMs - anchorMs >= this.tokenRefreshFallbackIntervalMs;
  }

  private async refreshTokenForEndpoint(endpoint: string): Promise<void> {
    if (typeof (this.api as Partial<ColabApiClient>).refreshRuntimeProxyToken !== 'function') {
      return;
    }
    const entry = this.entries.get(endpoint);
    if (!entry || entry.isGhost || !entry.enabled || entry.authError || entry.tokenRefreshInFlight) {
      return;
    }

    entry.tokenRefreshInFlight = true;
    entry.lastTokenRefreshAttemptAtMs = this.now();

    try {
      let runtimeNameHint = entry.runtimeName;
      if (!runtimeNameHint) {
        const storeAny = this.store as Partial<PluginStore>;
        if (typeof storeAny.getRuntimeSession === 'function') {
          const existingSession = await storeAny.getRuntimeSession(endpoint).catch(() => null);
          runtimeNameHint = existingSession?.runtimeName;
        }
        if (!runtimeNameHint && typeof storeAny.getLeases === 'function') {
          const existingLeases = await storeAny
            .getLeases()
            .catch(() => ({} as Record<string, { runtimeName?: string }>));
          runtimeNameHint = existingLeases[endpoint]?.runtimeName;
        }
      }
      const refreshed = runtimeNameHint
        ? await this.api.refreshRuntimeProxyToken(entry.accountId, entry.endpoint, runtimeNameHint)
        : await this.api.refreshRuntimeProxyToken(entry.accountId, entry.endpoint);
      const current = this.entries.get(endpoint);
      if (!current || current !== entry || !refreshed) {
        return;
      }

      const resolvedRuntimeName = refreshed.runtimeName || runtimeNameHint;
      if (resolvedRuntimeName) {
        current.runtimeName = resolvedRuntimeName;
      }

      const doneMs = this.now();
      current.lastTokenRefreshSuccessAtMs = doneMs;
      current.tokenExpiresAtMs =
        refreshed.tokenExpiresInSeconds > 0
          ? doneMs + refreshed.tokenExpiresInSeconds * 1000
          : doneMs + 3600_000;

      await this.store
        .upsertRuntimeSession(endpoint, {
          accountId: entry.accountId,
          proxyUrl: refreshed.proxyUrl,
          proxyToken: refreshed.proxyToken,
          tokenExpiresAt: new Date(current.tokenExpiresAtMs).toISOString(),
          ...(resolvedRuntimeName ? { runtimeName: resolvedRuntimeName } : {}),
        })
        .catch(() => {});

      const meta = await this.store.getAccountMeta(entry.accountId).catch(() => null);
      if (meta?.legacySessionsPath) {
        const leases = await this.store.getLeases().catch(() => ({} as Record<string, { sessionName?: string; accelerator?: string; machineShape?: 'High-RAM' | 'Standard' }>));
        const lease = leases[entry.endpoint];
        await refreshLegacySessionTokenAsync(meta.legacySessionsPath, {
          endpoint: refreshed.endpoint,
          token: refreshed.proxyToken,
          url: refreshed.proxyUrl,
          tokenExpiresInSeconds: refreshed.tokenExpiresInSeconds,
          sessionName: lease?.sessionName,
          accelerator: refreshed.accelerator || lease?.accelerator,
          machineShape:
            refreshed.machineShape !== undefined
              ? formatShapeLabel(refreshed.machineShape)
              : lease?.machineShape,
        }).catch(() => false);
      }
    } catch (err) {
      const current = this.entries.get(endpoint);
      if (current && current === entry) {
        const msg = err instanceof Error ? err.message : String(err || '');
        if (isAuthFailureMessage(msg)) {
          current.authError = true;
        }
      }
    } finally {
      entry.tokenRefreshInFlight = false;
    }
  }

  private isKernelEligible(entry: TrackedEntry): boolean {
    if (!this.kernelKeepAlive || !this.kernelBridge) return false;
    return !(
      entry.isGhost ||
      !entry.enabled ||
      entry.leaseState === 'ready' ||
      entry.authError ||
      entry.kernelInFlight
    );
  }

  private isInKernelCooldown(entry: TrackedEntry, nowMs: number): boolean {
    return entry.lastKernelPingAtMs !== null && nowMs - entry.lastKernelPingAtMs < this.kernelIntervalMs;
  }

  private isKernelInspectDue(entry: TrackedEntry, nowMs: number): boolean {
    if (!this.isKernelEligible(entry)) return false;
    if (this.isInKernelCooldown(entry, nowMs)) {
      return false;
    }
    const inspectIntervalMs = entry.kernelPausedIdle
      ? this.kernelIdleRecheckIntervalMs
      : this.kernelInspectIntervalMs;
    const lastCheckMs = entry.lastKernelAttemptAtMs ?? (entry.kernelPausedIdle ? entry.lastKernelPingAtMs : null);
    if (lastCheckMs === null) {
      return true;
    }
    return nowMs - lastCheckMs >= inspectIntervalMs;
  }

  private async collectActiveTaskEndpoints(nowMs: number): Promise<Set<string>> {
    const active = new Set<string>();
    const storeAny = this.store as Partial<PluginStore>;
    if (typeof storeAny.listTasks !== 'function') {
      return active;
    }
    try {
      const tasks = await storeAny.listTasks();
      for (const task of tasks) {
        if (task.status !== 'running') continue;
        const updatedMs = this.parseTimestampMs(task.updatedAt);
        const finishMs = this.parseTimestampMs(effectiveFinishAt(task));
        const isFresh = updatedMs !== null && nowMs - updatedMs <= 15 * 60_000;
        const withinEta = finishMs !== null && finishMs > nowMs;
        if (!isFresh && !withinEta) continue;
        for (const ep of getActiveTaskBoundEndpoints(task)) {
          active.add(ep);
        }
      }
    } catch {
      // ignore task read failure
    }
    return active;
  }

  private async runKernelCheckForEndpoint(
    endpoint: string,
    activeTaskEndpoints: Set<string>
  ): Promise<void> {
    const entry = this.entries.get(endpoint);
    if (
      !entry ||
      !this.kernelKeepAlive ||
      !this.kernelBridge ||
      entry.isGhost ||
      !entry.enabled ||
      entry.leaseState === 'ready' ||
      entry.authError ||
      entry.kernelInFlight
    ) {
      return;
    }

    entry.kernelInFlight = true;
    entry.lastKernelAttemptAtMs = this.now();
    const signal = this.abortController?.signal;

    try {
      const inspection = await this.kernelBridge.inspectRuntimeForKeepAlive(endpoint, signal);
      const current = this.entries.get(endpoint);
      if (!current || current !== entry || signal?.aborted) {
        return;
      }

      const checkNowMs = this.now();
      const decision = decideKernelHeartbeat({
        enabled: current.enabled,
        isGhost: current.isGhost,
        leaseState: current.leaseState,
        kernelKeepAlive: this.kernelKeepAlive,
        lastKernelPingAtMs: current.lastKernelPingAtMs,
        kernelPausedIdle: current.kernelPausedIdle,
        lastKernelPausedAtMs: current.lastKernelPausedAtMs,
        consecutiveIdleProbes: current.consecutiveIdleProbes,
        resources: inspection.resources,
        kernels: inspection.kernels,
        hasShellKernel: inspection.hasShellKernel,
        proxyReady: inspection.proxyReady,
        hasActiveTask: activeTaskEndpoints.has(endpoint),
        nowMs: checkNowMs,
        kernelIntervalMs: this.kernelIntervalMs,
        kernelActivityFreshMs: this.kernelActivityFreshMs,
        idlePauseThreshold: this.kernelIdlePauseProbes,
      });

      if (decision.resetIdle) {
        current.consecutiveIdleProbes = 0;
        current.kernelPausedIdle = false;
        current.lastKernelPausedAtMs = null;
      }

      if (decision.action === 'skip') {
        current.kernelActionReason = decision.reason;
        return;
      }

      const execRes = await this.kernelBridge.runShellKeepAlive(endpoint, decision.action);
      const after = this.entries.get(endpoint);
      if (!after || after !== entry) {
        return;
      }

      const doneMs = this.now();
      if (!execRes.ok) {
        after.kernelActionReason = scrubProxyCredentialsFromText(
          execRes.error || `kernel_${decision.action}_failed`
        );
        return;
      }

      after.lastKernelPingAtMs = doneMs;
      if (decision.action === 'noop') {
        after.consecutiveIdleProbes = 0;
        after.kernelPausedIdle = false;
        after.lastKernelPausedAtMs = null;
        after.kernelActionReason = `noop:${decision.reason}`;
        return;
      }

      if (execRes.active) {
        after.consecutiveIdleProbes = 0;
        after.kernelPausedIdle = false;
        after.lastKernelPausedAtMs = null;
        after.kernelActionReason = 'probe:active';
      } else {
        after.consecutiveIdleProbes += 1;
        if (after.consecutiveIdleProbes >= this.kernelIdlePauseProbes) {
          after.kernelPausedIdle = true;
          after.lastKernelPausedAtMs = doneMs;
          after.kernelActionReason = 'paused_idle';
        } else {
          after.kernelActionReason = `probe:idle(${after.consecutiveIdleProbes}/${this.kernelIdlePauseProbes})`;
        }
      }
    } catch (err) {
      const current = this.entries.get(endpoint);
      if (current && current === entry) {
        const msg = err instanceof Error ? err.message : String(err || 'kernel_error');
        current.kernelActionReason = scrubProxyCredentialsFromText(msg);
      }
    } finally {
      entry.kernelInFlight = false;
    }
  }

  async tick(): Promise<void> {
    await this.syncFromDiskIfChanged();
    const nowMs = this.now();
    const extDaemon = this.isExternalDaemonHealthy(nowMs);
    const shouldCheckKernel =
      this.kernelKeepAlive &&
      this.kernelBridge != null &&
      Array.from(this.entries.values()).some((entry) => this.isKernelInspectDue(entry, nowMs));
    const activeTaskEndpoints = shouldCheckKernel
      ? await this.collectActiveTaskEndpoints(nowMs)
      : new Set<string>();

    const tasks: Array<() => Promise<void>> = [];
    for (const entry of this.entries.values()) {
      const persistedEp = extDaemon.healthy ? extDaemon.state?.endpoints[entry.endpoint] : undefined;
      const persistedAttemptMs = persistedEp ? this.parseTimestampMs(persistedEp.lastAttemptAt) : null;
      const persistedUpdatedMs = persistedEp ? this.parseTimestampMs(persistedEp.updatedAt) : null;
      const ownedByLiveDaemon = Boolean(
        extDaemon.healthy &&
          persistedEp &&
          persistedEp.enabled === entry.enabled &&
          persistedUpdatedMs !== null &&
          nowMs - persistedUpdatedMs <= this.daemonHealthyStaleMs &&
          persistedAttemptMs !== null &&
          nowMs - persistedAttemptMs < this.getDueIntervalMs(entry) + 15_000
      );
      if (ownedByLiveDaemon) {
        continue;
      }

      if (entry.enabled && !entry.inFlight) {
        const interval = this.getDueIntervalMs(entry);
        if (entry.lastAttemptAtMs === null || nowMs - entry.lastAttemptAtMs >= interval) {
          const ep = entry.endpoint;
          tasks.push(async () => {
            await this.pingEndpoint(ep);
          });
        }
      }
      if (this.isTokenRefreshDue(entry, nowMs)) {
        const ep = entry.endpoint;
        tasks.push(async () => {
          await this.refreshTokenForEndpoint(ep);
        });
      }
      if (this.isKernelInspectDue(entry, nowMs)) {
        const ep = entry.endpoint;
        tasks.push(async () => {
          await this.runKernelCheckForEndpoint(ep, activeTaskEndpoints);
        });
      } else if (
        this.isKernelEligible(entry) &&
        !entry.kernelPausedIdle &&
        this.isInKernelCooldown(entry, nowMs) &&
        (entry.lastKernelAttemptAtMs === null || nowMs - entry.lastKernelAttemptAtMs >= this.kernelInspectIntervalMs)
      ) {
        entry.kernelActionReason = 'cooldown';
      }
    }

    if (this.started && !extDaemon.healthy && this.hasEnabledEntries()) {
      this.maybeEnsureDaemon();
    }

    if (tasks.length === 0) return;

    let cursor = 0;
    const workerCount = Math.min(this.maxConcurrency, tasks.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < tasks.length) {
        const job = tasks[cursor++];
        await job();
      }
    });
    await Promise.all(workers);
    if (!this.isDaemonProcess) {
      await this.persistStateToStore().catch(() => {});
    }
  }

  async pingEndpoint(endpoint: string): Promise<KeepAlivePingResult | null> {
    const entry = this.entries.get(endpoint);
    if (!entry || !entry.enabled || entry.inFlight) {
      return null;
    }

    entry.inFlight = true;
    entry.lastAttemptAtMs = this.now();
    const signal = this.abortController?.signal;

    try {
      const result = await this.api.sendKeepAlive(entry.accountId, entry.endpoint, { signal });
      const current = this.entries.get(endpoint);
      if (!current || current !== entry) {
        return result;
      }

      if (result.ok) {
        current.lastSuccessAtMs = this.now();
        current.lastError = null;
        current.consecutiveFailures = 0;
        current.consecutiveNotFound = 0;
        current.authError = false;
      } else if (result.notFound) {
        current.consecutiveNotFound += 1;
        current.consecutiveFailures += 1;
        current.lastError = scrubProxyCredentialsFromText(
          result.error || `Runtime not found (${result.status})`
        );
        if (current.consecutiveNotFound >= this.notFoundLimit) {
          this.entries.delete(endpoint);
          void closeTunnelEndpoint(this.store, endpoint).catch(() => {});
        }
      } else if (signal?.aborted && result.status === 0) {
        // Shutdown abort should not be recorded as a failure.
      } else {
        current.consecutiveFailures += 1;
        current.lastError = scrubProxyCredentialsFromText(result.error || `HTTP ${result.status}`);
        current.authError = result.status === 401 || isAuthFailureMessage(result.error);
      }
      return result;
    } finally {
      entry.inFlight = false;
    }
  }

  getStatus(endpoint: string): RuntimeKeepAliveStatus | null {
    const entry = this.entries.get(endpoint);
    if (!entry) return null;
    const nowMs = this.now();
    const ext = this.isExternalDaemonHealthy(nowMs);
    const persistedEp = ext.state?.endpoints[endpoint];

    const localSuccessMs = entry.lastSuccessAtMs;
    const persistedSuccessMs = persistedEp ? this.parseTimestampMs(persistedEp.lastHeartbeatAt) : null;
    const bestSuccessMs = this.maxNullableMs(localSuccessMs, persistedSuccessMs);

    const localRefreshMs = entry.lastTokenRefreshSuccessAtMs;
    const persistedRefreshMs = persistedEp ? this.parseTimestampMs(persistedEp.lastTokenRefreshAt) : null;
    const bestRefreshMs = this.maxNullableMs(localRefreshMs, persistedRefreshMs);

    const localKernelMs = entry.lastKernelPingAtMs;
    const persistedKernelMs = persistedEp ? this.parseTimestampMs(persistedEp.lastKernelPingAt) : null;
    const bestKernelMs = this.maxNullableMs(localKernelMs, persistedKernelMs);

    const usePersistedStatus =
      Boolean(persistedEp && ext.healthy) &&
      (persistedSuccessMs !== null && (localSuccessMs === null || persistedSuccessMs >= localSuccessMs));

    const lastHeartbeatSecAgo =
      bestSuccessMs !== null ? Math.max(0, Math.floor((nowMs - bestSuccessMs) / 1000)) : null;
    const lastHeartbeatAt = bestSuccessMs !== null ? new Date(bestSuccessMs).toISOString() : null;
    const lastTokenRefreshAt = bestRefreshMs !== null ? new Date(bestRefreshMs).toISOString() : null;
    const lastKernelPingAt = bestKernelMs !== null ? new Date(bestKernelMs).toISOString() : null;

    const kernelFromPersisted =
      Boolean(persistedEp) &&
      persistedKernelMs !== null &&
      (localKernelMs === null ||
        (ext.healthy ? persistedKernelMs >= localKernelMs : persistedKernelMs > localKernelMs));

    return {
      enabled: entry.enabled,
      lastHeartbeatAt,
      lastHeartbeatSecAgo,
      lastError: usePersistedStatus ? persistedEp!.lastError : entry.lastError,
      consecutiveFailures: usePersistedStatus ? persistedEp!.consecutiveFailures : entry.consecutiveFailures,
      lastTokenRefreshAt,
      lastKernelPingAt,
      kernelActionReason: kernelFromPersisted ? persistedEp!.kernelActionReason : entry.kernelActionReason,
      kernelPausedIdle: kernelFromPersisted ? persistedEp!.kernelPausedIdle : entry.kernelPausedIdle,
      ...(ext.healthy && ext.daemon
        ? { daemonPid: ext.daemon.pid, daemonActive: true }
        : this.isDaemonProcess
          ? { daemonPid: process.pid, daemonActive: true }
          : { daemonActive: false }),
    };
  }
}
