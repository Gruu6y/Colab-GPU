import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scrubProxyCredentialsFromText } from '../net/proxy-pool.js';
import { isPidAlive } from '../state/file-lock.js';
import { readLegacySessionMap, type LegacySessionRecord } from '../state/legacy-sync.js';
import {
  getActiveTaskBoundEndpoints,
  type PersistedKeepAliveDaemonInfo,
  type PersistedKeepAliveEndpointStatus,
  type PersistedKeepAliveState,
  type PluginStore,
} from '../state/store.js';
import { ColabApiClient, type ListedAssignment } from './api.js';
import { AuthManager } from './auth.js';
import {
  DAEMON_HEALTHY_STALE_MS,
  KeepAliveManager,
  type KeepAliveManagerOptions,
  type ObservedKeepAliveRuntime,
} from './keepalive.js';
import { formatShapeLabel } from './runtime.js';
import { RuntimeExecutor } from './runtime-exec.js';

export const DEFAULT_DAEMON_ASSIGNMENT_SYNC_MS = 300_000;
export const DEFAULT_DAEMON_IDLE_EXIT_TICKS = 3;

export interface KeepAliveDaemonStatus {
  running: boolean;
  stale: boolean;
  stopRequested: boolean;
  pid: number | null;
  instanceId: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  pluginVersion: string | null;
  platform: NodeJS.Platform | null;
  endpointCount: number;
  enabledCount: number;
  endpoints: Record<string, PersistedKeepAliveEndpointStatus>;
}

export interface EnsureDaemonResult {
  started: boolean;
  alreadyRunning: boolean;
  pid: number | null;
  reason:
    | 'spawned'
    | 'already_running'
    | 'disabled_by_env'
    | 'disabled_by_config'
    | 'script_missing'
    | 'spawn_failed';
  error?: string;
}

export interface StopDaemonResult {
  stopped: boolean;
  alreadyStopped: boolean;
  previousPid: number | null;
}

