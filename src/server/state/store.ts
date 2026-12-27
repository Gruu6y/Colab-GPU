import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  maskHfToken,
  scrubProxyCredentialsFromText,
  type ProxyNodeConfig,
  type ProxyPoolStrategy,
} from '../net/proxy-pool.js';
import { ensureParentDirSync, sleepSyncMs, withFileLock } from './file-lock.js';
import {
  addManualCreditBatch,
  applyBalanceObservation,
  summarizeExpiringBatch,
  type AccountLedgerRecord,
  type BalanceObservationOptions,
  type CreditBatch,
  type ExpiringBatchSummary,
} from './balance-ledger.js';
import {
  computeAutoEta,
  historyFactorFor,
  nextEtaTrack,
  recordCalibration,
  stampStepTimes,
  type EtaSignalSource,
  type TaskAutoEta,
  type TaskEtaTrack,
} from './task-eta.js';

export type { ProxyNodeConfig, ProxyPoolStrategy };
export type { AutoEtaSource, EtaSignalSource, TaskAutoEta } from './task-eta.js';
export { effectiveFinishAt } from './task-eta.js';
export type UiMode = 'live';
export type GpuStrategy = 'worry_free' | 'economy';
export type TaskUrgency = 'urgent' | 'normal' | 'relaxed';

export interface PluginConfig {
  proxyUrl: string;
  proxyEnabled: boolean;
  proxyPool: ProxyNodeConfig[];
  proxyPoolStrategy: ProxyPoolStrategy;
  uiMode: UiMode;
  pollIntervalSec: number;
  idleAlertMinutes: number;
  defaultKeepAlive: boolean;
  persistentKeepAlive: boolean;
  kernelKeepAlive: boolean;
  defaultStrategy: GpuStrategy;
  defaultUrgency: TaskUrgency;
  raceNotifyDesktop: boolean;
  raceNotifySound: boolean;
}

export interface PersistedKeepAliveDaemonInfo {
  pid: number;
  instanceId: string;
  startedAt: string;
  updatedAt: string;
  pluginVersion?: string;
  platform: NodeJS.Platform;
}

export interface PersistedKeepAliveEndpointStatus {
  endpoint: string;
  accountId: string;
  isGhost: boolean;
  leaseState?: 'ready' | 'in_use';
  enabled: boolean;
  lastHeartbeatAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  lastTokenRefreshAt: string | null;
  lastKernelPingAt: string | null;
  kernelActionReason: string | null;
  kernelPausedIdle: boolean;
  consecutiveIdleProbes: number;
  updatedAt: string;
}

export interface PersistedKeepAliveState {
  version: 1;
  daemon: PersistedKeepAliveDaemonInfo | null;
  stopRequestedAt: string | null;
  endpoints: Record<string, PersistedKeepAliveEndpointStatus>;
  updatedAt: string;
}

export interface TunnelPortMapping {
  remotePort: number;
  localPort: number;
  label?: string;
}

export type TunnelEndpointStatus = 'starting' | 'active' | 'reconnecting' | 'error' | 'stopped';

export interface PersistedTunnelDaemonInfo {
  pid: number;
  instanceId: string;
  startedAt: string;
  updatedAt: string;
  pluginVersion?: string;
  platform: NodeJS.Platform;
}

export interface PersistedTunnelEndpointState {
  endpoint: string;
  accountId: string;
  ports: TunnelPortMapping[];
  status: TunnelEndpointStatus;
  sshPid: number | null;
  controlSocketPath: string | null;
  desiredGeneration: number;
  appliedGeneration: number;
  reconnectCount: number;
  lastConnectedAt: string | null;
  lastError: string | null;
  remoteListening?: Record<string, boolean>;
  updatedAt: string;
}

export interface PersistedTunnelState {
  version: 1;
  daemon: PersistedTunnelDaemonInfo | null;
  stopRequestedAt: string | null;
  endpoints: Record<string, PersistedTunnelEndpointState>;
  updatedAt: string;
}

export interface AccountMeta {
  id: string;
  label: string;
  email: string;
  note?: string;
  tierTag?: string;
  autoMountDrive?: boolean;
  frozen?: boolean;
  frozenAt?: string;
  source: 'oauth' | 'imported';
  legacySessionsPath?: string;
  legacyAdcPath?: string;
  createdAt: string;
}

export interface AccountCredentials {
  type: 'authorized_user';
  client_id: string;
  client_secret: string;
  refresh_token: string;
  quota_project_id?: string;
  colab_api_enabled?: boolean;
}

export type LeaseState = 'ready' | 'in_use';

export interface LeaseEntry {
  owner: string;
  note: string;
  state?: LeaseState;
  sessionName?: string;
  accountId?: string;
  accelerator?: string;
  machineShape?: 'High-RAM' | 'Standard';
  vramGb?: number | null;
  runtimeName?: string;
  snoozeUntil?: string | null;
  keepAliveEnabled?: boolean;
  readySince?: string;
  reservedFor?: string;
  reservedUntil?: string;
  createdAt?: string;
  updatedAt: string;
}

export type DriveAutoMountStatus = 'mounting' | 'mounted' | 'auth_required' | 'failed';

export interface RuntimeSessionRecord {
  endpoint: string;
  accountId: string;
  proxyUrl: string;
  proxyToken: string;
  tokenExpiresAt?: string;
  accelerator?: string;
  machineShape?: 'High-RAM' | 'Standard';
  runtimeName?: string;
  sessionName?: string;
  kernelId?: string;
  shellKernelId?: string;
  hfInjectedHash?: string;
  hfInjectedAt?: string;
  driveMounted?: boolean;
  driveMountPath?: string;
  driveMountedAt?: string;
  driveAutoMountStatus?: DriveAutoMountStatus;
  driveAutoMountNote?: string;
  updatedAt: string;
}

