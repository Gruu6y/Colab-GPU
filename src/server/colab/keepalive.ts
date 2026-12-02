import { scrubProxyCredentialsFromText } from '../net/proxy-pool.js';
import {
  readLegacySessionMap,
  refreshLegacySessionTokenAsync,
  type LegacySessionRecord,
} from '../state/legacy-sync.js';
import type { PluginStore } from '../state/store.js';
import type { ColabApiClient, KeepAlivePingResult } from './api.js';
import { formatShapeLabel } from './runtime.js';

export const KEEP_ALIVE_INTERVAL_MS = 60_000;
export const KEEP_ALIVE_TICK_MS = 10_000;
export const KEEP_ALIVE_BACKOFF_INTERVAL_MS = 120_000;
export const KEEP_ALIVE_AUTH_BACKOFF_MS = 5 * 60_000;
export const KEEP_ALIVE_NOT_FOUND_LIMIT = 2;
export const KEEP_ALIVE_MAX_CONCURRENCY = 4;
export const TOKEN_REFRESH_LEAD_MS = 15 * 60_000;
export const TOKEN_REFRESH_FALLBACK_INTERVAL_MS = 40 * 60_000;
export const TOKEN_REFRESH_MIN_RETRY_MS = 5 * 60_000;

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
  leaseKeepAlive?: boolean;
  tokenExpiresInSeconds?: number;
}

export interface RuntimeKeepAliveStatus {
  enabled: boolean;
  lastHeartbeatAt: string | null;
  lastHeartbeatSecAgo: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  lastTokenRefreshAt?: string | null;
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
  now?: () => number;
}

interface TrackedEntry {
  endpoint: string;
  accountId: string;
  isGhost: boolean;
  leaseKeepAlive?: boolean;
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
  private readonly now: () => number;