export function resolvePluginVersionOnDisk(pluginRoot?: string): string | undefined {
  if (!pluginRoot) return undefined;
  try {
    const manifestPath = path.join(pluginRoot, 'plugin.json');
    if (!fs.existsSync(manifestPath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // ignore invalid plugin.json on disk
  }
  return undefined;
}

function parseIsoMs(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

const SPAWN_PLACEHOLDER_PREFIX = 'spawning-';

function isSpawnPlaceholder(daemon: PersistedKeepAliveDaemonInfo | null | undefined, pid: number): boolean {
  return Boolean(daemon && daemon.pid === pid && daemon.instanceId.startsWith(`${SPAWN_PLACEHOLDER_PREFIX}${pid}-`));
}

function isStopRequestedAfterStart(state: PersistedKeepAliveState, daemon: PersistedKeepAliveDaemonInfo | null): boolean {
  const stopMs = parseIsoMs(state.stopRequestedAt);
  if (stopMs === null) return false;
  const startedMs = parseIsoMs(daemon?.startedAt);
  return startedMs === null || stopMs >= startedMs;
}

export async function getKeepAliveDaemonStatus(
  store: PluginStore,
  options?: {
    nowFn?: () => number;
    isPidAliveFn?: (pid: number) => boolean;
    staleMs?: number;
  }
): Promise<KeepAliveDaemonStatus> {
  const nowFn = options?.nowFn ?? (() => Date.now());
  const isPidAliveFn = options?.isPidAliveFn ?? isPidAlive;
  const staleMs = Math.max(10_000, options?.staleMs ?? DAEMON_HEALTHY_STALE_MS);

  const state = await store.readKeepAliveState();
  const daemon = state.daemon;
  const updatedMs = parseIsoMs(daemon?.updatedAt);
  const nowMs = nowFn();
  const stale = Boolean(daemon && (updatedMs === null || nowMs - updatedMs > staleMs));
  const stopRequested = isStopRequestedAfterStart(state, daemon);
  const alive = Boolean(daemon && isPidAliveFn(daemon.pid));
  const running = Boolean(daemon && alive && !stale && !stopRequested);

  const endpointValues = Object.values(state.endpoints);
  return {
    running,
    stale: Boolean(daemon && (!alive || stale)),
    stopRequested,
    pid: running && daemon ? daemon.pid : daemon?.pid ?? null,
    instanceId: daemon?.instanceId ?? null,
    startedAt: daemon?.startedAt ?? null,
    updatedAt: daemon?.updatedAt ?? null,
    pluginVersion: daemon?.pluginVersion ?? null,
    platform: daemon?.platform ?? null,
    endpointCount: endpointValues.length,
    enabledCount: endpointValues.filter((e) => e.enabled).length,
    endpoints: state.endpoints,
  };
}

export async function stopKeepAliveDaemon(options: {
  store: PluginStore;
  timeoutMs?: number;
  nowFn?: () => number;
  isPidAliveFn?: (pid: number) => boolean;
  killFn?: (pid: number, signal?: NodeJS.Signals | number) => void;
}): Promise<StopDaemonResult> {
  const { store } = options;
  const timeoutMs = Math.max(200, options.timeoutMs ?? 3000);
  const nowFn = options.nowFn ?? (() => Date.now());
  const isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
  const killFn = options.killFn ?? ((pid, sig) => process.kill(pid, sig));

  const nowIso = new Date(nowFn()).toISOString();
  const daemonInfo = await store.mutateKeepAliveState((current) => ({
    next: {
      ...current,
      stopRequestedAt: nowIso,
      updatedAt: nowIso,
    },
    result: current.daemon,
  }));

  if (!daemonInfo || !daemonInfo.pid) {
    return { stopped: true, alreadyStopped: true, previousPid: null };
  }

  const targetPid = daemonInfo.pid;
  if (targetPid === process.pid || !isPidAliveFn(targetPid)) {
    await store.mutateKeepAliveState((current) => ({
      next: {
        ...current,
        daemon: current.daemon?.pid === targetPid ? null : current.daemon,
        updatedAt: new Date(nowFn()).toISOString(),
      },
      result: undefined,
    }));
    return { stopped: true, alreadyStopped: true, previousPid: targetPid };
  }

  try {
    killFn(targetPid, 'SIGTERM');
  } catch {
    // Ignore ESRCH race; polling loop below checks exit
  }

  const deadline = nowFn() + timeoutMs;
  while (nowFn() < deadline) {
    if (!isPidAliveFn(targetPid)) {
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  const aliveAfter = isPidAliveFn(targetPid);
  if (!aliveAfter) {
    await store.mutateKeepAliveState((current) => ({
      next: {
        ...current,
        daemon: current.daemon?.pid === targetPid ? null : current.daemon,
        updatedAt: new Date(nowFn()).toISOString(),
      },
      result: undefined,
    }));
  }

  return {
    stopped: !aliveAfter,
    alreadyStopped: false,
    previousPid: targetPid,
  };
}

export async function ensureKeepAliveDaemon(options: {
  store: PluginStore;
  colabRunScriptPath: string;
  pluginVersion?: string;
  force?: boolean;
  nowFn?: () => number;
  isPidAliveFn?: (pid: number) => boolean;
  staleMs?: number;
  spawnFn?: typeof spawn;
}): Promise<EnsureDaemonResult> {
  const { store, colabRunScriptPath } = options;
  if ((process.env.AGY_COLAB_DISABLE_DAEMON || '').trim() === '1') {
    return { started: false, alreadyRunning: false, pid: null, reason: 'disabled_by_env' };
  }
  if (!colabRunScriptPath || !fs.existsSync(colabRunScriptPath)) {
    return { started: false, alreadyRunning: false, pid: null, reason: 'script_missing' };
  }

  const config = await store.getConfig();
  if (!config.persistentKeepAlive && !options.force) {
    return { started: false, alreadyRunning: false, pid: null, reason: 'disabled_by_config' };
  }

  const nowFn = options.nowFn ?? (() => Date.now());
  const isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
  const staleMs = Math.max(10_000, options.staleMs ?? DAEMON_HEALTHY_STALE_MS);
  const spawnFn = options.spawnFn ?? spawn;

  return store.withKeepAliveSpawnLock(async () => {
    const state = await store.readKeepAliveState();
    const existing = state.daemon;
    const nowMs = nowFn();
    const existingUpdatedMs = parseIsoMs(existing?.updatedAt);
    const existingAlive = Boolean(existing && isPidAliveFn(existing.pid));
    const existingFresh = Boolean(
      existingAlive &&
        existingUpdatedMs !== null &&
        nowMs - existingUpdatedMs <= staleMs &&
        !isStopRequestedAfterStart(state, existing)
    );
    const versionMismatch = Boolean(
      options.pluginVersion &&
        existing?.pluginVersion &&
        existing.pluginVersion !== options.pluginVersion
    );

    if (existingFresh && !versionMismatch && existing) {
      return {
        started: false,
        alreadyRunning: true,
        pid: existing.pid,
        reason: 'already_running',
      };
    }

    if (existingAlive && versionMismatch) {
      await stopKeepAliveDaemon({ store, timeoutMs: 2000, nowFn, isPidAliveFn }).catch(() => {});
    }

    try {
      const child: ChildProcess = spawnFn(
        process.execPath,
        [colabRunScriptPath, 'keepalive', '--daemon', '--data-dir', store.dataDir],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: {
            ...process.env,
            AGY_COLAB_DATA_DIR: store.dataDir,
          },
        }
      );
      child.unref();

      const pid = child.pid ?? null;
      if (!pid || pid <= 0) {
        return {
          started: false,
          alreadyRunning: false,
          pid: null,
          reason: 'spawn_failed',
          error: 'Daemon process spawned without a valid PID',
        };
      }

      const nowIso = new Date(nowFn()).toISOString();
      await store.mutateKeepAliveState((current) => {
        // The detached child may already have claimed the slot (slow parent / fast child boot).
        // Never overwrite its real instanceId with a placeholder, or it would exit as `superseded`.
        if (current.daemon?.pid === pid && !isSpawnPlaceholder(current.daemon, pid)) {
          return { next: current, result: undefined };
        }
        return {
          next: {
            ...current,
            stopRequestedAt: null,
            daemon: {
              pid,
              instanceId: `${SPAWN_PLACEHOLDER_PREFIX}${pid}-${crypto.randomBytes(4).toString('hex')}`,
              startedAt: nowIso,
              updatedAt: nowIso,
              ...(options.pluginVersion ? { pluginVersion: options.pluginVersion } : {}),
              platform: process.platform,
            },
            updatedAt: nowIso,
          },
          result: undefined,
        };
      });

      return {
        started: true,
        alreadyRunning: false,
        pid,
        reason: 'spawned',
      };
    } catch (err) {
      const msg = scrubProxyCredentialsFromText(err instanceof Error ? err.message : String(err));
      return {
        started: false,
        alreadyRunning: false,
        pid: null,
        reason: 'spawn_failed',
        error: msg,
      };
    }
  });
}

async function mapWithLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++];
      await fn(cur);
    }
  });
  await Promise.all(workers);
}