export interface HfTokenRecord {
  id: string;
  label: string;
  token: string;
  maskedToken: string;
  note?: string;
  username?: string;
  fullname?: string;
  tokenType?: 'fine-grained' | 'read' | 'write' | 'unknown';
  isDefault: boolean;
  lastVerifiedAt?: string;
  lastVerifyOk?: boolean;
  lastVerifyError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface HubInjectionSettings {
  autoInjectOnExec: boolean;
  hfHomeDir: string;
  enableHfTransfer: boolean;
  defaultMirrorEndpoint: string;
}

export interface HubVaultData {
  tokens: HfTokenRecord[];
  settings: HubInjectionSettings;
}

export interface HfTokenPublicView {
  id: string;
  label: string;
  maskedToken: string;
  note?: string;
  username?: string;
  fullname?: string;
  tokenType?: 'fine-grained' | 'read' | 'write' | 'unknown';
  isDefault: boolean;
  lastVerifiedAt?: string;
  lastVerifyOk?: boolean;
  lastVerifyError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface HubPublicSummary {
  totalTokens: number;
  verifiedCount: number;
  defaultTokenId?: string;
  defaultTokenLabel?: string;
  defaultUsername?: string;
  autoInjectOnExec: boolean;
  enableHfTransfer: boolean;
  hfHomeDir: string;
  defaultMirrorEndpoint: string;
}

export interface HubPublicState {
  tokens: HfTokenPublicView[];
  settings: HubInjectionSettings;
  summary: HubPublicSummary;
}

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed';
export type TaskStepStatus = 'pending' | 'running' | 'done' | 'failed';

export interface PoolTaskStep {
  id: string;
  name: string;
  status: TaskStepStatus;
  note?: string;
  minVramGb?: number;
  assignedGpu?: string;
  assignedEndpoint?: string;
  estMinutes?: number;
  /** Auto-stamped when the step enters `running` (used for zero-token step ETA calibration). */
  startedAt?: string;
  /** Auto-stamped when the step reaches `done` / `failed`. */
  finishedAt?: string;
}

export interface PoolTask {
  id: string;
  title: string;
  summary?: string;
  sourceAgent?: string;
  status: TaskStatus;
  progress: number;
  statusText?: string;
  assignedEndpoint?: string;
  assignedEndpoints?: string[];
  assignedGpu?: string;
  accountLabel?: string;
  estimatedMinutes?: number;
  estimatedFinishAt?: string;
  /** Zero-token automatic ETA computed locally from logs / steps / progress rate / history. */
  autoEta?: TaskAutoEta;
  steps: PoolTaskStep[];
  createdAt: string;
  startedAt?: string;
  updatedAt: string;
  finishedAt?: string;
  /** Internal ETA tracking state; persisted but stripped from every public read. */
  etaTrack?: TaskEtaTrack;
}

export interface PoolTaskStepInput {
  id?: string;
  name: string;
  status?: TaskStepStatus;
  note?: string;
  minVramGb?: number;
  assignedGpu?: string;
  assignedEndpoint?: string;
  estMinutes?: number;
}

export interface UpsertTaskInput {
  id?: string;
  title: string;
  summary?: string;
  sourceAgent?: string;
  status?: TaskStatus;
  progress?: number;
  statusText?: string;
  assignedEndpoint?: string;
  assignedEndpoints?: string[];
  assignedGpu?: string;
  accountLabel?: string;
  estimatedMinutes?: number;
  estimatedFinishAt?: string;
  steps?: PoolTaskStepInput[];
}

export interface TaskStepPatch {
  id?: string;
  index?: number;
  name?: string;
  status?: TaskStepStatus;
  note?: string;
  assignedGpu?: string;
  assignedEndpoint?: string | null;
  estMinutes?: number;
}

export interface UpdateTaskPatch {
  title?: string;
  summary?: string;
  sourceAgent?: string;
  status?: TaskStatus;
  progress?: number;
  statusText?: string;
  assignedEndpoint?: string | null;
  assignedEndpoints?: string[] | null;
  assignedGpu?: string | null;
  accountLabel?: string | null;
  estimatedMinutes?: number;
  estimatedFinishAt?: string;
  steps?: PoolTaskStepInput[];
  stepUpdates?: TaskStepPatch[];
  /**
   * Internal-only remaining-time observation from local log parsing (`colab-run logs --task-id`).
   * Not exposed in any model-visible tool schema.
   */
  etaSignal?: { source: EtaSignalSource; remainingSec: number };
}

const MAX_STORED_TASKS = 50;

const TASK_STATUS_ORDER: Record<TaskStatus, number> = {
  running: 0,
  queued: 1,
  failed: 2,
  done: 3,
};

function clampProgress(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Trim, filter non-empty, and deduplicate endpoint strings preserving order. */
export function normalizeEndpointList(
  values?: ReadonlyArray<string | null | undefined> | null
): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (typeof val !== 'string') continue;
    const clean = val.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** Collect all unique active endpoints bound to a PoolTask or its currently running steps. */
export function getActiveTaskBoundEndpoints(
  task: Pick<PoolTask, 'status' | 'assignedEndpoint' | 'assignedEndpoints' | 'steps'>
): string[] {
  const candidates: Array<string | undefined> = [
    ...(task.assignedEndpoints ?? []),
    task.assignedEndpoint,
  ];
  for (const step of task.steps ?? []) {
    if (step.status === 'running' && step.assignedEndpoint) {
      candidates.push(step.assignedEndpoint);
    }
  }
  return normalizeEndpointList(candidates);
}

function normalizePositiveMinutes(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.max(1, Math.round(value));
}

function normalizeIsoTimestamp(value: unknown, fieldName = 'estimatedFinishAt'): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} 格式无效，请提供合法 ISO 8601 时间`);
  }
  const clean = value.trim();
  if (!clean) return undefined;
  const ms = Date.parse(clean);
  if (!Number.isFinite(ms)) {
    throw new Error(`${fieldName} 格式无效，请提供合法 ISO 8601 时间`);
  }
  return new Date(ms).toISOString();
}

function resolveTaskEta(params: {
  nowMs: number;
  nextStatus: TaskStatus;
  incomingMinutes?: number;
  incomingFinishAt?: string;
  existingMinutes?: number;
  existingFinishAt?: string;
  requireEta: boolean;
}): { estimatedMinutes?: number; estimatedFinishAt?: string } {
  const { nowMs, nextStatus, incomingMinutes, incomingFinishAt, existingMinutes, existingFinishAt, requireEta } =
    params;

  if (incomingFinishAt !== undefined) {
    const derivedMinutes = Math.round((Date.parse(incomingFinishAt) - nowMs) / 60_000);
    const estimatedMinutes =
      incomingMinutes ?? existingMinutes ?? (derivedMinutes > 0 ? derivedMinutes : undefined);
    return {
      ...(estimatedMinutes !== undefined ? { estimatedMinutes } : {}),
      estimatedFinishAt: incomingFinishAt,
    };
  }

  if (incomingMinutes !== undefined) {
    const estimatedFinishAt =
      nextStatus === 'running'
        ? new Date(nowMs + incomingMinutes * 60_000).toISOString()
        : nextStatus === 'queued'
          ? undefined
          : existingFinishAt;
    return {
      estimatedMinutes: incomingMinutes,
      ...(estimatedFinishAt !== undefined ? { estimatedFinishAt } : {}),
    };
  }

  if (requireEta) {
    throw new Error('必须上报预估完成时间（请提供正数 estimatedMinutes 或合法 ISO 时间 estimatedFinishAt）');
  }

  const estimatedMinutes = existingMinutes;
  const estimatedFinishAt =
    nextStatus === 'running' && !existingFinishAt && estimatedMinutes !== undefined
      ? new Date(nowMs + estimatedMinutes * 60_000).toISOString()
      : existingFinishAt;

  return {
    ...(estimatedMinutes !== undefined ? { estimatedMinutes } : {}),
    ...(estimatedFinishAt !== undefined ? { estimatedFinishAt } : {}),
  };
}

function inferStatusFromSteps(steps: PoolTaskStep[], fallback: TaskStatus): TaskStatus {
  if (steps.length === 0) return fallback;
  if (steps.some((s) => s.status === 'failed')) return 'failed';
  if (steps.every((s) => s.status === 'done')) return 'done';
  if (steps.some((s) => s.status === 'running' || s.status === 'done')) return 'running';
  return fallback;
}

function computeProgressFromSteps(steps: PoolTaskStep[], status: TaskStatus, fallback = 0): number {
  if (status === 'done') return 100;
  if (steps.length > 0) {
    const doneCount = steps.filter((s) => s.status === 'done').length;
    const runningCount = steps.filter((s) => s.status === 'running').length;
    if (doneCount === steps.length) return 100;
    return Math.min(99, Math.round(((doneCount + runningCount * 0.4) / steps.length) * 100));
  }
  if (status === 'running') {
    return fallback > 0 ? clampProgress(fallback) : 10;
  }
  return clampProgress(fallback);
}

function normalizeSteps(steps?: PoolTaskStepInput[]): PoolTaskStep[] {
  if (!Array.isArray(steps)) return [];
  return steps.map((s, idx) => {
    const note = normalizeOptionalString(s.note);
    const assignedGpu = normalizeOptionalString(s.assignedGpu);
    const assignedEndpoint = normalizeOptionalString(s.assignedEndpoint);
    const minVramGb =
      typeof s.minVramGb === 'number' && Number.isFinite(s.minVramGb) && s.minVramGb > 0
        ? Math.round(s.minVramGb)
        : undefined;
    const estMinutes = normalizePositiveMinutes(s.estMinutes);
    const status: TaskStepStatus =
      s.status === 'pending' || s.status === 'running' || s.status === 'done' || s.status === 'failed'
        ? s.status
        : 'pending';
    return {
      id: normalizeOptionalString(s.id) || `step-${idx + 1}`,
      name: normalizeOptionalString(s.name) || `步骤 ${idx + 1}`,
      status,
      ...(note !== undefined ? { note } : {}),
      ...(minVramGb !== undefined ? { minVramGb } : {}),
      ...(assignedGpu !== undefined ? { assignedGpu } : {}),
      ...(assignedEndpoint !== undefined ? { assignedEndpoint } : {}),
      ...(estMinutes !== undefined ? { estMinutes } : {}),
    };
  });
}

/** Strip internal tracking fields so they never reach MCP tool results, the panel, or CLIs. */
function toPublicTask(task: PoolTask): PoolTask {
  if (!task || typeof task !== 'object' || !('etaTrack' in task)) return task;
  const { etaTrack: _internal, ...rest } = task;
  return rest;
}

function parseTimestampMs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

interface RankedTask {
  task: PoolTask;
  rank: number;
  updatedMs: number;
}

function compareRankedTasks(a: RankedTask, b: RankedTask): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  return b.updatedMs - a.updatedMs;
}

function sortAndPruneTasks(tasks: PoolTask[]): PoolTask[] {
  if (tasks.length <= MAX_STORED_TASKS) {
    const ranked: RankedTask[] = tasks.map((task) => ({
      task,
      rank: TASK_STATUS_ORDER[task.status] ?? 9,
      updatedMs: parseTimestampMs(task.updatedAt),
    }));
    ranked.sort(compareRankedTasks);
    return ranked.map((r) => r.task);
  }

  const active: RankedTask[] = [];
  const finished: RankedTask[] = [];
  for (const task of tasks) {
    const ranked: RankedTask = {
      task,
      rank: TASK_STATUS_ORDER[task.status] ?? 9,
      updatedMs: parseTimestampMs(task.updatedAt),
    };
    if (task.status === 'running' || task.status === 'queued') {
      active.push(ranked);
    } else if (task.status === 'done' || task.status === 'failed') {
      finished.push(ranked);
    }
  }

  if (active.length >= MAX_STORED_TASKS) {
    active.sort(compareRankedTasks);
    return active.map((r) => r.task);
  }

  finished.sort((a, b) => b.updatedMs - a.updatedMs);
  const combined = [...active, ...finished.slice(0, MAX_STORED_TASKS - active.length)];
  combined.sort(compareRankedTasks);
  return combined.map((r) => r.task);
}

export function resolveDataDir(): string {
  const envDir = (process.env.AGY_COLAB_DATA_DIR || '').trim();
  if (envDir && !envDir.includes('${')) {
    return envDir;
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-colab');
}

export function probeTcpPort(host: string, port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

const RETRYABLE_WIN_READ_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

interface JsonReadCacheEntry {
  mtimeMs: number;
  size: number;
  value: unknown;
}

interface AccountListCacheEntry {
  dirNamesKey: string;
  metaStats: Array<{ exists: boolean; mtimeMs: number; size: number }>;
  accounts: AccountMeta[];
}

const jsonReadCache = new Map<string, JsonReadCacheEntry>();
const accountListCache = new Map<string, AccountListCacheEntry>();

function normalizeCacheKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function cloneJsonValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  return structuredClone(value);
}

function readJsonSafe<T>(filePath: string, options?: { bypassCache?: boolean }): T | null {
  const bypassCache = Boolean(options?.bypassCache);
  const key = normalizeCacheKey(filePath);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const stat = fs.statSync(filePath);
      if (!bypassCache) {
        const cached = jsonReadCache.get(key);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          return cloneJsonValue(cached.value) as T;
        }
      }
      const text = fs.readFileSync(filePath, 'utf8');
      if (!text.trim()) {
        if (attempt < 4) {
          sleepSyncMs(10 * (attempt + 1));
          continue;
        }
        jsonReadCache.delete(key);
        return null;
      }
      const parsed = JSON.parse(text) as T;
      jsonReadCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, value: parsed });
      return cloneJsonValue(parsed);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        jsonReadCache.delete(key);
        return null;
      }
      const isRetryable =
        (code && RETRYABLE_WIN_READ_CODES.has(code)) || err instanceof SyntaxError;
      if (isRetryable && attempt < 4) {
        sleepSyncMs(10 * (attempt + 1));
        continue;
      }
      jsonReadCache.delete(key);
      return null;
    }
  }
  return null;
}

function readJsonStrictForMutation<T>(filePath: string): T | null {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      if (!fs.existsSync(filePath)) return null;
      const text = fs.readFileSync(filePath, 'utf8');
      if (!text.trim()) {
        if (attempt < 5) {
          sleepSyncMs(15 * (attempt + 1));
          continue;
        }
        throw new Error(`状态文件暂时为空或正在写入，请重试: ${path.basename(filePath)}`);
      }
      return JSON.parse(text) as T;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return null;
      const isRetryable =
        (code && RETRYABLE_WIN_READ_CODES.has(code)) || err instanceof SyntaxError;
      if (isRetryable && attempt < 5) {
        sleepSyncMs(15 * (attempt + 1));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr ?? new Error(`读取状态文件失败: ${path.basename(filePath)}`);
}

let atomicTmpSeq = 0;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function updateJsonCacheAfterWrite(filePath: string, data: unknown, payload: string): void {
  const key = normalizeCacheKey(filePath);
  if (data === undefined) {
    jsonReadCache.delete(key);
    return;
  }
  try {
    const stat = fs.statSync(filePath);
    jsonReadCache.set(key, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      value: JSON.parse(payload) as unknown,
    });
  } catch {
    jsonReadCache.delete(key);
  }
}

export function writeJsonAtomic(filePath: string, data: unknown, options?: { mode?: number }): void {
  ensureParentDirSync(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++atomicTmpSeq}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  try {
    fs.writeFileSync(tmpPath, payload, {
      encoding: 'utf8',
      ...(options?.mode !== undefined ? { mode: options.mode } : {}),
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      ensureParentDirSync(filePath, true);
      fs.writeFileSync(tmpPath, payload, {
        encoding: 'utf8',
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      });
    } else {
      throw err;
    }
  }

  const maxRetries = 8;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      if (options?.mode !== undefined) {
        try {
          fs.chmodSync(filePath, options.mode);
        } catch {
          // Windows may ignore POSIX permission bits
        }
      }
      updateJsonCacheAfterWrite(filePath, data, payload);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code && RETRYABLE_RENAME_CODES.has(code) && attempt < maxRetries) {
        sleepSyncMs(15 * (attempt + 1));
        continue;
      }
      break;
    }
  }

  // Fallback on persistent Windows EPERM/EBUSY/EACCES rename lock
  const lastCode = (lastErr as NodeJS.ErrnoException | undefined)?.code;
  if (lastCode && RETRYABLE_RENAME_CODES.has(lastCode)) {
    try {
      fs.writeFileSync(filePath, payload, {
        encoding: 'utf8',
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      });
      if (options?.mode !== undefined) {
        try {
          fs.chmodSync(filePath, options.mode);
        } catch {
          // Windows may ignore POSIX permission bits
        }
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // best-effort tmp cleanup
      }
      updateJsonCacheAfterWrite(filePath, data, payload);
      return;
    } catch {
      // fall through to cleanup and rethrow
    }
  }

  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch {
    // best-effort tmp cleanup
  }
  throw lastErr;
}

function writeJsonIfAbsent(filePath: string, data: unknown): void {
  ensureParentDirSync(filePath);
  const payload = JSON.stringify(data, null, 2) + '\n';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(filePath, payload, { encoding: 'utf8', flag: 'wx' });
      updateJsonCacheAfterWrite(filePath, data, payload);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' && attempt === 0) {
        ensureParentDirSync(filePath, true);
        continue;
      }
      if (code === 'EEXIST') return;
      throw err;
    }
  }
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function maskProxyUrlForError(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        const auth = parsed.password ? '***:***' : '***';
        const suffix =
          parsed.pathname === '/' && !parsed.search && !parsed.hash
            ? ''
            : `${parsed.pathname}${parsed.search}${parsed.hash}`;
        return `${parsed.protocol}//${auth}@${parsed.host}${suffix}`;
      }
    } catch {
      // fall through
    }
  }
  return trimmed.replace(/(\/\/|^)([^/\s]+)@/g, '$1***@');
}

