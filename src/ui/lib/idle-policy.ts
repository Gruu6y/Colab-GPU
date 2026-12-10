import type { PluginConfig, ProxyNodeConfig } from '../types';

/** Pause automatic background polling after 5 minutes of user inactivity. */
export const PANEL_IDLE_SLEEP_MS = 5 * 60 * 1000;

/** Minimum staleness before auto-syncing when waking from active-pool sleep or hidden tab. */
export const ACTIVE_WAKE_STALE_MS = 15 * 1000;

/** Minimum staleness before auto-syncing when returning focus/visibility to an empty quiet pool. */
export const FOCUS_WAKE_STALE_MS = 60 * 1000;

export const DEFAULT_POLL_INTERVAL_SEC = 30;
export const MAX_POLL_BACKOFF_SEC = 180;

export type PollPauseMode = 'active' | 'manual' | 'retrying' | 'idle_empty' | 'idle_sleep';

export type WakeTrigger = 'interaction' | 'visibility' | 'focus';

export interface PanelPollInput {
  pollIntervalSec?: number | null;
  runtimeCount: number;
  activeTaskCount: number;
  runningRaceCount: number;
  hasErrorOrStale: boolean;
  nowMs: number;
  lastInteractionAtMs: number;
  documentHidden?: boolean;
  idleSleepMs?: number;
}

export interface PanelPollDecision {
  mode: PollPauseMode;
  shouldPoll: boolean;
  baseIntervalSec: number;
  /** Remaining ms before entering `idle_sleep`, or `null` when idle sleep does not apply. */
  idleRemainingMs: number | null;
}

export interface WakeSyncInput {
  mode: PollPauseMode;
  lastFetchedAtMs: number | null;
  nowMs: number;
  trigger: WakeTrigger;
}

export function normalizePollIntervalSec(rawSec?: number | null): number {
  if (typeof rawSec === 'number' && Number.isFinite(rawSec)) {
    if (rawSec <= 0) return 0;
    if (rawSec === 10) return DEFAULT_POLL_INTERVAL_SEC;
    return Math.max(15, Math.round(rawSec));
  }
  return DEFAULT_POLL_INTERVAL_SEC;
}

export function computePollDelayMs(baseIntervalSec: number, backoffStep = 0): number {
  const safeBase = Math.max(15, Math.round(baseIntervalSec || DEFAULT_POLL_INTERVAL_SEC));
  const safeStep = Math.max(0, Math.floor(backoffStep || 0));
  return Math.min(MAX_POLL_BACKOFF_SEC, safeBase * Math.pow(2, safeStep)) * 1000;
}

export function resolvePanelPollState(input: PanelPollInput): PanelPollDecision {
  const baseIntervalSec = normalizePollIntervalSec(input.pollIntervalSec);
  if (baseIntervalSec === 0) {
    return {
      mode: 'manual',
      shouldPoll: false,
      baseIntervalSec: 0,
      idleRemainingMs: null,
    };
  }

  const runtimeCount = Math.max(0, Math.floor(input.runtimeCount || 0));
  const activeTaskCount = Math.max(0, Math.floor(input.activeTaskCount || 0));
  const runningRaceCount = Math.max(0, Math.floor(input.runningRaceCount || 0));
  const hasErrorOrStale = Boolean(input.hasErrorOrStale);
  const documentHidden = Boolean(input.documentHidden);
  const idleSleepMs =
    typeof input.idleSleepMs === 'number' &&
    Number.isFinite(input.idleSleepMs) &&
    input.idleSleepMs > 0
      ? input.idleSleepMs
      : PANEL_IDLE_SLEEP_MS;
  const inactiveMs = Math.max(0, input.nowMs - input.lastInteractionAtMs);
  const isEmptyPool = runtimeCount === 0 && activeTaskCount === 0 && runningRaceCount === 0;

  // Empty healthy pool stays quiet immediately without 30s background polling.
  if (isEmptyPool && !hasErrorOrStale) {
    return {
      mode: 'idle_empty',
      shouldPoll: false,
      baseIntervalSec,
      idleRemainingMs: null,
    };
  }

  // Never sleep while a race is actively running.
  if (runningRaceCount > 0) {
    return {
      mode: hasErrorOrStale ? 'retrying' : 'active',
      shouldPoll: !documentHidden,
      baseIntervalSec,
      idleRemainingMs: null,
    };
  }

  // Non-empty pool (or error/stale retry) pauses automatically after 5 minutes of user inactivity.
  if (inactiveMs >= idleSleepMs) {
    return {
      mode: 'idle_sleep',
      shouldPoll: false,
      baseIntervalSec,
      idleRemainingMs: 0,
    };
  }

  const idleRemainingMs = Math.max(1, idleSleepMs - inactiveMs);
  if (hasErrorOrStale) {
    return {
      mode: 'retrying',
      shouldPoll: !documentHidden,
      baseIntervalSec,
      idleRemainingMs,
    };
  }

  return {
    mode: 'active',
    shouldPoll: !documentHidden,
    baseIntervalSec,
    idleRemainingMs,
  };
}

