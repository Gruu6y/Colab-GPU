import { scrubProxyCredentialsFromText } from '../net/proxy-pool.js';
import type { PluginStore } from '../state/store.js';
import type { ColabApiClient, KeepAlivePingResult } from './api.js';

export const KEEP_ALIVE_INTERVAL_MS = 60_000;
export const KEEP_ALIVE_TICK_MS = 10_000;
export const KEEP_ALIVE_BACKOFF_INTERVAL_MS = 120_000;
export const KEEP_ALIVE_AUTH_BACKOFF_MS = 5 * 60_000;
export const KEEP_ALIVE_NOT_FOUND_LIMIT = 2;
export const KEEP_ALIVE_MAX_CONCURRENCY = 4;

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
}

export interface RuntimeKeepAliveStatus {
  enabled: boolean;
  lastHeartbeatAt: string | null;
  lastHeartbeatSecAgo: number | null;
  lastError: string | null;
  consecutiveFailures: number;
}

export interface KeepAliveManagerOptions {
  intervalMs?: number;
  tickIntervalMs?: number;
  backoffIntervalMs?: number;
  authBackoffIntervalMs?: number;
  notFoundLimit?: number;
  maxConcurrency?: number;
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
    this.now = options.now ?? (() => Date.now());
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
      const activeAccountIds = new Set(accounts.filter((a) => !a.frozen).map((a) => a.id));

      for (const [endpoint, lease] of Object.entries(leases)) {
        const accountId = lease?.accountId?.trim();
        if (!accountId || !activeAccountIds.has(accountId) || this.entries.has(endpoint)) continue;
        const isGhost = !Boolean(lease.state || lease.sessionName || lease.owner);
        const enabled = resolveEffectiveKeepAlive({
          isGhost,
          leaseKeepAlive: lease.keepAliveEnabled,
          defaultKeepAlive: this.defaultKeepAlive,
        });
        this.entries.set(endpoint, {
          endpoint,
          accountId,
          isGhost,
          leaseKeepAlive: lease.keepAliveEnabled,
          enabled,
          inFlight: false,
          lastAttemptAtMs: null,
          lastSuccessAtMs: null,
          lastError: null,
          consecutiveFailures: 0,
          consecutiveNotFound: 0,
          authError: false,
        });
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
      const existing = this.entries.get(rt.endpoint);
      if (existing) {
        const wasDisabled = !existing.enabled;
        existing.accountId = rt.accountId;
        existing.isGhost = rt.isGhost;
        existing.leaseKeepAlive = rt.leaseKeepAlive;
        existing.enabled = nextEnabled;
        existing.consecutiveNotFound = 0;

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
        this.entries.set(rt.endpoint, {
          endpoint: rt.endpoint,
          accountId: rt.accountId,
          isGhost: rt.isGhost,
          leaseKeepAlive: rt.leaseKeepAlive,
          enabled: nextEnabled,
          inFlight: false,
          lastAttemptAtMs: null,
          lastSuccessAtMs: null,
          lastError: null,
          consecutiveFailures: 0,
          consecutiveNotFound: 0,
          authError: false,
        });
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
  }): Promise<void> {
    let defaultKeepAlive = this.defaultKeepAlive;
    try {
      const cfg = await this.store.getConfig();
      defaultKeepAlive = cfg.defaultKeepAlive;
      this.defaultKeepAlive = defaultKeepAlive;
    } catch {
      // fall back to cached defaultKeepAlive
    }

    const nextEnabled = resolveEffectiveKeepAlive({
      isGhost: params.isGhost,
      leaseKeepAlive: params.leaseKeepAlive,
      defaultKeepAlive,
    });
    const existing = this.entries.get(params.endpoint);
    if (existing) {
      const wasDisabled = !existing.enabled;
      existing.accountId = params.accountId;
      existing.isGhost = params.isGhost;
      existing.leaseKeepAlive = params.leaseKeepAlive;
      existing.enabled = nextEnabled;
      existing.consecutiveNotFound = 0;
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

    this.entries.set(params.endpoint, {
      endpoint: params.endpoint,
      accountId: params.accountId,
      isGhost: params.isGhost,
      leaseKeepAlive: params.leaseKeepAlive,
      enabled: nextEnabled,
      inFlight: false,
      lastAttemptAtMs: null,
      lastSuccessAtMs: null,
      lastError: null,
      consecutiveFailures: 0,
      consecutiveNotFound: 0,
      authError: false,
    });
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

    this.entries.set(cleanEndpoint, {
      endpoint: cleanEndpoint,
      accountId: cleanAccount,
      isGhost: Boolean(options?.isGhost),
      leaseKeepAlive: enabled,
      enabled,
      inFlight: false,
      lastAttemptAtMs: null,
      lastSuccessAtMs: null,
      lastError: null,
      consecutiveFailures: 0,
      consecutiveNotFound: 0,
      authError: false,
    });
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

  async tick(): Promise<void> {
    const nowMs = this.now();
    const dueEndpoints: string[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.enabled || entry.inFlight) continue;
      const interval = this.getDueIntervalMs(entry);
      if (entry.lastAttemptAtMs === null || nowMs - entry.lastAttemptAtMs >= interval) {
        dueEndpoints.push(entry.endpoint);
      }
    }
    if (dueEndpoints.length === 0) return;

    let cursor = 0;
    const workerCount = Math.min(this.maxConcurrency, dueEndpoints.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < dueEndpoints.length) {
        const ep = dueEndpoints[cursor++];
        await this.pingEndpoint(ep);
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
    return {
      enabled: entry.enabled,
      lastHeartbeatAt,
      lastHeartbeatSecAgo,
      lastError: entry.lastError,
      consecutiveFailures: entry.consecutiveFailures,
    };
  }
}