/**
 * Reconcile local lease/config changes rapidly between full Colab assignment polls so
 * panel/CLI toggles take effect within one tick without extra Colab API calls.
 */
export async function reconcileDaemonLocalState(
  store: PluginStore,
  keepAlive: KeepAliveManager
): Promise<{ config: Awaited<ReturnType<PluginStore['getConfig']>> }> {
  const [config, leases, accounts] = await Promise.all([
    store.getConfig(),
    store.getLeases(),
    store.listAccounts(),
  ]);

  keepAlive.applyConfig({
    defaultKeepAlive: config.defaultKeepAlive,
    persistentKeepAlive: config.persistentKeepAlive,
    kernelKeepAlive: config.kernelKeepAlive,
  });

  const activeById = new Map(accounts.filter((a) => !a.frozen).map((a) => [a.id, a]));
  for (const meta of accounts) {
    if (meta.frozen) {
      keepAlive.untrackAccount(meta.id);
    }
  }

  for (const [endpoint, lease] of Object.entries(leases)) {
    const accountId = lease?.accountId?.trim();
    if (!accountId || !activeById.has(accountId)) continue;
    const isGhost = !Boolean(lease.state || lease.sessionName || lease.owner);
    const leaseState: 'ready' | 'in_use' = lease.state === 'ready' ? 'ready' : 'in_use';
    await keepAlive.onLeaseUpdated({
      endpoint,
      accountId,
      isGhost,
      leaseState,
      leaseKeepAlive: lease.keepAliveEnabled,
      ...(lease.runtimeName ? { runtimeName: lease.runtimeName } : {}),
    });
  }

  return { config };
}

