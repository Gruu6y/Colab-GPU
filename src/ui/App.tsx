import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccountStrip } from './components/AccountStrip';
import {
  AuthProxyModal,
  type AccountModalFocus,
  type SettingsModalTab,
} from './components/AuthProxyModal';
import { ConfirmDialog } from './components/ConfirmDialog';
import { DriveMountModal } from './components/DriveMountModal';
import { ModelHubPage } from './components/ModelHubPage';
import { RaceArena, type StartRaceInput } from './components/RaceArena';
import { RuntimeCard } from './components/RuntimeCard';
import { StatusBeacon } from './components/StatusBeacon';
import { TaskPipeline } from './components/TaskPipeline';
import { useI18n } from './lib/i18n';
import {
  computePollDelayMs,
  hasProxyConfigChanged,
  PANEL_IDLE_SLEEP_MS,
  resolvePanelPollState,
  shouldSyncOnWake,
  type PollPauseMode,
  type WakeTrigger,
} from './lib/idle-policy';
import { EXPECTED_PROTOCOL_VERSION, mcpClient } from './lib/mcp-client';
import { playWebAudioChime } from './lib/sound';
import {
  classifyRuntimeUsage,
  createClientSyncTracker,
  GPU_CATALOG,
  isLiveCheckForceableError,
  isRuntimeSnoozed,
  mergeLiveSnapshotWithGuard,
  normalizeDashboardSnapshot,
} from './lib/scheduler';
import type {
  ActiveRaceState,
  AppPage,
  DashboardSnapshot,
  DriveMountResult,
  GpuCandidateId,
  HubPublicSummary,
  PluginConfig,
  RuntimeView,
  UpdateCheckResult,
  VramTierGb,
} from './types';

const SPEC_PRIORITY_ORDER: GpuCandidateId[] = ['G4', 'H100', 'A100_80', 'A100_40', 'L4', 'T4'];

const DEFAULT_LIVE_CONFIG: PluginConfig = {
  proxyUrl: 'http://127.0.0.1:7897',
  proxyEnabled: false,
  proxyPool: [],
  proxyPoolStrategy: 'per_account',
  uiMode: 'live',
  pollIntervalSec: 30,
  idleAlertMinutes: 15,
  defaultKeepAlive: true,
  persistentKeepAlive: true,
  kernelKeepAlive: true,
  raceNotifyDesktop: true,
  raceNotifySound: true,
  defaultStrategy: 'worry_free',
  defaultUrgency: 'normal',
};

const EMPTY_LIVE_SNAPSHOT: DashboardSnapshot = {
  protocolVersion: EXPECTED_PROTOCOL_VERSION,
  mode: 'live',
  config: DEFAULT_LIVE_CONFIG,
  accounts: [],
  runtimes: [],
  tasks: [],
  alerts: [],
  totals: {
    totalBalance: 0,
    totalHourlyBurn: 0,
    activeRuntimeCount: 0,
    inUseCount: 0,
    readyCount: 0,
    idleBurnCount: 0,
    ghostCount: 0,
  },
  fetchedAt: new Date(0).toISOString(),
};

function recomputeSnapshotTotals(
  snap: DashboardSnapshot,
  idleAlertMinutes: number
): DashboardSnapshot {
  let ghostCount = 0;
  let idleBurnCount = 0;
  let readyCount = 0;
  let inUseCount = 0;

  for (const rt of snap.runtimes) {
    const usage = classifyRuntimeUsage(rt, idleAlertMinutes);
    if (usage === 'ghost') {
      ghostCount += 1;
    } else if (usage === 'idle_burn') {
      if (isRuntimeSnoozed(rt)) {
        if (rt.leaseState === 'ready') {
          readyCount += 1;
        } else {
          inUseCount += 1;
        }
      } else {
        idleBurnCount += 1;
      }
    } else if (usage === 'ready') {
      readyCount += 1;
    } else {
      inUseCount += 1;
    }
  }

  return {
    ...snap,
    totals: {
      ...snap.totals,
      activeRuntimeCount: snap.runtimes.length,
      ghostCount,
      idleBurnCount,
      readyCount,
      inUseCount,
    },
  };
}

function getDiskBuildId(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = (window as unknown as { __AGY_DISK_BUILD_ID__?: unknown }).__AGY_DISK_BUILD_ID__;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function formatSpecLabel(specs: GpuCandidateId[], isEn: boolean): string {
  const unique = SPEC_PRIORITY_ORDER.filter((id) => specs.includes(id));
  if (unique.length === 0) return isEn ? 'No specs selected' : '未选卡型';
  if (unique.length <= 3) {
    return unique
      .map((id) =>
        id === 'A100_40' ? 'A100 40G' : id === 'A100_80' ? 'A100 80G' : GPU_CATALOG[id].shortLabel
      )
      .join(' / ');
  }
  const head = unique
    .slice(0, 2)
    .map((id) =>
      id === 'A100_40' ? 'A100 40G' : id === 'A100_80' ? 'A100 80G' : GPU_CATALOG[id].shortLabel
    )
    .join(' / ');
  return isEn ? `${head} +${unique.length - 2} more` : `${head} 等${unique.length}种`;
}

function minVramForSpecs(specs: GpuCandidateId[]): VramTierGb {
  const minGb = Math.min(...specs.map((id) => GPU_CATALOG[id]?.vramGb ?? 80));
  if (minGb >= 96) return 96;
  if (minGb >= 80) return 80;
  if (minGb >= 40) return 40;
  if (minGb >= 24) return 24;
  return 16;
}

function formatSnoozeDurationLabel(minutes: number, isEn: boolean): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    return isEn ? `${minutes / 60}h` : `${minutes / 60} 小时`;
  }
  return isEn ? `${minutes}m` : `${minutes} 分钟`;
}

const PENDING_NOTES_KEY = 'agy-colab:pending-notes';

function readPendingNotes(): Record<string, string> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(PENDING_NOTES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writePendingNotes(map: Record<string, string>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(PENDING_NOTES_KEY);
    } else {
      window.localStorage.setItem(PENDING_NOTES_KEY, JSON.stringify(map));
    }
  } catch {
    // ignore storage errors in restricted webviews
  }
}