export function getWakeStaleThresholdMs(mode: PollPauseMode): number {
  if (mode === 'manual') return Infinity;
  if (mode === 'idle_empty') return FOCUS_WAKE_STALE_MS;
  return ACTIVE_WAKE_STALE_MS;
}

export function shouldSyncOnWake(input: WakeSyncInput): boolean {
  const { mode, lastFetchedAtMs, nowMs, trigger } = input;
  if (mode === 'manual') return false;

  const staleAgeMs =
    typeof lastFetchedAtMs === 'number' && Number.isFinite(lastFetchedAtMs) && lastFetchedAtMs > 0
      ? Math.max(0, nowMs - lastFetchedAtMs)
      : Infinity;

  if (mode === 'idle_sleep') {
    return staleAgeMs > ACTIVE_WAKE_STALE_MS;
  }

  if (mode === 'idle_empty') {
    if (trigger === 'visibility' || trigger === 'focus') {
      return staleAgeMs > FOCUS_WAKE_STALE_MS;
    }
    return false;
  }

  // In active or retrying mode, only resync immediately when returning to a previously hidden tab.
  if (trigger === 'visibility') {
    return staleAgeMs > ACTIVE_WAKE_STALE_MS;
  }
  return false;
}

function normalizeProxyPoolForCompare(
  pool?: ProxyNodeConfig[] | null
): Array<{ id: string; name: string; url: string; enabled: boolean }> {
  if (!Array.isArray(pool)) return [];
  return pool.map((node) => ({
    id: typeof node.id === 'string' ? node.id : '',
    name: typeof node.name === 'string' ? node.name.trim() : '',
    url: typeof node.url === 'string' ? node.url.trim() : '',
    enabled: Boolean(node.enabled),
  }));
}

export function hasProxyConfigChanged(
  prev: Partial<PluginConfig> | null | undefined,
  next: Partial<PluginConfig> | null | undefined
): boolean {
  if (!prev || !next) return true;
  if (Boolean(prev.proxyEnabled) !== Boolean(next.proxyEnabled)) return true;
  if ((prev.proxyUrl ?? '').trim() !== (next.proxyUrl ?? '').trim()) return true;
  if ((prev.proxyPoolStrategy ?? 'per_account') !== (next.proxyPoolStrategy ?? 'per_account')) {
    return true;
  }
  const prevPool = normalizeProxyPoolForCompare(prev.proxyPool);
  const nextPool = normalizeProxyPoolForCompare(next.proxyPool);
  if (prevPool.length !== nextPool.length) return true;
  for (let i = 0; i < prevPool.length; i++) {
    const a = prevPool[i];
    const b = nextPool[i];
    if (a.id !== b.id || a.name !== b.name || a.url !== b.url || a.enabled !== b.enabled) {
      return true;
    }
  }
  return false;
}