/**
 * Poll Colab assignments across non-frozen accounts with active leases, tracked keep-alive
 * entries, running task bindings, or non-empty legacy sessions, and sync fresh proxy
 * credentials, ghost classification, and endpoint liveness into KeepAliveManager +
 * runtime-sessions.json.
 */
export async function syncDaemonWithAssignments(params: {
  store: PluginStore;
  api: ColabApiClient;
  keepAlive: KeepAliveManager;
  nowFn?: () => number;
}): Promise<{ syncedAccounts: number; failedAccounts: number; activeEndpoints: number }> {
  const { store, api, keepAlive } = params;
  const nowFn = params.nowFn ?? (() => Date.now());
  const nowMs = nowFn();

  const [config, accounts, leases, tasks, existingSessions] = await Promise.all([
    store.getConfig(),
    store.listAccounts(),
    store.getLeases(),
    store.listTasks(),
    store.listRuntimeSessions(),
  ]);

  const activeTaskEndpoints = new Set<string>();
  for (const task of tasks) {
    if (task.status !== 'running') continue;
    for (const ep of getActiveTaskBoundEndpoints(task)) {
      activeTaskEndpoints.add(ep);
    }
  }

  const leasedAccountIds = new Set<string>();
  for (const lease of Object.values(leases)) {
    const accountId = lease?.accountId?.trim();
    if (accountId) {
      leasedAccountIds.add(accountId);
    }
  }

  const activeTaskAccountIds = new Set<string>();
  for (const ep of activeTaskEndpoints) {
    const leaseAccountId = leases[ep]?.accountId?.trim();
    if (leaseAccountId) {
      activeTaskAccountIds.add(leaseAccountId);
    }
    const sessionAccountId = existingSessions[ep]?.accountId?.trim();
    if (sessionAccountId) {
      activeTaskAccountIds.add(sessionAccountId);
    }
  }

  for (const acc of accounts) {
    if (acc.frozen) {
      keepAlive.untrackAccount(acc.id);
    }
  }

  const trackedAccountIds = keepAlive.getTrackedAccountIds();
  const legacyMapByAccountId = new Map<string, Record<string, LegacySessionRecord>>();
  const accountsToPoll = accounts.filter((meta) => {
    if (meta.frozen) return false;
    if (
      leasedAccountIds.has(meta.id) ||
      trackedAccountIds.has(meta.id) ||
      activeTaskAccountIds.has(meta.id)
    ) {
      return true;
    }
    const legacyPath = meta.legacySessionsPath?.trim();
    if (legacyPath) {
      const legacyMap = readLegacySessionMap(legacyPath);
      if (Object.keys(legacyMap).length > 0) {
        legacyMapByAccountId.set(meta.id, legacyMap);
        return true;
      }
    }
    return false;
  });

  let syncedAccounts = 0;
  let failedAccounts = 0;
  let activeEndpoints = 0;

  await mapWithLimit(accountsToPoll, 2, async (meta) => {
    let assignments: ListedAssignment[];
    try {
      assignments = await api.listAssignments(meta.id);
      syncedAccounts += 1;
    } catch {
      failedAccounts += 1;
      return;
    }

    const legacyPath = meta.legacySessionsPath?.trim();
    const legacyMap: Record<string, LegacySessionRecord> =
      legacyMapByAccountId.get(meta.id) ?? (legacyPath ? readLegacySessionMap(legacyPath) : {});
    const hasLegacyStore = Boolean(legacyPath);

    const observed: ObservedKeepAliveRuntime[] = [];
    for (const a of assignments) {
      const lease = leases[a.endpoint];
      const legacy = legacyMap[a.endpoint];
      const hasLocalLease = Boolean(lease && (lease.state || lease.sessionName || lease.owner));
      const hasBoundTask = activeTaskEndpoints.has(a.endpoint);
      const isGhost = hasLegacyStore ? !legacy && !hasLocalLease : !hasLocalLease && !hasBoundTask;
      const leaseState: 'ready' | 'in_use' = lease?.state === 'ready' ? 'ready' : 'in_use';
      const tokenExpiresInSeconds = Number(a.runtimeProxyInfo?.tokenExpiresInSeconds ?? 0);

      const proxyUrl = a.runtimeProxyInfo?.url || '';
      const proxyToken = a.runtimeProxyInfo?.token || '';
      let tokenRefreshed = false;
      if (proxyUrl && proxyToken) {
        const curSession = existingSessions[a.endpoint];
        const tokenChanged = !curSession || curSession.proxyToken !== proxyToken;
        const runtimeNameMissing = Boolean(a.runtimeName && curSession?.runtimeName !== a.runtimeName);
        if (tokenChanged || curSession.proxyUrl !== proxyUrl || runtimeNameMissing) {
          try {
            await store.upsertRuntimeSession(a.endpoint, {
              accountId: meta.id,
              proxyUrl,
              proxyToken,
              ...(tokenExpiresInSeconds > 0
                ? { tokenExpiresAt: new Date(nowMs + tokenExpiresInSeconds * 1000).toISOString() }
                : {}),
              accelerator: String(a.accelerator || 'GPU'),
              machineShape: formatShapeLabel(a.machineShape),
              ...(a.runtimeName ? { runtimeName: a.runtimeName } : {}),
              ...(lease?.sessionName ? { sessionName: lease.sessionName } : {}),
            });
            if (tokenChanged && (!hasLegacyStore || !legacy || legacy.token === proxyToken)) {
              tokenRefreshed = true;
            }
          } catch {
            // ignore transient runtime-session write failures
          }
        }
      }

      observed.push({
        endpoint: a.endpoint,
        accountId: meta.id,
        isGhost,
        leaseState,
        leaseKeepAlive: lease?.keepAliveEnabled,
        ...(a.runtimeName ? { runtimeName: a.runtimeName } : {}),
        tokenExpiresInSeconds,
        ...(tokenRefreshed ? { tokenRefreshed: true } : {}),
      });
    }

    activeEndpoints += observed.length;
    keepAlive.syncAccountRuntimes(meta.id, observed, config.defaultKeepAlive);
  });

  return { syncedAccounts, failedAccounts, activeEndpoints };
}