export const App: React.FC = () => {
  const { isEn, pick, applyHostLocaleHint } = useI18n();
  const isEnRef = useRef(isEn);
  isEnRef.current = isEn;
  const isEmbeddedHost = useMemo(() => mcpClient.isEmbedded(), []);
  const isLoopbackConsole = useMemo(() => mcpClient.isLoopbackConsole(), []);
  const [connectingHost, setConnectingHost] = useState<boolean>(
    isEmbeddedHost || isLoopbackConsole
  );
  const [hostConnectError, setHostConnectError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState<boolean>(false);
  const [hostConnected, setHostConnected] = useState(false);
  const [activePage, setActivePage] = useState<AppPage>('pools');
  const [dashboard, setDashboard] = useState<DashboardSnapshot>(EMPTY_LIVE_SNAPSHOT);
  const [races, setRaces] = useState<ActiveRaceState[]>([]);
  const [racerExpanded, setRacerExpanded] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [backgroundSyncing, setBackgroundSyncing] = useState(false);
  const [lastPollError, setLastPollError] = useState<string | null>(null);
  const [stopBusy, setStopBusy] = useState(false);
  const [raceBusy, setRaceBusy] = useState(false);
  const [notifyTesting, setNotifyTesting] = useState(false);
  const [accountActionBusyId, setAccountActionBusyId] = useState<string | null>(null);
  const [confirmRuntime, setConfirmRuntime] = useState<RuntimeView | null>(null);
  const [driveMountRuntime, setDriveMountRuntime] = useState<RuntimeView | null>(null);
  const [modalState, setModalState] = useState<{
    open: boolean;
    tab: SettingsModalTab;
    focusAccount?: AccountModalFocus | null;
  }>({
    open: false,
    tab: 'oauth',
    focusAccount: null,
  });
  const [toast, setToast] = useState<string | null>(null);
  const [backendStale, setBackendStale] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateApplying, setUpdateApplying] = useState(false);
  const [updateReloading, setUpdateReloading] = useState(false);
  const [hotReloadSucceededVersion, setHotReloadSucceededVersion] = useState<string | null>(null);
  const [documentHidden, setDocumentHidden] = useState<boolean>(
    () => typeof document !== 'undefined' && Boolean(document.hidden)
  );
  const [idleClockMs, setIdleClockMs] = useState<number>(() => Date.now());
  const connectingHostRef = useRef(connectingHost);
  connectingHostRef.current = connectingHost;
  const hostConnectedRef = useRef(hostConnected);
  hostConnectedRef.current = hostConnected;
  const dashboardRef = useRef(dashboard);
  dashboardRef.current = dashboard;
  const selectedAccountIdRef = useRef(selectedAccountId);
  selectedAccountIdRef.current = selectedAccountId;
  const reconnectingRef = useRef(reconnecting);
  reconnectingRef.current = reconnecting;
  const notifyTestingRef = useRef(notifyTesting);
  notifyTestingRef.current = notifyTesting;
  const updateInfoRef = useRef(updateInfo);
  updateInfoRef.current = updateInfo;
  const updateReloadingRef = useRef(updateReloading);
  updateReloadingRef.current = updateReloading;
  const mountedRef = useRef(true);
  const updateCheckedOnBootRef = useRef(false);
  const toastTimer = useRef<number | null>(null);
  const keepAliveRefreshTimersRef = useRef<Set<number>>(new Set());
  const hotReloadTimersRef = useRef<Set<number>>(new Set());
  const hotReloadRunIdRef = useRef(0);
  const hotReloadedBuildIdRef = useRef<string | null>(null);
  const syncTrackerRef = useRef(createClientSyncTracker());
  const lastLiveSnapRef = useRef<DashboardSnapshot | null>(null);
  const pollBackoffRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const pendingNotesRef = useRef<Record<string, string>>(readPendingNotes());
  const flushingPendingRef = useRef(false);
  const lastInteractionAtRef = useRef<number>(Date.now());
  const lastInteractionThrottleRef = useRef<number>(0);
  const lastWakeSyncAtRef = useRef<number>(0);
  const wakeSyncInFlightRef = useRef<boolean>(false);
  const suppressNextAccountAddedRefreshRef = useRef<boolean>(false);

  const handleHubSummaryChange = useCallback(
    (summary: HubPublicSummary) => {
      setDashboard((prev) => {
        if (prev.hubSummary === summary) return prev;
        return { ...prev, hubSummary: summary };
      });
    },
    []
  );

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3600);
  }, []);

  const getDisconnectedActionMsg = useCallback(
    () =>
      isLoopbackConsole
        ? pick(
            '本地控制台会话已断开，请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开',
            'Local console disconnected — re-open via colab_open_panel or run colab-run.mjs ui'
          )
        : pick(
            '尚未连接到 Antigravity 宿主，请先点击「重连宿主」',
            'Host disconnected — click "Reconnect Host" first'
          ),
    [isLoopbackConsole, pick]
  );

  useEffect(() => {
    mountedRef.current = true;
    const timers = keepAliveRefreshTimersRef.current;
    const hotReloadTimers = hotReloadTimersRef.current;
    return () => {
      mountedRef.current = false;
      hotReloadRunIdRef.current += 1;
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
      for (const timerId of timers) {
        window.clearTimeout(timerId);
      }
      timers.clear();
      for (const timerId of hotReloadTimers) {
        window.clearTimeout(timerId);
      }
      hotReloadTimers.clear();
    };
  }, []);

  const applyPendingNotesAndDetectStale = useCallback(
    (
      rawSnap: Partial<DashboardSnapshot> | null | undefined,
      merged: DashboardSnapshot
    ): DashboardSnapshot => {
      const diskBuildId = getDiskBuildId();
      const matchedHotReloadedBuild =
        Boolean(hotReloadedBuildIdRef.current) &&
        Boolean(rawSnap?.serverBuildId) &&
        rawSnap?.serverBuildId === hotReloadedBuildIdRef.current;
      const isStale =
        !rawSnap ||
        rawSnap.protocolVersion !== EXPECTED_PROTOCOL_VERSION ||
        Boolean(rawSnap.updatePendingVersion) ||
        (!matchedHotReloadedBuild &&
          Boolean(diskBuildId && rawSnap.serverBuildId && rawSnap.serverBuildId !== diskBuildId));
      setBackendStale(isStale);

      const pending = { ...pendingNotesRef.current };
      const pendingEntries = Object.entries(pending);
      if (pendingEntries.length === 0) {
        return merged;
      }

      if (!isStale && mcpClient.isHostConnected() && !flushingPendingRef.current) {
        flushingPendingRef.current = true;
        void Promise.allSettled(
          pendingEntries.map(async ([accountId, note]) => {
            const res = await mcpClient.callTool<{ account?: { note?: string } }>(
              'app_account_update',
              { accountId, note }
            );
            if (
              res?.account &&
              'note' in res.account &&
              pendingNotesRef.current[accountId] === note
            ) {
              delete pendingNotesRef.current[accountId];
            }
          })
        )
          .then(() => {
            writePendingNotes(pendingNotesRef.current);
          })
          .finally(() => {
            flushingPendingRef.current = false;
          });
      }

      return {
        ...merged,
        accounts: merged.accounts.map((a) =>
          a.id in pending ? { ...a, note: pending[a.id] } : a
        ),
      };
    },
    []
  );

  const fetchLive = useCallback(
    async (opts?: {
      silent?: boolean;
      force?: boolean;
      bypassInFlight?: boolean;
      localOnly?: boolean;
      background?: boolean;
    }): Promise<boolean> => {
      if (!mcpClient.isHostConnected()) return false;
      const seq = ++fetchSeqRef.current;
      const silent = Boolean(opts?.silent);
      const force = Boolean(opts?.force);
      const bypassInFlight = Boolean(opts?.bypassInFlight);
      const localOnly = Boolean(opts?.localOnly);
      const background = Boolean(opts?.background);
      if (silent) {
        setBackgroundSyncing(true);
      } else {
        setLoading(true);
      }
      try {
        const rawSnap = force
          ? await mcpClient.refreshDashboard({ bypassInFlight })
          : await mcpClient.getDashboard({ bypassInFlight, localOnly, background });
        if (seq !== fetchSeqRef.current) return false;
        const normalized = normalizeDashboardSnapshot(rawSnap, DEFAULT_LIVE_CONFIG);
        const guarded = mergeLiveSnapshotWithGuard(
          lastLiveSnapRef.current,
          normalized,
          syncTrackerRef.current
        );
        const finalSnap = applyPendingNotesAndDetectStale(rawSnap, guarded);
        lastLiveSnapRef.current = finalSnap;
        if (!localOnly) {
          pollBackoffRef.current = 0;
          setLastPollError(null);
          setHostConnectError(null);
        }
        setDashboard(finalSnap);
        if (rawSnap.activeRaces !== undefined) {
          setRaces(rawSnap.activeRaces);
        } else if (rawSnap.activeRace !== undefined) {
          setRaces(rawSnap.activeRace ? [rawSnap.activeRace] : []);
        }
        return true;
      } catch (err) {
        if (seq !== fetchSeqRef.current) return false;
        const msg = err instanceof Error ? err.message : String(err);
        if (!localOnly) {
          pollBackoffRef.current = Math.min(3, pollBackoffRef.current + 1);
          setLastPollError(msg);
        }
        if (!silent) {
          showToast(
            isEnRef.current
              ? `Refresh failed (showing cached data): ${msg}`
              : `刷新受阻，暂保留上次数据: ${msg}`
          );
        }
        return false;
      } finally {
        if (silent) {
          setBackgroundSyncing(false);
        } else {
          setLoading(false);
        }
      }
    },
    [applyPendingNotesAndDetectStale, showToast]
  );

  const tasks = useMemo(() => dashboard.tasks || [], [dashboard.tasks]);
  const { runningTaskCount, queuedTaskCount } = useMemo(() => {
    let running = 0;
    let queued = 0;
    for (const t of tasks) {
      if (t.status === 'running') running += 1;
      else if (t.status === 'queued') queued += 1;
    }
    return { runningTaskCount: running, queuedTaskCount: queued };
  }, [tasks]);
  const activeTaskCount = runningTaskCount + queuedTaskCount;

  const runningRaces = useMemo(
    () => races.filter((r) => r.status === 'running' || r.status === 'cleaning'),
    [races]
  );
  const runningRaceCount = runningRaces.length;
  const isLiveRaceRunning = Boolean(hostConnected && runningRaceCount > 0);
  const hasErrorOrStale =
    Boolean(lastPollError) || (dashboard.syncSummary?.staleCount ?? 0) > 0;

  const pollPolicySnapshotRef = useRef({
    pollIntervalSec: dashboard.config?.pollIntervalSec,
    runtimeCount: dashboard.runtimes.length,
    activeTaskCount,
    runningRaceCount,
    hasErrorOrStale,
    documentHidden,
  });
  pollPolicySnapshotRef.current = {
    pollIntervalSec: dashboard.config?.pollIntervalSec,
    runtimeCount: dashboard.runtimes.length,
    activeTaskCount,
    runningRaceCount,
    hasErrorOrStale,
    documentHidden,
  };

  const getLivePollDecision = useCallback(
    (nowMs = Date.now(), hiddenOverride?: boolean) => {
      const snap = pollPolicySnapshotRef.current;
      return resolvePanelPollState({
        pollIntervalSec: snap.pollIntervalSec,
        runtimeCount: snap.runtimeCount,
        activeTaskCount: snap.activeTaskCount,
        runningRaceCount: snap.runningRaceCount,
        hasErrorOrStale: snap.hasErrorOrStale,
        nowMs,
        lastInteractionAtMs: lastInteractionAtRef.current,
        documentHidden: hiddenOverride ?? snap.documentHidden,
      });
    },
    []
  );

  const pollDecision = resolvePanelPollState({
    pollIntervalSec: dashboard.config?.pollIntervalSec,
    runtimeCount: dashboard.runtimes.length,
    activeTaskCount,
    runningRaceCount,
    hasErrorOrStale,
    nowMs: Math.max(Date.now(), idleClockMs),
    lastInteractionAtMs: lastInteractionAtRef.current,
    documentHidden,
  });
  const pollModeRef = useRef<PollPauseMode>(pollDecision.mode);
  pollModeRef.current = pollDecision.mode;
  const pollShouldRunRef = useRef<boolean>(pollDecision.shouldPoll);
  pollShouldRunRef.current = pollDecision.shouldPoll;

  const recordInteraction = useCallback(() => {
    const now = Date.now();
    const wasIdleSleep =
      pollModeRef.current === 'idle_sleep' || getLivePollDecision(now).mode === 'idle_sleep';
    lastInteractionThrottleRef.current = now;
    lastInteractionAtRef.current = now;
    if (wasIdleSleep) {
      setIdleClockMs(now);
    }
  }, [getLivePollDecision]);

  const triggerWakeSyncIfNeeded = useCallback(
    (modeBeforeWake: PollPauseMode, trigger: WakeTrigger, nowMs = Date.now()) => {
      if (!hostConnectedRef.current || connectingHostRef.current) return;
      const rawFetchedAt = lastLiveSnapRef.current?.fetchedAt;
      const parsedFetchedAt = rawFetchedAt ? Date.parse(rawFetchedAt) : NaN;
      const lastFetchedAtMs =
        Number.isFinite(parsedFetchedAt) && parsedFetchedAt > 0 ? parsedFetchedAt : null;
      if (
        !shouldSyncOnWake({
          mode: modeBeforeWake,
          lastFetchedAtMs,
          nowMs,
          trigger,
        })
      ) {
        return;
      }
      if (wakeSyncInFlightRef.current || nowMs - lastWakeSyncAtRef.current < 2000) {
        return;
      }
      wakeSyncInFlightRef.current = true;
      lastWakeSyncAtRef.current = nowMs;
      void fetchLive({ silent: true }).finally(() => {
        wakeSyncInFlightRef.current = false;
      });
    },
    [fetchLive]
  );

  useEffect(() => {
    void mcpClient.init({
      onThemeChange: (nextTheme) => {
        document.documentElement.setAttribute('data-theme', nextTheme);
      },
      onLocaleHint: (rawLocale) => {
        applyHostLocaleHint(rawLocale);
      },
      onHostConnected: (connected, _canOpenLink, connectError) => {
        setHostConnected(connected);
        if (connected) {
          const seq = ++fetchSeqRef.current;
          void mcpClient
            .getDashboard()
            .then((rawSnap) => {
              if (seq !== fetchSeqRef.current) return;
              const snap = normalizeDashboardSnapshot(rawSnap, DEFAULT_LIVE_CONFIG);
              const guarded = mergeLiveSnapshotWithGuard(
                lastLiveSnapRef.current,
                snap,
                syncTrackerRef.current
              );
              const finalSnap = applyPendingNotesAndDetectStale(rawSnap, guarded);
              lastLiveSnapRef.current = finalSnap;
              pollBackoffRef.current = 0;
              setLastPollError(null);
              setDashboard(finalSnap);
              if (rawSnap.activeRaces !== undefined) {
                setRaces(rawSnap.activeRaces);
              } else if (rawSnap.activeRace !== undefined) {
                setRaces(rawSnap.activeRace ? [rawSnap.activeRace] : []);
              }
              setHostConnectError(null);
              setConnectingHost(false);
            })
            .catch((err) => {
              if (seq !== fetchSeqRef.current) return;
              const msg = err instanceof Error ? err.message : String(err);
              pollBackoffRef.current = Math.min(3, pollBackoffRef.current + 1);
              setLastPollError(msg);
              setHostConnectError(
                mcpClient.isLoopbackConsole()
                  ? isEnRef.current
                    ? `Local Colab GPU Console connected, but initial sync failed: ${msg}`
                    : `已连接本地 Colab GPU 控制台，但首次拉取状态失败：${msg}`
                  : isEnRef.current
                    ? `Host connected, but initial sync failed: ${msg}`
                    : `已连接宿主，但首次拉取状态失败：${msg}`
              );
              setConnectingHost(false);
              showToast(isEnRef.current ? `Initial sync failed: ${msg}` : `初始化拉取失败: ${msg}`);
            });
        } else {
          if (mcpClient.isEmbedded()) {
            setHostConnectError(
              connectError ||
                (isEnRef.current
                  ? 'Timed out connecting to Antigravity host. Click "Reconnect Host" to retry.'
                  : '连接 Antigravity 宿主超时，请点击「重连宿主」重试')
            );
          } else if (mcpClient.isLoopbackConsole()) {
            setHostConnectError(
              connectError ||
                (isEnRef.current
                  ? 'Local console session expired or unauthorized. Re-open via colab_open_panel or run colab-run.mjs ui.'
                  : '本地控制台会话未授权或已过期，请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开')
            );
          } else {
            setHostConnectError(null);
          }
          setConnectingHost(false);
        }
      },
      onToolDashboard: (rawSnap) => {
        recordInteraction();
        fetchSeqRef.current += 1;
        setConnectingHost(false);
        setHostConnectError(null);
        const snap = normalizeDashboardSnapshot(rawSnap, DEFAULT_LIVE_CONFIG);
        const guarded = mergeLiveSnapshotWithGuard(
          lastLiveSnapRef.current,
          snap,
          syncTrackerRef.current
        );
        const finalSnap = applyPendingNotesAndDetectStale(rawSnap, guarded);
        lastLiveSnapRef.current = finalSnap;
        pollBackoffRef.current = 0;
        setLastPollError(null);
        setDashboard(finalSnap);
        if (rawSnap.activeRaces !== undefined) {
          setRaces(rawSnap.activeRaces);
        } else if (rawSnap.activeRace !== undefined) {
          setRaces(rawSnap.activeRace ? [rawSnap.activeRace] : []);
        }
      },
    });
  }, [applyPendingNotesAndDetectStale, applyHostLocaleHint, recordInteraction, showToast]);

  // Passive user activity, focus, and visibility tracking for idle sleep & quiet wake
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const onUserActivity = (event: Event) => {
      const now = Date.now();
      const currentMode = getLivePollDecision(now).mode;
      if (currentMode !== 'idle_sleep' && now - lastInteractionThrottleRef.current < 1000) {
        return;
      }
      lastInteractionThrottleRef.current = now;
      lastInteractionAtRef.current = now;
      if (currentMode === 'idle_sleep') {
        setIdleClockMs(now);
        const target = event.target;
        const skipWakeSync =
          event.type === 'pointerdown' &&
          target instanceof Element &&
          Boolean(target.closest('[data-skip-wake-sync="true"]'));
        if (!skipWakeSync) {
          triggerWakeSyncIfNeeded('idle_sleep', 'interaction', now);
        }
      }
    };

    const onWindowFocus = () => {
      if (document.hidden) return;
      const now = Date.now();
      const currentMode = getLivePollDecision(now, false).mode;
      lastInteractionThrottleRef.current = now;
      lastInteractionAtRef.current = now;
      if (currentMode === 'idle_sleep') {
        setIdleClockMs(now);
      }
      triggerWakeSyncIfNeeded(currentMode, 'focus', now);
    };

    const onVisibilityChange = () => {
      const hidden = Boolean(document.hidden);
      setDocumentHidden(hidden);
      if (hidden) return;
      const now = Date.now();
      const modeBeforeWake = getLivePollDecision(now, false).mode;
      lastInteractionThrottleRef.current = now;
      lastInteractionAtRef.current = now;
      if (modeBeforeWake === 'idle_sleep') {
        setIdleClockMs(now);
      }
      triggerWakeSyncIfNeeded(modeBeforeWake, 'visibility', now);
    };

    const passiveOpts: AddEventListenerOptions = { passive: true };
    window.addEventListener('pointerdown', onUserActivity, passiveOpts);
    window.addEventListener('keydown', onUserActivity, passiveOpts);
    window.addEventListener('wheel', onUserActivity, passiveOpts);
    window.addEventListener('touchstart', onUserActivity, passiveOpts);
    window.addEventListener('focus', onWindowFocus, passiveOpts);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.removeEventListener('pointerdown', onUserActivity);
      window.removeEventListener('keydown', onUserActivity);
      window.removeEventListener('wheel', onUserActivity);
      window.removeEventListener('touchstart', onUserActivity);
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [getLivePollDecision, triggerWakeSyncIfNeeded]);

  // Calm serial polling only when policy is 'active' or 'retrying' (zero timers while idle)
  useEffect(() => {
    if (!hostConnected || !pollDecision.shouldPoll || pollDecision.baseIntervalSec === 0) {
      return;
    }

    const baseSec = pollDecision.baseIntervalSec;
    let cancelled = false;
    let timerId: number | null = null;

    const scheduleNext = () => {
      if (cancelled || !pollShouldRunRef.current) return;
      const delayMs = computePollDelayMs(baseSec, pollBackoffRef.current);
      timerId = window.setTimeout(async () => {
        timerId = null;
        if (cancelled || !pollShouldRunRef.current) return;
        const liveDecision = getLivePollDecision(Date.now());
        if (!liveDecision.shouldPoll) {
          if (liveDecision.mode === 'idle_sleep') {
            setIdleClockMs(Date.now());
          }
          return;
        }
        await fetchLive({ silent: true, background: true });
        if (!cancelled && pollShouldRunRef.current) {
          scheduleNext();
        }
      }, delayMs);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [
    hostConnected,
    pollDecision.shouldPoll,
    pollDecision.baseIntervalSec,
    fetchLive,
    getLivePollDecision,
  ]);

  // Single lightweight local timeout to enter 'idle_sleep' cleanly between poll ticks
  const canTransitionToIdleSleep =
    pollDecision.idleRemainingMs !== null && pollDecision.idleRemainingMs > 0;

  useEffect(() => {
    if (!hostConnected || !canTransitionToIdleSleep) return;

    let cancelled = false;
    let timerId: number | null = null;

    const armIdleSleepTimer = () => {
      if (cancelled) return;
      const now = Date.now();
      const elapsed = Math.max(0, now - lastInteractionAtRef.current);
      const remaining = PANEL_IDLE_SLEEP_MS - elapsed;
      if (remaining <= 0) {
        setIdleClockMs(now);
        return;
      }
      timerId = window.setTimeout(() => {
        timerId = null;
        armIdleSleepTimer();
      }, remaining + 50);
    };

    armIdleSleepTimer();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [hostConnected, pollDecision.mode, canTransitionToIdleSleep]);

  // Live backend race job polling while active
  const raceProgressRef = useRef<Map<string, { wonCount: number; status: ActiveRaceState['status'] }>>(
    new Map()
  );
  useEffect(() => {
    const nextMap = new Map<string, { wonCount: number; status: ActiveRaceState['status'] }>();
    for (const r of races) {
      nextMap.set(r.id, { wonCount: r.wonCount, status: r.status });
    }
    raceProgressRef.current = nextMap;
  }, [races]);

  const raceNotifySoundRef = useRef<boolean>(true);
  raceNotifySoundRef.current = dashboard.config?.raceNotifySound ?? true;

  useEffect(() => {
    if (!isLiveRaceRunning) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await mcpClient.callTool<{
          race: ActiveRaceState | null;
          races?: ActiveRaceState[];
        }>('app_race_status', {});
        if (cancelled) return;
        const nextRaces = Array.isArray(res?.races)
          ? res.races
          : res?.race
            ? [res.race]
            : null;
        if (nextRaces) {
          let gained = false;
          let finishedAny = false;
          let shouldChimeFallback = false;
          for (const nextRace of nextRaces) {
            const prev = raceProgressRef.current.get(nextRace.id);
            const prevWon = prev?.wonCount ?? 0;
            const wasActive =
              prev ? prev.status === 'running' || prev.status === 'cleaning' : true;
            const finished = nextRace.status !== 'running' && nextRace.status !== 'cleaning';
            const wonIncreased = nextRace.wonCount > prevWon;
            if (wonIncreased) {
              gained = true;
              if (
                raceNotifySoundRef.current &&
                (nextRace.backendSoundWonCount ?? 0) < nextRace.wonCount
              ) {
                shouldChimeFallback = true;
              }
            }
            if (finished && wasActive) {
              finishedAny = true;
              if (nextRace.status === 'completed' || wonIncreased) {
                showToast(nextRace.statusMessage);
              }
            } else if (wonIncreased) {
              showToast(nextRace.statusMessage);
            }
          }
          setRaces(nextRaces);
          if (shouldChimeFallback) {
            void playWebAudioChime();
          }
          if (gained || finishedAny) {
            void fetchLive({ silent: true });
          }
        }
      } catch {
        // tolerate single poll failure while racing
      }
    };
    const timer = window.setInterval(() => void poll(), 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isLiveRaceRunning, fetchLive, showToast]);

  const sleepHotReload = useCallback((ms: number): Promise<void> => {
    return new Promise((resolve) => {
      const timerId = window.setTimeout(() => {
        hotReloadTimersRef.current.delete(timerId);
        resolve();
      }, Math.max(0, ms));
      hotReloadTimersRef.current.add(timerId);
    });
  }, []);

  const pollUntilHotReloaded = useCallback(
    async (opts: {
      previousVersion?: string | null;
      previousBuildId?: string | null;
      expectedVersion?: string | null;
    }): Promise<boolean> => {
      const runId = ++hotReloadRunIdRef.current;
      setHotReloadSucceededVersion(null);
      setUpdateReloading(true);

      const startedAt = Date.now();
      const scheduleOffsetsMs = [350, 900, 1600, 2600];

      for (const offsetMs of scheduleOffsetsMs) {
        const remaining = offsetMs - (Date.now() - startedAt);
        if (remaining > 0) {
          await sleepHotReload(remaining);
        }
        if (!mountedRef.current || hotReloadRunIdRef.current !== runId) {
          return false;
        }
        if (!mcpClient.isHostConnected()) {
          continue;
        }

        const [checkSettled] = await Promise.allSettled([
          mcpClient.checkUpdate(true),
          fetchLive({ silent: true, bypassInFlight: true, localOnly: true }),
        ]);

        if (!mountedRef.current || hotReloadRunIdRef.current !== runId) {
          return false;
        }

        if (checkSettled.status === 'fulfilled') {
          const checked = checkSettled.value;
          const buildChanged = Boolean(
            opts.previousBuildId &&
              checked.serverBuildId &&
              checked.serverBuildId !== opts.previousBuildId
          );
          const versionChanged = Boolean(
            opts.previousVersion &&
              checked.currentVersion &&
              checked.currentVersion !== opts.previousVersion
          );
          const reloadConfirmed =
            checked.restartRequired === false || buildChanged || versionChanged;

          setUpdateInfo(checked);

          if (reloadConfirmed) {
            hotReloadedBuildIdRef.current =
              checked.serverBuildId || dashboardRef.current.serverBuildId || null;
            setBackendStale(Boolean(checked.restartRequired));
            const resolvedVersion =
              checked.currentVersion ||
              opts.expectedVersion ||
              dashboardRef.current.pluginVersion ||
              '';
            setHotReloadSucceededVersion(resolvedVersion || 'latest');
            setUpdateReloading(false);
            showToast(
              isEnRef.current
                ? `⚡ MCP server hot-reloaded to v${resolvedVersion} (zero Antigravity restart)`
                : `⚡ MCP 服务端已无感热切换至 v${resolvedVersion}（无需重启 Antigravity）`
            );
            void fetchLive({ silent: true, bypassInFlight: true });
            return true;
          }
        }
      }

      if (!mountedRef.current || hotReloadRunIdRef.current !== runId) {
        return false;
      }

      const snapBuildId = dashboardRef.current.serverBuildId;
      const snapVersion = dashboardRef.current.pluginVersion;
      if (
        (opts.previousBuildId && snapBuildId && snapBuildId !== opts.previousBuildId) ||
        (opts.previousVersion && snapVersion && snapVersion !== opts.previousVersion)
      ) {
        hotReloadedBuildIdRef.current = snapBuildId || null;
        const resolvedVersion = snapVersion || opts.expectedVersion || '';
        setBackendStale(false);
        setHotReloadSucceededVersion(resolvedVersion || 'latest');
        setUpdateReloading(false);
        showToast(
          isEnRef.current
            ? `⚡ MCP server hot-reloaded to v${resolvedVersion} (zero Antigravity restart)`
            : `⚡ MCP 服务端已无感热切换至 v${resolvedVersion}（无需重启 Antigravity）`
        );
        void fetchLive({ silent: true, bypassInFlight: true });
        return true;
      }

      setUpdateReloading(false);
      showToast(
        isEnRef.current
          ? 'Hot-reload triggered; click "↻ Check for Updates" to confirm the active server version.'
          : '无感热切换已触发，请点击「↻ 立即检查更新」确认新服务端版本'
      );
      return false;
    },
    [fetchLive, showToast, sleepHotReload]
  );

  const handleCheckUpdate = useCallback(
    async (force = false) => {
      if (!mcpClient.isHostConnected()) {
        if (force) {
          showToast(
            isLoopbackConsole
              ? isEnRef.current
                ? 'Local console session disconnected; re-open via colab_open_panel or run colab-run.mjs ui.'
                : '本地控制台会话已断开，请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开'
              : isEnRef.current
                ? 'Not connected to Antigravity host; reconnect first.'
                : '尚未连接到 Antigravity 宿主，请先重连宿主'
          );
        }
        return;
      }
      setUpdateChecking(true);
      try {
        const res = await mcpClient.checkUpdate(force);
        setUpdateInfo(res);
        if (res.restartRequired) {
          setBackendStale(true);
          setHotReloadSucceededVersion(null);
        } else if (res.serverBuildId) {
          hotReloadedBuildIdRef.current = res.serverBuildId;
          setBackendStale(false);
        }
        if (force) {
          const targetDiskVer =
            res.appliedVersion || res.diskVersion || res.latestVersion || res.currentVersion;
          if (res.error) {
            showToast(
              isEnRef.current ? `Update check failed: ${res.error}` : `检查更新失败: ${res.error}`
            );
          } else if (res.restartRequired) {
            showToast(
              res.hotReloadSupported !== false
                ? isEnRef.current
                  ? `v${targetDiskVer} detected on disk — click "⚡ Hot-Reload Now" to activate with zero restart.`
                  : `检测到磁盘已更新至 v${targetDiskVer}，点击「⚡ 立即无感热重载」即可免重启生效`
                : isLoopbackConsole
                  ? isEnRef.current
                    ? `v${targetDiskVer} installed on disk — restart your MCP host session (Codex / DSH) and refresh this page to activate.`
                    : `已安装 v${targetDiskVer}，请重启当前宿主（Codex / DSH）MCP 会话并刷新此页面生效`
                  : isEnRef.current
                    ? `v${targetDiskVer} installed on disk — toggle agy-colab off/on in Plugins Manager (or restart Antigravity once for workspace plugins).`
                    : `已安装 v${targetDiskVer}，请在 Plugins Manager 关闭再开启 agy-colab（工作区插件请重启一次 Antigravity）生效`
            );
          } else if (res.updateAvailable && res.latestVersion) {
            showToast(
              isEnRef.current
                ? `New version v${res.latestVersion} available!`
                : `发现新版本 v${res.latestVersion}！`
            );
          } else {
            showToast(
              isEnRef.current
                ? `Already up to date (v${res.currentVersion})`
                : `当前已是最新版本 (v${res.currentVersion})`
            );
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (force) {
          showToast(isEnRef.current ? `Update check failed: ${msg}` : `检查更新失败: ${msg}`);
        }
      } finally {
        setUpdateChecking(false);
      }
    },
    [isLoopbackConsole, showToast]
  );

  const handleReloadServer = useCallback(
    async (opts?: { force?: boolean }) => {
      recordInteraction();
      if (!mcpClient.isHostConnected()) {
        showToast(getDisconnectedActionMsg());
        return;
      }
      if (updateReloadingRef.current) return;

      const prevInfo = updateInfoRef.current;
      const previousVersion =
        prevInfo?.currentVersion || dashboardRef.current.pluginVersion || null;
      const previousBuildId =
        prevInfo?.serverBuildId || dashboardRef.current.serverBuildId || null;

      setHotReloadSucceededVersion(null);
      setUpdateReloading(true);
      try {
        const res = await mcpClient.reloadServer(Boolean(opts?.force));
        if (res.reloading) {
          const targetVer =
            res.diskVersion || prevInfo?.appliedVersion || prevInfo?.diskVersion || '';
          showToast(
            isEnRef.current
              ? `⚡ Hot-swapping MCP server${targetVer ? ` to v${targetVer}` : ''}…`
              : `⚡ 正在无感热切换 MCP 服务端${targetVer ? `至 v${targetVer}` : ''}…`
          );
          await pollUntilHotReloaded({
            previousVersion: res.previousVersion || previousVersion,
            previousBuildId: res.previousBuildId || previousBuildId,
            expectedVersion: targetVer || null,
          });
          return;
        }
        setUpdateReloading(false);
        if (!res.supervised) {
          setUpdateInfo((prev) => (prev ? { ...prev, hotReloadSupported: false } : prev));
        }
        showToast(
          res.message ||
            (isEnRef.current
              ? 'Hot-reload was not scheduled.'
              : '未触发服务端无感热重载')
        );
      } catch (err) {
        setUpdateReloading(false);
        const msg = err instanceof Error ? err.message : String(err);
        showToast(isEnRef.current ? `Hot-reload failed: ${msg}` : `热重载失败: ${msg}`);
      }
    },
    [getDisconnectedActionMsg, pollUntilHotReloaded, recordInteraction, showToast]
  );

  const handleApplyUpdate = useCallback(
    async (opts?: { force?: boolean }) => {
      if (!mcpClient.isHostConnected()) {
        showToast(
          isLoopbackConsole
            ? isEnRef.current
              ? 'Local console session disconnected; re-open via colab_open_panel or run colab-run.mjs ui.'
              : '本地控制台会话已断开，请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开'
            : isEnRef.current
              ? 'Not connected to Antigravity host; reconnect first.'
              : '尚未连接到 Antigravity 宿主，请先重连宿主'
        );
        return;
      }
      const prevInfo = updateInfoRef.current;
      const previousVersion =
        prevInfo?.currentVersion || dashboardRef.current.pluginVersion || null;
      const previousBuildId =
        prevInfo?.serverBuildId || dashboardRef.current.serverBuildId || null;

      setHotReloadSucceededVersion(null);
      setUpdateApplying(true);
      try {
        const res = await mcpClient.applyUpdate({ force: Boolean(opts?.force) });
        setBackendStale(Boolean(res.restartRequired));
        setUpdateInfo((prev) => ({
          currentVersion: prev?.currentVersion || res.fromVersion,
          latestVersion: res.toVersion,
          updateAvailable: false,
          repo: prev?.repo || 'Gruu6y/Colab-GPU',
          releaseTag: res.releaseTag,
          releaseName: prev?.releaseName || res.releaseTag,
          releaseUrl: res.releaseUrl || prev?.releaseUrl || null,
          publishedAt: prev?.publishedAt || null,
          releaseNotes: prev?.releaseNotes || null,
          assetName: res.assetName,
          assetSizeBytes: prev?.assetSizeBytes ?? null,
          hasChecksum: true,
          installDir: res.installDir,
          installMode: 'portable',
          canAutoUpdate: true,
          autoUpdateBlockedReason: null,
          appliedVersion: res.toVersion,
          restartRequired: res.restartRequired,
          serverBuildId: prev?.serverBuildId,
          diskVersion: res.toVersion,
          diskBuildId: prev?.diskBuildId,
          hotReloadSupported:
            typeof res.hotReloadSupported === 'boolean'
              ? res.hotReloadSupported
              : prev?.hotReloadSupported,
          checkedAt: res.appliedAt,
          error: null,
        }));

        if (res.hotReloadScheduled === true) {
          setUpdateReloading(true);
          showToast(
            isEnRef.current
              ? `Updated to v${res.toVersion} (SHA-256 verified) — hot-swapping MCP server…`
              : `已更新到 v${res.toVersion}（SHA-256 校验通过），正在无感热切换 MCP 服务端…`
          );
          void pollUntilHotReloaded({
            previousVersion: previousVersion || res.fromVersion,
            previousBuildId,
            expectedVersion: res.toVersion,
          });
          return;
        }

        showToast(
          isLoopbackConsole
            ? isEnRef.current
              ? `Updated to v${res.toVersion} (SHA-256 verified). Restart your MCP host session (Codex / DSH) and refresh this page to activate.`
              : `已更新到 v${res.toVersion}（SHA-256 校验通过），请重启当前宿主（Codex / DSH）MCP 会话并刷新此页面生效`
            : res.hotReloadSupported !== false
              ? isEnRef.current
                ? `Updated to v${res.toVersion} (SHA-256 verified). Click "⚡ Hot-Reload Now" to activate without restarting Antigravity.`
                : `已更新到 v${res.toVersion}（SHA-256 校验通过），点击「⚡ 立即无感热重载」即可免重启生效`
              : isEnRef.current
                ? `Updated to v${res.toVersion} (SHA-256 verified). Toggle agy-colab off/on in Plugins Manager (or restart Antigravity once for workspace plugins) to activate.`
                : `已更新到 v${res.toVersion}（SHA-256 校验通过），请在 Plugins Manager 关闭再开启 agy-colab（工作区插件请重启一次 Antigravity）生效`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(isEnRef.current ? `Update failed: ${msg}` : `更新失败: ${msg}`);
      } finally {
        setUpdateApplying(false);
      }
    },
    [isLoopbackConsole, pollUntilHotReloaded, showToast]
  );

  // Quietly check GitHub Releases once after connecting to host
  useEffect(() => {
    if (!hostConnected || updateCheckedOnBootRef.current) return;
    updateCheckedOnBootRef.current = true;
    void handleCheckUpdate(false);
  }, [hostConnected, handleCheckUpdate]);

  const handleReconnectHost = useCallback(async () => {
    recordInteraction();
    if (reconnectingRef.current) return;
    setReconnecting(true);
    try {
      if (mcpClient.isHostConnected()) {
        const ok = await fetchLive({ silent: false, force: true });
        if (ok) {
          setHostConnectError(null);
          showToast(pick('已同步最新 Colab 状态', 'Synced latest Colab state'));
        }
        return;
      }

      const ok = await mcpClient.reconnect();
      if (ok) {
        showToast(
          isLoopbackConsole
            ? pick('已重新连接到本地 Colab GPU 控制台', 'Reconnected to Local Colab GPU Console')
            : pick('已重新连接到 Antigravity 宿主', 'Reconnected to Antigravity host')
        );
      } else {
        const msg =
          mcpClient.getLastConnectError() ||
          (isLoopbackConsole
            ? pick(
                '本地控制台会话未授权或已过期，请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开',
                'Local console session expired or unauthorized. Re-open via colab_open_panel or run colab-run.mjs ui.'
              )
            : pick('仍未连接到 Antigravity 宿主', 'Still unable to reach Antigravity host'));
        setHostConnectError(msg);
        showToast(
          isLoopbackConsole
            ? pick(`重连控制台失败: ${msg}`, `Reconnect failed: ${msg}`)
            : pick(`重连宿主失败: ${msg}`, `Reconnect failed: ${msg}`)
        );
      }
    } finally {
      setReconnecting(false);
    }
  }, [fetchLive, isLoopbackConsole, pick, recordInteraction, showToast]);

  const handleToggleKeepConfirmed = useCallback(
    async (endpoint: string, keep: boolean, snoozeMinutes = 60) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        showToast(getDisconnectedActionMsg());
        return;
      }
      const target = dashboardRef.current.runtimes.find((r) => r.endpoint === endpoint);
      const targetName = target?.sessionName || endpoint;
      const effectiveMinutes = keep
        ? Math.max(1, Math.min(720, Math.round(snoozeMinutes || 60)))
        : 0;
      const nextSnoozeUntil = keep
        ? new Date(Date.now() + effectiveMinutes * 60_000).toISOString()
        : null;
      fetchSeqRef.current += 1;

      const patchRuntime = (snap: DashboardSnapshot): DashboardSnapshot => ({
        ...snap,
        runtimes: snap.runtimes.map((r) =>
          r.endpoint === endpoint
            ? { ...r, keepConfirmed: keep, snoozeUntil: nextSnoozeUntil }
            : r
        ),
      });
      setDashboard((prev) => patchRuntime(prev));
      if (lastLiveSnapRef.current) {
        lastLiveSnapRef.current = patchRuntime(lastLiveSnapRef.current);
      }

      try {
        await mcpClient.callTool('app_snooze_idle', {
          endpoint,
          snoozeMinutes: effectiveMinutes,
          owner: target?.owner,
          sessionName: target?.sessionName,
          accountId: target?.accountId,
        });
        showToast(
          keep
            ? isEnRef.current
              ? `Snoozed ${targetName} for ${formatSnoozeDurationLabel(effectiveMinutes, true)}; will re-alert if still idle`
              : `已静默保留 ${targetName} ${formatSnoozeDurationLabel(effectiveMinutes, false)}，到期若仍空置会再次提醒`
            : isEnRef.current
              ? `Resumed idle alerts for ${targetName}`
              : `已恢复 ${targetName} 空烧提醒`
        );
        void fetchLive({ silent: true, localOnly: true });
      } catch (err) {
        const errStr = err instanceof Error ? err.message : String(err);
        showToast(
          isEnRef.current
            ? `Failed to update snooze, syncing state: ${errStr}`
            : `${keep ? '保留' : '恢复提醒'}写入失败，正在同步真实状态: ${errStr}`
        );
        void fetchLive({ silent: true, localOnly: true });
      }
    },
    [fetchLive, getDisconnectedActionMsg, recordInteraction, showToast]
  );

  const handleToggleKeepAlive = useCallback(
    async (endpoint: string, nextValue: boolean) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        showToast(getDisconnectedActionMsg());
        return;
      }
      const target = dashboardRef.current.runtimes.find((r) => r.endpoint === endpoint);
      const targetName = target?.sessionName || endpoint;
      fetchSeqRef.current += 1;

      const patchRuntime = (snap: DashboardSnapshot): DashboardSnapshot => ({
        ...snap,
        runtimes: snap.runtimes.map((r) =>
          r.endpoint === endpoint
            ? {
                ...r,
                keepAliveEnabled: nextValue,
                keepAliveError: null,
                lastHeartbeatSecAgo: nextValue ? r.lastHeartbeatSecAgo : null,
              }
            : r
        ),
      });
      setDashboard((prev) => patchRuntime(prev));
      if (lastLiveSnapRef.current) {
        lastLiveSnapRef.current = patchRuntime(lastLiveSnapRef.current);
      }

      try {
        await mcpClient.callTool('app_set_keepalive', {
          endpoint,
          enabled: nextValue,
          accountId: target?.accountId,
        });
        showToast(
          nextValue
            ? isEnRef.current
              ? `Enabled 60s background keep-alive for ${targetName}`
              : `已为 ${targetName} 开启 60s 后台保活`
            : isEnRef.current
              ? `Disabled background keep-alive for ${targetName}`
              : `已为 ${targetName} 关闭后台保活`
        );
        void fetchLive({ silent: true, localOnly: true });
        if (nextValue) {
          const timerId = window.setTimeout(() => {
            keepAliveRefreshTimersRef.current.delete(timerId);
            void fetchLive({ silent: true, localOnly: true });
          }, 2000);
          keepAliveRefreshTimersRef.current.add(timerId);
        }
      } catch (err) {
        const errStr = err instanceof Error ? err.message : String(err);
        showToast(
          isEnRef.current
            ? `Failed to update keep-alive, syncing state: ${errStr}`
            : `保活设置写入失败，正在同步真实状态: ${errStr}`
        );
        void fetchLive({ silent: true, localOnly: true });
      }
    },
    [fetchLive, getDisconnectedActionMsg, recordInteraction, showToast]
  );

  const handleRefresh = useCallback(async () => {
    recordInteraction();
    if (!hostConnectedRef.current) {
      if (isEmbeddedHost || isLoopbackConsole) {
        await handleReconnectHost();
      } else {
        showToast(
          pick(
            '尚未连接到 Antigravity 宿主，请在 Antigravity 全局面板打开',
            'Not connected to Antigravity host; open the Colab GPU panel inside Antigravity'
          )
        );
      }
      return;
    }
    const ok = await fetchLive({ silent: false, force: true });
    if (ok) showToast(pick('已拉取最新 Colab 状态', 'Fetched latest Colab state'));
  }, [fetchLive, handleReconnectHost, isEmbeddedHost, isLoopbackConsole, pick, recordInteraction, showToast]);

  const handleUpdateAccountNote = useCallback(
    async (accountId: string, note: string) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        showToast(getDisconnectedActionMsg());
        return;
      }
      const cleanNote = note.trim();
      fetchSeqRef.current += 1;

      setDashboard((prev) => ({
        ...prev,
        accounts: prev.accounts.map((a) => (a.id === accountId ? { ...a, note: cleanNote } : a)),
      }));
      if (lastLiveSnapRef.current) {
        lastLiveSnapRef.current = {
          ...lastLiveSnapRef.current,
          accounts: lastLiveSnapRef.current.accounts.map((a) =>
            a.id === accountId ? { ...a, note: cleanNote } : a
          ),
        };
      }

      try {
        const res = await mcpClient.callTool<{ account?: { note?: string } }>(
          'app_account_update',
          {
            accountId,
            note: cleanNote,
          }
        );
        if (res?.account && 'note' in res.account) {
          delete pendingNotesRef.current[accountId];
          writePendingNotes(pendingNotesRef.current);
          await fetchLive({ silent: true, localOnly: true });
          showToast(pick('备注已保存', 'Note saved'));
        } else {
          pendingNotesRef.current[accountId] = cleanNote;
          writePendingNotes(pendingNotesRef.current);
          setBackendStale(true);
          showToast(
            isLoopbackConsole
              ? pick(
                  '备注已暂存；重启当前宿主（Codex / DSH）MCP 会话并刷新此页面后将自动写入磁盘',
                  'Note staged; will persist automatically after restarting your MCP host session (Codex / DSH) and refreshing this page'
                )
              : pick(
                  '备注已暂存；重载 agy-colab 插件后将自动写入磁盘',
                  'Note staged; will persist automatically once agy-colab plugin is reloaded'
                )
          );
        }
      } catch (err) {
        showToast(
          pick(
            `更新失败: ${err instanceof Error ? err.message : String(err)}`,
            `Update failed: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    },
    [fetchLive, getDisconnectedActionMsg, isLoopbackConsole, pick, recordInteraction, showToast]
  );

  const handleRenameAccount = useCallback(
    async (accountId: string, label: string) => {
      recordInteraction();
      const cleanLabel = label.trim();
      if (!cleanLabel) {
        throw new Error(pick('账号别名不能为空', 'Account label cannot be empty'));
      }
      if (!hostConnectedRef.current) {
        const err = new Error(getDisconnectedActionMsg());
        showToast(err.message);
        throw err;
      }
      fetchSeqRef.current += 1;

      setDashboard((prev) => ({
        ...prev,
        accounts: prev.accounts.map((a) => (a.id === accountId ? { ...a, label: cleanLabel } : a)),
      }));
      if (lastLiveSnapRef.current) {
        lastLiveSnapRef.current = {
          ...lastLiveSnapRef.current,
          accounts: lastLiveSnapRef.current.accounts.map((a) =>
            a.id === accountId ? { ...a, label: cleanLabel } : a
          ),
        };
      }
      try {
        await mcpClient.callTool<{ account?: { label?: string } }>('app_account_update', {
          accountId,
          label: cleanLabel,
        });
        await fetchLive({ silent: true, localOnly: true });
        showToast(pick(`账号别名已更新为「${cleanLabel}」`, `Renamed account to "${cleanLabel}"`));
      } catch (err) {
        void fetchLive({ silent: true, localOnly: true });
        const msg = err instanceof Error ? err.message : String(err);
        showToast(pick(`重命名失败: ${msg}`, `Rename failed: ${msg}`));
        throw err;
      }
    },
    [fetchLive, getDisconnectedActionMsg, pick, recordInteraction, showToast]
  );

  const handleToggleAccountAutoMountDrive = useCallback(
    async (accountId: string, enabled: boolean) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        const err = new Error(getDisconnectedActionMsg());
        showToast(err.message);
        throw err;
      }
      const target = dashboardRef.current.accounts.find((a) => a.id === accountId);
      const label = target?.label || accountId;
      fetchSeqRef.current += 1;

      setDashboard((prev) => ({
        ...prev,
        accounts: prev.accounts.map((a) =>
          a.id === accountId ? { ...a, autoMountDrive: enabled } : a
        ),
      }));
      if (lastLiveSnapRef.current) {
        lastLiveSnapRef.current = {
          ...lastLiveSnapRef.current,
          accounts: lastLiveSnapRef.current.accounts.map((a) =>
            a.id === accountId ? { ...a, autoMountDrive: enabled } : a
          ),
        };
      }

      try {
        await mcpClient.callTool<{ account?: { autoMountDrive?: boolean } }>('app_account_update', {
          accountId,
          autoMountDrive: enabled,
        });
        await fetchLive({ silent: true, localOnly: true });
        showToast(
          enabled
            ? pick(
                `已为「${label}」开启开卡自动静默挂载 Drive（仅对已完成首次授权的账号生效）`,
                `Enabled silent Drive auto-mount on startup for "${label}" (authorized accounts only)`
              )
            : pick(
                `已为「${label}」关闭开卡自动挂载 Drive`,
                `Disabled Drive auto-mount on startup for "${label}"`
              )
        );
      } catch (err) {
        void fetchLive({ silent: true, localOnly: true });
        const msg = err instanceof Error ? err.message : String(err);
        showToast(pick(`自动挂载设置更新失败: ${msg}`, `Failed to update auto-mount: ${msg}`));
        throw err;
      }
    },
    [fetchLive, getDisconnectedActionMsg, pick, recordInteraction, showToast]
  );

  const handleToggleFreezeAccount = useCallback(
    async (accountId: string, frozen: boolean, force = false) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        const err = new Error(getDisconnectedActionMsg());
        showToast(err.message);
        throw err;
      }
      const target = dashboardRef.current.accounts.find((a) => a.id === accountId);
      const targetLabel = target?.label || accountId;
      fetchSeqRef.current += 1;
      setAccountActionBusyId(accountId);

      try {
        await mcpClient.setAccountFrozen(accountId, frozen, force);
        await fetchLive({ force: true });
        showToast(
          frozen
            ? pick(
                `已冻结凭据 ${targetLabel}（已停止同步与抢卡）`,
                `Frozen credentials for ${targetLabel} (sync & racing paused)`
              )
            : pick(`已解冻凭据 ${targetLabel}`, `Unfrozen credentials for ${targetLabel}`)
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(
          frozen
            ? pick(`冻结凭据失败: ${msg}`, `Failed to freeze credentials: ${msg}`)
            : pick(`解冻凭据失败: ${msg}`, `Failed to unfreeze credentials: ${msg}`)
        );
        throw err;
      } finally {
        setAccountActionBusyId(null);
      }
    },
    [fetchLive, getDisconnectedActionMsg, pick, recordInteraction, showToast]
  );

  const handleQuickToggleFreezeFromStrip = useCallback(
    async (accountId: string, frozen: boolean) => {
      try {
        await handleToggleFreezeAccount(accountId, frozen, false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (frozen && isLiveCheckForceableError(msg)) {
          setModalState({
            open: true,
            tab: 'accounts',
            focusAccount: { accountId, mode: 'force-freeze', reason: msg },
          });
        }
      }
    },
    [handleToggleFreezeAccount]
  );

  const handleRequestDeleteFromStrip = useCallback((accountId: string) => {
    setModalState({
      open: true,
      tab: 'accounts',
      focusAccount: { accountId, mode: 'delete' },
    });
  }, []);

  const handleRemoveAccount = useCallback(
    async (accountId: string, force = false) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        const err = new Error(getDisconnectedActionMsg());
        showToast(err.message);
        throw err;
      }
      const target = dashboardRef.current.accounts.find((a) => a.id === accountId);
      const targetLabel = target?.label || accountId;
      fetchSeqRef.current += 1;
      setAccountActionBusyId(accountId);

      try {
        await mcpClient.removeAccount(accountId, force);
        if (accountId in pendingNotesRef.current) {
          delete pendingNotesRef.current[accountId];
          writePendingNotes(pendingNotesRef.current);
        }
        delete syncTrackerRef.current.failureStreaks[accountId];
        if (selectedAccountIdRef.current === accountId) {
          setSelectedAccountId(null);
        }
        await fetchLive({ force: true });
        showToast(pick(`已删除凭据 ${targetLabel}`, `Removed credentials for ${targetLabel}`));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(pick(`移除账号失败: ${msg}`, `Failed to remove account: ${msg}`));
        throw err;
      } finally {
        setAccountActionBusyId(null);
      }
    },
    [fetchLive, getDisconnectedActionMsg, pick, recordInteraction, showToast]
  );

  const handleStartRace = useCallback(
    async (input: StartRaceInput) => {
      recordInteraction();
      const specs = SPEC_PRIORITY_ORDER.filter((id) => input.specs.includes(id));
      if (specs.length === 0) {
        showToast(pick('请至少选择一种要抢的显卡', 'Select at least one target GPU spec'));
        return;
      }
      if (!hostConnectedRef.current) {
        showToast(getDisconnectedActionMsg());
        return;
      }
      const minVramGb = minVramForSpecs(specs);

      setRaceBusy(true);
      try {
        const res = await mcpClient.callTool<{
          race: ActiveRaceState;
          races?: ActiveRaceState[];
        }>('app_race_start', {
          specs,
          minVramGb,
          count: input.count,
          ...(input.accountId ? { accountId: input.accountId } : {}),
        });
        if (Array.isArray(res?.races)) {
          setRaces(res.races);
          setRacerExpanded(false);
        } else if (res?.race) {
          setRaces((prev) => [...prev.filter((r) => r.id !== res.race.id), res.race]);
          setRacerExpanded(false);
        }
      } catch (err) {
        showToast(
          pick(
            `启动抢卡失败: ${err instanceof Error ? err.message : String(err)}`,
            `Failed to start race: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      } finally {
        setRaceBusy(false);
      }
    },
    [getDisconnectedActionMsg, pick, recordInteraction, showToast]
  );

  const handleStopRace = useCallback(
    async (raceId?: string) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        showToast(getDisconnectedActionMsg());
        return;
      }
      try {
        const res = await mcpClient.callTool<{
          race: ActiveRaceState | null;
          races?: ActiveRaceState[];
        }>('app_race_stop', raceId ? { raceId } : {});
        if (Array.isArray(res?.races)) {
          setRaces(res.races);
        } else if (res?.race) {
          setRaces((prev) => prev.map((r) => (r.id === res.race!.id ? res.race! : r)));
        }
        void fetchLive({ silent: true });
      } catch (err) {
        showToast(
          pick(
            `停止失败: ${err instanceof Error ? err.message : String(err)}`,
            `Stop failed: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    },
    [fetchLive, getDisconnectedActionMsg, pick, recordInteraction, showToast]
  );

  const handleDismissRace = useCallback(async (raceId?: string) => {
    if (hostConnectedRef.current) {
      const res = await mcpClient
        .callTool<{ races?: ActiveRaceState[] }>(
          'app_race_dismiss',
          raceId ? { raceId } : {}
        )
        .catch(() => null);
      if (Array.isArray(res?.races)) {
        setRaces(res.races);
        return;
      }
    }
    setRaces((prev) => (raceId ? prev.filter((r) => r.id !== raceId) : []));
  }, []);

  const handleToggleRaceNotify = useCallback(
    async (patch: { raceNotifyDesktop?: boolean; raceNotifySound?: boolean }) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        showToast(getDisconnectedActionMsg());
        return;
      }

      const prevConfig = dashboardRef.current.config;
      const applyConfigPatch = (nextPatch: Partial<PluginConfig>) => {
        setDashboard((prev) => ({
          ...prev,
          config: {
            ...DEFAULT_LIVE_CONFIG,
            ...prev.config,
            ...nextPatch,
          },
        }));
        if (lastLiveSnapRef.current) {
          lastLiveSnapRef.current = {
            ...lastLiveSnapRef.current,
            config: {
              ...DEFAULT_LIVE_CONFIG,
              ...lastLiveSnapRef.current.config,
              ...nextPatch,
            },
          };
        }
      };

      applyConfigPatch(patch);
      try {
        const res = await mcpClient.callTool<{ config?: PluginConfig }>('app_set_config', patch);
        if (res?.config) {
          applyConfigPatch(res.config);
        }
      } catch (err) {
        applyConfigPatch(prevConfig);
        showToast(
          pick(
            `保存提醒设置失败: ${err instanceof Error ? err.message : String(err)}`,
            `Failed to save alert preference: ${err instanceof Error ? err.message : String(err)}`
          )
        );
        void fetchLive({ silent: true, localOnly: true });
      }
    },
    [fetchLive, getDisconnectedActionMsg, pick, recordInteraction, showToast]
  );

  const handleToggleNotifyDesktop = useCallback(
    (enabled: boolean) => {
      void handleToggleRaceNotify({ raceNotifyDesktop: enabled });
    },
    [handleToggleRaceNotify]
  );

  const handleToggleNotifySound = useCallback(
    (enabled: boolean) => {
      void handleToggleRaceNotify({ raceNotifySound: enabled });
    },
    [handleToggleRaceNotify]
  );

  const handleTestRaceNotify = useCallback(async () => {
    if (notifyTestingRef.current) return;
    const wantDesktop = dashboardRef.current.config?.raceNotifyDesktop ?? true;
    const wantSound = dashboardRef.current.config?.raceNotifySound ?? true;
    if (!wantDesktop && !wantSound) {
      showToast(
        pick(
          '当前弹窗与提示音均已关闭，请先开启至少一项再试听',
          'Both popup and sound alerts are muted — enable at least one to test'
        )
      );
      return;
    }
    if (!hostConnectedRef.current) {
      showToast(getDisconnectedActionMsg());
      return;
    }

    setNotifyTesting(true);
    try {
      const res = await mcpClient.callTool<{
        desktopSent: boolean;
        soundPlayed: boolean;
        platform: string;
      }>('app_test_race_notify', {
        desktop: wantDesktop,
        sound: wantSound,
        locale: isEnRef.current ? 'en' : 'zh',
      });
      let webAudioPlayed = false;
      if (wantSound && !res?.soundPlayed) {
        webAudioPlayed = await playWebAudioChime();
      }
      const soundOk = wantSound ? Boolean(res?.soundPlayed || webAudioPlayed) : false;
      const desktopOk = wantDesktop ? Boolean(res?.desktopSent) : false;

      if (wantDesktop && wantSound) {
        if (desktopOk && soundOk) {
          showToast(
            res?.soundPlayed
              ? pick('已发送桌面弹窗并播放系统提示音', 'Desktop popup sent and system sound played')
              : pick('已发送桌面弹窗并播放面板和弦提示音', 'Desktop popup sent and panel Web Audio chime played')
          );
        } else if (desktopOk || soundOk) {
          showToast(
            pick(
              `测试完成：${desktopOk ? '弹窗已发送' : '弹窗未就绪'}，${soundOk ? '提示音已播放' : '提示音受限'}`,
              `Test partial: popup ${desktopOk ? 'sent' : 'unavailable'}, sound ${soundOk ? 'played' : 'blocked'}`
            )
          );
        } else {
          showToast(
            pick(
              '未能触发系统弹窗与提示音，请检查系统通知权限或音频输出',
              'Neither desktop popup nor sound could fire — check OS notification/audio permissions'
            )
          );
        }
      } else if (wantSound) {
        showToast(
          soundOk
            ? res?.soundPlayed
              ? pick('已播放系统提示音', 'System alert sound played')
              : pick('已播放面板和弦提示音（Web Audio）', 'Panel Web Audio chime played')
            : pick('提示音播放受浏览器静音策略限制', 'Sound playback blocked by browser autoplay policy')
        );
      } else {
        showToast(
          desktopOk
            ? pick('已发送测试桌面弹窗', 'Test desktop popup sent')
            : pick('未能发送系统桌面弹窗，请检查系统通知权限', 'Desktop popup unavailable — check OS notification settings')
        );
      }
    } catch (err) {
      showToast(
        pick(
          `测试通知失败: ${err instanceof Error ? err.message : String(err)}`,
          `Test notification failed: ${err instanceof Error ? err.message : String(err)}`
        )
      );
    } finally {
      setNotifyTesting(false);
    }
  }, [getDisconnectedActionMsg, pick, showToast]);

  const handleConfirmStop = useCallback(
    async (rt: RuntimeView) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        showToast(getDisconnectedActionMsg());
        return;
      }
      setStopBusy(true);
      fetchSeqRef.current += 1;
      try {
        const res = await mcpClient.callTool<{ stopped: boolean; remainingCount: number }>(
          'app_stop_runtime',
          { accountId: rt.accountId, endpoint: rt.endpoint }
        );
        if (res.stopped) {
          delete syncTrackerRef.current.idleSinceMs[rt.endpoint];
          delete syncTrackerRef.current.lastResourcesAtMs[rt.endpoint];
          if (lastLiveSnapRef.current) {
            lastLiveSnapRef.current = {
              ...lastLiveSnapRef.current,
              runtimes: lastLiveSnapRef.current.runtimes.filter((r) => r.endpoint !== rt.endpoint),
            };
          }
        }
        showToast(
          res.stopped
            ? pick(`已停机并核验释放 ${rt.sessionName}`, `Stopped and verified release of ${rt.sessionName}`)
            : pick('停机核验未归零，请重试', 'Stop verification did not reach zero; please retry')
        );
        setConfirmRuntime(null);
        await fetchLive({ force: true });
      } catch (err) {
        showToast(
          pick(
            `停机失败: ${err instanceof Error ? err.message : String(err)}`,
            `Stop failed: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      } finally {
        setStopBusy(false);
      }
    },
    [fetchLive, getDisconnectedActionMsg, pick, recordInteraction, showToast]
  );

  const applyOptimisticRuntimePatch = useCallback(
    (
      endpoint: string,
      updater: (rt: RuntimeView) => RuntimeView,
      options?: { clearGhostAlert?: boolean }
    ): DashboardSnapshot | null => {
      let prevCaptured: DashboardSnapshot | null = null;
      const patchSnap = (snap: DashboardSnapshot): DashboardSnapshot => {
        const nextRuntimes = snap.runtimes.map((r) => (r.endpoint === endpoint ? updater(r) : r));
        const nextAlerts = options?.clearGhostAlert
          ? snap.alerts.filter((a) => !(a.code === 'GHOST_GPU' && a.endpoint === endpoint))
          : snap.alerts;
        const idleAlertMin = snap.config?.idleAlertMinutes ?? 15;
        return recomputeSnapshotTotals(
          {
            ...snap,
            runtimes: nextRuntimes,
            alerts: nextAlerts,
          },
          idleAlertMin
        );
      };

      setDashboard((prev) => {
        prevCaptured = prev;
        return patchSnap(prev);
      });
      if (lastLiveSnapRef.current) {
        if (!prevCaptured) {
          prevCaptured = lastLiveSnapRef.current;
        }
        lastLiveSnapRef.current = patchSnap(lastLiveSnapRef.current);
      }
      return prevCaptured;
    },
    []
  );

  const handleUpdateLease = useCallback(
    async (endpoint: string, owner: string) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        showToast(getDisconnectedActionMsg());
        return;
      }
      const cleanOwner = owner.trim();
      const rt = dashboardRef.current.runtimes.find((r) => r.endpoint === endpoint);
      fetchSeqRef.current += 1;

      const prevSnap = applyOptimisticRuntimePatch(
        endpoint,
        (cur) => {
          const nextIsGhost = cleanOwner ? false : cur.isGhost;
          const fallbackOwner =
            cur.sessionName && !cur.sessionName.startsWith('[?]')
              ? `session:${cur.sessionName}`
              : '未登记归属';
          return {
            ...cur,
            leaseState: 'in_use',
            isGhost: nextIsGhost,
            owner: cleanOwner || fallbackOwner,
            ...(cleanOwner ? { ownerNote: '' } : {}),
          };
        },
        { clearGhostAlert: Boolean(cleanOwner) }
      );

      try {
        await mcpClient.callTool('app_update_lease', {
          endpoint,
          owner: cleanOwner,
          ...(rt
            ? {
                accountId: rt.accountId,
                sessionName: rt.sessionName.startsWith('[?]') ? rt.endpoint : rt.sessionName,
                accelerator: rt.accelerator,
                machineShape: rt.machineShape === 'High-RAM' ? 'High-RAM' : 'Standard',
                vramGb: rt.resources?.vramTotalGb ?? null,
              }
            : {}),
        });
        showToast(
          cleanOwner
            ? pick(`已更新归属标签：${cleanOwner}`, `Updated lease owner: ${cleanOwner}`)
            : pick('已清除自定义归属标签', 'Cleared custom lease owner')
        );
        await fetchLive({ silent: true, localOnly: true });
      } catch (err) {
        if (prevSnap) {
          lastLiveSnapRef.current = prevSnap;
          setDashboard(prevSnap);
        }
        showToast(
          pick(
            `更新归属失败: ${err instanceof Error ? err.message : String(err)}`,
            `Failed to update lease: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    },
    [applyOptimisticRuntimePatch, fetchLive, getDisconnectedActionMsg, pick, recordInteraction, showToast]
  );

  const handleSetLeaseReady = useCallback(
    async (rt: RuntimeView) => {
      recordInteraction();
      if (!hostConnectedRef.current) {
        showToast(getDisconnectedActionMsg());
        return;
      }
      fetchSeqRef.current += 1;

      const prevSnap = applyOptimisticRuntimePatch(
        rt.endpoint,
        (cur) => ({
          ...cur,
          leaseState: 'ready',
          isGhost: false,
          sessionName: cur.sessionName.startsWith('[?]') ? cur.endpoint : cur.sessionName,
          owner: '待用 · 等待 Agent 认领',
          snoozeUntil: null,
          keepConfirmed: false,
        }),
        { clearGhostAlert: true }
      );

      try {
        await mcpClient.callTool('app_update_lease', {
          endpoint: rt.endpoint,
          owner: '',
          state: 'ready',
          accountId: rt.accountId,
          sessionName: rt.sessionName.startsWith('[?]') ? rt.endpoint : rt.sessionName,
          accelerator: rt.accelerator,
          machineShape: rt.machineShape === 'High-RAM' ? 'High-RAM' : 'Standard',
          vramGb: rt.resources?.vramTotalGb ?? null,
        });
        showToast(
          pick(
            `已将 ${rt.sessionName} 放入待用 (READY) 池，Agent 可直接发现认领`,
            `Moved ${rt.sessionName} into READY pool for Agent discover/claim`
          )
        );
        await fetchLive({ silent: true, localOnly: true });
      } catch (err) {
        if (prevSnap) {
          lastLiveSnapRef.current = prevSnap;
          setDashboard(prevSnap);
        }
        showToast(
          pick(
            `设为待用失败: ${err instanceof Error ? err.message : String(err)}`,
            `Failed to set card READY: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    },
    [applyOptimisticRuntimePatch, fetchLive, getDisconnectedActionMsg, pick, recordInteraction, showToast]
  );

  const handleToggleRacer = useCallback(() => {
    setRacerExpanded((v) => !v);
  }, []);

  const handleCloseRacer = useCallback(() => {
    setRacerExpanded(false);
  }, []);

  const handleOpenSettings = useCallback(() => {
    setModalState({
      open: true,
      tab: dashboardRef.current.accounts.length === 0 ? 'import' : 'accounts',
      focusAccount: null,
    });
  }, []);

  const handleOpenUpdateTab = useCallback(() => {
    setModalState({
      open: true,
      tab: 'update',
      focusAccount: null,
    });
  }, []);

  const handleOpenAuthModal = useCallback(() => {
    setModalState({ open: true, tab: 'oauth', focusAccount: null });
  }, []);

  const handleOpenAccountManageModal = useCallback(() => {
    setModalState({ open: true, tab: 'accounts', focusAccount: null });
  }, []);

  const handleCloseModal = useCallback(() => {
    setModalState((s) => ({ ...s, open: false, focusAccount: null }));
  }, []);

  const handleEmergencyStopAlert = useCallback(
    (alert: DashboardSnapshot['alerts'][number]) => {
      setActivePage('pools');
      const target = dashboardRef.current.runtimes.find((r) => r.endpoint === alert.endpoint);
      if (target) setConfirmRuntime(target);
    },
    []
  );

  const handleNavigatePools = useCallback(() => {
    setActivePage('pools');
  }, []);

  const handleConfigUpdated = useCallback(
    (nextCfg: PluginConfig) => {
      recordInteraction();
      const prevCfg = dashboardRef.current.config;
      const mergedCfg: PluginConfig = {
        ...DEFAULT_LIVE_CONFIG,
        ...prevCfg,
        ...(nextCfg || {}),
      };
      const proxyChanged = hasProxyConfigChanged(prevCfg, mergedCfg);
      setDashboard((prev) => ({
        ...prev,
        config: {
          ...DEFAULT_LIVE_CONFIG,
          ...prev.config,
          ...(nextCfg || {}),
        },
      }));
      if (lastLiveSnapRef.current) {
        lastLiveSnapRef.current = {
          ...lastLiveSnapRef.current,
          config: mergedCfg,
        };
      }
      // AuthProxyModal invokes onAccountAdded synchronously right after onConfigUpdated for toast feedback;
      // prevent that follow-up call from triggering an unnecessary remote force refresh.
      suppressNextAccountAddedRefreshRef.current = true;
      queueMicrotask(() => {
        suppressNextAccountAddedRefreshRef.current = false;
      });
      if (hostConnectedRef.current) {
        void fetchLive(
          proxyChanged
            ? { silent: true, force: true }
            : { silent: true, localOnly: true }
        );
      }
    },
    [fetchLive, recordInteraction]
  );

  const handleAccountAdded = useCallback(
    (msg: string) => {
      recordInteraction();
      showToast(msg);
      if (suppressNextAccountAddedRefreshRef.current) {
        suppressNextAccountAddedRefreshRef.current = false;
        return;
      }
      if (hostConnectedRef.current) {
        void fetchLive({ force: true });
      }
    },
    [fetchLive, recordInteraction, showToast]
  );

  const handleCloseConfirmDialog = useCallback(() => {
    setConfirmRuntime(null);
  }, []);

  const handleCloseDriveMountModal = useCallback(() => {
    setDriveMountRuntime(null);
  }, []);

  const handleDriveMounted = useCallback(
    (res: DriveMountResult) => {
      recordInteraction();
      const mountedAt = new Date().toISOString();
      setDashboard((prev) => ({
        ...prev,
        runtimes: prev.runtimes.map((rt) =>
          rt.endpoint === res.endpoint
            ? {
                ...rt,
                driveMounted: true,
                driveMountPath: res.mountPath,
                driveMountedAt: mountedAt,
                driveAutoMountStatus: 'mounted',
                driveAutoMountNote: null,
              }
            : rt
        ),
      }));
      setDriveMountRuntime((prev) =>
        prev && prev.endpoint === res.endpoint
          ? {
              ...prev,
              driveMounted: true,
              driveMountPath: res.mountPath,
              driveMountedAt: mountedAt,
              driveAutoMountStatus: 'mounted',
              driveAutoMountNote: null,
            }
          : prev
      );
      showToast(
        isEnRef.current
          ? `Google Drive mounted at ${res.mountPath}`
          : `Google Drive 已挂载至 ${res.mountPath}`
      );
      if (hostConnectedRef.current) {
        void fetchLive({ silent: true, force: true });
      }
    },
    [fetchLive, recordInteraction, showToast]
  );

  const handleOpenTunnelPorts = useCallback(
    async (
      runtime: RuntimeView,
      ports: Array<{ remotePort: number; localPort?: number; label?: string }>,
      force = false
    ) => {
      recordInteraction();
      const res = await mcpClient.manageTunnel({
        action: 'open',
        endpoint: runtime.endpoint,
        ports,
        force,
      });
      showToast(res.message);
      if (hostConnectedRef.current) {
        void fetchLive({ silent: true, localOnly: true });
      }
    },
    [fetchLive, recordInteraction, showToast]
  );

  const handleCloseTunnelPorts = useCallback(
    async (runtime: RuntimeView, ports?: number[]) => {
      recordInteraction();
      const res = await mcpClient.manageTunnel({
        action: 'close',
        endpoint: runtime.endpoint,
        ...(ports && ports.length > 0 ? { ports } : {}),
      });
      showToast(res.message);
      if (hostConnectedRef.current) {
        void fetchLive({ silent: true, localOnly: true });
      }
    },
    [fetchLive, recordInteraction, showToast]
  );

  const handleOpenTunnelUrl = useCallback(
    async (url: string) => {
      recordInteraction();
      const opened = await mcpClient.openExternalUrl(url);
      if (!opened) {
        showToast(
          isEnRef.current
            ? `Open in browser: ${url}`
            : `请在浏览器打开：${url}`
        );
      }
    },
    [recordInteraction, showToast]
  );

  const visibleRuntimes = useMemo(
    () =>
      selectedAccountId
        ? dashboard.runtimes.filter((r) => r.accountId === selectedAccountId)
        : dashboard.runtimes,
    [dashboard.runtimes, selectedAccountId]
  );

  const readyPoolCount = useMemo(() => {
    if (typeof dashboard.totals.readyCount === 'number') {
      return dashboard.totals.readyCount;
    }
    let count = 0;
    for (const rt of dashboard.runtimes) {
      if (!rt.isGhost && rt.leaseState === 'ready' && !(rt.idleReason && !isRuntimeSnoozed(rt))) {
        count += 1;
      }
    }
    return count;
  }, [dashboard.totals.readyCount, dashboard.runtimes]);

  const boundTasksForConfirm = useMemo(() => {
    if (!confirmRuntime) return [];
    return tasks.filter((t) => {
      if (t.status !== 'running') return false;
      if (t.assignedEndpoint === confirmRuntime.endpoint) return true;
      if (Array.isArray(t.assignedEndpoints) && t.assignedEndpoints.includes(confirmRuntime.endpoint)) {
        return true;
      }
      for (const s of t.steps) {
        if (s.status === 'running' && s.assignedEndpoint === confirmRuntime.endpoint) return true;
      }
      return false;
    });
  }, [confirmRuntime, tasks]);

  if (connectingHost) {
    return (
      <div className="app-shell">
        <div
          className="empty-state"
          style={{
            margin: '48px auto',
            maxWidth: 420,
            padding: '28px 20px',
          }}
        >
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              fontWeight: 600,
              fontSize: 14,
              marginBottom: 8,
            }}
          >
            <span className="status-dot race" />
            <span>
              {isLoopbackConsole
                ? pick('正在连接本地 Colab GPU 控制台…', 'Connecting to Local Colab GPU Console…')
                : pick('正在连接 Antigravity 宿主…', 'Connecting to Antigravity Host…')}
            </span>
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
            {isLoopbackConsole
              ? pick(
                  '正在验证本地控制台会话并同步 Colab 账号池、卡池与代理池状态',
                  'Verifying local console session and syncing Colab accounts, GPUs, and proxy pool'
                )
              : pick(
                  '正在建立 MCP 通道并同步 Colab 账号池、卡池与代理池状态',
                  'Establishing MCP channel and syncing Colab accounts, GPUs, and proxy pool'
                )}
          </div>
        </div>
      </div>
    );
  }

  const proxyPool = dashboard.proxyPoolStatus;
  const proxyEnabled = Boolean(dashboard.config?.proxyEnabled);
  const proxySummaryText = !proxyEnabled
    ? pick('直连', 'Direct')
    : proxyPool && proxyPool.enabledCount > 0
      ? isEn
        ? `Proxy ${proxyPool.healthyCount}/${proxyPool.enabledCount} Up`
        : `代理池 ${proxyPool.healthyCount}/${proxyPool.enabledCount} 健康`
      : pick('代理开', 'Proxy On');
  const proxyPillCls = !proxyEnabled
    ? ''
    : proxyPool && proxyPool.enabledCount > 0
      ? proxyPool.healthyCount === 0
        ? 'crit'
        : proxyPool.healthyCount < proxyPool.enabledCount
          ? 'run'
          : 'ok'
      : 'ok';

  const kpiHealthText =
    dashboard.totals.ghostCount > 0
      ? isEn
        ? `${dashboard.totals.ghostCount} Ghost GPU(s)!`
        : `${dashboard.totals.ghostCount} 张幽灵卡!`
      : dashboard.totals.idleBurnCount > 0
        ? isEn
          ? `${dashboard.totals.idleBurnCount} Idle Suspect`
          : `${dashboard.totals.idleBurnCount} 张疑似空烧`
        : dashboard.totals.activeRuntimeCount === 0
          ? isEn
            ? `No Active GPUs · ${proxySummaryText}`
            : `暂无在跑实例 · ${proxySummaryText}`
          : readyPoolCount > 0 && dashboard.totals.inUseCount === 0
            ? isEn
              ? `${readyPoolCount} Ready · ${proxySummaryText}`
              : `${readyPoolCount} 张待用就绪 · ${proxySummaryText}`
            : readyPoolCount > 0
              ? isEn
                ? `Healthy (${readyPoolCount} Ready)`
                : `运行正常 (含 ${readyPoolCount} 待用)`
              : isEn
                ? `Healthy · ${proxySummaryText}`
                : `运行正常 · ${proxySummaryText}`;

  return (
    <div className="app-shell">
      <StatusBeacon
        activePage={activePage}
        hostConnected={hostConnected}
        loading={loading}
        backgroundSyncing={backgroundSyncing}
        backendStale={backendStale}
        updateInfo={updateInfo}
        fetchedAt={dashboard.fetchedAt}
        syncSummary={dashboard.syncSummary}
        pollIntervalSec={dashboard.config?.pollIntervalSec}
        pollMode={pollDecision.mode}
        lastPollError={lastPollError}
        totals={dashboard.totals}
        proxyPoolStatus={dashboard.proxyPoolStatus ?? null}
        runningTaskCount={runningTaskCount}
        queuedTaskCount={queuedTaskCount}
        totalTaskCount={tasks.length}
        hubSummary={dashboard.hubSummary ?? null}
        race={races[0] ?? null}
        races={races}
        racerOpen={racerExpanded}
        alerts={dashboard.alerts}
        onChangePage={setActivePage}
        onRefresh={handleRefresh}
        onToggleRacer={handleToggleRacer}
        onOpenSettings={handleOpenSettings}
        onOpenUpdateTab={handleOpenUpdateTab}
        onEmergencyStopAlert={handleEmergencyStopAlert}
      />

      {!hostConnected && !isEmbeddedHost && !isLoopbackConsole && (
        <div className="alert-banner warning">
          <div className="alert-inner">
            <div className="alert-text">
              <strong>{pick('ℹ 未连接到 Antigravity MCP 宿主', 'ℹ Not Connected to Antigravity MCP Host')}</strong>
              <span>
                {pick(
                  '当前在独立浏览器中打开，无法调用真实后端服务；请在 Antigravity 全局面板内打开以管理 Colab 账号与卡池。',
                  'Running in a standalone browser without MCP backend access. Open the global Colab GPU panel inside Antigravity to manage Colab accounts and GPUs.'
                )}
              </span>
            </div>
          </div>
        </div>
      )}

      {hostConnectError && (isEmbeddedHost || isLoopbackConsole) && (
        <div className="alert-banner warning">
          <div className="alert-inner">
            <div className="alert-text">
              <strong>
                {isLoopbackConsole
                  ? pick('⚠ 本地 Colab GPU 控制台会话异常', '⚠ Local Colab GPU Console Session Error')
                  : pick('⚠ 宿主连接异常', '⚠ Host Connection Error')}
              </strong>
              <span>{hostConnectError}</span>
            </div>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={reconnecting}
                onClick={() => void handleReconnectHost()}
              >
                {reconnecting
                  ? pick('重连中…', 'Reconnecting…')
                  : isLoopbackConsole
                    ? pick('↻ 重连控制台', '↻ Reconnect')
                    : pick('↻ 重连宿主', '↻ Reconnect Host')}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => setHostConnectError(null)}
              >
                {pick('忽略', 'Dismiss')}
              </button>
            </div>
          </div>
        </div>
      )}

      <RaceArena
        accounts={dashboard.accounts}
        races={races}
        expanded={racerExpanded}
        busy={raceBusy}
        notifyDesktop={dashboard.config?.raceNotifyDesktop ?? true}
        notifySound={dashboard.config?.raceNotifySound ?? true}
        notifyTesting={notifyTesting}
        onToggleNotifyDesktop={handleToggleNotifyDesktop}
        onToggleNotifySound={handleToggleNotifySound}
        onTestNotify={handleTestRaceNotify}
        onClose={handleCloseRacer}
        onStartRace={handleStartRace}
        onStopRace={handleStopRace}
        onDismissRace={handleDismissRace}
      />

      {activePage === 'pools' ? (
        <main className="main-layout">
          <div className="left-rail">
            <AccountStrip
              accounts={dashboard.accounts}
              selectedAccountId={selectedAccountId}
              totalBalance={dashboard.totals.totalBalance}
              backendStale={backendStale}
              busyAccountId={accountActionBusyId}
              onSelectAccount={setSelectedAccountId}
              onOpenAuthModal={handleOpenAuthModal}
              onOpenAccountManageModal={handleOpenAccountManageModal}
              onUpdateAccountNote={handleUpdateAccountNote}
              onToggleFreezeAccount={handleQuickToggleFreezeFromStrip}
              onRequestDeleteAccount={handleRequestDeleteFromStrip}
              onRefresh={handleRefresh}
            />
          </div>

          <div className="right-stage">
            <section className="kpi-grid">
              <div className="kpi-card">
                <div className="kpi-label">{pick('总可用算力', 'Total Balance')}</div>
                <div className="kpi-val tabular">
                  {Number(dashboard.totals.totalBalance || 0).toFixed(1)} CU
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">{pick('当前烧费速率', 'Burn Rate')}</div>
                <div
                  className="kpi-val tabular"
                  style={{
                    color:
                      dashboard.totals.totalHourlyBurn > 0 ? 'var(--st-run)' : 'var(--st-idle)',
                  }}
                >
                  {Number(dashboard.totals.totalHourlyBurn || 0).toFixed(2)} CU/hr
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">{pick('卡池 · 在用 / 待用', 'GPUs · In Use / Ready')}</div>
                <div className="kpi-val tabular">
                  {dashboard.totals.activeRuntimeCount === 0
                    ? pick('0 张', '0 Active')
                    : readyPoolCount > 0
                      ? isEn
                        ? `${dashboard.totals.inUseCount} In Use · ${readyPoolCount} Ready`
                        : `在用 ${dashboard.totals.inUseCount} · 待用 ${readyPoolCount}`
                      : isEn
                        ? `${dashboard.totals.inUseCount} / ${dashboard.totals.activeRuntimeCount} Active`
                        : `${dashboard.totals.inUseCount} / ${dashboard.totals.activeRuntimeCount} 张`}
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">{pick('空烧 / 幽灵核查', 'Watchdog / Ghosts')}</div>
                <div
                  className="kpi-val tabular"
                  style={{
                    fontSize: 13.5,
                    marginTop: 5,
                    color:
                      dashboard.totals.ghostCount > 0
                        ? 'var(--st-crit)'
                        : dashboard.totals.idleBurnCount > 0
                          ? 'var(--st-run)'
                          : 'var(--st-idle)',
                  }}
                >
                  {kpiHealthText}
                </div>
              </div>
            </section>

            <div className="pool-section-head">
              <div className="panel-title">
                <span>{pick('🔥 卡池 · 当前计费 GPU', '🔥 GPU Pool · Active Billing')}</span>
                <span className="badge ok tabular">
                  {isEn ? `In Use ${dashboard.totals.inUseCount}` : `在用 ${dashboard.totals.inUseCount}`}
                </span>
                {readyPoolCount > 0 && (
                  <span className="badge race tabular">
                    {isEn ? `Ready ${readyPoolCount}` : `待用 ${readyPoolCount}`}
                  </span>
                )}
                {dashboard.totals.idleBurnCount > 0 && (
                  <span className="badge run tabular">
                    {isEn ? `Idle ${dashboard.totals.idleBurnCount}` : `疑似空烧 ${dashboard.totals.idleBurnCount}`}
                  </span>
                )}
                {dashboard.totals.ghostCount > 0 && (
                  <span className="badge crit tabular">
                    {isEn ? `Ghost ${dashboard.totals.ghostCount}` : `幽灵卡 ${dashboard.totals.ghostCount}`}
                  </span>
                )}
                <button
                  type="button"
                  className={`badge ${proxyPillCls} tabular`}
                  style={{ cursor: 'pointer' }}
                  title={pick('点击配置多代理池与全池测速', 'Configure multi-exit proxy pool & run probes')}
                  onClick={() => setModalState({ open: true, tab: 'proxy' })}
                >
                  {proxySummaryText}
                </button>
              </div>
              {selectedAccountId && (
                <button
                  type="button"
                  className="chip active"
                  onClick={() => setSelectedAccountId(null)}
                >
                  {pick('仅看选定账号 · 点此看全卡池 ✕', 'Filtered by account · Show all ✕')}
                </button>
              )}
            </div>

            {visibleRuntimes.length === 0 ? (
              <div className="empty-state">
                <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 4 }}>
                  {pick('当前没有正在计费的 GPU 实例', 'No Active Billing GPU Instances')}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-3)', marginBottom: 10 }}>
                  {dashboard.accounts.length === 0
                    ? pick(
                        '先点击上方「⚙ 设置」一键导入 ~/.colab-accounts 或登录新 Google 账号，即可看到真实余额与卡况。',
                        'Click "⚙ Settings" above to import ~/.colab-accounts or sign in with Google OAuth to view real balances and GPUs.'
                      )
                    : pick(
                        '0 CU/hr 空闲安全状态 · 需要立即用卡时可点击上方「⚡ 抢卡」按显存梯度快速抢卡。',
                        '0.00 CU/hr safe idle state · Click "⚡ Race" above to grab target GPUs concurrently.'
                      )}
                </div>
                {dashboard.accounts.length === 0 ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setModalState({ open: true, tab: 'import' })}
                  >
                    {pick('导入本机账号 / 登录 Google', 'Import Local / Google OAuth')}
                  </button>
                ) : (
                  <div
                    style={{ display: 'flex', justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}
                  >
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => setActivePage('tasks')}
                    >
                      {pick('📋 前往任务池', '📋 Open Task Pool')}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setRacerExpanded(true)}
                    >
                      {pick('⚡ 手动抢卡', '⚡ Quick Race')}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="runtime-grid">
                {visibleRuntimes.map((rt) => (
                  <RuntimeCard
                    key={rt.endpoint}
                    runtime={rt}
                    idleAlertMinutes={dashboard.config?.idleAlertMinutes}
                    onRequestStop={setConfirmRuntime}
                    onUpdateLease={handleUpdateLease}
                    onSetLeaseReady={handleSetLeaseReady}
                    onToggleKeepAlive={handleToggleKeepAlive}
                    onToggleKeepConfirmed={handleToggleKeepConfirmed}
                    onMountDrive={setDriveMountRuntime}
                    onOpenTunnelPorts={handleOpenTunnelPorts}
                    onCloseTunnelPorts={handleCloseTunnelPorts}
                    onOpenTunnelUrl={handleOpenTunnelUrl}
                  />
                ))}
              </div>
            )}
          </div>
        </main>
      ) : activePage === 'tasks' ? (
        <main className="tasks-layout">
          <div className="pool-context-strip">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="badge tabular">
                {isEn
                  ? `${dashboard.accounts.length} Accounts · ${Number(dashboard.totals.totalBalance || 0).toFixed(1)} CU`
                  : `账号池 ${dashboard.accounts.length} 号 · ${Number(dashboard.totals.totalBalance || 0).toFixed(1)} CU`}
              </span>
              <span className="badge tabular">
                {isEn
                  ? `GPUs In Use ${dashboard.totals.inUseCount}`
                  : `卡池 在用 ${dashboard.totals.inUseCount} 张`}
              </span>
              {readyPoolCount > 0 && (
                <span className="badge race tabular">
                  {isEn ? `Ready ${readyPoolCount}` : `待用 ${readyPoolCount} 张`}
                </span>
              )}
              {dashboard.totals.idleBurnCount > 0 && (
                <span className="badge run tabular">
                  {isEn
                    ? `⚠ ${dashboard.totals.idleBurnCount} Idle Suspect`
                    : `⚠ ${dashboard.totals.idleBurnCount} 张疑似空烧`}
                </span>
              )}
            </div>
            <button type="button" className="btn" onClick={() => setActivePage('pools')}>
              {pick('查看账号池 & 卡池 →', 'View Accounts & GPUs →')}
            </button>
          </div>

          <TaskPipeline tasks={tasks} runtimes={dashboard.runtimes} />
        </main>
      ) : (
        <ModelHubPage
          runtimes={dashboard.runtimes}
          hostConnected={hostConnected}
          onNavigatePools={handleNavigatePools}
          onHubSummaryChange={handleHubSummaryChange}
        />
      )}

      {modalState.open && (
        <AuthProxyModal
          open={modalState.open}
          initialTab={modalState.tab}
          initialFocusAccount={modalState.focusAccount ?? null}
          config={dashboard.config || DEFAULT_LIVE_CONFIG}
          accounts={dashboard.accounts}
          proxyPoolStatus={dashboard.proxyPoolStatus ?? null}
          pluginVersion={dashboard.pluginVersion}
          updateInfo={updateInfo}
          updateChecking={updateChecking}
          updateApplying={updateApplying}
          updateReloading={updateReloading}
          hotReloadSucceededVersion={hotReloadSucceededVersion}
          isRaceRunning={isLiveRaceRunning}
          onCheckUpdate={handleCheckUpdate}
          onApplyUpdate={handleApplyUpdate}
          onReloadServer={handleReloadServer}
          onClose={handleCloseModal}
          onConfigUpdated={handleConfigUpdated}
          onUpdateAccountNote={handleUpdateAccountNote}
          onRenameAccount={handleRenameAccount}
          onToggleAutoMountDrive={handleToggleAccountAutoMountDrive}
          onToggleFreezeAccount={handleToggleFreezeAccount}
          onRemoveAccount={handleRemoveAccount}
          onAccountAdded={handleAccountAdded}
        />
      )}

      {confirmRuntime && (
        <ConfirmDialog
          runtime={confirmRuntime}
          boundTasks={boundTasksForConfirm}
          busy={stopBusy}
          onCancel={handleCloseConfirmDialog}
          onConfirm={handleConfirmStop}
        />
      )}

      {driveMountRuntime && (
        <DriveMountModal
          runtime={driveMountRuntime}
          onClose={handleCloseDriveMountModal}
          onMounted={handleDriveMounted}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};