function validateProxyUrlStrict(
  raw: string
): { ok: true; normalized: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: '代理地址必须为字符串，请输入以 http:// 或 https:// 开头的完整地址（如 http://127.0.0.1:7897）',
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: '代理地址不能为空，请输入以 http:// 或 https:// 开头的完整地址（如 http://127.0.0.1:7897）',
    };
  }
  if (/[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    return {
      ok: false,
      error: '代理地址包含非法空白或控制字符，请检查输入',
    };
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return {
      ok: false,
      error: '代理地址缺少协议前缀，不能仅填写 host:port，请以 http:// 或 https:// 开头（例如 http://127.0.0.1:7897）',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: '代理地址格式无效，请检查主机名、端口或凭据格式（例如 http://127.0.0.1:7897）',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const scheme = parsed.protocol.replace(/:$/, '') || 'unknown';
    return {
      ok: false,
      error: `不支持的代理协议 "${scheme}://"，仅支持 http:// 或 https:// 代理`,
    };
  }
  if (!parsed.hostname) {
    return {
      ok: false,
      error: '代理地址缺少有效主机名（例如 http://127.0.0.1:7897）',
    };
  }
  if (parsed.port === '0') {
    return {
      ok: false,
      error: '代理端口号无效，端口必须在 1-65535 之间',
    };
  }
  const normalized =
    parsed.pathname === '/' && !parsed.search && !parsed.hash
      ? parsed.href.endsWith('/')
        ? parsed.href.slice(0, -1)
        : parsed.href
      : parsed.href;
  return { ok: true, normalized };
}

function normalizeProxyPoolNodesLocal(
  nodes: unknown,
  options?: { strict?: boolean }
): ProxyNodeConfig[] {
  const strict = Boolean(options?.strict);
  if (!Array.isArray(nodes)) {
    if (strict && nodes !== undefined && nodes !== null) {
      throw new Error('代理池配置格式无效，应为代理节点数组');
    }
    return [];
  }

  const out: ProxyNodeConfig[] = [];
  const seenUrls = new Set<string>();
  const seenIds = new Set<string>();

  for (let i = 0; i < nodes.length; i += 1) {
    const item = nodes[i];
    if (item === null || item === undefined) {
      if (strict) throw new Error(`代理节点 #${i + 1} 为空`);
      continue;
    }

    let rawUrl = '';
    let rawId = '';
    let rawName = '';
    let enabled = true;

    if (typeof item === 'string') {
      rawUrl = item.trim();
    } else if (typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      rawUrl = typeof rec.url === 'string' ? rec.url.trim() : '';
      rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
      rawName = typeof rec.name === 'string' ? rec.name.trim() : '';
      enabled = typeof rec.enabled === 'boolean' ? rec.enabled : true;
    } else {
      if (strict) throw new Error(`代理节点 #${i + 1} 格式无效`);
      continue;
    }

    if (!rawUrl) {
      if (strict) throw new Error(`代理节点 #${i + 1} 缺少代理地址`);
      continue;
    }

    const check = validateProxyUrlStrict(rawUrl);
    if (!check.ok) {
      if (strict) {
        const label = rawName || `#${i + 1} (${maskProxyUrlForError(rawUrl)})`;
        throw new Error(`代理池节点 ${label} 无效：${check.error}`);
      }
      continue;
    }

    if (seenUrls.has(check.normalized)) continue;
    seenUrls.add(check.normalized);

    const baseId = rawId || `proxy-${fnv1a32(check.normalized).toString(16).padStart(8, '0')}`;
    let id = baseId;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${baseId}-${suffix++}`;
    }
    seenIds.add(id);

    let defaultName = maskProxyUrlForError(check.normalized);
    try {
      const u = new URL(check.normalized);
      defaultName = u.host || defaultName;
    } catch {
      // keep defaultName
    }
    const name = rawName || defaultName;

    out.push({
      id,
      name,
      url: check.normalized,
      enabled,
    });
  }
  return out;
}

function normalizeProxyPoolStrategy(value: unknown, fallback: ProxyPoolStrategy = 'per_account'): ProxyPoolStrategy {
  if (value === 'per_account' || value === 'fastest' || value === 'round_robin') {
    return value;
  }
  return fallback;
}

function normalizePollIntervalSec(value: unknown, fallback = 30): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded === 0) return 0;
  if (rounded === 10) return 30;
  return Math.min(300, Math.max(15, rounded));
}

export class PluginStore {
  readonly dataDir: string;
  readonly configPath: string;
  readonly accountsDir: string;
  readonly leasesPath: string;
  readonly ledgerPath: string;
  readonly tasksPath: string;
  readonly etaCalibrationPath: string;
  readonly raceStatePath: string;
  readonly runtimeSessionsPath: string;
  readonly hubSecretsPath: string;
  readonly keepAliveStatePath: string;
  readonly tunnelsPath: string;
  readonly locksDir: string;
  private initPromise: Promise<void> | null = null;
  private readonly domainLocks = new Map<string, Promise<void>>();

  constructor(dataDir = resolveDataDir()) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'config.json');
    this.accountsDir = path.join(dataDir, 'accounts');
    this.leasesPath = path.join(dataDir, 'leases.json');
    this.ledgerPath = path.join(dataDir, 'balance-ledger.json');
    this.tasksPath = path.join(dataDir, 'tasks.json');
    this.etaCalibrationPath = path.join(dataDir, 'eta-calibration.json');
    this.raceStatePath = path.join(dataDir, 'race-state.json');
    this.runtimeSessionsPath = path.join(dataDir, 'runtime-sessions.json');
    this.hubSecretsPath = path.join(dataDir, 'hub-secrets.json');
    this.keepAliveStatePath = path.join(dataDir, 'keepalive-state.json');
    this.tunnelsPath = path.join(dataDir, 'tunnels.json');
    this.locksDir = path.join(dataDir, '.locks');
  }

  async withDomainLock<T>(domain: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.domainLocks.get(domain) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this.domainLocks.set(domain, tail);

    await prev;
    try {
      const lockFileName = `${sanitizeId(domain)}.lock`;
      const lockPath = path.join(this.locksDir, lockFileName);
      return await withFileLock(lockPath, domain, fn);
    } finally {
      release();
      if (this.domainLocks.get(domain) === tail) {
        this.domainLocks.delete(domain);
      }
    }
  }

  async ensureInitialized(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    const pending = (async () => {
      ensureParentDirSync(path.join(this.accountsDir, '.keep'));
      ensureParentDirSync(path.join(this.locksDir, '.keep'));
      if (!fs.existsSync(this.configPath)) {
        const envProxy =
          (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '').trim();
        let proxyUrl = envProxy;
        let proxyEnabled = Boolean(envProxy);
        if (!proxyUrl) {
          const clashOpen = await probeTcpPort('127.0.0.1', 7897, 300);
          if (clashOpen) {
            proxyUrl = 'http://127.0.0.1:7897';
            proxyEnabled = true;
          } else {
            proxyUrl = 'http://127.0.0.1:7897';
            proxyEnabled = false;
          }
        }
        const initialConfig: PluginConfig = {
          proxyUrl,
          proxyEnabled,
          proxyPool: [],
          proxyPoolStrategy: 'per_account',
          uiMode: 'live',
          pollIntervalSec: 30,
          idleAlertMinutes: 15,
          defaultKeepAlive: true,
          persistentKeepAlive: true,
          kernelKeepAlive: true,
          defaultStrategy: 'worry_free',
          defaultUrgency: 'normal',
          raceNotifyDesktop: true,
          raceNotifySound: true,
        };
        writeJsonIfAbsent(this.configPath, initialConfig);
      }
      if (!fs.existsSync(this.leasesPath)) {
        writeJsonIfAbsent(this.leasesPath, {});
      }
      if (!fs.existsSync(this.ledgerPath)) {
        writeJsonIfAbsent(this.ledgerPath, {});
      }
      if (!fs.existsSync(this.tasksPath)) {
        writeJsonIfAbsent(this.tasksPath, []);
      }
      if (!fs.existsSync(this.runtimeSessionsPath)) {
        writeJsonIfAbsent(this.runtimeSessionsPath, {});
        try {
          fs.chmodSync(this.runtimeSessionsPath, 0o600);
        } catch {
          // Windows may ignore POSIX permission bits
        }
      }
      if (!fs.existsSync(this.hubSecretsPath)) {
        writeJsonIfAbsent(this.hubSecretsPath, {
          tokens: [],
          settings: {
            autoInjectOnExec: true,
            hfHomeDir: '/root/.cache/huggingface',
            enableHfTransfer: true,
            defaultMirrorEndpoint: '',
          },
        });
        try {
          fs.chmodSync(this.hubSecretsPath, 0o600);
        } catch {
          // Windows may ignore POSIX permission bits
        }
      }
    })().catch((err) => {
      if (this.initPromise === pending) {
        this.initPromise = null;
      }
      throw err;
    });
    this.initPromise = pending;
    return pending;
  }

  private normalizeConfigRaw(raw: Partial<PluginConfig>): PluginConfig {
    return {
      proxyUrl: typeof raw.proxyUrl === 'string' ? raw.proxyUrl : 'http://127.0.0.1:7897',
      proxyEnabled: typeof raw.proxyEnabled === 'boolean' ? raw.proxyEnabled : false,
      proxyPool: normalizeProxyPoolNodesLocal(raw.proxyPool),
      proxyPoolStrategy: normalizeProxyPoolStrategy(raw.proxyPoolStrategy, 'per_account'),
      uiMode: 'live',
      pollIntervalSec: normalizePollIntervalSec(raw.pollIntervalSec, 30),
      idleAlertMinutes:
        typeof raw.idleAlertMinutes === 'number' && raw.idleAlertMinutes >= 1 && raw.idleAlertMinutes <= 180
          ? raw.idleAlertMinutes
          : 15,
      defaultKeepAlive: typeof raw.defaultKeepAlive === 'boolean' ? raw.defaultKeepAlive : true,
      persistentKeepAlive: typeof raw.persistentKeepAlive === 'boolean' ? raw.persistentKeepAlive : true,
      kernelKeepAlive: typeof raw.kernelKeepAlive === 'boolean' ? raw.kernelKeepAlive : true,
      defaultStrategy: raw.defaultStrategy === 'economy' ? 'economy' : 'worry_free',
      defaultUrgency:
        raw.defaultUrgency === 'urgent' || raw.defaultUrgency === 'relaxed' ? raw.defaultUrgency : 'normal',
      raceNotifyDesktop: typeof raw.raceNotifyDesktop === 'boolean' ? raw.raceNotifyDesktop : true,
      raceNotifySound: typeof raw.raceNotifySound === 'boolean' ? raw.raceNotifySound : true,
    };
  }

  async getConfig(): Promise<PluginConfig> {
    await this.ensureInitialized();
    const raw = readJsonSafe<Partial<PluginConfig>>(this.configPath) || {};
    return this.normalizeConfigRaw(raw);
  }

  async updateConfig(patch: Partial<PluginConfig>): Promise<PluginConfig> {
    return this.withDomainLock('config', async () => {
      await this.ensureInitialized();
      const raw = readJsonStrictForMutation<Partial<PluginConfig>>(this.configPath) || {};
      const current = this.normalizeConfigRaw(raw);

      let nextProxyUrl = current.proxyUrl;
      if (typeof patch.proxyUrl === 'string') {
        const trimmed = patch.proxyUrl.trim();
        if (trimmed) {
          const check = validateProxyUrlStrict(trimmed);
          if (!check.ok) {
            throw new Error(check.error);
          }
          nextProxyUrl = check.normalized;
        } else {
          nextProxyUrl = '';
        }
      }

      let nextProxyPool = current.proxyPool;
      if (patch.proxyPool !== undefined) {
        nextProxyPool = normalizeProxyPoolNodesLocal(patch.proxyPool, { strict: true });
      }

      let nextPoll = current.pollIntervalSec;
      if (typeof patch.pollIntervalSec === 'number' && Number.isFinite(patch.pollIntervalSec)) {
        const rounded = Math.round(patch.pollIntervalSec);
        nextPoll = rounded === 0 ? 0 : Math.min(300, Math.max(15, rounded));
      }

      const next: PluginConfig = {
        proxyUrl: nextProxyUrl,
        proxyEnabled: typeof patch.proxyEnabled === 'boolean' ? patch.proxyEnabled : current.proxyEnabled,
        proxyPool: nextProxyPool,
        proxyPoolStrategy: normalizeProxyPoolStrategy(patch.proxyPoolStrategy, current.proxyPoolStrategy),
        uiMode: 'live',
        pollIntervalSec: nextPoll,
        idleAlertMinutes:
          typeof patch.idleAlertMinutes === 'number' && Number.isFinite(patch.idleAlertMinutes)
            ? Math.min(180, Math.max(1, Math.round(patch.idleAlertMinutes)))
            : current.idleAlertMinutes,
        defaultKeepAlive:
          typeof patch.defaultKeepAlive === 'boolean' ? patch.defaultKeepAlive : current.defaultKeepAlive,
        persistentKeepAlive:
          typeof patch.persistentKeepAlive === 'boolean'
            ? patch.persistentKeepAlive
            : current.persistentKeepAlive,
        kernelKeepAlive:
          typeof patch.kernelKeepAlive === 'boolean' ? patch.kernelKeepAlive : current.kernelKeepAlive,
        defaultStrategy:
          patch.defaultStrategy === 'economy' || patch.defaultStrategy === 'worry_free'
            ? patch.defaultStrategy
            : current.defaultStrategy,
        defaultUrgency:
          patch.defaultUrgency === 'urgent' || patch.defaultUrgency === 'normal' || patch.defaultUrgency === 'relaxed'
            ? patch.defaultUrgency
            : current.defaultUrgency,
        raceNotifyDesktop:
          typeof patch.raceNotifyDesktop === 'boolean' ? patch.raceNotifyDesktop : current.raceNotifyDesktop,
        raceNotifySound:
          typeof patch.raceNotifySound === 'boolean' ? patch.raceNotifySound : current.raceNotifySound,
      };
      writeJsonAtomic(this.configPath, next);
      return next;
    });
  }

  async listAccounts(): Promise<AccountMeta[]> {
    await this.ensureInitialized();
    const entries = fs.readdirSync(this.accountsDir, { withFileTypes: true });
    const dirNames: string[] = [];
    for (const ent of entries) {
      if (ent.isDirectory()) {
        dirNames.push(ent.name);
      }
    }
    dirNames.sort();
    const dirNamesKey = dirNames.join('\0');
    const listCacheKey = normalizeCacheKey(this.accountsDir);
    const cachedList = accountListCache.get(listCacheKey);

    if (cachedList && cachedList.dirNamesKey === dirNamesKey && cachedList.metaStats.length === dirNames.length) {
      let allValid = true;
      for (let i = 0; i < dirNames.length; i += 1) {
        const metaPath = path.join(this.accountsDir, dirNames[i], 'meta.json');
        const expected = cachedList.metaStats[i];
        try {
          const st = fs.statSync(metaPath);
          if (!expected.exists || st.mtimeMs !== expected.mtimeMs || st.size !== expected.size) {
            allValid = false;
            break;
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'ENOENT' && !expected.exists) {
            continue;
          }
          allValid = false;
          break;
        }
      }
      if (allValid) {
        return cloneJsonValue(cachedList.accounts);
      }
    }

    const out: AccountMeta[] = [];
    const metaStats: Array<{ exists: boolean; mtimeMs: number; size: number }> = [];
    for (const name of dirNames) {
      const metaPath = path.join(this.accountsDir, name, 'meta.json');
      const meta = readJsonSafe<AccountMeta>(metaPath);
      if (meta && meta.id) {
        out.push(meta);
      }
      const cachedEntry = jsonReadCache.get(normalizeCacheKey(metaPath));
      if (cachedEntry) {
        metaStats.push({ exists: true, mtimeMs: cachedEntry.mtimeMs, size: cachedEntry.size });
      } else {
        try {
          const st = fs.statSync(metaPath);
          metaStats.push({ exists: true, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          metaStats.push({ exists: false, mtimeMs: 0, size: 0 });
        }
      }
    }
    out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    accountListCache.set(listCacheKey, {
      dirNamesKey,
      metaStats,
      accounts: cloneJsonValue(out),
    });
    return out;
  }

  async getAccountMeta(accountId: string): Promise<AccountMeta | null> {
    await this.ensureInitialized();
    return readJsonSafe<AccountMeta>(path.join(this.accountsDir, sanitizeId(accountId), 'meta.json'));
  }

  async getAccountCredentials(accountId: string): Promise<AccountCredentials | null> {
    await this.ensureInitialized();
    return readJsonSafe<AccountCredentials>(path.join(this.accountsDir, sanitizeId(accountId), 'credentials.json'));
  }

  async saveAccount(meta: AccountMeta, creds: AccountCredentials): Promise<AccountMeta> {
    await this.ensureInitialized();
    const safeId = sanitizeId(meta.id);
    return this.withDomainLock(`account:${safeId}`, async () => {
      const cleanMeta: AccountMeta = { ...meta, id: safeId };
      const dir = path.join(this.accountsDir, safeId);
      writeJsonAtomic(path.join(dir, 'meta.json'), cleanMeta);
      writeJsonAtomic(path.join(dir, 'credentials.json'), creds, { mode: 0o600 });
      accountListCache.delete(normalizeCacheKey(this.accountsDir));
      return cleanMeta;
    });
  }

  async updateAccountCredentials(
    accountId: string,
    patch: Partial<Pick<AccountCredentials, 'quota_project_id' | 'colab_api_enabled'>>
  ): Promise<AccountCredentials | null> {
    await this.ensureInitialized();
    const safeId = sanitizeId(accountId);
    return this.withDomainLock(`account:${safeId}`, async () => {
      const credsPath = path.join(this.accountsDir, safeId, 'credentials.json');
      const existing = readJsonStrictForMutation<AccountCredentials>(credsPath);
      if (!existing) return null;
      const next: AccountCredentials = { ...existing };
      if ('quota_project_id' in patch) {
        const normalized = normalizeOptionalString(patch.quota_project_id);
        if (normalized) {
          next.quota_project_id = normalized;
        } else {
          delete next.quota_project_id;
        }
      }
      if ('colab_api_enabled' in patch) {
        if (typeof patch.colab_api_enabled === 'boolean') {
          next.colab_api_enabled = patch.colab_api_enabled;
        } else {
          delete next.colab_api_enabled;
        }
      }
      writeJsonAtomic(credsPath, next, { mode: 0o600 });
      return next;
    });
  }

  async updateAccountMeta(
    accountId: string,
    patch: Partial<Pick<AccountMeta, 'label' | 'note' | 'email' | 'tierTag' | 'autoMountDrive'>>
  ): Promise<AccountMeta | null> {
    await this.ensureInitialized();
    const safeId = sanitizeId(accountId);
    return this.withDomainLock(`account:${safeId}`, async () => {
      const metaPath = path.join(this.accountsDir, safeId, 'meta.json');
      const existing = readJsonStrictForMutation<AccountMeta>(metaPath);
      if (!existing) return null;
      const nextTierTag =
        patch.tierTag !== undefined ? normalizeOptionalString(patch.tierTag) : existing.tierTag;
      const nextAutoMountDrive =
        typeof patch.autoMountDrive === 'boolean' ? patch.autoMountDrive : existing.autoMountDrive;
      const next: AccountMeta = {
        ...existing,
        label: typeof patch.label === 'string' && patch.label.trim() ? patch.label.trim() : existing.label,
        note: typeof patch.note === 'string' ? patch.note.trim() : existing.note ?? '',
        email: typeof patch.email === 'string' && patch.email.trim() ? patch.email.trim() : existing.email,
        ...(nextTierTag !== undefined ? { tierTag: nextTierTag } : {}),
        ...(typeof nextAutoMountDrive === 'boolean' ? { autoMountDrive: nextAutoMountDrive } : {}),
      };
      if (patch.tierTag !== undefined && nextTierTag === undefined) {
        delete next.tierTag;
      }
      writeJsonAtomic(metaPath, next);
      accountListCache.delete(normalizeCacheKey(this.accountsDir));
      return next;
    });
  }

  async setAccountFrozen(accountId: string, frozen: boolean): Promise<AccountMeta | null> {
    await this.ensureInitialized();
    const safeId = sanitizeId(accountId);
    return this.withDomainLock(`account:${safeId}`, async () => {
      const metaPath = path.join(this.accountsDir, safeId, 'meta.json');
      const existing = readJsonStrictForMutation<AccountMeta>(metaPath);
      if (!existing) return null;
      const next: AccountMeta = { ...existing };
      if (frozen) {
        next.frozen = true;
        next.frozenAt = existing.frozen && existing.frozenAt ? existing.frozenAt : new Date().toISOString();
      } else {
        delete next.frozen;
        delete next.frozenAt;
      }
      writeJsonAtomic(metaPath, next);
      accountListCache.delete(normalizeCacheKey(this.accountsDir));
      return next;
    });
  }

  async removeAccount(accountId: string): Promise<boolean> {
    await this.ensureInitialized();
    const safeId = sanitizeId(accountId);
    const removedDir = await this.withDomainLock(`account:${safeId}`, async () => {
      const dir = path.join(this.accountsDir, safeId);
      if (!fs.existsSync(dir)) return false;
      fs.rmSync(dir, { recursive: true, force: true });
      jsonReadCache.delete(normalizeCacheKey(path.join(dir, 'meta.json')));
      jsonReadCache.delete(normalizeCacheKey(path.join(dir, 'credentials.json')));
      accountListCache.delete(normalizeCacheKey(this.accountsDir));
      return true;
    });
    if (!removedDir) return false;
    await this.withDomainLock('ledger', async () => {
      const ledger = readJsonStrictForMutation<Record<string, AccountLedgerRecord>>(this.ledgerPath);
      if (ledger && safeId in ledger) {
        delete ledger[safeId];
        writeJsonAtomic(this.ledgerPath, ledger);
      }
    });
    await this.pruneMissingLeases(safeId, new Set());
    await this.pruneRuntimeSessions(safeId, new Set());
    await this.pruneKeepAliveEndpointsForAccount(safeId);
    return true;
  }

  async recordAccountBalance(
    accountId: string,
    currentBalance: number,
    nowMs = Date.now(),
    options?: BalanceObservationOptions
  ): Promise<ExpiringBatchSummary | null> {
    await this.ensureInitialized();
    const safeId = sanitizeId(accountId);
    return this.withDomainLock('ledger', async () => {
      const ledger = readJsonStrictForMutation<Record<string, AccountLedgerRecord>>(this.ledgerPath) || {};
      const { next, changed } = applyBalanceObservation(ledger[safeId], currentBalance, nowMs, options);
      if (changed) {
        ledger[safeId] = next;
        writeJsonAtomic(this.ledgerPath, ledger);
      }
      return summarizeExpiringBatch(next, nowMs);
    });
  }

  async addManualBalanceBatch(
    accountId: string,
    amountCu: number,
    grantedAtIso?: string,
    nowMs = Date.now()
  ): Promise<{ batch: CreditBatch; summary: ExpiringBatchSummary | null }> {
    await this.ensureInitialized();
    const safeId = sanitizeId(accountId);
    return this.withDomainLock('ledger', async () => {
      const ledger = readJsonStrictForMutation<Record<string, AccountLedgerRecord>>(this.ledgerPath) || {};
      const { next, batch } = addManualCreditBatch(ledger[safeId], amountCu, grantedAtIso, nowMs);
      ledger[safeId] = next;
      writeJsonAtomic(this.ledgerPath, ledger);
      return {
        batch,
        summary: summarizeExpiringBatch(next, nowMs),
      };
    });
  }

  async getAccountExpiringBatch(accountId: string, nowMs = Date.now()): Promise<ExpiringBatchSummary | null> {
    await this.ensureInitialized();
    const safeId = sanitizeId(accountId);
    const ledger = readJsonSafe<Record<string, AccountLedgerRecord>>(this.ledgerPath) || {};
    return summarizeExpiringBatch(ledger[safeId], nowMs);
  }

  readRaceStateSync<T>(): T | null {
    return readJsonSafe<T>(this.raceStatePath);
  }

  writeRaceState(state: unknown): void {
    writeJsonAtomic(this.raceStatePath, state);
  }

  private async getLeasesForMutation(): Promise<Record<string, LeaseEntry>> {
    await this.ensureInitialized();
    return readJsonStrictForMutation<Record<string, LeaseEntry>>(this.leasesPath) || {};
  }

  async getLeases(): Promise<Record<string, LeaseEntry>> {
    await this.ensureInitialized();
    return readJsonSafe<Record<string, LeaseEntry>>(this.leasesPath) || {};
  }

  async updateLease(
    endpoint: string,
    owner: string,
    note = '',
    fallbackMeta?: Partial<
      Pick<LeaseEntry, 'sessionName' | 'accountId' | 'accelerator' | 'machineShape' | 'vramGb' | 'runtimeName'>
    >
  ): Promise<Record<string, LeaseEntry>> {
    return this.withDomainLock('leases', async () => {
      const leases = await this.getLeasesForMutation();
      const cleanOwner = owner.trim();
      const cleanNote = note.trim();
      const existing = leases[endpoint];
      if (!cleanOwner && !cleanNote) {
        delete leases[endpoint];
      } else {
        const now = new Date().toISOString();
        const sanitizedFallback: Partial<LeaseEntry> = {};
        if (fallbackMeta?.sessionName?.trim()) sanitizedFallback.sessionName = fallbackMeta.sessionName.trim();
        if (fallbackMeta?.accountId?.trim()) sanitizedFallback.accountId = fallbackMeta.accountId.trim();
        if (fallbackMeta?.accelerator?.trim()) sanitizedFallback.accelerator = fallbackMeta.accelerator.trim();
        if (fallbackMeta?.machineShape) sanitizedFallback.machineShape = fallbackMeta.machineShape;
        if (typeof fallbackMeta?.vramGb === 'number' && Number.isFinite(fallbackMeta.vramGb)) {
          sanitizedFallback.vramGb = fallbackMeta.vramGb;
        }
        if (fallbackMeta?.runtimeName?.trim()) sanitizedFallback.runtimeName = fallbackMeta.runtimeName.trim();
        const resolvedRuntimeName =
          sanitizedFallback.runtimeName ?? normalizeOptionalString(existing?.runtimeName);
        const entry: LeaseEntry = {
          ...sanitizedFallback,
          ...(existing || {}),
          ...(existing?.accountId ? {} : sanitizedFallback.accountId ? { accountId: sanitizedFallback.accountId } : {}),
          ...(existing?.sessionName ? {} : sanitizedFallback.sessionName ? { sessionName: sanitizedFallback.sessionName } : {}),
          ...(existing?.accelerator ? {} : sanitizedFallback.accelerator ? { accelerator: sanitizedFallback.accelerator } : {}),
          ...(existing?.machineShape ? {} : sanitizedFallback.machineShape ? { machineShape: sanitizedFallback.machineShape } : {}),
          ...(existing?.vramGb !== undefined && existing.vramGb !== null ? {} : sanitizedFallback.vramGb !== undefined ? { vramGb: sanitizedFallback.vramGb } : {}),
          ...(resolvedRuntimeName ? { runtimeName: resolvedRuntimeName } : {}),
          owner: cleanOwner || 'unassigned',
          note: cleanNote,
          state: 'in_use',
          createdAt: existing?.createdAt || now,
          updatedAt: now,
        };
        delete entry.readySince;
        delete entry.reservedFor;
        delete entry.reservedUntil;
        if (existing?.state === 'ready') {
          delete entry.snoozeUntil;
        }
        leases[endpoint] = entry;
      }
      writeJsonAtomic(this.leasesPath, leases);
      return leases;
    });
  }

  async registerReadyCard(params: {
    endpoint: string;
    sessionName: string;
    accountId: string;
    accelerator: string;
    machineShape: 'High-RAM' | 'Standard';
    vramGb?: number | null;
    runtimeName?: string;
    note?: string;
    reservedFor?: string;
    reservedUntil?: string;
  }): Promise<LeaseEntry> {
    return this.withDomainLock('leases', async () => {
      const leases = await this.getLeasesForMutation();
      const existing = leases[params.endpoint];
      const now = new Date().toISOString();
      const cleanReservedFor = params.reservedFor?.trim();
      const hasReservation = Boolean(cleanReservedFor && params.reservedUntil);
      const resolvedRuntimeName =
        normalizeOptionalString(params.runtimeName) ?? normalizeOptionalString(existing?.runtimeName);
      const entry: LeaseEntry = {
        owner: hasReservation ? `待用 · 预留给 ${cleanReservedFor}` : '待用 · 等待 Agent 认领',
        note: params.note ?? '手动抢卡待用',
        state: 'ready',
        sessionName: params.sessionName,
        accountId: params.accountId,
        accelerator: params.accelerator,
        machineShape: params.machineShape,
        vramGb: params.vramGb ?? null,
        ...(resolvedRuntimeName ? { runtimeName: resolvedRuntimeName } : {}),
        ...(existing?.keepAliveEnabled !== undefined
          ? { keepAliveEnabled: existing.keepAliveEnabled }
          : {}),
        readySince: now,
        ...(hasReservation
          ? { reservedFor: cleanReservedFor, reservedUntil: params.reservedUntil }
          : {}),
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      leases[params.endpoint] = entry;
      writeJsonAtomic(this.leasesPath, leases);
      return entry;
    });
  }

  async claimCard(
    endpoint: string,
    owner: string,
    note?: string,
    fallbackMeta?: Partial<
      Pick<LeaseEntry, 'sessionName' | 'accountId' | 'accelerator' | 'machineShape' | 'vramGb' | 'runtimeName'>
    >
  ): Promise<LeaseEntry> {
    return this.withDomainLock('leases', async () => {
      const leases = await this.getLeasesForMutation();
      const existing = leases[endpoint];
      const now = new Date().toISOString();
      const cleanOwner = owner.trim() || 'agent';
      const resolvedRuntimeName =
        normalizeOptionalString(fallbackMeta?.runtimeName) ?? normalizeOptionalString(existing?.runtimeName);
      const entry: LeaseEntry = {
        ...(fallbackMeta || {}),
        ...(existing || {}),
        ...(resolvedRuntimeName ? { runtimeName: resolvedRuntimeName } : {}),
        owner: cleanOwner,
        note: note !== undefined ? note.trim() : existing?.note || '',
        state: 'in_use',
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      if (!resolvedRuntimeName) delete entry.runtimeName;
      delete entry.snoozeUntil;
      delete entry.readySince;
      delete entry.reservedFor;
      delete entry.reservedUntil;
      leases[endpoint] = entry;
      writeJsonAtomic(this.leasesPath, leases);
      return entry;
    });
  }

  async claimReadyCard(
    endpoint: string,
    owner: string,
    note?: string,
    fallbackMeta?: Partial<
      Pick<LeaseEntry, 'sessionName' | 'accountId' | 'accelerator' | 'machineShape' | 'vramGb' | 'runtimeName'>
    >,
    nowMs = Date.now()
  ): Promise<LeaseEntry> {
    return this.withDomainLock('leases', async () => {
      const leases = await this.getLeasesForMutation();
      const existing = leases[endpoint];
      if (existing?.state === 'in_use') {
        throw new Error(`卡 ${endpoint} 已被 ${existing.owner} 认领`);
      }
      const cleanOwner = owner.trim() || 'agent';
      if (existing?.reservedFor && existing?.reservedUntil) {
        const resMs = Date.parse(existing.reservedUntil);
        if (Number.isFinite(resMs) && resMs > nowMs && existing.reservedFor !== cleanOwner) {
          const remainSec = Math.max(1, Math.ceil((resMs - nowMs) / 1000));
          throw new Error(
            `卡 ${endpoint} 正为「${existing.reservedFor}」预留中（剩余约 ${remainSec}s），请勿截胡或等待预留过期`
          );
        }
      }
      const now = new Date(nowMs).toISOString();
      const resolvedRuntimeName =
        normalizeOptionalString(fallbackMeta?.runtimeName) ?? normalizeOptionalString(existing?.runtimeName);
      const entry: LeaseEntry = {
        ...(fallbackMeta || {}),
        ...(existing || {}),
        ...(resolvedRuntimeName ? { runtimeName: resolvedRuntimeName } : {}),
        owner: cleanOwner,
        note: note !== undefined ? note.trim() : existing?.note || '',
        state: 'in_use',
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      if (!resolvedRuntimeName) delete entry.runtimeName;
      delete entry.snoozeUntil;
      delete entry.readySince;
      delete entry.reservedFor;
      delete entry.reservedUntil;
      leases[endpoint] = entry;
      writeJsonAtomic(this.leasesPath, leases);
      return entry;
    });
  }

  /** Renew reservedUntil on READY cards still reserved for the same owner. */
  async renewReadyReservations(
    endpoints: string[],
    owner: string,
    reservedUntil: string,
    nowMs = Date.now()
  ): Promise<string[]> {
    const cleanOwner = owner.trim();
    const targetEndpoints = normalizeEndpointList(endpoints);
    if (!cleanOwner || targetEndpoints.length === 0 || !reservedUntil) {
      return [];
    }
    return this.withDomainLock('leases', async () => {
      const leases = await this.getLeasesForMutation();
      const renewed: string[] = [];
      const nowIso = new Date(nowMs).toISOString();
      for (const ep of targetEndpoints) {
        const entry = leases[ep];
        if (!entry || entry.state !== 'ready' || entry.reservedFor !== cleanOwner) {
          continue;
        }
        entry.reservedUntil = reservedUntil;
        entry.updatedAt = nowIso;
        renewed.push(ep);
      }
      if (renewed.length > 0) {
        writeJsonAtomic(this.leasesPath, leases);
      }
      return renewed;
    });
  }

  async releaseCardToReady(
    endpoint: string,
    fallbackMeta?: Partial<
      Pick<LeaseEntry, 'sessionName' | 'accountId' | 'accelerator' | 'machineShape' | 'vramGb' | 'runtimeName'>
    >
  ): Promise<LeaseEntry | null> {
    return this.withDomainLock('leases', async () => {
      const leases = await this.getLeasesForMutation();
      const existing = leases[endpoint];
      if (!existing) return null;
      const now = new Date().toISOString();
      const resolvedRuntimeName =
        normalizeOptionalString(fallbackMeta?.runtimeName) ?? normalizeOptionalString(existing.runtimeName);
      const entry: LeaseEntry = {
        ...existing,
        ...(!existing.sessionName && fallbackMeta?.sessionName?.trim()
          ? { sessionName: fallbackMeta.sessionName.trim() }
          : {}),
        ...(!existing.accountId && fallbackMeta?.accountId?.trim()
          ? { accountId: fallbackMeta.accountId.trim() }
          : {}),
        ...(!existing.accelerator && fallbackMeta?.accelerator?.trim()
          ? { accelerator: fallbackMeta.accelerator.trim() }
          : {}),
        ...(!existing.machineShape && fallbackMeta?.machineShape
          ? { machineShape: fallbackMeta.machineShape }
          : {}),
        ...((existing.vramGb === undefined || existing.vramGb === null) &&
        typeof fallbackMeta?.vramGb === 'number' &&
        Number.isFinite(fallbackMeta.vramGb)
          ? { vramGb: fallbackMeta.vramGb }
          : {}),
        ...(resolvedRuntimeName ? { runtimeName: resolvedRuntimeName } : {}),
        owner: '待用 · 等待 Agent 认领',
        state: 'ready',
        readySince: now,
        updatedAt: now,
      };
      delete entry.snoozeUntil;
      delete entry.reservedFor;
      delete entry.reservedUntil;
      leases[endpoint] = entry;
      writeJsonAtomic(this.leasesPath, leases);
      return entry;
    });
  }

  async setLeaseSnooze(
    endpoint: string,
    snoozeMinutes: number | null,
    fallbackMeta?: Partial<Pick<LeaseEntry, 'owner' | 'sessionName' | 'accountId'>>
  ): Promise<{ snoozeUntil: string | null; lease: LeaseEntry | null }> {
    return this.withDomainLock('leases', async () => {
      const leases = await this.getLeasesForMutation();
      const existing = leases[endpoint];
      const nowIso = new Date().toISOString();
      const preservedReadySince =
        existing?.state === 'ready'
          ? existing.readySince || existing.createdAt || existing.updatedAt
          : existing?.readySince;

      if (typeof snoozeMinutes === 'number' && Number.isFinite(snoozeMinutes) && snoozeMinutes > 0) {
        const snoozeUntil = new Date(Date.now() + Math.round(snoozeMinutes) * 60_000).toISOString();
        const cleanSession = fallbackMeta?.sessionName?.trim();
        const cleanAccount = fallbackMeta?.accountId?.trim();
        const entry: LeaseEntry = {
          ...(existing || {}),
          owner: existing?.owner || fallbackMeta?.owner?.trim() || '手动保留',
          note: existing?.note || '',
          ...(cleanSession && !existing?.sessionName ? { sessionName: cleanSession } : {}),
          ...(cleanAccount && !existing?.accountId ? { accountId: cleanAccount } : {}),
          ...(preservedReadySince ? { readySince: preservedReadySince } : {}),
          snoozeUntil,
          createdAt: existing?.createdAt || nowIso,
          updatedAt: nowIso,
        };
        leases[endpoint] = entry;
        writeJsonAtomic(this.leasesPath, leases);
        return { snoozeUntil, lease: entry };
      }

      if (existing) {
        const nextEntry: LeaseEntry = {
          ...existing,
          ...(preservedReadySince ? { readySince: preservedReadySince } : {}),
          updatedAt: nowIso,
        };
        delete nextEntry.snoozeUntil;
        leases[endpoint] = nextEntry;
        writeJsonAtomic(this.leasesPath, leases);
        return { snoozeUntil: null, lease: nextEntry };
      }

      return { snoozeUntil: null, lease: null };
    });
  }

  /**
   * Persist per-endpoint keep-alive preference in leases.json without mutating
   * ownership/state markers so Ghost GPUs preserve their [?] ghost identity.
   */
  async setLeaseKeepAlive(
    endpoint: string,
    enabled: boolean,
    fallbackMeta?: Partial<Pick<LeaseEntry, 'accountId'>>
  ): Promise<{ keepAliveEnabled: boolean; lease: LeaseEntry }> {
    const cleanEndpoint = endpoint.trim();
    if (!cleanEndpoint) {
      throw new Error('endpoint 不能为空');
    }
    return this.withDomainLock('leases', async () => {
      const leases = await this.getLeasesForMutation();
      const existing = leases[cleanEndpoint];
      const nowIso = new Date().toISOString();
      const cleanAccount = fallbackMeta?.accountId?.trim() || undefined;

      const updated: LeaseEntry = existing
        ? {
            ...existing,
            ...(cleanAccount && !existing.accountId ? { accountId: cleanAccount } : {}),
            keepAliveEnabled: enabled,
            updatedAt: nowIso,
          }
        : {
            owner: '',
            note: '',
            ...(cleanAccount ? { accountId: cleanAccount } : {}),
            keepAliveEnabled: enabled,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

      leases[cleanEndpoint] = updated;
      writeJsonAtomic(this.leasesPath, leases);
      return { keepAliveEnabled: enabled, lease: updated };
    });
  }

  async removeLease(endpoint: string): Promise<void> {
    await this.withDomainLock('leases', async () => {
      const leases = await this.getLeasesForMutation();
      if (endpoint in leases) {
        delete leases[endpoint];
        writeJsonAtomic(this.leasesPath, leases);
      }
    });
  }

  async pruneMissingLeases(
    accountId: string,
    activeEndpoints: Set<string>,
    options?: { eligibleUpdatedAt?: Record<string, string> }
  ): Promise<number> {
    const eligibleMap = options?.eligibleUpdatedAt;
    if (eligibleMap) {
      const hasCandidate = Object.keys(eligibleMap).some((ep) => !activeEndpoints.has(ep));
      if (!hasCandidate) {
        return 0;
      }
    }

    return this.withDomainLock('leases', async () => {
      const leases = await this.getLeasesForMutation();
      const safeId = sanitizeId(accountId);
      let removed = 0;
      for (const [endpoint, entry] of Object.entries(leases)) {
        if (!entry || !entry.accountId || activeEndpoints.has(endpoint)) continue;
        const matchesAccount = entry.accountId === accountId || sanitizeId(entry.accountId) === safeId;
        if (!matchesAccount) {
          continue;
        }
        if (eligibleMap) {
          if (!(endpoint in eligibleMap)) {
            // Lease was created AFTER the caller's listAssignments snapshot began -> preserve it
            continue;
          }
          const currentStamp = entry.updatedAt || entry.createdAt || '';
          if (currentStamp !== eligibleMap[endpoint]) {
            // Lease was updated/re-registered after snapshot -> preserve it
            continue;
          }
        }
        delete leases[endpoint];
        removed += 1;
      }
      if (removed > 0) {
        writeJsonAtomic(this.leasesPath, leases);
      }
      return removed;
    });
  }

  private async readAllTasksRaw(strict = false): Promise<PoolTask[]> {
    await this.ensureInitialized();
    const raw = strict
      ? readJsonStrictForMutation<unknown>(this.tasksPath)
      : readJsonSafe<unknown>(this.tasksPath);
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is PoolTask => Boolean(item && typeof item === 'object' && typeof (item as PoolTask).id === 'string'));
  }

  async listTasks(status?: TaskStatus): Promise<PoolTask[]> {
    const sorted = sortAndPruneTasks(await this.readAllTasksRaw()).map(toPublicTask);
    if (!status) return sorted;
    return sorted.filter((t) => t.status === status);
  }

  async getTask(id: string): Promise<PoolTask | null> {
    const cleanId = id.trim();
    if (!cleanId) return null;
    const tasks = await this.readAllTasksRaw();
    const found = tasks.find((t) => t.id === cleanId);
    return found ? toPublicTask(found) : null;
  }

  /**
   * Zero-token ETA tracking. MUST be called inside the `tasks` domain lock (upsertTask / updateTask).
   * Stamps step timings, advances the internal sample window, computes `autoEta`, and records
   * per-agent history calibration when a task completes.
   */
  private applyAutoEta(
    existing: PoolTask | undefined,
    task: PoolTask,
    opts: {
      nowMs: number;
      agentEtaProvided: boolean;
      signal?: { source: EtaSignalSource; remainingSec: number };
    }
  ): PoolTask {
    const nowIso = new Date(opts.nowMs).toISOString();
    stampStepTimes(existing?.steps, task.steps, nowIso);

    const track = nextEtaTrack({
      prev: existing?.etaTrack,
      prevStatus: existing?.status,
      nextStatus: task.status,
      nextProgress: task.progress,
      nowMs: opts.nowMs,
      agentEtaProvided: opts.agentEtaProvided,
      baselineMinutes: task.estimatedMinutes,
      signal: opts.signal,
    });

    const out: PoolTask = { ...task };
    delete out.autoEta;
    delete out.etaTrack;

    let calibration: unknown;
    const loadCalibration = (): unknown => {
      if (calibration === undefined) {
        calibration = readJsonSafe<unknown>(this.etaCalibrationPath, { bypassCache: true }) ?? {};
      }
      return calibration;
    };

    if (task.status === 'running') {
      const startedAtMs = task.startedAt ? Date.parse(task.startedAt) : NaN;
      const agentFinishMs = task.estimatedFinishAt ? Date.parse(task.estimatedFinishAt) : NaN;
      const autoEta = computeAutoEta({
        nowMs: opts.nowMs,
        status: task.status,
        progress: task.progress,
        ...(Number.isFinite(startedAtMs) ? { startedAtMs } : {}),
        ...(Number.isFinite(agentFinishMs) ? { agentFinishMs } : {}),
        track,
        steps: task.steps,
        historyFactor: historyFactorFor(loadCalibration(), task.sourceAgent),
      });
      if (autoEta) out.autoEta = autoEta;
      out.etaTrack = track;
    } else if (task.status === 'queued') {
      out.etaTrack = track;
    } else if (
      task.status === 'done' &&
      existing &&
      existing.status !== 'done' &&
      track.baselineMinutes !== undefined &&
      task.startedAt &&
      task.finishedAt
    ) {
      const actualMinutes = (Date.parse(task.finishedAt) - Date.parse(task.startedAt)) / 60_000;
      const next = recordCalibration(loadCalibration(), task.sourceAgent, actualMinutes, track.baselineMinutes);
      if (next) {
        writeJsonAtomic(this.etaCalibrationPath, next);
      }
    }
    return out;
  }

  async upsertTask(input: UpsertTaskInput): Promise<PoolTask> {
    return this.withDomainLock('tasks', async () => {
      const cleanTitle = input.title.trim();
      if (!cleanTitle) {
        throw new Error('任务标题不能为空');
      }
      const existingList = await this.readAllTasksRaw(true);
      const id =
        normalizeOptionalString(input.id) ||
        `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const existing = existingList.find((t) => t.id === id);
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();

      const steps =
        input.steps !== undefined ? normalizeSteps(input.steps) : existing ? existing.steps.map((s) => ({ ...s })) : [];

      const inferredStatus = inferStatusFromSteps(steps, existing?.status ?? 'queued');
      const status: TaskStatus = input.status ?? inferredStatus;

      const eta = resolveTaskEta({
        nowMs,
        nextStatus: status,
        incomingMinutes: normalizePositiveMinutes(input.estimatedMinutes),
        incomingFinishAt: normalizeIsoTimestamp(input.estimatedFinishAt),
        existingMinutes: existing?.estimatedMinutes,
        existingFinishAt: existing?.estimatedFinishAt,
        requireEta: !existing,
      });

      const progress =
        typeof input.progress === 'number' && Number.isFinite(input.progress)
          ? clampProgress(input.progress)
          : status === 'done'
            ? 100
            : existing && input.steps === undefined && status === existing.status
              ? clampProgress(existing.progress)
              : computeProgressFromSteps(steps, status, existing?.progress ?? 0);

      const summary = input.summary !== undefined ? normalizeOptionalString(input.summary) : existing?.summary;
      const sourceAgent =
        input.sourceAgent !== undefined ? normalizeOptionalString(input.sourceAgent) : existing?.sourceAgent;
      const statusText =
        input.statusText !== undefined ? normalizeOptionalString(input.statusText) : existing?.statusText;
      const nextEndpoints =
        input.assignedEndpoints !== undefined || input.assignedEndpoint !== undefined
          ? normalizeEndpointList([input.assignedEndpoint, ...(input.assignedEndpoints ?? [])])
          : existing
            ? normalizeEndpointList([existing.assignedEndpoint, ...(existing.assignedEndpoints ?? [])])
            : [];
      const assignedGpu =
        input.assignedGpu !== undefined ? normalizeOptionalString(input.assignedGpu) : existing?.assignedGpu;
      const accountLabel =
        input.accountLabel !== undefined ? normalizeOptionalString(input.accountLabel) : existing?.accountLabel;

      const startedAt = existing?.startedAt || (status === 'running' ? now : undefined);
      const finishedAt = status === 'done' || status === 'failed' ? existing?.finishedAt || now : undefined;

      const draft: PoolTask = {
        id,
        title: cleanTitle,
        ...(summary !== undefined ? { summary } : {}),
        ...(sourceAgent !== undefined ? { sourceAgent } : {}),
        status,
        progress,
        ...(statusText !== undefined ? { statusText } : {}),
        ...(nextEndpoints.length > 0
          ? { assignedEndpoint: nextEndpoints[0], assignedEndpoints: nextEndpoints }
          : {}),
        ...(assignedGpu !== undefined ? { assignedGpu } : {}),
        ...(accountLabel !== undefined ? { accountLabel } : {}),
        ...(eta.estimatedMinutes !== undefined ? { estimatedMinutes: eta.estimatedMinutes } : {}),
        ...(eta.estimatedFinishAt !== undefined ? { estimatedFinishAt: eta.estimatedFinishAt } : {}),
        steps,
        createdAt: existing?.createdAt || now,
        ...(startedAt !== undefined ? { startedAt } : {}),
        updatedAt: now,
        ...(finishedAt !== undefined ? { finishedAt } : {}),
      };

      const task = this.applyAutoEta(existing, draft, {
        nowMs,
        agentEtaProvided:
          normalizePositiveMinutes(input.estimatedMinutes) !== undefined ||
          normalizeIsoTimestamp(input.estimatedFinishAt) !== undefined,
      });
      const nextList = sortAndPruneTasks([...existingList.filter((t) => t.id !== id), task]);
      writeJsonAtomic(this.tasksPath, nextList);
      return toPublicTask(task);
    });
  }

  async updateTask(id: string, patch: UpdateTaskPatch): Promise<PoolTask | null> {
    return this.withDomainLock('tasks', async () => {
      const cleanId = id.trim();
      if (!cleanId) return null;
      const existingList = await this.readAllTasksRaw(true);
      const existing = existingList.find((t) => t.id === cleanId);
      if (!existing) return null;

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      let steps =
        patch.steps !== undefined ? normalizeSteps(patch.steps) : existing.steps.map((s) => ({ ...s }));

      const stepsReplaced = patch.steps !== undefined;
      let stepStatusChanged = false;
      if (patch.stepUpdates && patch.stepUpdates.length > 0) {
        for (const u of patch.stepUpdates) {
          let targetIdx = -1;
          if (u.id) {
            targetIdx = steps.findIndex((s) => s.id === u.id!.trim());
          }
          if (
            targetIdx === -1 &&
            typeof u.index === 'number' &&
            Number.isInteger(u.index) &&
            u.index >= 0 &&
            u.index < steps.length
          ) {
            targetIdx = u.index;
          }
          if (targetIdx === -1 && u.name) {
            const cleanName = u.name.trim();
            targetIdx = steps.findIndex((s) => s.name === cleanName);
          }
          if (targetIdx === -1) continue;

          const prevStep = steps[targetIdx];
          const nextStepStatus = u.status ?? prevStep.status;
          if (nextStepStatus !== prevStep.status) {
            stepStatusChanged = true;
          }
          const nextNote = u.note !== undefined ? normalizeOptionalString(u.note) : prevStep.note;
          const nextGpu =
            u.assignedGpu !== undefined ? normalizeOptionalString(u.assignedGpu) : prevStep.assignedGpu;
          const nextEndpoint =
            u.assignedEndpoint === null
              ? undefined
              : u.assignedEndpoint !== undefined
                ? normalizeOptionalString(u.assignedEndpoint)
                : prevStep.assignedEndpoint;
          const nextEstMinutes =
            u.estMinutes !== undefined ? normalizePositiveMinutes(u.estMinutes) : prevStep.estMinutes;
          steps[targetIdx] = {
            ...prevStep,
            name: u.name !== undefined && u.name.trim() ? u.name.trim() : prevStep.name,
            status: nextStepStatus,
            ...(nextNote !== undefined ? { note: nextNote } : {}),
            ...(nextGpu !== undefined ? { assignedGpu: nextGpu } : {}),
            ...(nextEndpoint !== undefined ? { assignedEndpoint: nextEndpoint } : {}),
            ...(nextEstMinutes !== undefined ? { estMinutes: nextEstMinutes } : {}),
          };
          if (u.note !== undefined && nextNote === undefined) delete steps[targetIdx].note;
          if (u.assignedGpu !== undefined && nextGpu === undefined) delete steps[targetIdx].assignedGpu;
          if (u.assignedEndpoint !== undefined && nextEndpoint === undefined) {
            delete steps[targetIdx].assignedEndpoint;
          }
          if (u.estMinutes !== undefined && nextEstMinutes === undefined) delete steps[targetIdx].estMinutes;
        }
      }

      const stepsAffectProgress = stepsReplaced || stepStatusChanged;
      const status: TaskStatus =
        patch.status !== undefined
          ? patch.status
          : stepsAffectProgress
            ? inferStatusFromSteps(steps, existing.status)
            : existing.status;

      const eta = resolveTaskEta({
        nowMs,
        nextStatus: status,
        incomingMinutes: normalizePositiveMinutes(patch.estimatedMinutes),
        incomingFinishAt: normalizeIsoTimestamp(patch.estimatedFinishAt),
        existingMinutes: existing.estimatedMinutes,
        existingFinishAt: existing.estimatedFinishAt,
        requireEta: false,
      });

      const progress =
        typeof patch.progress === 'number' && Number.isFinite(patch.progress)
          ? clampProgress(patch.progress)
          : status === 'done'
            ? 100
            : stepsAffectProgress
              ? computeProgressFromSteps(steps, status, existing.progress)
              : clampProgress(existing.progress);

      const resolveNullable = (val: string | null | undefined, current: string | undefined): string | undefined => {
        if (val === undefined) return current;
        if (val === null) return undefined;
        return normalizeOptionalString(val);
      };

      const title = patch.title !== undefined && patch.title.trim() ? patch.title.trim() : existing.title;
      const summary = patch.summary !== undefined ? normalizeOptionalString(patch.summary) : existing.summary;
      const sourceAgent =
        patch.sourceAgent !== undefined ? normalizeOptionalString(patch.sourceAgent) : existing.sourceAgent;
      const statusText =
        patch.statusText !== undefined ? normalizeOptionalString(patch.statusText) : existing.statusText;
      const existingEndpoints = normalizeEndpointList([
        existing.assignedEndpoint,
        ...(existing.assignedEndpoints ?? []),
      ]);
      let nextEndpoints: string[];
      if (patch.assignedEndpoints !== undefined) {
        if (patch.assignedEndpoints === null || patch.assignedEndpoints.length === 0) {
          nextEndpoints =
            typeof patch.assignedEndpoint === 'string' && patch.assignedEndpoint.trim()
              ? [patch.assignedEndpoint.trim()]
              : [];
        } else {
          nextEndpoints = normalizeEndpointList([
            ...(typeof patch.assignedEndpoint === 'string' ? [patch.assignedEndpoint] : []),
            ...patch.assignedEndpoints,
          ]);
        }
      } else if (patch.assignedEndpoint !== undefined) {
        nextEndpoints =
          patch.assignedEndpoint === null ? [] : normalizeEndpointList([patch.assignedEndpoint]);
      } else {
        nextEndpoints = existingEndpoints;
      }
      const assignedGpu = resolveNullable(patch.assignedGpu, existing.assignedGpu);
      const accountLabel = resolveNullable(patch.accountLabel, existing.accountLabel);
      const startedAt = existing.startedAt || (status === 'running' ? now : undefined);
      const finishedAt =
        status === 'done' || status === 'failed' ? existing.finishedAt || now : undefined;

      const draft: PoolTask = {
        id: existing.id,
        title,
        ...(summary !== undefined ? { summary } : {}),
        ...(sourceAgent !== undefined ? { sourceAgent } : {}),
        status,
        progress,
        ...(statusText !== undefined ? { statusText } : {}),
        ...(nextEndpoints.length > 0
          ? { assignedEndpoint: nextEndpoints[0], assignedEndpoints: nextEndpoints }
          : {}),
        ...(assignedGpu !== undefined ? { assignedGpu } : {}),
        ...(accountLabel !== undefined ? { accountLabel } : {}),
        ...(eta.estimatedMinutes !== undefined ? { estimatedMinutes: eta.estimatedMinutes } : {}),
        ...(eta.estimatedFinishAt !== undefined ? { estimatedFinishAt: eta.estimatedFinishAt } : {}),
        steps,
        createdAt: existing.createdAt,
        ...(startedAt !== undefined ? { startedAt } : {}),
        updatedAt: now,
        ...(finishedAt !== undefined ? { finishedAt } : {}),
      };

      const updated = this.applyAutoEta(existing, draft, {
        nowMs,
        agentEtaProvided:
          normalizePositiveMinutes(patch.estimatedMinutes) !== undefined ||
          normalizeIsoTimestamp(patch.estimatedFinishAt) !== undefined,
        ...(patch.etaSignal ? { signal: patch.etaSignal } : {}),
      });
      const nextList = sortAndPruneTasks([...existingList.filter((t) => t.id !== cleanId), updated]);
      writeJsonAtomic(this.tasksPath, nextList);
      return toPublicTask(updated);
    });
  }

  async removeTask(id: string): Promise<boolean> {
    return this.withDomainLock('tasks', async () => {
      const cleanId = id.trim();
      if (!cleanId) return false;
      const existingList = await this.readAllTasksRaw(true);
      const nextList = existingList.filter((t) => t.id !== cleanId);
      if (nextList.length === existingList.length) return false;
      writeJsonAtomic(this.tasksPath, sortAndPruneTasks(nextList));
      return true;
    });
  }

  // ---- Runtime Sessions (Persistent Control -> Data Plane Connection Map) ----

  async getRuntimeSession(endpoint: string): Promise<RuntimeSessionRecord | null> {
    await this.ensureInitialized();
    const cleanEndpoint = endpoint.trim();
    if (!cleanEndpoint) return null;
    const all = readJsonSafe<Record<string, RuntimeSessionRecord>>(this.runtimeSessionsPath) ?? {};
    return all[cleanEndpoint] ?? null;
  }

  async listRuntimeSessions(): Promise<Record<string, RuntimeSessionRecord>> {
    await this.ensureInitialized();
    return readJsonSafe<Record<string, RuntimeSessionRecord>>(this.runtimeSessionsPath) ?? {};
  }

  async upsertRuntimeSession(
    endpoint: string,
    patch: Partial<
      Omit<RuntimeSessionRecord, 'endpoint' | 'updatedAt' | 'driveAutoMountStatus' | 'driveAutoMountNote'>
    > & {
      accountId?: string;
      driveAutoMountStatus?: DriveAutoMountStatus | '' | null;
      driveAutoMountNote?: string | null;
    }
  ): Promise<RuntimeSessionRecord> {
    await this.ensureInitialized();
    const cleanEndpoint = endpoint.trim();
    if (!cleanEndpoint) {
      throw new Error('endpoint 不能为空');
    }
    return this.withDomainLock('runtime-sessions', async () => {
      const all = readJsonStrictForMutation<Record<string, RuntimeSessionRecord>>(this.runtimeSessionsPath) || {};
      const existing = all[cleanEndpoint];
      const accountId = patch.accountId ? sanitizeId(patch.accountId) : existing?.accountId ?? '';
      if (!accountId) {
        throw new Error('RuntimeSession 缺少 accountId');
      }
      const resolvedRuntimeName =
        normalizeOptionalString(patch.runtimeName) ?? normalizeOptionalString(existing?.runtimeName);
      const next: RuntimeSessionRecord = {
        endpoint: cleanEndpoint,
        accountId,
        proxyUrl: patch.proxyUrl ?? existing?.proxyUrl ?? '',
        proxyToken: patch.proxyToken ?? existing?.proxyToken ?? '',
        ...(patch.tokenExpiresAt !== undefined
          ? patch.tokenExpiresAt
            ? { tokenExpiresAt: patch.tokenExpiresAt }
            : {}
          : existing?.tokenExpiresAt
            ? { tokenExpiresAt: existing.tokenExpiresAt }
            : {}),
        ...(patch.accelerator !== undefined
          ? patch.accelerator
            ? { accelerator: patch.accelerator }
            : {}
          : existing?.accelerator
            ? { accelerator: existing.accelerator }
            : {}),
        ...(patch.machineShape !== undefined
          ? patch.machineShape
            ? { machineShape: patch.machineShape }
            : {}
          : existing?.machineShape
            ? { machineShape: existing.machineShape }
            : {}),
        ...(resolvedRuntimeName ? { runtimeName: resolvedRuntimeName } : {}),
        ...(patch.sessionName !== undefined
          ? patch.sessionName
            ? { sessionName: patch.sessionName }
            : {}
          : existing?.sessionName
            ? { sessionName: existing.sessionName }
            : {}),
        ...(patch.kernelId !== undefined
          ? patch.kernelId
            ? { kernelId: patch.kernelId }
            : {}
          : existing?.kernelId
            ? { kernelId: existing.kernelId }
            : {}),
        ...(patch.shellKernelId !== undefined
          ? patch.shellKernelId
            ? { shellKernelId: patch.shellKernelId }
            : {}
          : existing?.shellKernelId
            ? { shellKernelId: existing.shellKernelId }
            : {}),
        ...(patch.hfInjectedHash !== undefined
          ? patch.hfInjectedHash
            ? { hfInjectedHash: patch.hfInjectedHash }
            : {}
          : existing?.hfInjectedHash
            ? { hfInjectedHash: existing.hfInjectedHash }
            : {}),
        ...(patch.hfInjectedAt !== undefined
          ? patch.hfInjectedAt
            ? { hfInjectedAt: patch.hfInjectedAt }
            : {}
          : existing?.hfInjectedAt
            ? { hfInjectedAt: existing.hfInjectedAt }
            : {}),
        ...(patch.driveMounted !== undefined
          ? patch.driveMounted
            ? { driveMounted: true }
            : {}
          : existing?.driveMounted
            ? { driveMounted: true }
            : {}),
        ...(patch.driveMountPath !== undefined
          ? patch.driveMountPath
            ? { driveMountPath: patch.driveMountPath }
            : {}
          : existing?.driveMountPath
            ? { driveMountPath: existing.driveMountPath }
            : {}),
        ...(patch.driveMountedAt !== undefined
          ? patch.driveMountedAt
            ? { driveMountedAt: patch.driveMountedAt }
            : {}
          : existing?.driveMountedAt
            ? { driveMountedAt: existing.driveMountedAt }
            : {}),
        ...(patch.driveAutoMountStatus !== undefined
          ? patch.driveAutoMountStatus
            ? { driveAutoMountStatus: patch.driveAutoMountStatus }
            : {}
          : existing?.driveAutoMountStatus
            ? { driveAutoMountStatus: existing.driveAutoMountStatus }
            : {}),
        ...(patch.driveAutoMountNote !== undefined
          ? patch.driveAutoMountNote
            ? { driveAutoMountNote: patch.driveAutoMountNote }
            : {}
          : existing?.driveAutoMountNote
            ? { driveAutoMountNote: existing.driveAutoMountNote }
            : {}),
        updatedAt: new Date().toISOString(),
      };
      all[cleanEndpoint] = next;
      writeJsonAtomic(this.runtimeSessionsPath, all, { mode: 0o600 });
      return next;
    });
  }

  async removeRuntimeSession(endpoint: string): Promise<boolean> {
    await this.ensureInitialized();
    const cleanEndpoint = endpoint.trim();
    if (!cleanEndpoint) return false;
    return this.withDomainLock('runtime-sessions', async () => {
      const all = readJsonStrictForMutation<Record<string, RuntimeSessionRecord>>(this.runtimeSessionsPath) || {};
      if (!(cleanEndpoint in all)) return false;
      delete all[cleanEndpoint];
      writeJsonAtomic(this.runtimeSessionsPath, all, { mode: 0o600 });
      return true;
    });
  }

  async pruneRuntimeSessions(accountId: string, activeEndpoints: Set<string>): Promise<void> {
    await this.ensureInitialized();
    const safeAccountId = sanitizeId(accountId);
    await this.withDomainLock('runtime-sessions', async () => {
      const all = readJsonStrictForMutation<Record<string, RuntimeSessionRecord>>(this.runtimeSessionsPath) || {};
      let changed = false;
      for (const [ep, rec] of Object.entries(all)) {
        if (rec.accountId === safeAccountId && !activeEndpoints.has(ep)) {
          delete all[ep];
          changed = true;
        }
      }
      if (changed) {
        writeJsonAtomic(this.runtimeSessionsPath, all, { mode: 0o600 });
      }
    });
  }

  // ---- Persistent Keep-Alive State & Spawn Coordination ----

  private emptyKeepAliveState(): PersistedKeepAliveState {
    return {
      version: 1,
      daemon: null,
      stopRequestedAt: null,
      endpoints: {},
      updatedAt: '',
    };
  }

  private normalizeKeepAliveStateRaw(raw: Partial<PersistedKeepAliveState> | null | undefined): PersistedKeepAliveState {
    const empty = this.emptyKeepAliveState();
    if (!raw || typeof raw !== 'object') return empty;
    const daemonRaw = raw.daemon && typeof raw.daemon === 'object' ? raw.daemon : null;
    const daemon: PersistedKeepAliveDaemonInfo | null =
      daemonRaw &&
      typeof daemonRaw.pid === 'number' &&
      Number.isInteger(daemonRaw.pid) &&
      daemonRaw.pid > 0 &&
      typeof daemonRaw.instanceId === 'string' &&
      daemonRaw.instanceId.trim()
        ? {
            pid: daemonRaw.pid,
            instanceId: daemonRaw.instanceId.trim(),
            startedAt: typeof daemonRaw.startedAt === 'string' ? daemonRaw.startedAt : '',
            updatedAt: typeof daemonRaw.updatedAt === 'string' ? daemonRaw.updatedAt : '',
            ...(typeof daemonRaw.pluginVersion === 'string' && daemonRaw.pluginVersion.trim()
              ? { pluginVersion: daemonRaw.pluginVersion.trim() }
              : {}),
            platform: (typeof daemonRaw.platform === 'string'
              ? daemonRaw.platform
              : process.platform) as NodeJS.Platform,
          }
        : null;

    const endpoints: Record<string, PersistedKeepAliveEndpointStatus> = {};
    if (raw.endpoints && typeof raw.endpoints === 'object') {
      for (const [epKey, val] of Object.entries(raw.endpoints)) {
        const cleanEp = epKey.trim();
        if (!cleanEp || !val || typeof val !== 'object') continue;
        const item = val as Partial<PersistedKeepAliveEndpointStatus>;
        endpoints[cleanEp] = {
          endpoint: cleanEp,
          accountId: typeof item.accountId === 'string' ? item.accountId.trim() : '',
          isGhost: Boolean(item.isGhost),
          ...(item.leaseState === 'ready' || item.leaseState === 'in_use'
            ? { leaseState: item.leaseState }
            : {}),
          enabled: Boolean(item.enabled),
          lastHeartbeatAt: typeof item.lastHeartbeatAt === 'string' ? item.lastHeartbeatAt : null,
          lastAttemptAt: typeof item.lastAttemptAt === 'string' ? item.lastAttemptAt : null,
          lastError:
            typeof item.lastError === 'string' && item.lastError
              ? scrubProxyCredentialsFromText(item.lastError)
              : null,
          consecutiveFailures:
            typeof item.consecutiveFailures === 'number' && Number.isFinite(item.consecutiveFailures)
              ? Math.max(0, Math.round(item.consecutiveFailures))
              : 0,
          lastTokenRefreshAt:
            typeof item.lastTokenRefreshAt === 'string' ? item.lastTokenRefreshAt : null,
          lastKernelPingAt: typeof item.lastKernelPingAt === 'string' ? item.lastKernelPingAt : null,
          kernelActionReason:
            typeof item.kernelActionReason === 'string' && item.kernelActionReason
              ? scrubProxyCredentialsFromText(item.kernelActionReason)
              : null,
          kernelPausedIdle: Boolean(item.kernelPausedIdle),
          consecutiveIdleProbes:
            typeof item.consecutiveIdleProbes === 'number' && Number.isFinite(item.consecutiveIdleProbes)
              ? Math.max(0, Math.round(item.consecutiveIdleProbes))
              : 0,
          updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
        };
      }
    }

    return {
      version: 1,
      daemon,
      stopRequestedAt: typeof raw.stopRequestedAt === 'string' ? raw.stopRequestedAt : null,
      endpoints,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    };
  }

  readKeepAliveStateSync(): PersistedKeepAliveState {
    const raw = readJsonSafe<Partial<PersistedKeepAliveState>>(this.keepAliveStatePath);
    return this.normalizeKeepAliveStateRaw(raw);
  }

  async readKeepAliveState(): Promise<PersistedKeepAliveState> {
    await this.ensureInitialized();
    return this.readKeepAliveStateSync();
  }

  async mutateKeepAliveState<T>(
    mutator: (current: PersistedKeepAliveState) => { next: PersistedKeepAliveState; result: T } | Promise<{ next: PersistedKeepAliveState; result: T }>
  ): Promise<T> {
    await this.ensureInitialized();
    return this.withDomainLock('keepalive', async () => {
      const raw = readJsonSafe<Partial<PersistedKeepAliveState>>(this.keepAliveStatePath, { bypassCache: true });
      const current = this.normalizeKeepAliveStateRaw(raw);
      const { next, result } = await mutator(current);
      const sanitized = this.normalizeKeepAliveStateRaw(next);
      writeJsonAtomic(this.keepAliveStatePath, sanitized, { mode: 0o600 });
      return result;
    });
  }

  async withKeepAliveSpawnLock<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureInitialized();
    return this.withDomainLock('keepalive-spawn', fn);
  }

  // ---- Native SSH Local Port-Forwarding Tunnel State ----

  private normalizeTunnelStateRaw(raw: Partial<PersistedTunnelState> | null | undefined): PersistedTunnelState {
    const empty: PersistedTunnelState = { version: 1, daemon: null, stopRequestedAt: null, endpoints: {}, updatedAt: '' };
    if (!raw || typeof raw !== 'object') return empty;
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const posInt = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);
    const nonNegInt = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

    const dr = raw.daemon && typeof raw.daemon === 'object' ? raw.daemon : null;
    const dPid = posInt(dr?.pid);
    const dId = str(dr?.instanceId).trim();
    const dVer = str(dr?.pluginVersion).trim();
    const daemon: PersistedTunnelDaemonInfo | null =
      dr && dPid && dId
        ? {
            pid: dPid,
            instanceId: dId,
            startedAt: str(dr.startedAt),
            updatedAt: str(dr.updatedAt),
            ...(dVer ? { pluginVersion: dVer } : {}),
            platform: (str(dr.platform) || process.platform) as NodeJS.Platform,
          }
        : null;

    const validStatuses = new Set<TunnelEndpointStatus>(['starting', 'active', 'reconnecting', 'error', 'stopped']);
    const endpoints: Record<string, PersistedTunnelEndpointState> = {};
    if (raw.endpoints && typeof raw.endpoints === 'object') {
      for (const [epKey, val] of Object.entries(raw.endpoints)) {
        const cleanEp = epKey.trim();
        if (!cleanEp || !val || typeof val !== 'object') continue;
        const ports: TunnelPortMapping[] = [];
        const seenLocal = new Set<number>();
        if (Array.isArray(val.ports)) {
          for (const item of val.ports) {
            if (!item || typeof item !== 'object') continue;
            const rp = Number(item.remotePort);
            const lp = Number(item.localPort);
            if (!Number.isInteger(rp) || rp < 1 || rp > 65535 || !Number.isInteger(lp) || lp < 1 || lp > 65535 || seenLocal.has(lp)) continue;
            seenLocal.add(lp);
            const lbl = str(item.label).trim().slice(0, 40);
            ports.push({ remotePort: rp, localPort: lp, ...(lbl ? { label: lbl } : {}) });
          }
        }
        const rawStatus = str(val.status) as TunnelEndpointStatus;
        const remoteListening: Record<string, boolean> = {};
        if (val.remoteListening && typeof val.remoteListening === 'object') {
          for (const [k, b] of Object.entries(val.remoteListening)) {
            if (/^\d+$/.test(k) && typeof b === 'boolean') remoteListening[k] = b;
          }
        }
        const sock = str(val.controlSocketPath).trim();
        const errText = str(val.lastError).trim();
        endpoints[cleanEp] = {
          endpoint: cleanEp,
          accountId: str(val.accountId).trim(),
          ports,
          status: validStatuses.has(rawStatus) ? rawStatus : 'stopped',
          sshPid: posInt(val.sshPid),
          controlSocketPath: sock || null,
          desiredGeneration: nonNegInt(val.desiredGeneration),
          appliedGeneration: nonNegInt(val.appliedGeneration),
          reconnectCount: nonNegInt(val.reconnectCount),
          lastConnectedAt: typeof val.lastConnectedAt === 'string' ? val.lastConnectedAt : null,
          lastError: errText ? scrubProxyCredentialsFromText(errText).slice(0, 300) : null,
          ...(Object.keys(remoteListening).length > 0 ? { remoteListening } : {}),
          updatedAt: str(val.updatedAt),
        };
      }
    }

    return {
      version: 1,
      daemon,
      stopRequestedAt: typeof raw.stopRequestedAt === 'string' ? raw.stopRequestedAt : null,
      endpoints,
      updatedAt: str(raw.updatedAt),
    };
  }

  readTunnelStateSync(): PersistedTunnelState {
    const raw = readJsonSafe<Partial<PersistedTunnelState>>(this.tunnelsPath);
    return this.normalizeTunnelStateRaw(raw);
  }

  async readTunnelState(): Promise<PersistedTunnelState> {
    await this.ensureInitialized();
    return this.readTunnelStateSync();
  }

  async mutateTunnelState<T>(
    mutator: (
      current: PersistedTunnelState
    ) => { next: PersistedTunnelState; result: T } | Promise<{ next: PersistedTunnelState; result: T }>
  ): Promise<T> {
    await this.ensureInitialized();
    return this.withDomainLock('tunnels', async () => {
      const raw = readJsonSafe<Partial<PersistedTunnelState>>(this.tunnelsPath, { bypassCache: true });
      const current = this.normalizeTunnelStateRaw(raw);
      const { next, result } = await mutator(current);
      const sanitized = this.normalizeTunnelStateRaw(next);
      writeJsonAtomic(this.tunnelsPath, sanitized, { mode: 0o600 });
      return result;
    });
  }

  async withTunnelSpawnLock<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureInitialized();
    return this.withDomainLock('tunnels-spawn', fn);
  }

  async removeTunnelEndpoint(endpoint: string): Promise<boolean> {
    const cleanEp = endpoint.trim();
    if (!cleanEp || !fs.existsSync(this.tunnelsPath)) return false;
    return this.mutateTunnelState((current) => {
      if (!(cleanEp in current.endpoints)) {
        return { next: current, result: false };
      }
      const nextEndpoints = { ...current.endpoints };
      delete nextEndpoints[cleanEp];
      return {
        next: {
          ...current,
          endpoints: nextEndpoints,
          updatedAt: new Date().toISOString(),
        },
        result: true,
      };
    });
  }

  async pruneKeepAliveEndpointsForAccount(accountId: string): Promise<void> {
    const safeId = sanitizeId(accountId);
    if (!fs.existsSync(this.keepAliveStatePath)) return;
    await this.mutateKeepAliveState((current) => {
      let changed = false;
      const nextEndpoints: Record<string, PersistedKeepAliveEndpointStatus> = {};
      for (const [ep, status] of Object.entries(current.endpoints)) {
        if (status.accountId === safeId) {
          changed = true;
        } else {
          nextEndpoints[ep] = status;
        }
      }
      if (!changed) {
        return { next: current, result: undefined };
      }
      return {
        next: {
          ...current,
          endpoints: nextEndpoints,
          updatedAt: new Date().toISOString(),
        },
        result: undefined,
      };
    });
  }

  // ---- HuggingFace Token Vault & Injection Settings ----

  private normalizeHubSettingsRaw(raw: Partial<HubInjectionSettings> | undefined): HubInjectionSettings {
    const hfHomeRaw = typeof raw?.hfHomeDir === 'string' ? raw.hfHomeDir.trim() : '';
    const hfHomeDir =
      hfHomeRaw && !/[\r\n\0]/.test(hfHomeRaw) ? hfHomeRaw : '/root/.cache/huggingface';
    const mirrorRaw = typeof raw?.defaultMirrorEndpoint === 'string' ? raw.defaultMirrorEndpoint.trim() : '';
    const defaultMirrorEndpoint = mirrorRaw.replace(/\/+$/, '');
    return {
      autoInjectOnExec: typeof raw?.autoInjectOnExec === 'boolean' ? raw.autoInjectOnExec : true,
      hfHomeDir,
      enableHfTransfer: typeof raw?.enableHfTransfer === 'boolean' ? raw.enableHfTransfer : true,
      defaultMirrorEndpoint,
    };
  }

  private normalizeHubVaultRaw(raw: Partial<HubVaultData> | undefined): HubVaultData {
    const settings = this.normalizeHubSettingsRaw(raw?.settings);
    const list = Array.isArray(raw?.tokens) ? raw.tokens : [];
    const tokens: HfTokenRecord[] = [];
    const seenIds = new Set<string>();
    const nowIso = new Date().toISOString();

    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<HfTokenRecord>;
      const rawToken = typeof rec.token === 'string' ? rec.token.trim() : '';
      if (!rawToken) continue;
      const rawId = typeof rec.id === 'string' && rec.id.trim() ? sanitizeId(rec.id) : sanitizeId(rec.label || 'hf');
      let uniqueId = rawId;
      let suffix = 2;
      while (seenIds.has(uniqueId)) {
        uniqueId = `${rawId}-${suffix}`;
        suffix += 1;
      }
      seenIds.add(uniqueId);
      const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : uniqueId;
      tokens.push({
        id: uniqueId,
        label,
        token: rawToken,
        maskedToken: maskHfToken(rawToken),
        ...(typeof rec.note === 'string' && rec.note.trim() ? { note: rec.note.trim() } : {}),
        ...(typeof rec.username === 'string' && rec.username.trim() ? { username: rec.username.trim() } : {}),
        ...(typeof rec.fullname === 'string' && rec.fullname.trim() ? { fullname: rec.fullname.trim() } : {}),
        ...(rec.tokenType ? { tokenType: rec.tokenType } : {}),
        isDefault: Boolean(rec.isDefault),
        ...(typeof rec.lastVerifiedAt === 'string' ? { lastVerifiedAt: rec.lastVerifiedAt } : {}),
        ...(typeof rec.lastVerifyOk === 'boolean' ? { lastVerifyOk: rec.lastVerifyOk } : {}),
        ...(typeof rec.lastVerifyError === 'string' && rec.lastVerifyError.trim()
          ? { lastVerifyError: rec.lastVerifyError.trim() }
          : {}),
        createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : nowIso,
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : nowIso,
      });
    }

    if (tokens.length > 0 && !tokens.some((t) => t.isDefault)) {
      tokens[0].isDefault = true;
    } else if (tokens.filter((t) => t.isDefault).length > 1) {
      let kept = false;
      for (const t of tokens) {
        if (t.isDefault) {
          if (!kept) kept = true;
          else t.isDefault = false;
        }
      }
    }

    return { tokens, settings };
  }

  private toPublicHubState(vault: HubVaultData): HubPublicState {
    const tokens: HfTokenPublicView[] = vault.tokens.map(({ token: _secret, ...rest }) => ({ ...rest }));
    const def = tokens.find((t) => t.isDefault) ?? tokens[0];
    const verifiedCount = tokens.filter((t) => t.lastVerifyOk === true).length;
    return {
      tokens,
      settings: { ...vault.settings },
      summary: {
        totalTokens: tokens.length,
        verifiedCount,
        ...(def
          ? {
              defaultTokenId: def.id,
              defaultTokenLabel: def.label,
              ...(def.username ? { defaultUsername: def.username } : {}),
            }
          : {}),
        autoInjectOnExec: vault.settings.autoInjectOnExec,
        enableHfTransfer: vault.settings.enableHfTransfer,
        hfHomeDir: vault.settings.hfHomeDir,
        defaultMirrorEndpoint: vault.settings.defaultMirrorEndpoint,
      },
    };
  }

  async getHubVaultRaw(): Promise<HubVaultData> {
    await this.ensureInitialized();
    const raw = readJsonSafe<Partial<HubVaultData>>(this.hubSecretsPath) ?? {};
    return this.normalizeHubVaultRaw(raw);
  }

  async getHubPublicState(): Promise<HubPublicState> {
    const vault = await this.getHubVaultRaw();
    return this.toPublicHubState(vault);
  }

  async listHubSecretValues(): Promise<string[]> {
    const vault = await this.getHubVaultRaw();
    return vault.tokens.map((t) => t.token).filter(Boolean);
  }

  async getHfTokenRawById(id: string): Promise<HfTokenRecord | null> {
    const vault = await this.getHubVaultRaw();
    const target = id.trim();
    return vault.tokens.find((t) => t.id === target) ?? null;
  }

  async resolveHfToken(selector?: string): Promise<HfTokenRecord | null> {
    const vault = await this.getHubVaultRaw();
    if (vault.tokens.length === 0) return null;
    const clean = typeof selector === 'string' ? selector.trim() : '';
    if (!clean) {
      return vault.tokens.find((t) => t.isDefault) ?? vault.tokens[0] ?? null;
    }
    const lower = clean.toLowerCase();
    return (
      vault.tokens.find((t) => t.id === clean || t.id.toLowerCase() === lower) ??
      vault.tokens.find((t) => t.label.toLowerCase() === lower) ??
      null
    );
  }

  async saveHfToken(input: {
    id?: string;
    label: string;
    token?: string;
    note?: string;
    isDefault?: boolean;
  }): Promise<HfTokenRecord> {
    await this.ensureInitialized();
    const label = input.label.trim();
    if (!label) {
      throw new Error('Token 名称 (label) 不能为空');
    }
    if (/[\r\n\0]/.test(label)) {
      throw new Error('Token 名称包含非法换行或控制字符');
    }

    return this.withDomainLock('hub-secrets', async () => {
      const raw = readJsonStrictForMutation<Partial<HubVaultData>>(this.hubSecretsPath) || {};
      const vault = this.normalizeHubVaultRaw(raw);
      const nowIso = new Date().toISOString();
      const targetId = input.id?.trim();

      let saved: HfTokenRecord;
      if (targetId) {
        const idx = vault.tokens.findIndex((t) => t.id === targetId);
        if (idx === -1) {
          throw new Error(`未找到 HuggingFace Token: ${targetId}`);
        }
        const existing = vault.tokens[idx];
        const nextToken = input.token !== undefined && input.token.trim() ? input.token.trim() : existing.token;
        if (/[\s\r\n\0]/.test(nextToken)) {
          throw new Error('HuggingFace Token 不能包含空格或换行符');
        }
        const tokenChanged = nextToken !== existing.token;
        const nextNote = input.note !== undefined ? input.note.trim() || undefined : existing.note;
        const makeDefault = input.isDefault === true || existing.isDefault;

        if (makeDefault) {
          for (const t of vault.tokens) t.isDefault = false;
        }
        saved = {
          ...existing,
          label,
          token: nextToken,
          maskedToken: maskHfToken(nextToken),
          ...(nextNote !== undefined ? { note: nextNote } : {}),
          isDefault: makeDefault,
          updatedAt: nowIso,
        };
        if (nextNote === undefined) delete saved.note;
        if (tokenChanged) {
          delete saved.username;
          delete saved.fullname;
          delete saved.tokenType;
          delete saved.lastVerifiedAt;
          delete saved.lastVerifyOk;
          delete saved.lastVerifyError;
        }
        vault.tokens[idx] = saved;
      } else {
        const rawToken = (input.token ?? '').trim();
        if (!rawToken) {
          throw new Error('HuggingFace Token 不能为空');
        }
        if (/[\s\r\n\0]/.test(rawToken)) {
          throw new Error('HuggingFace Token 不能包含空格或换行符');
        }
        const baseId = sanitizeId(label);
        const existingIds = new Set(vault.tokens.map((t) => t.id));
        let uniqueId = baseId;
        let suffix = 2;
        while (existingIds.has(uniqueId)) {
          uniqueId = `${baseId}-${suffix}`;
          suffix += 1;
        }
        const makeDefault = input.isDefault === true || vault.tokens.length === 0;
        if (makeDefault) {
          for (const t of vault.tokens) t.isDefault = false;
        }
        const note = input.note?.trim() || undefined;
        saved = {
          id: uniqueId,
          label,
          token: rawToken,
          maskedToken: maskHfToken(rawToken),
          ...(note !== undefined ? { note } : {}),
          isDefault: makeDefault,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        vault.tokens.push(saved);
      }

      const normalized = this.normalizeHubVaultRaw(vault);
      writeJsonAtomic(this.hubSecretsPath, normalized, { mode: 0o600 });
      const finalRec = normalized.tokens.find((t) => t.id === saved.id) ?? saved;
      return finalRec;
    });
  }

  async updateHfTokenVerification(
    id: string,
    verification: {
      ok: boolean;
      username?: string;
      fullname?: string;
      tokenType?: HfTokenRecord['tokenType'];
      error?: string;
      checkedAt?: string;
    }
  ): Promise<HfTokenRecord | null> {
    await this.ensureInitialized();
    const targetId = id.trim();
    if (!targetId) return null;
    return this.withDomainLock('hub-secrets', async () => {
      const raw = readJsonStrictForMutation<Partial<HubVaultData>>(this.hubSecretsPath) || {};
      const vault = this.normalizeHubVaultRaw(raw);
      const idx = vault.tokens.findIndex((t) => t.id === targetId);
      if (idx === -1) return null;
      const cur = vault.tokens[idx];
      const nowIso = verification.checkedAt || new Date().toISOString();
      const updated: HfTokenRecord = {
        ...cur,
        lastVerifiedAt: nowIso,
        lastVerifyOk: verification.ok,
        ...(verification.ok
          ? {
              ...(verification.username ? { username: verification.username } : {}),
              ...(verification.fullname ? { fullname: verification.fullname } : {}),
              ...(verification.tokenType ? { tokenType: verification.tokenType } : {}),
            }
          : {}),
        ...(!verification.ok && verification.error ? { lastVerifyError: verification.error } : {}),
        updatedAt: nowIso,
      };
      if (verification.ok) {
        delete updated.lastVerifyError;
      }
      vault.tokens[idx] = updated;
      const normalized = this.normalizeHubVaultRaw(vault);
      writeJsonAtomic(this.hubSecretsPath, normalized, { mode: 0o600 });
      return normalized.tokens.find((t) => t.id === targetId) ?? updated;
    });
  }

  async deleteHfToken(id: string): Promise<boolean> {
    await this.ensureInitialized();
    const targetId = id.trim();
    if (!targetId) return false;
    return this.withDomainLock('hub-secrets', async () => {
      const raw = readJsonStrictForMutation<Partial<HubVaultData>>(this.hubSecretsPath) || {};
      const vault = this.normalizeHubVaultRaw(raw);
      const before = vault.tokens.length;
      const filtered = vault.tokens.filter((t) => t.id !== targetId);
      if (filtered.length === before) return false;
      const normalized = this.normalizeHubVaultRaw({
        tokens: filtered,
        settings: vault.settings,
      });
      writeJsonAtomic(this.hubSecretsPath, normalized, { mode: 0o600 });
      return true;
    });
  }

  async updateHubSettings(patch: Partial<HubInjectionSettings>): Promise<HubInjectionSettings> {
    await this.ensureInitialized();
    if (patch.hfHomeDir !== undefined) {
      const dir = patch.hfHomeDir.trim();
      if (!dir || /[\r\n\0]/.test(dir)) {
        throw new Error('HF_HOME 目录路径无效');
      }
    }
    if (patch.defaultMirrorEndpoint !== undefined) {
      const m = patch.defaultMirrorEndpoint.trim();
      if (m) {
        let parsed: URL;
        try {
          parsed = new URL(m);
        } catch {
          throw new Error('HF_ENDPOINT 镜像地址必须是合法的 http:// 或 https:// URL');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('HF_ENDPOINT 镜像地址仅支持 http:// 或 https://');
        }
      }
    }

    return this.withDomainLock('hub-secrets', async () => {
      const raw = readJsonStrictForMutation<Partial<HubVaultData>>(this.hubSecretsPath) || {};
      const vault = this.normalizeHubVaultRaw(raw);
      const nextSettings = this.normalizeHubSettingsRaw({
        ...vault.settings,
        ...patch,
      });
      const normalized = this.normalizeHubVaultRaw({
        tokens: vault.tokens,
        settings: nextSettings,
      });
      writeJsonAtomic(this.hubSecretsPath, normalized, { mode: 0o600 });
      return normalized.settings;
    });
  }
}

export function sanitizeId(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || `acct-${Date.now()}`;
}