export async function runKeepAliveOnce(options: {
  store: PluginStore;
  api?: ColabApiClient;
  executor?: RuntimeExecutor;
  syncAssignments?: boolean;
  keepAliveOptions?: KeepAliveManagerOptions;
}): Promise<{ status: KeepAliveDaemonStatus; endpointCount: number }> {
  const { store } = options;
  await store.ensureInitialized();
  const auth = options.api ? null : new AuthManager(store);
  const api = options.api ?? new ColabApiClient(store, auth!);
  const keepAlive = new KeepAliveManager(store, api, {
    ...options.keepAliveOptions,
    isDaemonProcess: true,
  });
  const ownsExecutor = !options.executor;
  const executor = options.executor ?? new RuntimeExecutor(store, api, keepAlive);
  keepAlive.setKernelBridge(executor);

  try {
    await keepAlive.hydrateFromStore();
    await reconcileDaemonLocalState(store, keepAlive);
    if (options.syncAssignments !== false) {
      await syncDaemonWithAssignments({
        store,
        api,
        keepAlive,
        nowFn: options.keepAliveOptions?.now,
      });
    }
    await keepAlive.tick();
    await keepAlive.persistStateToStore({ pruneUntracked: true });
    const status = await getKeepAliveDaemonStatus(store, {
      nowFn: options.keepAliveOptions?.now,
      isPidAliveFn: options.keepAliveOptions?.isPidAliveFn,
    });
    return { status, endpointCount: Object.keys(status.endpoints).length };
  } finally {
    keepAlive.stop();
    if (ownsExecutor) {
      executor.dispose();
    }
  }
}