  private readonly entries = new Map<string, TrackedEntry>();
  private defaultKeepAlive = true;
  private timer: NodeJS.Timeout | null = null;
  private abortController: AbortController | null = null;
  private started = false;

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
    this.now = options.now ?? (() => Date.now());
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
    leaseKeepAlive?: boolean;
    enabled: boolean;
    tokenExpiresAtMs: number | null;
    nowMs: number;
  }): TrackedEntry {
    return {
      endpoint: params.endpoint,
      accountId: params.accountId,
      isGhost: params.isGhost,
      leaseKeepAlive: params.leaseKeepAlive,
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

  async hydrateFromStore(): Promise<void> {
    try {
      const [config, leases, accounts] = await Promise.all([
        this.store.getConfig(),
        this.store.getLeases(),
        this.store.listAccounts(),
      ]);
      this.defaultKeepAlive = config.defaultKeepAlive;
      const activeAccountById = new Map(accounts.filter((a) => !a.frozen).map((a) => [a.id, a]));
      const legacyMapCache = new Map<string, Record<string, LegacySessionRecord>>();
      const nowMs = this.now();

      for (const [endpoint, lease] of Object.entries(leases)) {
        const accountId = lease?.accountId?.trim();
        if (!accountId || this.entries.has(endpoint)) continue;
        const meta = activeAccountById.get(accountId);
        if (!meta) continue;
        const isGhost = !Boolean(lease.state || lease.sessionName || lease.owner);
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

        this.entries.set(
          endpoint,
          this.createEntry({
            endpoint,
            accountId,
            isGhost,
            leaseKeepAlive: lease.keepAliveEnabled,
            enabled,
            tokenExpiresAtMs,
            nowMs,
          })
        );
      }

      if (this.started) {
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
        existing.accountId = rt.accountId;
        existing.isGhost = rt.isGhost;
        existing.leaseKeepAlive = rt.leaseKeepAlive;
        existing.enabled = nextEnabled;
        existing.consecutiveNotFound = 0;
        if (existing.tokenExpiresAtMs === null && nextExpiresAtMs !== null) {
          existing.tokenExpiresAtMs = nextExpiresAtMs;
        }

        if (nextEnabled && (wasDisabled || existing.lastAttemptAtMs === null)) {
          if (wasDisabled) {
            existing.lastError = null;
            existing.authError = false;
            existing.consecutiveFailures = 0;
          }
          if (this.started) {
            void this.pingEndpoint(rt.endpoint);
          }
        }
      } else {
        this.entries.set(
          rt.endpoint,
          this.createEntry({
            endpoint: rt.endpoint,
            accountId: rt.accountId,
            isGhost: rt.isGhost,
            leaseKeepAlive: rt.leaseKeepAlive,
            enabled: nextEnabled,
            tokenExpiresAtMs: nextExpiresAtMs,
            nowMs,
          })
        );
        if (nextEnabled && this.started) {
          void this.pingEndpoint(rt.endpoint);
        }
      }
    }
  }

  async onLeaseUpdated(params: {
    endpoint: string;
    accountId: string;
    isGhost: boolean;
    leaseKeepAlive?: boolean;
    tokenExpiresInSeconds?: number;
  }): Promise<void> {
    let defaultKeepAlive = this.defaultKeepAlive;
    try {
      const cfg = await this.store.getConfig();
      defaultKeepAlive = cfg.defaultKeepAlive;
      this.defaultKeepAlive = defaultKeepAlive;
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
      existing.accountId = params.accountId;
      existing.isGhost = params.isGhost;
      existing.leaseKeepAlive = params.leaseKeepAlive;
      existing.enabled = nextEnabled;
      existing.consecutiveNotFound = 0;
      if (nextExpiresAtMs !== null) {
        existing.tokenExpiresAtMs = nextExpiresAtMs;
      }
      if (nextEnabled && (wasDisabled || existing.lastAttemptAtMs === null)) {
        if (wasDisabled) {
          existing.lastError = null;
          existing.authError = false;
          existing.consecutiveFailures = 0;
        }
        if (this.started) {
          void this.pingEndpoint(params.endpoint);
        }
      }
      return;
    }

    this.entries.set(
      params.endpoint,
      this.createEntry({
        endpoint: params.endpoint,
        accountId: params.accountId,
        isGhost: params.isGhost,
        leaseKeepAlive: params.leaseKeepAlive,
        enabled: nextEnabled,
        tokenExpiresAtMs: nextExpiresAtMs,
        nowMs,
      })
    );
    if (nextEnabled && this.started) {
      void this.pingEndpoint(params.endpoint);
    }
  }

  setEndpointEnabled(
    endpoint: string,
    accountId: string | undefined,
    enabled: boolean,
    options?: { isGhost?: boolean }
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
      existing.leaseKeepAlive = enabled;
      existing.enabled = enabled;
      existing.lastError = null;
      existing.consecutiveFailures = 0;
      existing.consecutiveNotFound = 0;
      existing.authError = false;
      if (enabled && this.started) {
        void this.pingEndpoint(cleanEndpoint);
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
        leaseKeepAlive: enabled,
        enabled,
        tokenExpiresAtMs: null,
        nowMs: this.now(),
      })
    );
    if (enabled && this.started) {
      void this.pingEndpoint(cleanEndpoint);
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
        if (this.started) {
          void this.pingEndpoint(entry.endpoint);
        }
      }
    }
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
      const refreshed = await this.api.refreshRuntimeProxyToken(entry.accountId, entry.endpoint);
      const current = this.entries.get(endpoint);
      if (!current || current !== entry || !refreshed) {
        return;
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

  async tick(): Promise<void> {
    const nowMs = this.now();
    const tasks: Array<() => Promise<void>> = [];
    for (const entry of this.entries.values()) {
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
    const lastHeartbeatSecAgo =
      entry.lastSuccessAtMs !== null
        ? Math.max(0, Math.floor((this.now() - entry.lastSuccessAtMs) / 1000))
        : null;
    const lastHeartbeatAt =
      entry.lastSuccessAtMs !== null ? new Date(entry.lastSuccessAtMs).toISOString() : null;
    const lastTokenRefreshAt =
      entry.lastTokenRefreshSuccessAtMs !== null
        ? new Date(entry.lastTokenRefreshSuccessAtMs).toISOString()
        : null;
    return {
      enabled: entry.enabled,
      lastHeartbeatAt,
      lastHeartbeatSecAgo,
      lastError: entry.lastError,
      consecutiveFailures: entry.consecutiveFailures,
      lastTokenRefreshAt,
    };
  }
}