export interface RunDaemonLoopOptions {
  store: PluginStore;
  api?: ColabApiClient;
  executor?: RuntimeExecutor;
  pluginRoot?: string;
  pluginVersion?: string;
  tickIntervalMs?: number;
  assignmentSyncIntervalMs?: number;
  idleExitTicks?: number;
  maxTicks?: number;
  staleMs?: number;
  keepAliveOptions?: KeepAliveManagerOptions;
}

export async function runKeepAliveDaemonLoop(
  options: RunDaemonLoopOptions
): Promise<{ exitReason: string; ticks: number }> {
  const { store } = options;
  await store.ensureInitialized();

  const nowFn = options.keepAliveOptions?.now ?? (() => Date.now());
  const isPidAliveFn = options.keepAliveOptions?.isPidAliveFn ?? isPidAlive;
  const staleMs = Math.max(10_000, options.staleMs ?? DAEMON_HEALTHY_STALE_MS);
  const tickIntervalMs = Math.max(50, options.tickIntervalMs ?? options.keepAliveOptions?.tickIntervalMs ?? 10_000);
  const assignmentSyncIntervalMs = Math.max(100, options.assignmentSyncIntervalMs ?? DEFAULT_DAEMON_ASSIGNMENT_SYNC_MS);
  const idleExitTicks = Math.max(1, options.idleExitTicks ?? DEFAULT_DAEMON_IDLE_EXIT_TICKS);

  const bootVersion = options.pluginVersion ?? resolvePluginVersionOnDisk(options.pluginRoot);
  const instanceId = crypto.randomUUID();
  const startedAtIso = new Date(nowFn()).toISOString();

  // Claim exclusive ownership of the background daemon slot
  const claimed = await store.mutateKeepAliveState((current) => {
    const curDaemon = current.daemon;
    const nowMs = nowFn();
    const curUpdatedMs = parseIsoMs(curDaemon?.updatedAt);
    const anotherLive =
      curDaemon &&
      curDaemon.pid !== process.pid &&
      isPidAliveFn(curDaemon.pid) &&
      curUpdatedMs !== null &&
      nowMs - curUpdatedMs <= staleMs &&
      !isStopRequestedAfterStart(current, curDaemon);
    if (anotherLive) {
      return { next: current, result: false };
    }
    return {
      next: {
        ...current,
        stopRequestedAt: null,
        daemon: {
          pid: process.pid,
          instanceId,
          startedAt: startedAtIso,
          updatedAt: startedAtIso,
          ...(bootVersion ? { pluginVersion: bootVersion } : {}),
          platform: process.platform,
        },
        updatedAt: startedAtIso,
      },
      result: true,
    };
  });

  if (!claimed) {
    return { exitReason: 'superseded_at_startup', ticks: 0 };
  }

  const auth = options.api ? null : new AuthManager(store);
  const api = options.api ?? new ColabApiClient(store, auth!);
  const keepAlive = new KeepAliveManager(store, api, {
    ...options.keepAliveOptions,
    tickIntervalMs,
    isDaemonProcess: true,
  });
  const ownsExecutor = !options.executor;
  const executor = options.executor ?? new RuntimeExecutor(store, api, keepAlive);
  keepAlive.setKernelBridge(executor);

  let stopSignalReason: string | null = null;
  let wakeupResolve: (() => void) | null = null;
  const requestStop = (reason: string) => {
    if (!stopSignalReason) {
      stopSignalReason = reason;
    }
    wakeupResolve?.();
  };
  const onSigInt = () => requestStop('SIGINT');
  const onSigTerm = () => requestStop('SIGTERM');
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  let ticks = 0;
  let exitReason = 'completed';
  let lastAssignmentSyncMs: number | null = null;
  let syncCompletedCount = 0;
  let zeroEligibleTicks = 0;

  try {
    await keepAlive.hydrateFromStore();

    while (true) {
      if (stopSignalReason) {
        exitReason = stopSignalReason;
        break;
      }
      if (!fs.existsSync(store.dataDir) || !fs.existsSync(store.configPath)) {
        exitReason = 'data_dir_removed';
        break;
      }

      if (bootVersion && options.pluginRoot) {
        const diskVersion = resolvePluginVersionOnDisk(options.pluginRoot);
        if (diskVersion && diskVersion !== bootVersion) {
          exitReason = 'plugin_version_changed';
          break;
        }
      }

      const preState = await store.readKeepAliveState();
      if (
        preState.daemon &&
        preState.daemon.instanceId !== instanceId &&
        !isSpawnPlaceholder(preState.daemon, process.pid)
      ) {
        exitReason = 'superseded';
        break;
      }
      if (isStopRequestedAfterStart(preState, preState.daemon)) {
        exitReason = 'stop_requested';
        break;
      }

      const { config } = await reconcileDaemonLocalState(store, keepAlive);
      if (!config.persistentKeepAlive) {
        exitReason = 'persistent_disabled';
        break;
      }

      const nowMs = nowFn();
      if (lastAssignmentSyncMs === null || nowMs - lastAssignmentSyncMs >= assignmentSyncIntervalMs) {
        lastAssignmentSyncMs = nowMs;
        await syncDaemonWithAssignments({ store, api, keepAlive, nowFn }).catch(() => {});
        syncCompletedCount += 1;
      }

      await keepAlive.tick();

      ticks += 1;

      const updatedIso = new Date(nowFn()).toISOString();
      await keepAlive.persistStateToStore({ pruneUntracked: true });
      await store.mutateKeepAliveState((current) => {
        if (
          current.daemon &&
          current.daemon.instanceId !== instanceId &&
          !isSpawnPlaceholder(current.daemon, process.pid)
        ) {
          return { next: current, result: undefined };
        }
        return {
          next: {
            ...current,
            daemon: {
              pid: process.pid,
              instanceId,
              startedAt: startedAtIso,
              updatedAt: updatedIso,
              ...(bootVersion ? { pluginVersion: bootVersion } : {}),
              platform: process.platform,
            },
            updatedAt: updatedIso,
          },
          result: undefined,
        };
      });

      if (!keepAlive.hasEnabledEntries() && syncCompletedCount > 0) {
        zeroEligibleTicks += 1;
        if (zeroEligibleTicks >= idleExitTicks) {
          exitReason = 'no_active_runtimes';
          break;
        }
      } else {
        zeroEligibleTicks = 0;
      }

      if (options.maxTicks && ticks >= options.maxTicks) {
        exitReason = 'max_ticks';
        break;
      }

      // Keep this timer ref'd: in the detached `colab-run keepalive --daemon` process it is the
      // only handle holding the event loop open. An unref'd timer lets Node drain and exit silently
      // right after the first tick (skipping the `finally` cleanup). Stop signals wake it early.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakeupResolve = null;
          resolve();
        }, tickIntervalMs);
        wakeupResolve = () => {
          clearTimeout(timer);
          wakeupResolve = null;
          resolve();
        };
      });
    }
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    keepAlive.stop();
    if (ownsExecutor) {
      executor.dispose();
    }
    if (fs.existsSync(store.dataDir) && fs.existsSync(store.configPath)) {
      await store
        .mutateKeepAliveState((current) => {
          if (current.daemon?.instanceId !== instanceId && !isSpawnPlaceholder(current.daemon, process.pid)) {
            return { next: current, result: undefined };
          }
          return {
            next: {
              ...current,
              daemon: null,
              updatedAt: new Date(nowFn()).toISOString(),
            },
            result: undefined,
          };
        })
        .catch(() => {});
    }
  }

  return { exitReason, ticks };
}
