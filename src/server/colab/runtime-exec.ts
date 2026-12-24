import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { WebSocket as UndiciWebSocket } from 'undici';
import {
  httpFetchRaw,
  httpRequest,
  selectProxyDispatcher,
  type HttpOptions,
  type ProxyRoutingConfig,
} from '../net/http.js';
import { scrubSecretsFromText } from '../net/proxy-pool.js';
import { refreshLegacySessionTokenAsync } from '../state/legacy-sync.js';
import type { DriveAutoMountStatus, PluginStore, RuntimeSessionRecord } from '../state/store.js';
import type { ColabApiClient, DrivePropagationDryRunResult } from './api.js';
import { computeHfInjectionHash } from './hub.js';
import {
  REMOTE_ACTIVE_PROBE_PYTHON,
  type KeepAliveKernelInspection,
  type KeepAliveManager,
} from './keepalive.js';
import { fetchRuntimeKernels, fetchRuntimeResources } from './runtime.js';

export const DEFAULT_EXEC_TIMEOUT_SEC = 120;
export const MAX_EXEC_TIMEOUT_SEC = 300;
export const MIN_EXEC_TIMEOUT_SEC = 5;
export const DEFAULT_MAX_OUTPUT_CHARS = 16_000;
export const MAX_OUTPUT_CHARS_LIMIT = 64_000;
export const UPLOAD_CHUNK_BYTES = 1536 * 1024; // 1.5 MiB chunks for Jupyter /api/contents

const COLAB_CLIENT_AGENT = 'colab-cli';
const JOBS_ROOT_DIR = '/tmp/agy_jobs';
const TOKEN_REFRESH_MARGIN_MS = 120_000;
const KERNEL_VERIFY_TTL_MS = 20_000;
const REMOTE_DIR_CACHE_TTL_MS = 60_000;
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const TRAILING_SLASHES_RE = /\/+$/;
const LEADING_SLASHES_RE = /^\/+/;
const MULTI_SLASHES_RE = /\/+/g;
const BACKSLASH_RE = /\\/g;
const BG_MARKER_RE = /__AGY_BG_JSON__:([A-Za-z0-9+/=]+)/;
const SH_MARKER_RE = /__AGY_SH_JSON__:([A-Za-z0-9+/=]+)/;
const LOGS_MARKER_RE = /__AGY_LOGS_JSON__:([A-Za-z0-9+/=]+)/;
const KILL_MARKER_RE = /__AGY_KILL_JSON__:([A-Za-z0-9+/=]+)/;

export interface ResolvedRuntimeTarget {
  endpoint: string;
  accountId: string;
  proxyUrl: string;
  proxyToken: string;
  tokenExpiresAt?: string;
  runtimeName?: string;
  kernelId?: string;
  shellKernelId?: string;
  hfInjectedHash?: string;
  hfInjectedAt?: string;
  sessionName?: string;
  accelerator?: string;
}

export interface RuntimeKernelInfo {
  id: string;
  name: string;
  executionState?: string;
  lastActivity?: string;
  connections?: number;
  role: 'python' | 'shell' | 'other';
}

export interface KernelExecResult {
  ok: boolean;
  timedOut?: boolean;
  stdout: string;
  stderr: string;
  resultText?: string;
  errorName?: string;
  errorValue?: string;
  traceback?: string[];
  truncated?: boolean;
  executionCount?: number | null;
  durationMs: number;
  kernelId: string;
}

export interface ExecCommandOptions {
  endpoint: string;
  code: string;
  mode?: 'python' | 'shell';
  background?: boolean;
  timeoutSec?: number;
  cwd?: string;
  env?: Record<string, string>;
  jobId?: string;
  injectHf?: boolean;
  hfProfile?: string;
  maxOutputChars?: number;
}

export interface ExecCommandResult {
  ok: boolean;
  endpoint: string;
  mode: 'python' | 'shell';
  background: boolean;
  kernelId: string;
  timedOut?: boolean;
  exitCode?: number | null;
  stdout: string;
  stderr: string;
  resultText?: string;
  errorName?: string;
  errorValue?: string;
  traceback?: string[];
  truncated?: boolean;
  durationMs: number;
  jobId?: string;
  pid?: number;
  logPath?: string;
  hfInjected?: boolean;
  hfProfileLabel?: string;
  hfHomeDir?: string;
}

export interface JobLogsOptions {
  tailLines?: number;
  offsetBytes?: number;
  waitSec?: number;
  maxOutputChars?: number;
}

export interface JobLogsResult {
  jobId: string;
  endpoint: string;
  status: 'running' | 'exited' | 'killed' | 'not_found' | 'unknown';
  pid?: number;
  exitCode?: number | null;
  startedAt?: string;
  finishedAt?: string;
  totalBytes: number;
  offsetBytes: number;
  nextOffsetBytes: number;
  text: string;
  truncated: boolean;
  error?: string;
}

export interface KillJobResult {
  ok: boolean;
  jobId: string;
  endpoint: string;
  status: string;
  pid?: number;
  message: string;
}

export interface RemoteFileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'notebook';
  size?: number | null;
  lastModified?: string;
}

export interface SyncHfResult {
  endpoint: string;
  ok: boolean;
  skipped?: boolean;
  tokenLabel?: string;
  username?: string;
  hfHome?: string;
  kernelId?: string;
  error?: string;
}

export type DriveMountStatus = 'mounted' | 'auth_required' | 'failed' | 'cancelled';

export interface DriveMountResult {
  ok: boolean;
  status: DriveMountStatus;
  endpoint: string;
  accountId: string;
  accountEmail?: string;
  mountPath: string;
  alreadyMounted?: boolean;
  myDriveExists?: boolean;
  sampleEntries?: string[];
  authSessionId?: string;
  authUrl?: string;
  expiresInSec?: number;
  retryable?: boolean;
  message: string;
  stdout?: string;
  stderr?: string;
  error?: string;
  durationMs: number;
}

interface PendingDriveMountSession {
  id: string;
  endpoint: string;
  accountId: string;
  accountEmail?: string;
  mountPath: string;
  kernelId: string;
  ws: UndiciWebSocket;
  xsrfToken?: string;
  authUrl: string;
  createdAtMs: number;
  expiresAtMs: number;
  confirming: boolean;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  completionPromise: Promise<DriveMountResult>;
  isSettled: () => boolean;
  sendColabReply: () => void;
  armCompletionTimeout: (timeoutSec: number) => void;
  abortAndClose: (reasonMessage: string, interruptKernel?: boolean) => void;
}

const DRIVE_MOUNT_AUTH_TTL_MS = 8 * 60 * 1000;
const DRIVE_MOUNT_DEFAULT_TIMEOUT_SEC = 120;
const DRIVE_JSON_MARKER = '__AGY_DRIVE_JSON__:';

export function validateDriveMountPath(rawPath?: string): string {
  const input = (rawPath ?? '').trim();
  if (!input) return '/content/drive';
  if (/[\r\n\0]/.test(input)) {
    throw new Error('Google Drive 挂载路径不能包含换行或控制字符');
  }
  const segments = input.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.some((seg) => seg === '..')) {
    throw new Error('Google Drive 挂载路径不能包含 ".." 路径穿越段');
  }
  const normalized = normalizeRemoteLinuxPath(input, '/content/drive');
  if (!normalized || normalized === '/') {
    throw new Error('Google Drive 挂载路径不能为根目录 "/"，建议使用 /content/drive');
  }
  return normalized;
}

function buildDriveMountPythonCode(mountPath: string, forceRemount: boolean): string {
  const cfgB64 = Buffer.from(
    JSON.stringify({ mountPath, forceRemount }),
    'utf8'
  ).toString('base64');
  return [
    'import base64 as _b64, json as _json, os as _os',
    `_cfg = _json.loads(_b64.b64decode(${JSON.stringify(cfgB64)}).decode("utf-8"))`,
    '_mp = _cfg["mountPath"]',
    '_force = bool(_cfg.get("forceRemount", False))',
    '_mydrive = _os.path.join(_mp, "MyDrive")',
    '_already = (not _force) and _os.path.isdir(_mydrive)',
    'if not _already:',
    '    from google.colab import drive as _colab_drive',
    '    _colab_drive.mount(_mp, force_remount=_force)',
    '_mounted = _os.path.isdir(_mydrive) or _os.path.ismount(_mp)',
    '_sample = []',
    'if _os.path.isdir(_mydrive):',
    '    try:',
    '        _sample = sorted(_os.listdir(_mydrive))[:8]',
    '    except Exception:',
    '        _sample = []',
    '_res = {"mounted": _mounted, "mountPath": _mp, "alreadyMounted": _already, "myDriveExists": _os.path.isdir(_mydrive), "sampleEntries": _sample}',
    `print(${JSON.stringify(DRIVE_JSON_MARKER)} + _b64.b64encode(_json.dumps(_res).encode("utf-8")).decode("ascii"))`,
  ].join('\n');
}

function parseDriveMountMarker(stdout: string): {
  parsed: {
    mounted?: boolean;
    mountPath?: string;
    alreadyMounted?: boolean;
    myDriveExists?: boolean;
    sampleEntries?: string[];
  } | null;
  cleanedStdout: string;
} {
  const lines = stdout.split(/\r?\n/);
  let parsed: {
    mounted?: boolean;
    mountPath?: string;
    alreadyMounted?: boolean;
    myDriveExists?: boolean;
    sampleEntries?: string[];
  } | null = null;
  const kept: string[] = [];
  for (const line of lines) {
    const idx = line.indexOf(DRIVE_JSON_MARKER);
    if (idx >= 0) {
      const b64 = line.slice(idx + DRIVE_JSON_MARKER.length).trim();
      try {
        const obj = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
        if (obj && typeof obj === 'object') {
          parsed = obj as typeof parsed;
          continue;
        }
      } catch {
        // leave unparseable marker line intact
      }
    }
    kept.push(line);
  }
  return {
    parsed,
    cleanedStdout: kept.join('\n').trim(),
  };
}

class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

class WsAuthError extends Error {
  readonly status?: number;
  failedBeforeOpen?: boolean;
  constructor(message: string, status?: number, failedBeforeOpen = false) {
    super(message);
    this.status = status;
    if (failedBeforeOpen) {
      this.failedBeforeOpen = true;
    }
  }
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

export function normalizeRemoteLinuxPath(rawPath: string, fallback = '/content'): string {
  const input = (rawPath || '').replace(BACKSLASH_RE, '/').trim();
  if (!input) return fallback;
  const cleaned = input.replace(MULTI_SLASHES_RE, '/');
  if (cleaned === '/') return '/';
  return cleaned.startsWith('/') ? cleaned.replace(TRAILING_SLASHES_RE, '') : `/${cleaned.replace(TRAILING_SLASHES_RE, '')}`;
}

export function toContentsApiPath(remotePath: string): string {
  const normalized = normalizeRemoteLinuxPath(remotePath, '');
  const trimmed = normalized.replace(LEADING_SLASHES_RE, '');
  if (!trimmed) return '';
  return trimmed
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const headChars = Math.floor(maxChars * 0.35);
  const tailChars = Math.max(0, maxChars - headChars - 80);
  const omitted = text.length - headChars - tailChars;
  return {
    text: `${text.slice(0, headChars)}\n... [omitted ${omitted} chars] ...\n${text.slice(text.length - tailChars)}`,
    truncated: true,
  };
}

function clampTimeoutSec(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_EXEC_TIMEOUT_SEC;
  return Math.max(MIN_EXEC_TIMEOUT_SEC, Math.min(MAX_EXEC_TIMEOUT_SEC, Math.round(raw)));
}

function clampMaxOutputChars(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MAX_OUTPUT_CHARS;
  return Math.max(512, Math.min(MAX_OUTPUT_CHARS_LIMIT, Math.round(raw)));
}

function sanitizeJobId(raw: string | undefined): string {
  const candidate = (raw || '').trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (candidate) return candidate.slice(0, 48);
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex');
  return `job-${stamp}-${rand}`;
}

async function decodeWsData(data: unknown): Promise<string> {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  if (data && typeof (data as { text?: () => Promise<string> }).text === 'function') {
    return await (data as { text: () => Promise<string> }).text();
  }
  return String(data ?? '');
}

export class RuntimeExecutor {
  private readonly store: PluginStore;
  private readonly api: ColabApiClient;
  private readonly keepAlive?: KeepAliveManager;
  private readonly fetchFn?: HttpOptions['fetchFn'];
  private readonly webSocketCtor: typeof UndiciWebSocket;
  private readonly pendingDriveMounts = new Map<string, PendingDriveMountSession>();
  private readonly inFlightDriveMounts = new Map<
    string,
    { silentOnly: boolean; mountPath: string; promise: Promise<DriveMountResult> }
  >();
  private readonly verifiedKernelAt = new Map<
    string,
    { kernelId: string; proxyToken: string; verifiedAtMs: number }
  >();
  private readonly knownRemoteDirs = new Map<string, Map<string, number>>();

  constructor(
    store: PluginStore,
    api: ColabApiClient,
    keepAlive?: KeepAliveManager,
    options?: {
      fetchFn?: HttpOptions['fetchFn'];
      webSocketCtor?: typeof UndiciWebSocket;
    }
  ) {
    this.store = store;
    this.api = api;
    this.keepAlive = keepAlive;
    this.fetchFn = options?.fetchFn;
    this.webSocketCtor = options?.webSocketCtor ?? UndiciWebSocket;
  }

  private async getSecretsForScrub(extra: string[] = []): Promise<string[]> {
    const hubSecrets = await this.store.listHubSecretValues().catch(() => []);
    return [...hubSecrets, ...extra].filter(Boolean);
  }

  private buildRuntimeHeaders(proxyToken: string, extra?: Record<string, string>): Record<string, string> {
    return {
      'X-Colab-Runtime-Proxy-Token': proxyToken,
      'X-Colab-Client-Agent': COLAB_CLIENT_AGENT,
      ...extra,
    };
  }

  private async resolveAccountIdForEndpoint(
    endpoint: string,
    session: RuntimeSessionRecord | null
  ): Promise<string | null> {
    if (session?.accountId) return session.accountId;
    const leases = await this.store.getLeases().catch(() => ({} as Record<string, { accountId?: string }>));
    if (leases[endpoint]?.accountId) return leases[endpoint].accountId!;
    const metas = await this.store.listAccounts();
    for (const meta of metas) {
      if (meta.frozen) continue;
      const assignments = await this.api.listAssignments(meta.id).catch(() => []);
      if (assignments.some((a) => a.endpoint === endpoint)) {
        return meta.id;
      }
    }
    return null;
  }

  async resolveRuntimeTarget(
    endpoint: string,
    opts?: { forceRefresh?: boolean }
  ): Promise<ResolvedRuntimeTarget> {
    const cleanEndpoint = endpoint.trim();
    if (!cleanEndpoint) {
      throw new Error('endpoint 不能为空');
    }

    const session = await this.store.getRuntimeSession(cleanEndpoint);
    const nowMs = Date.now();
    const expiresAtMs = session?.tokenExpiresAt ? Date.parse(session.tokenExpiresAt) : NaN;
    const needsRefresh =
      Boolean(opts?.forceRefresh) ||
      !session?.proxyUrl ||
      !session?.proxyToken ||
      (Number.isFinite(expiresAtMs) && expiresAtMs - nowMs <= TOKEN_REFRESH_MARGIN_MS);

    if (!needsRefresh && session) {
      return {
        endpoint: session.endpoint,
        accountId: session.accountId,
        proxyUrl: session.proxyUrl,
        proxyToken: session.proxyToken,
        tokenExpiresAt: session.tokenExpiresAt,
        ...(session.runtimeName ? { runtimeName: session.runtimeName } : {}),
        kernelId: session.kernelId,
        shellKernelId: session.shellKernelId,
        hfInjectedHash: session.hfInjectedHash,
        hfInjectedAt: session.hfInjectedAt,
        sessionName: session.sessionName,
        accelerator: session.accelerator,
      };
    }

    const accountId = await this.resolveAccountIdForEndpoint(cleanEndpoint, session);
    if (!accountId) {
      throw new Error(
        `未找到 GPU ${cleanEndpoint} 的所属账号或连接信息。请先调用 colab_claim_card 或 colab_status 刷新后再试。`
      );
    }

    const [leases, accountMeta] = await Promise.all([
      this.store.getLeases().catch(
        () =>
          ({} as Record<
            string,
            {
              sessionName?: string;
              accelerator?: string;
              machineShape?: 'High-RAM' | 'Standard';
              runtimeName?: string;
            }
          >)
      ),
      this.store.getAccountMeta(accountId).catch(() => null),
    ]);
    const lease = leases[cleanEndpoint];
    const runtimeNameHint = session?.runtimeName || lease?.runtimeName;

    const refreshed = runtimeNameHint
      ? await this.api.refreshRuntimeProxyToken(accountId, cleanEndpoint, runtimeNameHint)
      : await this.api.refreshRuntimeProxyToken(accountId, cleanEndpoint);
    if (!refreshed) {
      throw new Error(`账号 ${accountId} 下未找到活跃 GPU 或刷新代理令牌失败: ${cleanEndpoint}`);
    }

    const tokenExpiresAt =
      refreshed.tokenExpiresInSeconds > 0
        ? new Date(Date.now() + refreshed.tokenExpiresInSeconds * 1000).toISOString()
        : undefined;

    this.keepAlive?.recordTokenFreshness(refreshed.endpoint, refreshed.tokenExpiresInSeconds);

    const resolvedRuntimeName = refreshed.runtimeName || runtimeNameHint;
    this.invalidateKernelCache(cleanEndpoint);
    const updated = await this.store.upsertRuntimeSession(cleanEndpoint, {
      accountId,
      proxyUrl: refreshed.proxyUrl,
      proxyToken: refreshed.proxyToken,
      ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
      ...(resolvedRuntimeName ? { runtimeName: resolvedRuntimeName } : {}),
      ...(lease?.sessionName ? { sessionName: lease.sessionName } : {}),
      ...(lease?.accelerator ? { accelerator: lease.accelerator } : {}),
      ...(lease?.machineShape ? { machineShape: lease.machineShape } : {}),
    });

    if (accountMeta?.legacySessionsPath) {
      await refreshLegacySessionTokenAsync(accountMeta.legacySessionsPath, {
        endpoint: refreshed.endpoint,
        url: refreshed.proxyUrl,
        token: refreshed.proxyToken,
        tokenExpiresInSeconds: refreshed.tokenExpiresInSeconds,
        sessionName: lease?.sessionName,
        accelerator: lease?.accelerator,
        machineShape: lease?.machineShape,
      }).catch(() => false);
    }

    return {
      endpoint: updated.endpoint,
      accountId: updated.accountId,
      proxyUrl: updated.proxyUrl,
      proxyToken: updated.proxyToken,
      tokenExpiresAt: updated.tokenExpiresAt,
      ...(updated.runtimeName ? { runtimeName: updated.runtimeName } : {}),
      kernelId: updated.kernelId,
      shellKernelId: updated.shellKernelId,
      hfInjectedHash: updated.hfInjectedHash,
      hfInjectedAt: updated.hfInjectedAt,
      sessionName: updated.sessionName,
      accelerator: updated.accelerator,
    };
  }

  private async withAuthRetry<T>(
    endpoint: string,
    fn: (target: ResolvedRuntimeTarget) => Promise<T>
  ): Promise<T> {
    const target = await this.resolveRuntimeTarget(endpoint);
    try {
      return await fn(target);
    } catch (err) {
      const isAuthErr =
        (err instanceof HttpStatusError && (err.status === 401 || err.status === 403)) ||
        err instanceof WsAuthError;
      if (!isAuthErr) throw err;
      const refreshedTarget = await this.resolveRuntimeTarget(endpoint, { forceRefresh: true });
      return await fn(refreshedTarget);
    }
  }

  private async runtimeHttpRequest(
    target: ResolvedRuntimeTarget,
    urlPath: string,
    opts?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
      proxyConfig?: ProxyRoutingConfig;
    }
  ) {
    const proxyConfig = opts?.proxyConfig ?? (await this.store.getConfig());
    const base = target.proxyUrl.replace(/\/+$/, '');
    const suffix = urlPath.startsWith('/') ? urlPath : `/${urlPath}`;
    const resp = await httpRequest(`${base}${suffix}`, {
      method: opts?.method ?? 'GET',
      headers: this.buildRuntimeHeaders(target.proxyToken, opts?.headers),
      body: opts?.body,
      timeoutMs: opts?.timeoutMs ?? 20_000,
      retries: 1,
      proxyConfig,
      accountId: target.accountId,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
    });
    if (resp.status === 401 || resp.status === 403) {
      throw new HttpStatusError(resp.status, `Colab Runtime 鉴权失败 (HTTP ${resp.status})`);
    }
    return resp;
  }

  // ---- Dual Kernel Management ----

  async listKernels(endpoint: string): Promise<RuntimeKernelInfo[]> {
    const session = await this.store.getRuntimeSession(endpoint);
    return this.withAuthRetry(endpoint, async (target) => {
      const resp = await this.runtimeHttpRequest(target, '/api/kernels', { timeoutMs: 12_000 });
      if (!resp.ok) {
        throw new Error(`获取 Kernel 列表失败 (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`);
      }
      const raw = JSON.parse(resp.text) as Array<Record<string, unknown>>;
      if (!Array.isArray(raw)) return [];
      return raw
        .map((k) => {
          const id = String(k.id ?? '');
          const role: RuntimeKernelInfo['role'] =
            id && id === session?.kernelId
              ? 'python'
              : id && id === session?.shellKernelId
                ? 'shell'
                : 'other';
          return {
            id,
            name: String(k.name ?? 'python3'),
            ...(k.execution_state ? { executionState: String(k.execution_state) } : {}),
            ...(k.last_activity ? { lastActivity: String(k.last_activity) } : {}),
            ...(typeof k.connections === 'number' ? { connections: k.connections } : {}),
            role,
          };
        })
        .filter((k) => Boolean(k.id));
    });
  }

  private invalidateKernelCache(endpoint: string, kind?: 'python' | 'shell' | 'all'): void {
    const cleanEndpoint = endpoint.trim();
    if (!cleanEndpoint) return;
    if (kind === 'python' || kind === 'shell') {
      this.verifiedKernelAt.delete(`${cleanEndpoint}:${kind}`);
      return;
    }
    this.verifiedKernelAt.delete(`${cleanEndpoint}:python`);
    this.verifiedKernelAt.delete(`${cleanEndpoint}:shell`);
  }

  private invalidateRemoteDirCache(endpoint: string, deletedPath?: string): void {
    const cleanEndpoint = endpoint.trim();
    const dirMap = this.knownRemoteDirs.get(cleanEndpoint);
    if (!dirMap) return;
    if (!deletedPath) {
      this.knownRemoteDirs.delete(cleanEndpoint);
      return;
    }
    const norm = normalizeRemoteLinuxPath(deletedPath);
    const prefix = norm === '/' ? '/' : `${norm}/`;
    for (const dir of dirMap.keys()) {
      if (dir === norm || dir.startsWith(prefix)) {
        dirMap.delete(dir);
      }
    }
  }

  private markRemoteDirKnown(endpoint: string, dirPath: string, nowMs = Date.now()): void {
    const cleanEndpoint = endpoint.trim();
    if (!cleanEndpoint) return;
    let dirMap = this.knownRemoteDirs.get(cleanEndpoint);
    if (!dirMap) {
      dirMap = new Map<string, number>();
      this.knownRemoteDirs.set(cleanEndpoint, dirMap);
    }
    if (dirMap.size > 200) {
      for (const [k, ts] of dirMap.entries()) {
        if (nowMs - ts >= REMOTE_DIR_CACHE_TTL_MS) {
          dirMap.delete(k);
        }
      }
    }
    dirMap.set(dirPath, nowMs);
  }

  async ensureKernel(
    endpoint: string,
    kind: 'python' | 'shell',
    options?: { bypassCache?: boolean }
  ): Promise<string> {
    const cleanEndpoint = endpoint.trim();
    const cacheKey = `${cleanEndpoint}:${kind}`;
    return this.withAuthRetry(cleanEndpoint, async (target) => {
      const session = await this.store.getRuntimeSession(cleanEndpoint);
      const cachedId = kind === 'python' ? session?.kernelId : session?.shellKernelId;
      if (cachedId) {
        const cachedVerify = this.verifiedKernelAt.get(cacheKey);
        if (
          !options?.bypassCache &&
          cachedVerify &&
          Date.now() - cachedVerify.verifiedAtMs < KERNEL_VERIFY_TTL_MS &&
          cachedVerify.proxyToken === target.proxyToken &&
          cachedVerify.kernelId === cachedId
        ) {
          return cachedId;
        }
        const probe = await this.runtimeHttpRequest(
          target,
          `/api/kernels/${encodeURIComponent(cachedId)}`,
          { timeoutMs: 8_000 }
        );
        if (probe.ok) {
          this.verifiedKernelAt.set(cacheKey, {
            kernelId: cachedId,
            proxyToken: target.proxyToken,
            verifiedAtMs: Date.now(),
          });
          return cachedId;
        }
        this.verifiedKernelAt.delete(cacheKey);
      }

      if (kind === 'python') {
        const listResp = await this.runtimeHttpRequest(target, '/api/kernels', { timeoutMs: 10_000 });
        if (listResp.ok) {
          try {
            const list = JSON.parse(listResp.text) as Array<{
              id?: unknown;
              execution_state?: unknown;
              connections?: unknown;
            }>;
            if (Array.isArray(list)) {
              const reusable = list.find((k) => {
                if (typeof k?.id !== 'string' || !k.id || k.id === session?.shellKernelId) {
                  return false;
                }
                const execState =
                  typeof k.execution_state === 'string' ? k.execution_state.toLowerCase() : '';
                if (execState === 'busy' || execState === 'dead') {
                  return false;
                }
                if (typeof k.connections === 'number' && k.connections > 0) {
                  return false;
                }
                return true;
              });
              if (reusable?.id && typeof reusable.id === 'string') {
                await this.store.upsertRuntimeSession(cleanEndpoint, {
                  accountId: target.accountId,
                  ...(target.runtimeName ? { runtimeName: target.runtimeName } : {}),
                  kernelId: reusable.id,
                });
                this.verifiedKernelAt.set(cacheKey, {
                  kernelId: reusable.id,
                  proxyToken: target.proxyToken,
                  verifiedAtMs: Date.now(),
                });
                return reusable.id;
              }
            }
          } catch {
            // Fall through to creating a fresh kernel
          }
        }
      }

      const createResp = await this.runtimeHttpRequest(target, '/api/kernels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'python3' }),
        timeoutMs: 20_000,
      });
      if (!createResp.ok) {
        throw new Error(`创建 ${kind} Kernel 失败 (HTTP ${createResp.status}): ${createResp.text.slice(0, 200)}`);
      }
      const created = JSON.parse(createResp.text) as { id?: unknown };
      const kernelId = typeof created.id === 'string' ? created.id : '';
      if (!kernelId) {
        throw new Error('Colab Runtime 返回了缺少 kernel id 的响应');
      }

      await this.store.upsertRuntimeSession(cleanEndpoint, {
        accountId: target.accountId,
        ...(target.runtimeName ? { runtimeName: target.runtimeName } : {}),
        ...(kind === 'python' ? { kernelId } : { shellKernelId: kernelId }),
        ...(kind === 'python' ? { hfInjectedHash: '' } : {}),
      });
      this.verifiedKernelAt.set(cacheKey, {
        kernelId,
        proxyToken: target.proxyToken,
        verifiedAtMs: Date.now(),
      });
      return kernelId;
    });
  }

  async interruptKernel(endpoint: string, targetRole: 'python' | 'shell' | 'all' = 'python'): Promise<string[]> {
    const cleanEndpoint = endpoint.trim();
    const session = await this.store.getRuntimeSession(cleanEndpoint);
    const ids: string[] = [];
    if ((targetRole === 'python' || targetRole === 'all') && session?.kernelId) {
      ids.push(session.kernelId);
    }
    if ((targetRole === 'shell' || targetRole === 'all') && session?.shellKernelId) {
      ids.push(session.shellKernelId);
    }
    if (ids.length === 0 && targetRole === 'python') {
      const kernels = await this.listKernels(cleanEndpoint);
      if (kernels[0]?.id) ids.push(kernels[0].id);
    }

    const interrupted: string[] = [];
    await this.withAuthRetry(cleanEndpoint, async (target) => {
      for (const kid of ids) {
        const resp = await this.runtimeHttpRequest(
          target,
          `/api/kernels/${encodeURIComponent(kid)}/interrupt`,
          { method: 'POST', timeoutMs: 10_000 }
        );
        if (resp.ok || resp.status === 204) {
          interrupted.push(kid);
        }
      }
    });
    this.invalidateKernelCache(cleanEndpoint, targetRole);
    return interrupted;
  }

  async restartKernel(endpoint: string, targetRole: 'python' | 'shell' | 'all' = 'python'): Promise<string[]> {
    const cleanEndpoint = endpoint.trim();
    const session = await this.store.getRuntimeSession(cleanEndpoint);
    const ids: string[] = [];
    if (targetRole === 'python' || targetRole === 'all') {
      ids.push(session?.kernelId || (await this.ensureKernel(cleanEndpoint, 'python')));
    }
    if (targetRole === 'shell' || targetRole === 'all') {
      if (session?.shellKernelId) {
        ids.push(session.shellKernelId);
      } else if (targetRole === 'shell') {
        ids.push(await this.ensureKernel(cleanEndpoint, 'shell'));
      }
    }

    const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
    const restarted: string[] = [];
    await this.withAuthRetry(cleanEndpoint, async (target) => {
      for (const kid of uniqueIds) {
        const resp = await this.runtimeHttpRequest(
          target,
          `/api/kernels/${encodeURIComponent(kid)}/restart`,
          { method: 'POST', timeoutMs: 25_000 }
        );
        if (!resp.ok) {
          throw new Error(`重启 Kernel ${kid} 失败 (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`);
        }
        restarted.push(kid);
      }
    });

    this.invalidateKernelCache(cleanEndpoint, targetRole);
    await this.store.upsertRuntimeSession(cleanEndpoint, {
      hfInjectedHash: '',
      hfInjectedAt: '',
    });
    return restarted;
  }

  // ---- Jupyter WebSocket Execution ----

  async executeOnKernel(
    endpoint: string,
    kernelId: string,
    code: string,
    opts?: {
      timeoutSec?: number;
      maxOutputChars?: number;
      extraSecrets?: string[];
    }
  ): Promise<KernelExecResult> {
    const timeoutSec = clampTimeoutSec(opts?.timeoutSec);
    const maxOutputChars = clampMaxOutputChars(opts?.maxOutputChars);
    const secrets = await this.getSecretsForScrub(opts?.extraSecrets);

    return this.withAuthRetry(endpoint, async (target) => {
      const proxyConfig = await this.store.getConfig();
      const proxySel = selectProxyDispatcher(proxyConfig, target.accountId);
      const sessionId = crypto.randomUUID();
      const msgId = crypto.randomUUID();

      const urlObj = new URL(target.proxyUrl.replace(/\/+$/, ''));
      urlObj.protocol = urlObj.protocol === 'http:' ? 'ws:' : 'wss:';
      const basePath = urlObj.pathname.replace(/\/+$/, '');
      urlObj.pathname = `${basePath}/api/kernels/${encodeURIComponent(kernelId)}/channels`;
      urlObj.searchParams.set('session_id', sessionId);

      const startedMs = Date.now();
      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      const resultChunks: string[] = [];
      let errorName: string | undefined;
      let errorValue: string | undefined;
      let traceback: string[] | undefined;
      let executionCount: number | null = null;
      let gotReply = false;
      let gotIdle = false;
      let opened = false;
      let settled = false;
      let ws: UndiciWebSocket | null = null;

      return await new Promise<KernelExecResult>((resolve, reject) => {
        let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
        let idleGraceTimer: ReturnType<typeof setTimeout> | null = null;

        const cleanupTimers = () => {
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (idleGraceTimer) {
            clearTimeout(idleGraceTimer);
            idleGraceTimer = null;
          }
        };

        const closeWs = () => {
          if (!ws) return;
          try {
            if (ws.readyState === UndiciWebSocket.OPEN || ws.readyState === UndiciWebSocket.CONNECTING) {
              ws.close(1000, 'done');
            }
          } catch {
            // ignore close errors
          }
        };

        const finishSuccess = (timedOut = false) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          closeWs();

          const rawStdout = scrubSecretsFromText(stdoutChunks.join(''), secrets);
          const rawStderr = scrubSecretsFromText(stderrChunks.join(''), secrets);
          const rawResult = scrubSecretsFromText(resultChunks.join('\n'), secrets);
          const tStdout = truncateText(rawStdout, maxOutputChars);
          const tStderr = truncateText(rawStderr, maxOutputChars);
          const cleanErrVal = errorValue ? scrubSecretsFromText(errorValue, secrets) : undefined;
          const cleanTb = traceback?.map((line) => scrubSecretsFromText(stripAnsi(line), secrets));
          const ok = !timedOut && !errorName;

          resolve({
            ok,
            ...(timedOut ? { timedOut: true } : {}),
            stdout: tStdout.text,
            stderr: tStderr.text,
            ...(rawResult ? { resultText: truncateText(rawResult, maxOutputChars).text } : {}),
            ...(errorName ? { errorName } : {}),
            ...(cleanErrVal ? { errorValue: cleanErrVal } : {}),
            ...(cleanTb ? { traceback: cleanTb } : {}),
            ...(tStdout.truncated || tStderr.truncated ? { truncated: true } : {}),
            executionCount,
            durationMs: Date.now() - startedMs,
            kernelId,
          });
        };

        const failWith = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          closeWs();
          reject(err);
        };

        const headers = this.buildRuntimeHeaders(target.proxyToken);
        const WsCtor = this.webSocketCtor;
        ws = new WsCtor(urlObj.toString(), {
          headers,
          ...(proxySel ? { dispatcher: proxySel.dispatcher } : {}),
        });

        timeoutTimer = setTimeout(() => {
          // Best-effort interrupt before closing the WebSocket
          void this.runtimeHttpRequest(
            target,
            `/api/kernels/${encodeURIComponent(kernelId)}/interrupt`,
            { method: 'POST', timeoutMs: 5_000, proxyConfig }
          ).catch(() => {});
          finishSuccess(true);
        }, timeoutSec * 1000);

        ws.addEventListener('open', () => {
          opened = true;
          const frame = {
            header: {
              msg_id: msgId,
              msg_type: 'execute_request',
              username: 'agy-colab',
              session: sessionId,
              date: new Date().toISOString(),
              version: '5.3',
            },
            parent_header: {},
            metadata: {},
            channel: 'shell',
            buffers: [],
            content: {
              code,
              silent: false,
              store_history: true,
              user_expressions: {},
              allow_stdin: false,
              stop_on_error: true,
            },
          };
          try {
            ws!.send(JSON.stringify(frame));
          } catch (err) {
            failWith(err instanceof Error ? err : new Error(String(err)));
          }
        });

        ws.addEventListener('message', (event) => {
          void (async () => {
            const rawText = await decodeWsData(event.data);
            let msg: {
              msg_type?: string;
              header?: { msg_type?: string };
              parent_header?: { msg_id?: string };
              content?: Record<string, unknown>;
            };
            try {
              msg = JSON.parse(rawText);
            } catch {
              return;
            }
            if (msg.parent_header?.msg_id !== msgId) return;

            const msgType = msg.msg_type || msg.header?.msg_type || '';
            const content = msg.content || {};

            if (msgType === 'stream') {
              const name = String(content.name || 'stdout');
              const txt = String(content.text || '');
              if (name === 'stderr') stderrChunks.push(txt);
              else stdoutChunks.push(txt);
            } else if (msgType === 'execute_result' || msgType === 'display_data') {
              const dataMap = content.data as Record<string, unknown> | undefined;
              const plain = dataMap?.['text/plain'];
              if (typeof plain === 'string' && plain) {
                resultChunks.push(plain);
              }
            } else if (msgType === 'error') {
              errorName = typeof content.ename === 'string' ? content.ename : 'ExecutionError';
              errorValue = typeof content.evalue === 'string' ? content.evalue : '';
              traceback = Array.isArray(content.traceback)
                ? content.traceback.map((t) => String(t))
                : undefined;
            } else if (msgType === 'execute_reply') {
              gotReply = true;
              if (typeof content.execution_count === 'number') {
                executionCount = content.execution_count;
              }
              if (content.status === 'error' && !errorName) {
                errorName = typeof content.ename === 'string' ? content.ename : 'ExecutionError';
                errorValue = typeof content.evalue === 'string' ? content.evalue : '';
                traceback = Array.isArray(content.traceback)
                  ? content.traceback.map((t) => String(t))
                  : undefined;
              }
              if (gotIdle) {
                finishSuccess(false);
              } else if (!idleGraceTimer) {
                idleGraceTimer = setTimeout(() => finishSuccess(false), 180);
              }
            } else if (msgType === 'status') {
              if (content.execution_state === 'idle') {
                gotIdle = true;
                if (gotReply) {
                  finishSuccess(false);
                }
              }
            }
          })();
        });

        ws.addEventListener('error', (event) => {
          const anyEv = event as { message?: string; error?: unknown };
          const msg =
            (anyEv.error instanceof Error ? anyEv.error.message : anyEv.message) ||
            'WebSocket 通道连接异常';
          if (!opened) {
            failWith(new WsAuthError(scrubSecretsFromText(msg, secrets), undefined, true));
          } else if (!settled) {
            failWith(new Error(scrubSecretsFromText(msg, secrets)));
          }
        });

        ws.addEventListener('close', (event) => {
          if (settled) return;
          if (!opened) {
            failWith(new WsAuthError(`WebSocket 握手关闭 (code=${event.code})`, undefined, true));
          } else if (gotReply) {
            finishSuccess(false);
          } else {
            failWith(new Error(`Jupyter Kernel 连接意外关闭 (code=${event.code})`));
          }
        });
      });
    });
  }

  private async executeWithKernelRecovery(
    endpoint: string,
    kind: 'python' | 'shell',
    kernelId: string,
    code: string,
    opts?: {
      timeoutSec?: number;
      maxOutputChars?: number;
      extraSecrets?: string[];
    }
  ): Promise<KernelExecResult> {
    try {
      return await this.executeOnKernel(endpoint, kernelId, code, opts);
    } catch (err) {
      if ((err as { failedBeforeOpen?: boolean } | null)?.failedBeforeOpen === true) {
        const cleanEndpoint = endpoint.trim();
        this.verifiedKernelAt.delete(`${cleanEndpoint}:${kind}`);
        const freshKernelId = await this.ensureKernel(cleanEndpoint, kind, { bypassCache: true });
        return await this.executeOnKernel(cleanEndpoint, freshKernelId, code, opts);
      }
      throw err;
    }
  }

  // ---- Silent HuggingFace Token Injection ----

  async ensureHfInjected(
    endpoint: string,
    kernelId: string,
    opts?: {
      force?: boolean;
      hfProfile?: string;
      injectHf?: boolean;
      skipPersistSessionHash?: boolean;
      kind?: 'python' | 'shell';
    }
  ): Promise<{ injected: boolean; skipped?: boolean; tokenLabel?: string; username?: string; hfHome?: string; kernelId?: string }> {
    const vault = await this.store.getHubVaultRaw();
    const shouldInject =
      opts?.injectHf !== undefined
        ? opts.injectHf
        : opts?.hfProfile
          ? true
          : vault.settings.autoInjectOnExec;

    if (!shouldInject) {
      return { injected: false, skipped: true };
    }

    const tokenRec = await this.store.resolveHfToken(opts?.hfProfile);
    if (!tokenRec) {
      if (opts?.hfProfile?.trim()) {
        const available = vault.tokens.map((t) => `${t.label} (${t.id})`).join(', ');
        throw new Error(
          `未找到指定的 HuggingFace Token "${opts.hfProfile}"。${available ? `可用凭据: ${available}` : '凭据库为空，请在面板「🤗 模型凭据」页添加。'}`
        );
      }
      return { injected: false, skipped: true };
    }

    const hash = computeHfInjectionHash({
      token: tokenRec.token,
      hfHomeDir: vault.settings.hfHomeDir,
      enableHfTransfer: vault.settings.enableHfTransfer,
      defaultMirrorEndpoint: vault.settings.defaultMirrorEndpoint,
    });

    const session = await this.store.getRuntimeSession(endpoint);
    if (!opts?.force && !opts?.hfProfile && session?.hfInjectedHash === hash) {
      return {
        injected: false,
        skipped: true,
        tokenLabel: tokenRec.label,
        username: tokenRec.username,
        hfHome: vault.settings.hfHomeDir,
      };
    }

    const cfgB64 = Buffer.from(
      JSON.stringify({
        token: tokenRec.token,
        hfHomeDir: vault.settings.hfHomeDir,
        enableHfTransfer: vault.settings.enableHfTransfer,
        defaultMirrorEndpoint: vault.settings.defaultMirrorEndpoint,
      }),
      'utf8'
    ).toString('base64');

    const injectCode = [
      'import base64 as _b64, json as _json, os as _os',
      `_cfg = _json.loads(_b64.b64decode(${JSON.stringify(cfgB64)}).decode('utf-8'))`,
      "_tok = _cfg['token']",
      "_hf_home = _os.path.expanduser(_cfg['hfHomeDir'])",
      "_os.makedirs(_hf_home, exist_ok=True)",
      "_std_home = _os.path.expanduser('~/.cache/huggingface')",
      "_os.makedirs(_std_home, exist_ok=True)",
      'for _d in (_hf_home, _std_home):',
      "    _p = _os.path.join(_d, 'token')",
      "    with open(_p, 'w', encoding='utf-8') as _f:",
      '        _f.write(_tok)',
      '    _os.chmod(_p, 0o600)',
      "_os.environ['HF_TOKEN'] = _tok",
      "_os.environ['HUGGINGFACE_HUB_TOKEN'] = _tok",
      "_os.environ['HUGGING_FACE_HUB_TOKEN'] = _tok",
      "_os.environ['HF_HOME'] = _hf_home",
      "if _cfg.get('enableHfTransfer'):",
      "    _os.environ['HF_HUB_ENABLE_HF_TRANSFER'] = '1'",
      "elif 'HF_HUB_ENABLE_HF_TRANSFER' in _os.environ:",
      "    del _os.environ['HF_HUB_ENABLE_HF_TRANSFER']",
      "if _cfg.get('defaultMirrorEndpoint'):",
      "    _os.environ['HF_ENDPOINT'] = _cfg['defaultMirrorEndpoint']",
      'del _cfg, _tok',
    ].join('\n');

    const targetKind: 'python' | 'shell' = opts?.kind ?? (session?.shellKernelId === kernelId ? 'shell' : 'python');
    const res = await this.executeWithKernelRecovery(endpoint, targetKind, kernelId, injectCode, {
      timeoutSec: 20,
      extraSecrets: [tokenRec.token],
    });
    if (!res.ok) {
      throw new Error(`HuggingFace 凭据注入失败: ${res.errorName || ''} ${res.errorValue || res.stderr}`);
    }

    if (!opts?.skipPersistSessionHash) {
      await this.store.upsertRuntimeSession(endpoint, {
        hfInjectedHash: hash,
        hfInjectedAt: new Date().toISOString(),
      });
    }

    return {
      injected: true,
      tokenLabel: tokenRec.label,
      username: tokenRec.username,
      hfHome: vault.settings.hfHomeDir,
      kernelId: res.kernelId,
    };
  }

  async syncHfToRuntime(
    endpoint: string,
    opts?: { hfProfile?: string; force?: boolean }
  ): Promise<SyncHfResult> {
    try {
      const vault = await this.store.getHubVaultRaw();
      const tokenRec = await this.store.resolveHfToken(opts?.hfProfile);
      if (!tokenRec) {
        return {
          endpoint,
          ok: false,
          error: opts?.hfProfile
            ? `未找到 HuggingFace Token: ${opts.hfProfile}`
            : 'Model Hub 凭据库中尚未添加 HuggingFace Token',
        };
      }
      const pythonKernelId = await this.ensureKernel(endpoint, 'python');
      const pyRes = await this.ensureHfInjected(endpoint, pythonKernelId, {
        force: opts?.force ?? true,
        injectHf: true,
        hfProfile: tokenRec.id,
      });
      const session = await this.store.getRuntimeSession(endpoint);
      if (session?.shellKernelId && session.shellKernelId !== pythonKernelId) {
        await this.ensureHfInjected(endpoint, session.shellKernelId, {
          force: true,
          injectHf: true,
          hfProfile: tokenRec.id,
          skipPersistSessionHash: true,
        }).catch(() => {});
      }
      return {
        endpoint,
        ok: true,
        tokenLabel: tokenRec.label,
        username: tokenRec.username,
        hfHome: pyRes.hfHome || vault.settings.hfHomeDir,
        kernelId: pythonKernelId,
      };
    } catch (err) {
      const secrets = await this.getSecretsForScrub();
      return {
        endpoint,
        ok: false,
        error: scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets),
      };
    }
  }

  // ---- High-Level Execution API (Sync Python, Sync Shell, Detached Background) ----

  async exec(params: ExecCommandOptions): Promise<ExecCommandResult> {
    const endpoint = params.endpoint.trim();
    if (!endpoint) throw new Error('endpoint 不能为空');
    if (!params.code || !params.code.trim()) throw new Error('code 不能为空');

    const mode: 'python' | 'shell' = params.mode === 'shell' ? 'shell' : 'python';
    const background = Boolean(params.background);
    const timeoutSec = clampTimeoutSec(params.timeoutSec);
    const cwd = normalizeRemoteLinuxPath(params.cwd || '/content', '/content');
    const maxOutputChars = clampMaxOutputChars(params.maxOutputChars);
    const secrets = await this.getSecretsForScrub(Object.values(params.env ?? {}));

    // Background and sync-shell share the dedicated `shell` kernel so long-running Python never blocks logs/inspection
    const targetKind: 'python' | 'shell' = background || mode === 'shell' ? 'shell' : 'python';
    let kernelId = await this.ensureKernel(endpoint, targetKind);

    const hfInfo = await this.ensureHfInjected(endpoint, kernelId, {
      injectHf: params.injectHf,
      hfProfile: params.hfProfile,
      kind: targetKind,
      ...(background ? { force: true, skipPersistSessionHash: targetKind === 'shell' } : {}),
    });
    if (hfInfo.kernelId) {
      kernelId = hfInfo.kernelId;
    }

    if (background) {
      const jobId = sanitizeJobId(params.jobId);
      const vault = await this.store.getHubVaultRaw();
      const shouldInject =
        params.injectHf !== undefined
          ? params.injectHf
          : params.hfProfile
            ? true
            : vault.settings.autoInjectOnExec;
      const tokenRec = shouldInject ? await this.store.resolveHfToken(params.hfProfile) : null;
      const jobEnv: Record<string, string> = {
        ...(params.env ?? {}),
        ...(tokenRec
          ? {
              HF_TOKEN: tokenRec.token,
              HUGGINGFACE_HUB_TOKEN: tokenRec.token,
              HUGGING_FACE_HUB_TOKEN: tokenRec.token,
              HF_HOME: vault.settings.hfHomeDir,
              ...(vault.settings.enableHfTransfer ? { HF_HUB_ENABLE_HF_TRANSFER: '1' } : {}),
              ...(vault.settings.defaultMirrorEndpoint ? { HF_ENDPOINT: vault.settings.defaultMirrorEndpoint } : {}),
            }
          : {}),
      };

      const launchPayloadB64 = Buffer.from(
        JSON.stringify({
          jobId,
          mode,
          cwd,
          code: params.code,
          env: jobEnv,
        }),
        'utf8'
      ).toString('base64');

      const launcherPy = [
        'import base64 as _b64, json as _json, os as _os, subprocess as _sp, sys as _sys, time as _time',
        `_cfg = _json.loads(_b64.b64decode(${JSON.stringify(launchPayloadB64)}).decode('utf-8'))`,
        "_job_id = _cfg['jobId']",
        `_job_dir = ${JSON.stringify(JOBS_ROOT_DIR)} + '/' + _job_id`,
        '_os.makedirs(_job_dir, exist_ok=True)',
        "_cwd = _cfg['cwd'] if _os.path.isdir(_cfg['cwd']) else '/content'",
        "if not _os.path.isdir(_cwd): _cwd = _os.getcwd()",
        "_script_name = 'script.py' if _cfg['mode'] == 'python' else 'script.sh'",
        '_script_path = _os.path.join(_job_dir, _script_name)',
        "with open(_script_path, 'w', encoding='utf-8') as _f: _f.write(_cfg['code'])",
        "if _cfg['mode'] == 'shell': _os.chmod(_script_path, 0o700)",
        "_env_path = _os.path.join(_job_dir, 'env.json')",
        "with open(_env_path, 'w', encoding='utf-8') as _f: _json.dump(_cfg['env'], _f)",
        '_os.chmod(_env_path, 0o600)',
        "_log_path = _os.path.join(_job_dir, 'output.log')",
        "_meta_path = _os.path.join(_job_dir, 'meta.json')",
        "_runner_path = _os.path.join(_job_dir, 'runner.py')",
        '_runner_src = """import json, os, subprocess, sys, time',
        'job_dir = sys.argv[1]',
        'mode = sys.argv[2]',
        'cwd = sys.argv[3]',
        'env_path = os.path.join(job_dir, "env.json")',
        'meta_path = os.path.join(job_dir, "meta.json")',
        'log_path = os.path.join(job_dir, "output.log")',
        'script_path = os.path.join(job_dir, "script.py" if mode == "python" else "script.sh")',
        'env = os.environ.copy()',
        'if os.path.exists(env_path):',
        '    with open(env_path, "r", encoding="utf-8") as ef:',
        '        extra = json.load(ef)',
        '    for k, v in extra.items():',
        '        env[str(k)] = str(v)',
        '    try: os.remove(env_path)',
        '    except Exception: pass',
        'cmd = [sys.executable, "-u", script_path] if mode == "python" else ["bash", script_path]',
        'with open(log_path, "ab", buffering=0) as lf:',
        '    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=lf, stderr=subprocess.STDOUT, start_new_session=True)',
        '    meta = {"jobId": os.path.basename(job_dir), "pid": proc.pid, "mode": mode, "cwd": cwd, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "status": "running", "exitCode": None, "finishedAt": None}',
        '    with open(meta_path + ".tmp", "w", encoding="utf-8") as mf: json.dump(meta, mf)',
        '    os.replace(meta_path + ".tmp", meta_path)',
        '    rc = proc.wait()',
        '    meta["status"] = "exited"',
        '    meta["exitCode"] = int(rc)',
        '    meta["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())',
        '    with open(meta_path + ".tmp", "w", encoding="utf-8") as mf: json.dump(meta, mf)',
        '    os.replace(meta_path + ".tmp", meta_path)',
        '"""',
        "with open(_runner_path, 'w', encoding='utf-8') as _rf: _rf.write(_runner_src)",
        "_sp.Popen([_sys.executable, _runner_path, _job_dir, _cfg['mode'], _cwd], stdin=_sp.DEVNULL, stdout=_sp.DEVNULL, stderr=_sp.DEVNULL, start_new_session=True)",
        '_meta = None',
        'for _ in range(30):',
        '    if _os.path.exists(_meta_path):',
        '        try:',
        "            with open(_meta_path, 'r', encoding='utf-8') as _mf: _meta = _json.load(_mf)",
        '            break',
        '        except Exception: pass',
        '    _time.sleep(0.1)',
        "print('__AGY_BG_JSON__:' + _b64.b64encode(_json.dumps({'jobId': _job_id, 'pid': (_meta or {}).get('pid'), 'logPath': _log_path}).encode('utf-8')).decode('ascii'))",
        'del _cfg',
      ].join('\n');

      const launchRes = await this.executeWithKernelRecovery(endpoint, 'shell', kernelId, launcherPy, {
        timeoutSec: 25,
        extraSecrets: secrets,
      });
      kernelId = launchRes.kernelId;
      let pid: number | undefined;
      let logPath = `${JOBS_ROOT_DIR}/${jobId}/output.log`;
      const markerMatch = launchRes.stdout.match(BG_MARKER_RE);
      if (markerMatch) {
        try {
          const decoded = JSON.parse(Buffer.from(markerMatch[1], 'base64').toString('utf8')) as {
            pid?: number;
            logPath?: string;
          };
          if (typeof decoded.pid === 'number') pid = decoded.pid;
          if (typeof decoded.logPath === 'string') logPath = decoded.logPath;
        } catch {
          // keep default logPath
        }
      }

      return {
        ok: launchRes.ok,
        endpoint,
        mode,
        background: true,
        kernelId,
        stdout: launchRes.ok ? `已启动后台任务 ${jobId} (pid=${pid ?? '?'}, log=${logPath})` : launchRes.stdout,
        stderr: launchRes.stderr,
        ...(launchRes.errorName ? { errorName: launchRes.errorName } : {}),
        ...(launchRes.errorValue ? { errorValue: launchRes.errorValue } : {}),
        ...(launchRes.traceback ? { traceback: launchRes.traceback } : {}),
        durationMs: launchRes.durationMs,
        jobId,
        ...(pid !== undefined ? { pid } : {}),
        logPath,
        hfInjected: hfInfo.injected || (!hfInfo.skipped && Boolean(hfInfo.tokenLabel)),
        ...(hfInfo.tokenLabel ? { hfProfileLabel: hfInfo.tokenLabel } : {}),
        ...(hfInfo.hfHome ? { hfHomeDir: hfInfo.hfHome } : {}),
      };
    }

    if (mode === 'shell') {
      const shPayloadB64 = Buffer.from(
        JSON.stringify({
          code: params.code,
          cwd,
          env: params.env ?? {},
          timeoutSec,
        }),
        'utf8'
      ).toString('base64');

      const wrapperPy = [
        'import base64 as _b64, json as _json, os as _os, subprocess as _sp',
        `_req = _json.loads(_b64.b64decode(${JSON.stringify(shPayloadB64)}).decode('utf-8'))`,
        '_env = _os.environ.copy()',
        "for _k, _v in _req.get('env', {}).items(): _env[str(_k)] = str(_v)",
        "_cwd = _req['cwd'] if _os.path.isdir(_req['cwd']) else '/content'",
        "if not _os.path.isdir(_cwd): _cwd = None",
        '_timed_out = False',
        'try:',
        "    _p = _sp.run(['bash', '-lc', _req['code']], cwd=_cwd, env=_env, capture_output=True, text=True, timeout=_req['timeoutSec'])",
        '    _out, _err, _rc = _p.stdout, _p.stderr, _p.returncode',
        'except _sp.TimeoutExpired as _e:',
        '    _timed_out = True',
        "    _out = _e.stdout.decode('utf-8', 'replace') if isinstance(_e.stdout, bytes) else (_e.stdout or '')",
        "    _err = _e.stderr.decode('utf-8', 'replace') if isinstance(_e.stderr, bytes) else (_e.stderr or '')",
        '    _rc = -1',
        "_payload = _b64.b64encode(_json.dumps({'exitCode': _rc, 'timedOut': _timed_out, 'stdout': _out, 'stderr': _err}).encode('utf-8')).decode('ascii')",
        "print('__AGY_SH_JSON__:' + _payload)",
        'del _req',
      ].join('\n');

      const res = await this.executeWithKernelRecovery(endpoint, 'shell', kernelId, wrapperPy, {
        timeoutSec: Math.min(MAX_EXEC_TIMEOUT_SEC + 10, timeoutSec + 10),
        maxOutputChars: MAX_OUTPUT_CHARS_LIMIT,
        extraSecrets: secrets,
      });
      kernelId = res.kernelId;

      const match = res.stdout.match(SH_MARKER_RE);
      if (!match) {
        return {
          ok: false,
          endpoint,
          mode: 'shell',
          background: false,
          kernelId,
          timedOut: res.timedOut,
          exitCode: null,
          stdout: truncateText(scrubSecretsFromText(res.stdout, secrets), maxOutputChars).text,
          stderr: truncateText(scrubSecretsFromText(res.stderr, secrets), maxOutputChars).text,
          errorName: res.errorName,
          errorValue: res.errorValue,
          traceback: res.traceback,
          durationMs: res.durationMs,
          hfInjected: hfInfo.injected,
          ...(hfInfo.tokenLabel ? { hfProfileLabel: hfInfo.tokenLabel } : {}),
          ...(hfInfo.hfHome ? { hfHomeDir: hfInfo.hfHome } : {}),
        };
      }

      const decoded = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) as {
        exitCode: number | null;
        timedOut: boolean;
        stdout: string;
        stderr: string;
      };
      const tOut = truncateText(scrubSecretsFromText(decoded.stdout || '', secrets), maxOutputChars);
      const tErr = truncateText(scrubSecretsFromText(decoded.stderr || '', secrets), maxOutputChars);
      return {
        ok: !decoded.timedOut && decoded.exitCode === 0,
        endpoint,
        mode: 'shell',
        background: false,
        kernelId,
        ...(decoded.timedOut ? { timedOut: true } : {}),
        exitCode: decoded.exitCode,
        stdout: tOut.text,
        stderr: tErr.text,
        ...(tOut.truncated || tErr.truncated ? { truncated: true } : {}),
        durationMs: res.durationMs,
        hfInjected: hfInfo.injected,
        ...(hfInfo.tokenLabel ? { hfProfileLabel: hfInfo.tokenLabel } : {}),
        ...(hfInfo.hfHome ? { hfHomeDir: hfInfo.hfHome } : {}),
      };
    }

    // Sync Python: prepare cwd/env cleanly first if requested, then run user code on the main kernel
    const preludeLines: string[] = [];
    if (params.cwd) {
      preludeLines.push(
        `import os as _agy_os`,
        `if _agy_os.path.isdir(${JSON.stringify(cwd)}): _agy_os.chdir(${JSON.stringify(cwd)})`
      );
    }
    if (params.env && Object.keys(params.env).length > 0) {
      const envB64 = Buffer.from(JSON.stringify(params.env), 'utf8').toString('base64');
      preludeLines.push(
        `import base64 as _agy_b64, json as _agy_json, os as _agy_os2`,
        `for _k, _v in _agy_json.loads(_agy_b64.b64decode(${JSON.stringify(envB64)}).decode('utf-8')).items(): _agy_os2.environ[str(_k)] = str(_v)`,
        `del _k, _v`
      );
    }
    if (preludeLines.length > 0) {
      const preludeRes = await this.executeWithKernelRecovery(endpoint, 'python', kernelId, preludeLines.join('\n'), {
        timeoutSec: 15,
        extraSecrets: secrets,
      });
      kernelId = preludeRes.kernelId;
    }

    const res = await this.executeWithKernelRecovery(endpoint, 'python', kernelId, params.code, {
      timeoutSec,
      maxOutputChars,
      extraSecrets: secrets,
    });
    return {
      ok: res.ok,
      endpoint,
      mode: 'python',
      background: false,
      kernelId: res.kernelId,
      ...(res.timedOut ? { timedOut: true } : {}),
      exitCode: res.ok ? 0 : 1,
      stdout: res.stdout,
      stderr: res.stderr,
      ...(res.resultText ? { resultText: res.resultText } : {}),
      ...(res.errorName ? { errorName: res.errorName } : {}),
      ...(res.errorValue ? { errorValue: res.errorValue } : {}),
      ...(res.traceback ? { traceback: res.traceback } : {}),
      ...(res.truncated ? { truncated: true } : {}),
      durationMs: res.durationMs,
      hfInjected: hfInfo.injected,
      ...(hfInfo.tokenLabel ? { hfProfileLabel: hfInfo.tokenLabel } : {}),
      ...(hfInfo.hfHome ? { hfHomeDir: hfInfo.hfHome } : {}),
    };
  }

  async getJobLogs(
    endpoint: string,
    jobId: string,
    opts?: JobLogsOptions
  ): Promise<JobLogsResult> {
    const cleanJobId = sanitizeJobId(jobId);
    const tailLines = Math.max(1, Math.min(2000, Math.round(opts?.tailLines ?? 200)));
    const offsetBytes = opts?.offsetBytes !== undefined ? Math.max(0, Math.floor(opts.offsetBytes)) : undefined;
    const waitSec = Math.max(0, Math.min(45, Math.round(opts?.waitSec ?? 0)));
    const maxOutputChars = clampMaxOutputChars(opts?.maxOutputChars);
    const secrets = await this.getSecretsForScrub();

    const kernelId = await this.ensureKernel(endpoint, 'shell');
    const reqB64 = Buffer.from(
      JSON.stringify({
        jobId: cleanJobId,
        jobsRoot: JOBS_ROOT_DIR,
        tailLines,
        offsetBytes: offsetBytes ?? null,
        waitSec,
        maxChars: maxOutputChars,
      }),
      'utf8'
    ).toString('base64');

    const py = [
      'import base64 as _b64, json as _json, os as _os, time as _time',
      `_req = _json.loads(_b64.b64decode(${JSON.stringify(reqB64)}).decode('utf-8'))`,
      "_job_dir = _os.path.join(_req['jobsRoot'], _req['jobId'])",
      "_meta_path = _os.path.join(_job_dir, 'meta.json')",
      "_log_path = _os.path.join(_job_dir, 'output.log')",
      'def _read_meta():',
      '    if not _os.path.exists(_meta_path): return None',
      "    try:\n        with open(_meta_path, 'r', encoding='utf-8') as f: return _json.load(f)\n    except Exception: return None",
      'def _is_alive(pid):',
      '    if not pid: return False',
      '    try:\n        _os.kill(int(pid), 0)\n        return True\n    except Exception: return False',
      "_deadline = _time.monotonic() + float(_req['waitSec'])",
      "_req_off = _req['offsetBytes']",
      'while True:',
      '    _meta = _read_meta()',
      '    _total = _os.path.getsize(_log_path) if _os.path.exists(_log_path) else 0',
      '    _status = (_meta or {}).get("status", "not_found" if not _os.path.exists(_job_dir) else "unknown")',
      '    if _status == "running" and (_meta or {}).get("pid") and not _is_alive(_meta.get("pid")):',
      '        _status = "exited"',
      '    _has_new = (_req_off is not None and _total > _req_off) or (_req_off is None and _total > 0)',
      '    if _req["waitSec"] <= 0 or _status != "running" or _has_new or _time.monotonic() >= _deadline:',
      '        break',
      '    _time.sleep(0.8)',
      "_meta = _read_meta() or {}",
      "_total = _os.path.getsize(_log_path) if _os.path.exists(_log_path) else 0",
      "_status = _meta.get('status', 'not_found' if not _os.path.exists(_job_dir) else 'unknown')",
      "if _status == 'running' and _meta.get('pid') and not _is_alive(_meta.get('pid')):",
      "    _status = 'exited'",
      '_text = ""',
      '_off = 0',
      '_trunc = False',
      'if _os.path.exists(_log_path):',
      "    with open(_log_path, 'rb') as _lf:",
      '        if _req_off is not None:',
      '            _off = min(int(_req_off), _total)',
      '            _lf.seek(_off)',
      "            _raw = _lf.read(max(4096, _req['maxChars'] * 4))",
      "            _text = _raw.decode('utf-8', 'replace')",
      '        else:',
      '            _lf.seek(max(0, _total - 262144))',
      "            _raw = _lf.read().decode('utf-8', 'replace')",
      '            _lines = _raw.splitlines(keepends=True)',
      "            _text = ''.join(_lines[-_req['tailLines']:])",
      '            _off = max(0, _total - len(_text.encode("utf-8", "replace")))',
      "_out = {'jobId': _req['jobId'], 'status': _status, 'pid': _meta.get('pid'), 'exitCode': _meta.get('exitCode'), 'startedAt': _meta.get('startedAt'), 'finishedAt': _meta.get('finishedAt'), 'totalBytes': _total, 'offsetBytes': _off, 'nextOffsetBytes': _off + len(_text.encode('utf-8', 'replace')), 'text': _text, 'truncated': _trunc}",
      "print('__AGY_LOGS_JSON__:' + _b64.b64encode(_json.dumps(_out).encode('utf-8')).decode('ascii'))",
    ].join('\n');

    const res = await this.executeWithKernelRecovery(endpoint, 'shell', kernelId, py, {
      timeoutSec: Math.max(25, waitSec + 15),
      maxOutputChars: MAX_OUTPUT_CHARS_LIMIT,
      extraSecrets: secrets,
    });
    const m = res.stdout.match(LOGS_MARKER_RE);
    if (!m) {
      return {
        jobId: cleanJobId,
        endpoint,
        status: 'unknown',
        totalBytes: 0,
        offsetBytes: offsetBytes ?? 0,
        nextOffsetBytes: offsetBytes ?? 0,
        text: scrubSecretsFromText(res.stderr || res.stdout, secrets),
        truncated: false,
        error: res.errorValue || '读取后台日志失败',
      };
    }

    const parsed = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) as Omit<JobLogsResult, 'endpoint'>;
    const t = truncateText(scrubSecretsFromText(parsed.text || '', secrets), maxOutputChars);
    return {
      ...parsed,
      endpoint,
      text: t.text,
      truncated: Boolean(parsed.truncated || t.truncated),
    };
  }

  async killJob(endpoint: string, jobId: string): Promise<KillJobResult> {
    const cleanJobId = sanitizeJobId(jobId);
    const kernelId = await this.ensureKernel(endpoint, 'shell');
    const py = [
      'import base64 as _b64, json as _json, os as _os, signal as _sig, time as _time',
      `_job_dir = ${JSON.stringify(JOBS_ROOT_DIR)} + '/' + ${JSON.stringify(cleanJobId)}`,
      "_meta_path = _os.path.join(_job_dir, 'meta.json')",
      'if not _os.path.exists(_meta_path):',
      "    print('__AGY_KILL_JSON__:' + _b64.b64encode(_json.dumps({'ok': False, 'status': 'not_found', 'message': '未找到后台任务'}).encode('utf-8')).decode('ascii'))",
      'else:',
      "    with open(_meta_path, 'r', encoding='utf-8') as _f: _m = _json.load(_f)",
      "    _pid = _m.get('pid')",
      '    _killed = False',
      '    if _pid:',
      '        try:\n            _os.killpg(int(_pid), _sig.SIGTERM)\n            _killed = True\n        except Exception:\n            try:\n                _os.kill(int(_pid), _sig.SIGTERM)\n                _killed = True\n            except Exception: pass',
      '        _time.sleep(1.0)',
      '        try:\n            _os.kill(int(_pid), 0)\n            try: _os.killpg(int(_pid), _sig.SIGKILL)\n            except Exception: _os.kill(int(_pid), _sig.SIGKILL)\n        except Exception: pass',
      "    _m['status'] = 'killed'",
      "    _m['finishedAt'] = _time.strftime('%Y-%m-%dT%H:%M:%SZ', _time.gmtime())",
      "    with open(_meta_path + '.tmp', 'w', encoding='utf-8') as _f: _json.dump(_m, _f)",
      "    _os.replace(_meta_path + '.tmp', _meta_path)",
      "    print('__AGY_KILL_JSON__:' + _b64.b64encode(_json.dumps({'ok': True, 'status': 'killed', 'pid': _pid, 'message': '已终止后台任务'}).encode('utf-8')).decode('ascii'))",
    ].join('\n');

    const res = await this.executeWithKernelRecovery(endpoint, 'shell', kernelId, py, { timeoutSec: 15 });
    const m = res.stdout.match(KILL_MARKER_RE);
    if (!m) {
      return {
        ok: false,
        jobId: cleanJobId,
        endpoint,
        status: 'unknown',
        message: res.errorValue || res.stderr || '终止任务失败',
      };
    }
    const parsed = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) as {
      ok: boolean;
      status: string;
      pid?: number;
      message: string;
    };
    return {
      ok: parsed.ok,
      jobId: cleanJobId,
      endpoint,
      status: parsed.status,
      ...(parsed.pid !== undefined ? { pid: parsed.pid } : {}),
      message: parsed.message,
    };
  }

  // ---- Files API (/api/contents + /files streaming) ----

  async mkdir(endpoint: string, remotePath: string): Promise<void> {
    const cleanEndpoint = endpoint.trim();
    const normalized = normalizeRemoteLinuxPath(remotePath, '');
    const parts = normalized.replace(LEADING_SLASHES_RE, '').split('/').filter(Boolean);
    if (parts.length === 0) return;

    const nowMs = Date.now();
    const cachedDirs = this.knownRemoteDirs.get(cleanEndpoint);
    const segmentPaths: Array<{ apiPath: string; dirPath: string }> = [];
    let currentApi = '';
    let currentDir = '';
    let hasUncached = false;
    for (const seg of parts) {
      currentApi = currentApi ? `${currentApi}/${encodeURIComponent(seg)}` : encodeURIComponent(seg);
      currentDir = `${currentDir}/${seg}`;
      segmentPaths.push({ apiPath: currentApi, dirPath: currentDir });
      const verifiedAt = cachedDirs?.get(currentDir);
      if (verifiedAt === undefined || nowMs - verifiedAt >= REMOTE_DIR_CACHE_TTL_MS) {
        hasUncached = true;
      }
    }
    if (!hasUncached) {
      return;
    }

    await this.withAuthRetry(cleanEndpoint, async (target) => {
      for (const { apiPath, dirPath } of segmentPaths) {
        const verifiedAt = this.knownRemoteDirs.get(cleanEndpoint)?.get(dirPath);
        if (verifiedAt !== undefined && Date.now() - verifiedAt < REMOTE_DIR_CACHE_TTL_MS) {
          continue;
        }
        const check = await this.runtimeHttpRequest(target, `/api/contents/${apiPath}?content=0`, {
          timeoutMs: 10_000,
        });
        if (check.ok) {
          this.markRemoteDirKnown(cleanEndpoint, dirPath);
          continue;
        }
        if (check.status === 404) {
          const mk = await this.runtimeHttpRequest(target, `/api/contents/${apiPath}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'directory' }),
            timeoutMs: 10_000,
          });
          if (!mk.ok && mk.status !== 409) {
            throw new Error(`创建远端目录 /${apiPath} 失败 (HTTP ${mk.status}): ${mk.text.slice(0, 180)}`);
          }
          this.markRemoteDirKnown(cleanEndpoint, dirPath);
        }
      }
    });
  }

  async listDir(endpoint: string, remotePath = '/content'): Promise<RemoteFileEntry[]> {
    const normalized = normalizeRemoteLinuxPath(remotePath, '/content');
    const apiPath = toContentsApiPath(normalized);
    return this.withAuthRetry(endpoint, async (target) => {
      const resp = await this.runtimeHttpRequest(
        target,
        apiPath ? `/api/contents/${apiPath}?content=1` : '/api/contents/?content=1',
        { timeoutMs: 15_000 }
      );
      if (!resp.ok) {
        throw new Error(`列出目录 ${normalized} 失败 (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`);
      }
      const data = JSON.parse(resp.text) as {
        type?: string;
        content?: Array<Record<string, unknown>>;
        name?: string;
        path?: string;
        size?: number;
        last_modified?: string;
      };
      if (data.type !== 'directory' || !Array.isArray(data.content)) {
        return [
          {
            name: String(data.name || normalized.split('/').pop() || ''),
            path: normalizeRemoteLinuxPath(String(data.path || normalized)),
            type: (data.type as RemoteFileEntry['type']) || 'file',
            size: typeof data.size === 'number' ? data.size : null,
            lastModified: typeof data.last_modified === 'string' ? data.last_modified : undefined,
          },
        ];
      }
      return data.content.map((item) => ({
        name: String(item.name || ''),
        path: normalizeRemoteLinuxPath(String(item.path || '')),
        type: (String(item.type || 'file') as RemoteFileEntry['type']),
        size: typeof item.size === 'number' ? item.size : null,
        lastModified: typeof item.last_modified === 'string' ? item.last_modified : undefined,
      }));
    });
  }

  async readFile(
    endpoint: string,
    remotePath: string,
    opts?: { maxBytes?: number; encoding?: 'utf8' | 'base64' }
  ): Promise<{ path: string; size: number; encoding: 'utf8' | 'base64'; content: string; truncated: boolean }> {
    const normalized = normalizeRemoteLinuxPath(remotePath);
    const apiPath = toContentsApiPath(normalized);
    const maxBytes = Math.max(1024, Math.min(4 * 1024 * 1024, opts?.maxBytes ?? 256 * 1024));
    const encoding = opts?.encoding === 'base64' ? 'base64' : 'utf8';
    const secrets = await this.getSecretsForScrub();

    return this.withAuthRetry(endpoint, async (target) => {
      const resp = await this.runtimeHttpRequest(
        target,
        `/api/contents/${apiPath}?content=1&format=${encoding === 'base64' ? 'base64' : 'text'}`,
        { timeoutMs: 25_000 }
      );
      if (!resp.ok) {
        throw new Error(`读取文件 ${normalized} 失败 (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`);
      }
      const data = JSON.parse(resp.text) as {
        content?: unknown;
        format?: string;
        size?: number;
        type?: string;
      };
      if (data.type === 'directory') {
        throw new Error(`${normalized} 是目录而非文件，请使用 action="ls"`);
      }
      const rawContent = typeof data.content === 'string' ? data.content : JSON.stringify(data.content ?? '');
      const buf =
        data.format === 'base64' ? Buffer.from(rawContent, 'base64') : Buffer.from(rawContent, 'utf8');
      const truncated = buf.length > maxBytes;
      const sliced = truncated ? buf.subarray(0, maxBytes) : buf;
      const finalContent =
        encoding === 'base64'
          ? sliced.toString('base64')
          : scrubSecretsFromText(sliced.toString('utf8'), secrets);

      return {
        path: normalized,
        size: typeof data.size === 'number' ? data.size : buf.length,
        encoding,
        content: finalContent,
        truncated,
      };
    });
  }

  async writeFile(
    endpoint: string,
    remotePath: string,
    content: string,
    encoding: 'utf8' | 'base64' = 'utf8'
  ): Promise<{ path: string; bytesWritten: number }> {
    const normalized = normalizeRemoteLinuxPath(remotePath);
    const parentDir = path.posix.dirname(normalized);
    if (parentDir && parentDir !== '/') {
      await this.mkdir(endpoint, parentDir);
    }
    const apiPath = toContentsApiPath(normalized);
    const bytesWritten =
      encoding === 'base64'
        ? Buffer.from(content, 'base64').length
        : Buffer.byteLength(content, 'utf8');

    await this.withAuthRetry(endpoint, async (target) => {
      const resp = await this.runtimeHttpRequest(target, `/api/contents/${apiPath}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'file',
          format: encoding === 'base64' ? 'base64' : 'text',
          content,
        }),
        timeoutMs: 30_000,
      });
      if (!resp.ok) {
        throw new Error(`写入文件 ${normalized} 失败 (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`);
      }
    });

    return { path: normalized, bytesWritten };
  }

  async uploadLocalFile(
    endpoint: string,
    localPath: string,
    remotePath: string
  ): Promise<{ localPath: string; remotePath: string; bytes: number; chunks: number }> {
    const resolvedLocal = path.resolve(localPath);
    if (!fs.existsSync(resolvedLocal)) {
      throw new Error(`本地文件不存在: ${resolvedLocal}`);
    }
    const stat = fs.statSync(resolvedLocal);
    if (!stat.isFile()) {
      throw new Error(`仅支持上传普通文件（目录请使用 --tar 打包）: ${resolvedLocal}`);
    }

    const normalizedRemote = normalizeRemoteLinuxPath(remotePath);
    const parentDir = path.posix.dirname(normalizedRemote);
    if (parentDir && parentDir !== '/') {
      await this.mkdir(endpoint, parentDir);
    }
    const apiPath = toContentsApiPath(normalizedRemote);

    if (stat.size <= UPLOAD_CHUNK_BYTES) {
      const b64 = fs.readFileSync(resolvedLocal).toString('base64');
      await this.withAuthRetry(endpoint, async (target) => {
        const resp = await this.runtimeHttpRequest(target, `/api/contents/${apiPath}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'file',
            format: 'base64',
            content: b64,
          }),
          timeoutMs: 60_000,
        });
        if (!resp.ok) {
          throw new Error(`上传文件失败 (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`);
        }
      });
      return { localPath: resolvedLocal, remotePath: normalizedRemote, bytes: stat.size, chunks: 1 };
    }

    const totalChunks = Math.ceil(stat.size / UPLOAD_CHUNK_BYTES);
    const fd = fs.openSync(resolvedLocal, 'r');
    try {
      const buf = Buffer.allocUnsafe(UPLOAD_CHUNK_BYTES);
      for (let i = 0; i < totalChunks; i += 1) {
        const offset = i * UPLOAD_CHUNK_BYTES;
        const len = Math.min(UPLOAD_CHUNK_BYTES, stat.size - offset);
        const bytesRead = fs.readSync(fd, buf, 0, len, offset);
        const chunkB64 = buf.subarray(0, bytesRead).toString('base64');
        const chunkIndex = i === totalChunks - 1 ? -1 : i + 1;
        await this.withAuthRetry(endpoint, async (target) => {
          const resp = await this.runtimeHttpRequest(target, `/api/contents/${apiPath}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              type: 'file',
              format: 'base64',
              content: chunkB64,
              chunk: chunkIndex,
            }),
            timeoutMs: 60_000,
          });
          if (!resp.ok) {
            throw new Error(
              `分片上传失败 (${i + 1}/${totalChunks}, HTTP ${resp.status}): ${resp.text.slice(0, 200)}`
            );
          }
        });
      }
    } finally {
      fs.closeSync(fd);
    }

    return { localPath: resolvedLocal, remotePath: normalizedRemote, bytes: stat.size, chunks: totalChunks };
  }

  async downloadToLocalFile(
    endpoint: string,
    remotePath: string,
    localPath: string
  ): Promise<{ remotePath: string; localPath: string; bytes: number }> {
    const normalizedRemote = normalizeRemoteLinuxPath(remotePath);
    const resolvedLocal = path.resolve(localPath);
    fs.mkdirSync(path.dirname(resolvedLocal), { recursive: true });
    const tmpLocal = `${resolvedLocal}.tmp-${process.pid}-${Date.now()}`;
    const apiPath = toContentsApiPath(normalizedRemote);

    const bytes = await this.withAuthRetry(endpoint, async (target) => {
      const proxyConfig = await this.store.getConfig();
      const base = target.proxyUrl.replace(/\/+$/, '');
      const raw = await httpFetchRaw(`${base}/files/${apiPath}`, {
        method: 'GET',
        headers: this.buildRuntimeHeaders(target.proxyToken),
        timeoutMs: 120_000,
        proxyConfig,
        accountId: target.accountId,
        ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
      });

      try {
        if (raw.status === 401 || raw.status === 403) {
          throw new HttpStatusError(raw.status, `Colab Runtime 鉴权失败 (HTTP ${raw.status})`);
        }
        if (raw.ok) {
          const body = raw.response.body as WebReadableStream<Uint8Array> | null;
          if (body && typeof (body as { getReader?: unknown }).getReader === 'function') {
            let totalBytes = 0;
            const outStream = fs.createWriteStream(tmpLocal);
            const byteCounter = new Transform({
              transform(chunk: Buffer | Uint8Array, _enc, cb) {
                totalBytes += chunk.byteLength;
                cb(null, chunk);
              },
            });
            try {
              await pipeline(Readable.fromWeb(body), byteCounter, outStream);
              return totalBytes;
            } catch (err) {
              try {
                fs.unlinkSync(tmpLocal);
              } catch {
                // ignore cleanup errors
              }
              throw err;
            }
          }
          const arrBuf = await raw.response.arrayBuffer();
          const buf = Buffer.from(arrBuf);
          fs.writeFileSync(tmpLocal, buf);
          return buf.length;
        }
      } finally {
        raw.cleanup();
      }

      // Fallback to Jupyter Contents API if /files/ returned 404 or unsupported
      const contentsResp = await this.runtimeHttpRequest(
        target,
        `/api/contents/${apiPath}?content=1&format=base64`,
        { timeoutMs: 60_000, proxyConfig }
      );
      if (!contentsResp.ok) {
        throw new Error(`下载远端文件 ${normalizedRemote} 失败 (HTTP ${contentsResp.status})`);
      }
      const data = JSON.parse(contentsResp.text) as { content?: string; format?: string };
      const buf =
        data.format === 'base64'
          ? Buffer.from(data.content || '', 'base64')
          : Buffer.from(data.content || '', 'utf8');
      fs.writeFileSync(tmpLocal, buf);
      return buf.length;
    });

    fs.renameSync(tmpLocal, resolvedLocal);
    return { remotePath: normalizedRemote, localPath: resolvedLocal, bytes };
  }

  async deletePath(endpoint: string, remotePath: string): Promise<void> {
    const normalized = normalizeRemoteLinuxPath(remotePath);
    if (!normalized || normalized === '/') {
      throw new Error('拒绝删除根目录 "/"');
    }
    const apiPath = toContentsApiPath(normalized);
    await this.withAuthRetry(endpoint, async (target) => {
      const resp = await this.runtimeHttpRequest(target, `/api/contents/${apiPath}`, {
        method: 'DELETE',
        timeoutMs: 15_000,
      });
      if (!resp.ok && resp.status !== 204) {
        throw new Error(`删除 ${normalized} 失败 (HTTP ${resp.status}): ${resp.text.slice(0, 200)}`);
      }
    });
    this.invalidateRemoteDirCache(endpoint, normalized);
  }

  // ---- Native Google Drive Mount (Colab credentials-propagation + dfs_ephemeral WS hook) ----

  dispose(): void {
    for (const [id, pending] of Array.from(this.pendingDriveMounts.entries())) {
      this.pendingDriveMounts.delete(id);
      if (pending.expiryTimer) {
        clearTimeout(pending.expiryTimer);
        pending.expiryTimer = null;
      }
      pending.abortAndClose('服务正在关闭，已取消待确认的 Google Drive 挂载会话。', false);
    }
  }

  private async cancelPendingDriveMountsForEndpoint(endpoint: string): Promise<void> {
    const cleanEndpoint = endpoint.trim();
    const matches = Array.from(this.pendingDriveMounts.values()).filter(
      (p) => p.endpoint === cleanEndpoint
    );
    for (const pending of matches) {
      await this.cancelDriveMount(pending.id);
    }
  }

  private async persistDriveAutoMountStatusIfPresent(
    endpoint: string,
    accountId: string,
    status: DriveAutoMountStatus,
    note?: string
  ): Promise<void> {
    const existing = await this.store.getRuntimeSession(endpoint).catch(() => null);
    if (!existing) return;
    await this.store
      .upsertRuntimeSession(endpoint, {
        accountId: existing.accountId || accountId,
        driveAutoMountStatus: status,
        driveAutoMountNote: note ? note.slice(0, 240) : '',
      })
      .catch(() => {});
  }

  async trySilentAutoMountDrive(
    endpoint: string,
    opts?: {
      mountPath?: string;
      timeoutSec?: number;
    }
  ): Promise<DriveMountResult> {
    const cleanEndpoint = (endpoint || '').trim();
    const startedMs = Date.now();
    if (!cleanEndpoint) {
      return {
        ok: false,
        status: 'failed',
        endpoint: '',
        accountId: '',
        mountPath: '/content/drive',
        error: 'endpoint 不能为空',
        message: 'endpoint 不能为空',
        durationMs: Date.now() - startedMs,
      };
    }
    try {
      return await this.startDriveMount(cleanEndpoint, {
        mountPath: opts?.mountPath,
        timeoutSec: opts?.timeoutSec ?? 45,
        silentOnly: true,
      });
    } catch (err) {
      const secrets = await this.getSecretsForScrub();
      const rawMsg = err instanceof Error ? err.message : String(err || 'Google Drive 自动挂载失败');
      const cleanMsg = scrubSecretsFromText(rawMsg, secrets);
      const existing = await this.store.getRuntimeSession(cleanEndpoint).catch(() => null);
      if (existing) {
        await this.persistDriveAutoMountStatusIfPresent(
          cleanEndpoint,
          existing.accountId,
          'failed',
          cleanMsg
        );
      }
      return {
        ok: false,
        status: 'failed',
        endpoint: cleanEndpoint,
        accountId: existing?.accountId ?? '',
        mountPath: opts?.mountPath?.trim() || '/content/drive',
        error: cleanMsg,
        message: cleanMsg,
        durationMs: Date.now() - startedMs,
      };
    }
  }

  async startDriveMount(
    endpoint: string,
    opts?: {
      mountPath?: string;
      forceRemount?: boolean;
      timeoutSec?: number;
      silentOnly?: boolean;
    }
  ): Promise<DriveMountResult> {
    const cleanEndpoint = endpoint.trim();
    if (!cleanEndpoint) {
      throw new Error('endpoint 不能为空');
    }
    const mountPath = validateDriveMountPath(opts?.mountPath);
    const forceRemount = Boolean(opts?.forceRemount);
    const silentOnly = Boolean(opts?.silentOnly);
    const timeoutSec = clampTimeoutSec(opts?.timeoutSec ?? DRIVE_MOUNT_DEFAULT_TIMEOUT_SEC);

    const existingInFlight = this.inFlightDriveMounts.get(cleanEndpoint);
    if (existingInFlight) {
      if (silentOnly) {
        return await existingInFlight.promise;
      }
      if (!existingInFlight.silentOnly && !forceRemount && existingInFlight.mountPath === mountPath) {
        return await existingInFlight.promise;
      }
      if (existingInFlight.silentOnly) {
        const settled = await existingInFlight.promise.catch(() => null);
        if (settled?.ok && settled.status === 'mounted' && !forceRemount && settled.mountPath === mountPath) {
          return settled;
        }
      }
    }

    const runPromise = this.runDriveMountInternal(cleanEndpoint, {
      mountPath,
      forceRemount,
      timeoutSec,
      silentOnly,
    });
    const entry = { silentOnly, mountPath, promise: runPromise };
    this.inFlightDriveMounts.set(cleanEndpoint, entry);
    try {
      return await runPromise;
    } finally {
      if (this.inFlightDriveMounts.get(cleanEndpoint) === entry) {
        this.inFlightDriveMounts.delete(cleanEndpoint);
      }
    }
  }

  private async runDriveMountInternal(
    cleanEndpoint: string,
    opts: {
      mountPath: string;
      forceRemount: boolean;
      timeoutSec: number;
      silentOnly: boolean;
    }
  ): Promise<DriveMountResult> {
    const { mountPath, forceRemount, timeoutSec, silentOnly } = opts;
    const startedMs = Date.now();

    if (silentOnly) {
      const existingPending = Array.from(this.pendingDriveMounts.values()).find(
        (p) => p.endpoint === cleanEndpoint
      );
      if (existingPending) {
        return {
          ok: false,
          status: 'auth_required',
          endpoint: cleanEndpoint,
          accountId: existingPending.accountId,
          ...(existingPending.accountEmail ? { accountEmail: existingPending.accountEmail } : {}),
          mountPath: existingPending.mountPath,
          message: '该实例已有待确认的 Google Drive 授权会话，已跳过静默自动挂载。',
          durationMs: Date.now() - startedMs,
        };
      }
      const existingSession = await this.store.getRuntimeSession(cleanEndpoint).catch(() => null);
      if (!forceRemount && existingSession?.driveMounted) {
        const existingPath = existingSession.driveMountPath || '/content/drive';
        if (existingPath === mountPath) {
          const acctMeta = await this.store.getAccountMeta(existingSession.accountId).catch(() => null);
          const acctEmail =
            acctMeta?.email && acctMeta.email.includes('@') && !acctMeta.email.includes(' ')
              ? acctMeta.email.trim()
              : undefined;
          return {
            ok: true,
            status: 'mounted',
            alreadyMounted: true,
            endpoint: cleanEndpoint,
            accountId: existingSession.accountId,
            ...(acctEmail ? { accountEmail: acctEmail } : {}),
            mountPath: existingPath,
            message: `Google Drive 已挂载在 ${existingPath}（复用现有挂载）`,
            durationMs: Date.now() - startedMs,
          };
        }
      }
    } else {
      await this.cancelPendingDriveMountsForEndpoint(cleanEndpoint);
    }

    let preCheckedProbe: DrivePropagationDryRunResult | null = null;
    if (silentOnly) {
      const preTarget = await this.resolveRuntimeTarget(cleanEndpoint);
      const preAcctMeta = await this.store.getAccountMeta(preTarget.accountId).catch(() => null);
      const preAcctEmail =
        preAcctMeta?.email && preAcctMeta.email.includes('@') && !preAcctMeta.email.includes(' ')
          ? preAcctMeta.email.trim()
          : undefined;
      await this.persistDriveAutoMountStatusIfPresent(cleanEndpoint, preTarget.accountId, 'mounting');

      const preProbe = await this.api.probeDriveCredentialPropagation(
        preTarget.accountId,
        preTarget.endpoint,
        { accountEmail: preAcctEmail }
      );
      const preSecrets = await this.getSecretsForScrub([
        preTarget.proxyToken,
        ...(preProbe.xsrfToken ? [preProbe.xsrfToken] : []),
      ]);

      if (!preProbe.ok) {
        const cleanErr = scrubSecretsFromText(
          preProbe.error || 'Google Drive 静默自动挂载探测失败',
          preSecrets
        );
        await this.persistDriveAutoMountStatusIfPresent(
          cleanEndpoint,
          preTarget.accountId,
          'failed',
          cleanErr
        );
        return {
          ok: false,
          status: 'failed',
          endpoint: preTarget.endpoint,
          accountId: preTarget.accountId,
          ...(preAcctEmail ? { accountEmail: preAcctEmail } : {}),
          mountPath,
          error: cleanErr,
          message: cleanErr,
          durationMs: Date.now() - startedMs,
        };
      }

      if (!preProbe.authorized) {
        const skipMsg = preAcctEmail
          ? `账号「${preAcctEmail}」尚未完成 Google Drive 首次授权，已跳过静默自动挂载；请点击卡上的「挂载 Drive」或调用 colab_mount_drive 完成一次授权。`
          : '该账号尚未完成 Google Drive 首次授权，已跳过静默自动挂载；请点击卡上的「挂载 Drive」或调用 colab_mount_drive 完成一次授权。';
        await this.persistDriveAutoMountStatusIfPresent(
          cleanEndpoint,
          preTarget.accountId,
          'auth_required',
          skipMsg
        );
        return {
          ok: false,
          status: 'auth_required',
          endpoint: preTarget.endpoint,
          accountId: preTarget.accountId,
          ...(preAcctEmail ? { accountEmail: preAcctEmail } : {}),
          mountPath,
          message: skipMsg,
          durationMs: Date.now() - startedMs,
        };
      }

      preCheckedProbe = preProbe;
    }

    const kernelId = await this.ensureKernel(cleanEndpoint, 'shell');
    const code = buildDriveMountPythonCode(mountPath, forceRemount);

    return this.withAuthRetry(cleanEndpoint, async (target) => {
      const accountMeta = await this.store.getAccountMeta(target.accountId).catch(() => null);
      const accountEmail =
        accountMeta?.email && accountMeta.email.includes('@') && !accountMeta.email.includes(' ')
          ? accountMeta.email.trim()
          : undefined;
      const proxyConfig = await this.store.getConfig();
      const proxySel = selectProxyDispatcher(proxyConfig, target.accountId);
      const sessionId = crypto.randomUUID();
      const msgId = crypto.randomUUID();
      const baseSecrets = await this.getSecretsForScrub([
        target.proxyToken,
        ...(preCheckedProbe?.xsrfToken ? [preCheckedProbe.xsrfToken] : []),
      ]);

      const urlObj = new URL(target.proxyUrl.replace(/\/+$/, ''));
      urlObj.protocol = urlObj.protocol === 'http:' ? 'ws:' : 'wss:';
      const basePath = urlObj.pathname.replace(/\/+$/, '');
      urlObj.pathname = `${basePath}/api/kernels/${encodeURIComponent(kernelId)}/channels`;
      urlObj.searchParams.set('session_id', sessionId);

      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      const extraSecrets: string[] = [];
      const handledColabMsgIds = new Set<string>();
      let preCheckedConsumed = false;
      let errorName: string | undefined;
      let errorValue: string | undefined;
      let propagationError: string | undefined;
      let gotReply = false;
      let gotIdle = false;
      let opened = false;
      let completionSettled = false;
      let initialSettled = false;
      let pendingAuthSessionId: string | null = null;
      let ws: UndiciWebSocket | null = null;
      let execTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let idleGraceTimer: ReturnType<typeof setTimeout> | null = null;

      let resolveInitial!: (res: DriveMountResult) => void;
      let rejectInitial!: (err: Error) => void;
      const initialPromise = new Promise<DriveMountResult>((resolve, reject) => {
        resolveInitial = resolve;
        rejectInitial = reject;
      });

      let resolveCompletion!: (res: DriveMountResult) => void;
      const completionPromise = new Promise<DriveMountResult>((resolve) => {
        resolveCompletion = resolve;
      });

      const getAllSecrets = () => [...baseSecrets, ...extraSecrets].filter(Boolean);

      const clearExecTimers = () => {
        if (execTimeoutTimer) {
          clearTimeout(execTimeoutTimer);
          execTimeoutTimer = null;
        }
        if (idleGraceTimer) {
          clearTimeout(idleGraceTimer);
          idleGraceTimer = null;
        }
      };

      const closeWs = () => {
        if (!ws) return;
        try {
          if (ws.readyState === UndiciWebSocket.OPEN || ws.readyState === UndiciWebSocket.CONNECTING) {
            ws.close(1000, 'done');
          }
        } catch {
          // ignore close errors
        }
      };

      const sendColabReplyFrame = (
        incomingHeader: Record<string, unknown> | undefined,
        colabMsgId: unknown
      ) => {
        if (!ws || ws.readyState !== UndiciWebSocket.OPEN) return;
        const reply = {
          header: {
            msg_id: crypto.randomUUID(),
            msg_type: 'input_reply',
            username: 'agy-colab',
            session: sessionId,
            date: new Date().toISOString(),
            version: '5.3',
          },
          parent_header: incomingHeader ?? {},
          metadata: {},
          channel: 'stdin',
          buffers: [],
          content: {
            value: {
              type: 'colab_reply',
              colab_msg_id: colabMsgId,
            },
          },
        };
        try {
          ws.send(JSON.stringify(reply));
        } catch {
          // ignore send errors on closed socket
        }
      };

      const finalizeExecution = async (
        override?: Partial<DriveMountResult> & { status?: DriveMountStatus; ok?: boolean }
      ) => {
        if (completionSettled) return;
        completionSettled = true;
        clearExecTimers();
        if (pendingAuthSessionId) {
          const pending = this.pendingDriveMounts.get(pendingAuthSessionId);
          if (pending) {
            if (pending.expiryTimer) {
              clearTimeout(pending.expiryTimer);
              pending.expiryTimer = null;
            }
            this.pendingDriveMounts.delete(pendingAuthSessionId);
          }
          pendingAuthSessionId = null;
        }
        closeWs();

        const secrets = getAllSecrets();
        const rawStdout = scrubSecretsFromText(stdoutChunks.join(''), secrets);
        const rawStderr = scrubSecretsFromText(stderrChunks.join(''), secrets);
        const { parsed, cleanedStdout } = parseDriveMountMarker(rawStdout);

        const durationMs = Date.now() - startedMs;
        if (override) {
          const cleanErr = override.error
            ? scrubSecretsFromText(override.error, secrets)
            : undefined;
          const cleanMsg = scrubSecretsFromText(
            override.message || cleanErr || 'Google Drive 挂载未完成',
            secrets
          );
          const result: DriveMountResult = {
            ok: Boolean(override.ok),
            status: override.status ?? (override.ok ? 'mounted' : 'failed'),
            endpoint: target.endpoint,
            accountId: target.accountId,
            ...(accountEmail ? { accountEmail } : {}),
            mountPath,
            ...(cleanedStdout ? { stdout: cleanedStdout } : {}),
            ...(rawStderr ? { stderr: rawStderr } : {}),
            ...(cleanErr ? { error: cleanErr } : {}),
            message: cleanMsg,
            durationMs,
          };
          if (silentOnly && (result.status === 'auth_required' || result.status === 'failed')) {
            await this.persistDriveAutoMountStatusIfPresent(
              target.endpoint,
              target.accountId,
              result.status,
              cleanMsg
            );
          }
          resolveCompletion(result);
          if (!initialSettled) {
            initialSettled = true;
            resolveInitial(result);
          }
          return;
        }

        const mountedOk =
          !errorName &&
          !propagationError &&
          (parsed ? Boolean(parsed.mounted) : /mounted at/i.test(cleanedStdout));

        if (mountedOk) {
          const resolvedMountPath = parsed?.mountPath || mountPath;
          const myDriveExists = parsed?.myDriveExists ?? true;
          const alreadyMounted = Boolean(parsed?.alreadyMounted);
          const sampleEntries = Array.isArray(parsed?.sampleEntries)
            ? parsed!.sampleEntries.filter((x): x is string => typeof x === 'string').slice(0, 8)
            : [];

          const shouldPersist = !silentOnly || Boolean(await this.store.getRuntimeSession(target.endpoint).catch(() => null));
          if (shouldPersist) {
            await this.store
              .upsertRuntimeSession(target.endpoint, {
                accountId: target.accountId,
                driveMounted: true,
                driveMountPath: resolvedMountPath,
                driveMountedAt: new Date().toISOString(),
                driveAutoMountStatus: 'mounted',
                driveAutoMountNote: '',
              })
              .catch(() => {});
          }

          const result: DriveMountResult = {
            ok: true,
            status: 'mounted',
            endpoint: target.endpoint,
            accountId: target.accountId,
            ...(accountEmail ? { accountEmail } : {}),
            mountPath: resolvedMountPath,
            alreadyMounted,
            myDriveExists,
            ...(sampleEntries.length > 0 ? { sampleEntries } : {}),
            ...(cleanedStdout ? { stdout: cleanedStdout } : {}),
            ...(rawStderr ? { stderr: rawStderr } : {}),
            message: alreadyMounted
              ? `Google Drive 已挂载在 ${resolvedMountPath}（复用现有挂载）`
              : `Google Drive 已成功挂载至 ${resolvedMountPath}`,
            durationMs,
          };
          resolveCompletion(result);
          if (!initialSettled) {
            initialSettled = true;
            resolveInitial(result);
          }
          return;
        }

        const kernelErrText = errorName
          ? `${errorName}${errorValue ? `: ${errorValue}` : ''}`
          : '';
        const combinedError = scrubSecretsFromText(
          propagationError ||
            kernelErrText ||
            rawStderr ||
            'Google Drive 挂载未能确认成功，请检查内核输出后重试。',
          secrets
        );
        const result: DriveMountResult = {
          ok: false,
          status: 'failed',
          endpoint: target.endpoint,
          accountId: target.accountId,
          ...(accountEmail ? { accountEmail } : {}),
          mountPath,
          ...(cleanedStdout ? { stdout: cleanedStdout } : {}),
          ...(rawStderr ? { stderr: rawStderr } : {}),
          error: combinedError,
          message: combinedError,
          durationMs,
        };
        if (silentOnly) {
          await this.persistDriveAutoMountStatusIfPresent(
            target.endpoint,
            target.accountId,
            'failed',
            combinedError
          );
        }
        resolveCompletion(result);
        if (!initialSettled) {
          initialSettled = true;
          resolveInitial(result);
        }
      };

      const failHandshakeOrSocket = (err: Error) => {
        if (!opened) {
          completionSettled = true;
          clearExecTimers();
          closeWs();
          if (!initialSettled) {
            initialSettled = true;
            rejectInitial(err);
          }
          resolveCompletion({
            ok: false,
            status: 'failed',
            endpoint: target.endpoint,
            accountId: target.accountId,
            ...(accountEmail ? { accountEmail } : {}),
            mountPath,
            error: err.message,
            message: err.message,
            durationMs: Date.now() - startedMs,
          });
          return;
        }
        void finalizeExecution({
          ok: false,
          status: 'failed',
          error: err.message,
          message: err.message,
        });
      };

      const armExecTimeout = (sec: number) => {
        if (execTimeoutTimer) clearTimeout(execTimeoutTimer);
        execTimeoutTimer = setTimeout(() => {
          void this.runtimeHttpRequest(
            target,
            `/api/kernels/${encodeURIComponent(kernelId)}/interrupt`,
            { method: 'POST', timeoutMs: 5_000, proxyConfig }
          ).catch(() => {});
          void finalizeExecution({
            ok: false,
            status: 'failed',
            error: `Google Drive 挂载超时 (${sec}s)`,
            message: `Google Drive 挂载超时 (${sec}s)`,
          });
        }, sec * 1000);
        execTimeoutTimer.unref?.();
      };

      const headers = this.buildRuntimeHeaders(target.proxyToken);
      const WsCtor = this.webSocketCtor;
      ws = new WsCtor(urlObj.toString(), {
        headers,
        ...(proxySel ? { dispatcher: proxySel.dispatcher } : {}),
      });

      armExecTimeout(timeoutSec);

      ws.addEventListener('open', () => {
        opened = true;
        const frame = {
          header: {
            msg_id: msgId,
            msg_type: 'execute_request',
            username: 'agy-colab',
            session: sessionId,
            date: new Date().toISOString(),
            version: '5.3',
          },
          parent_header: {},
          metadata: {},
          channel: 'shell',
          buffers: [],
          content: {
            code,
            silent: false,
            store_history: false,
            user_expressions: {},
            allow_stdin: true,
            stop_on_error: true,
          },
        };
        try {
          ws!.send(JSON.stringify(frame));
        } catch (err) {
          failHandshakeOrSocket(err instanceof Error ? err : new Error(String(err)));
        }
      });

      ws.addEventListener('message', (event) => {
        void (async () => {
          const rawText = await decodeWsData(event.data);
          let msg: {
            msg_type?: string;
            header?: Record<string, unknown> & { msg_type?: string };
            parent_header?: { msg_id?: string };
            metadata?: Record<string, unknown>;
            content?: Record<string, unknown>;
          };
          try {
            msg = JSON.parse(rawText);
          } catch {
            return;
          }

          const msgType = msg.msg_type || msg.header?.msg_type || '';
          const content = msg.content || {};

          // Intercept Colab DriveFS credential propagation requests before parent_header filtering
          if (msgType === 'colab_request') {
            const reqObj = content.request as Record<string, unknown> | undefined;
            if (reqObj?.authType === 'dfs_ephemeral') {
              const colabMsgId = msg.metadata?.colab_msg_id;
              const dedupeKey = String(colabMsgId ?? 'dfs_ephemeral');
              if (handledColabMsgIds.has(dedupeKey)) return;
              handledColabMsgIds.add(dedupeKey);

              const probe =
                preCheckedProbe && !preCheckedConsumed
                  ? ((preCheckedConsumed = true), preCheckedProbe)
                  : await this.api.probeDriveCredentialPropagation(
                      target.accountId,
                      target.endpoint,
                      { accountEmail }
                    );
              if (probe.xsrfToken) {
                extraSecrets.push(probe.xsrfToken);
              }

              if (!probe.ok) {
                propagationError = probe.error || 'Google Drive 凭据传播探测失败';
                sendColabReplyFrame(msg.header, colabMsgId);
                return;
              }

              if (probe.authorized) {
                const applied = await this.api.applyDriveCredentialPropagation(
                  target.accountId,
                  target.endpoint,
                  { xsrfToken: probe.xsrfToken, accountEmail }
                );
                if (!applied.ok) {
                  propagationError = applied.error || 'Google Drive 凭据传播失败';
                }
                sendColabReplyFrame(msg.header, colabMsgId);
                return;
              }

              if (probe.unauthorizedRedirectUri) {
                if (silentOnly) {
                  const skipMsg = accountEmail
                    ? `账号「${accountEmail}」尚未完成 Google Drive 首次授权，已跳过静默自动挂载；请点击卡上的「挂载 Drive」或调用 colab_mount_drive 完成一次授权。`
                    : '该账号尚未完成 Google Drive 首次授权，已跳过静默自动挂载；请点击卡上的「挂载 Drive」或调用 colab_mount_drive 完成一次授权。';
                  sendColabReplyFrame(msg.header, colabMsgId);
                  void this.runtimeHttpRequest(
                    target,
                    `/api/kernels/${encodeURIComponent(kernelId)}/interrupt`,
                    { method: 'POST', timeoutMs: 5_000, proxyConfig }
                  ).catch(() => {});
                  void finalizeExecution({
                    ok: false,
                    status: 'auth_required',
                    message: skipMsg,
                  });
                  return;
                }
                if (completionSettled || !ws || ws.readyState !== UndiciWebSocket.OPEN) {
                  return;
                }
                clearExecTimers();
                const authSessionId = crypto.randomUUID();
                const createdAtMs = Date.now();
                const expiresAtMs = createdAtMs + DRIVE_MOUNT_AUTH_TTL_MS;
                pendingAuthSessionId = authSessionId;

                const abortAndClose = (reasonMessage: string, interruptKernel = false) => {
                  sendColabReplyFrame(msg.header, colabMsgId);
                  if (interruptKernel) {
                    void this.runtimeHttpRequest(
                      target,
                      `/api/kernels/${encodeURIComponent(kernelId)}/interrupt`,
                      { method: 'POST', timeoutMs: 5_000, proxyConfig }
                    ).catch(() => {});
                  }
                  void finalizeExecution({
                    ok: false,
                    status: 'cancelled',
                    message: reasonMessage,
                    error: reasonMessage,
                  });
                };

                const expiryTimer = setTimeout(() => {
                  const existing = this.pendingDriveMounts.get(authSessionId);
                  if (!existing) return;
                  this.pendingDriveMounts.delete(authSessionId);
                  existing.expiryTimer = null;
                  abortAndClose('Google Drive 授权等待已超时（8 分钟），请重新发起挂载。', true);
                }, DRIVE_MOUNT_AUTH_TTL_MS);
                expiryTimer.unref?.();

                this.pendingDriveMounts.set(authSessionId, {
                  id: authSessionId,
                  endpoint: target.endpoint,
                  accountId: target.accountId,
                  accountEmail,
                  mountPath,
                  kernelId,
                  ws,
                  xsrfToken: probe.xsrfToken,
                  authUrl: probe.unauthorizedRedirectUri,
                  createdAtMs,
                  expiresAtMs,
                  confirming: false,
                  expiryTimer,
                  completionPromise,
                  isSettled: () => completionSettled,
                  sendColabReply: () => sendColabReplyFrame(msg.header, colabMsgId),
                  armCompletionTimeout: (sec: number) => armExecTimeout(sec),
                  abortAndClose,
                });

                if (!initialSettled) {
                  initialSettled = true;
                  const acctHint = accountEmail
                    ? `请务必使用「${accountEmail}」在浏览器完成 Google Drive 授权（多账号浏览器建议使用无痕窗口），然后点击确认继续挂载。`
                    : '请在浏览器中打开授权链接并同意 Google Drive 访问，然后点击确认继续挂载。';
                  resolveInitial({
                    ok: true,
                    status: 'auth_required',
                    endpoint: target.endpoint,
                    accountId: target.accountId,
                    ...(accountEmail ? { accountEmail } : {}),
                    mountPath,
                    authSessionId,
                    authUrl: probe.unauthorizedRedirectUri,
                    expiresInSec: Math.round(DRIVE_MOUNT_AUTH_TTL_MS / 1000),
                    message: acctHint,
                    durationMs: Date.now() - startedMs,
                  });
                }
                return;
              }

              propagationError = probe.error || '未能获取 Google Drive 授权跳转链接';
              sendColabReplyFrame(msg.header, colabMsgId);
              return;
            }
          }

          if (msg.parent_header?.msg_id !== msgId) return;

          if (msgType === 'stream') {
            const name = String(content.name || 'stdout');
            const txt = String(content.text || '');
            if (name === 'stderr') stderrChunks.push(txt);
            else stdoutChunks.push(txt);
          } else if (msgType === 'error') {
            errorName = typeof content.ename === 'string' ? content.ename : 'ExecutionError';
            errorValue = typeof content.evalue === 'string' ? content.evalue : '';
          } else if (msgType === 'execute_reply') {
            gotReply = true;
            if (content.status === 'error' && !errorName) {
              errorName = typeof content.ename === 'string' ? content.ename : 'ExecutionError';
              errorValue = typeof content.evalue === 'string' ? content.evalue : '';
            }
            if (gotIdle) {
              void finalizeExecution();
            } else if (!idleGraceTimer) {
              idleGraceTimer = setTimeout(() => {
                void finalizeExecution();
              }, 180);
              idleGraceTimer.unref?.();
            }
          } else if (msgType === 'status') {
            if (content.execution_state === 'idle') {
              gotIdle = true;
              if (gotReply) {
                void finalizeExecution();
              }
            }
          }
        })();
      });

      ws.addEventListener('error', (event) => {
        const anyEv = event as { message?: string; error?: unknown };
        const raw =
          (anyEv.error instanceof Error ? anyEv.error.message : anyEv.message) ||
          'WebSocket 通道连接异常';
        const cleanMsg = scrubSecretsFromText(raw, getAllSecrets());
        if (!opened) {
          failHandshakeOrSocket(new WsAuthError(cleanMsg, undefined, true));
        } else if (!completionSettled) {
          failHandshakeOrSocket(new Error(cleanMsg));
        }
      });

      ws.addEventListener('close', (event) => {
        if (completionSettled) return;
        if (!opened) {
          failHandshakeOrSocket(new WsAuthError(`WebSocket 握手关闭 (code=${event.code})`, undefined, true));
        } else if (gotReply) {
          void finalizeExecution();
        } else {
          failHandshakeOrSocket(new Error(`Jupyter Kernel 连接意外关闭 (code=${event.code})`));
        }
      });

      return await initialPromise;
    });
  }

  async confirmDriveMount(
    authSessionId: string,
    opts?: { timeoutSec?: number }
  ): Promise<DriveMountResult> {
    const cleanId = (authSessionId || '').trim();
    const startedMs = Date.now();
    const pending = this.pendingDriveMounts.get(cleanId);
    if (!pending) {
      return {
        ok: false,
        status: 'failed',
        endpoint: '',
        accountId: '',
        mountPath: '/content/drive',
        error: '挂载授权会话不存在或已过期，请重新发起 Google Drive 挂载。',
        message: '挂载授权会话不存在或已过期，请重新发起 Google Drive 挂载。',
        durationMs: Date.now() - startedMs,
      };
    }

    if (pending.confirming) {
      return {
        ok: false,
        status: 'auth_required',
        retryable: true,
        endpoint: pending.endpoint,
        accountId: pending.accountId,
        ...(pending.accountEmail ? { accountEmail: pending.accountEmail } : {}),
        mountPath: pending.mountPath,
        authSessionId: pending.id,
        authUrl: pending.authUrl,
        expiresInSec: Math.max(1, Math.round((pending.expiresAtMs - Date.now()) / 1000)),
        error: '该挂载会话正在确认中，请稍候片刻。',
        message: '该挂载会话正在确认中，请稍候片刻。',
        durationMs: Date.now() - startedMs,
      };
    }

    if (pending.isSettled() || pending.ws.readyState !== UndiciWebSocket.OPEN) {
      this.pendingDriveMounts.delete(cleanId);
      if (pending.expiryTimer) {
        clearTimeout(pending.expiryTimer);
        pending.expiryTimer = null;
      }
      return {
        ok: false,
        status: 'failed',
        endpoint: pending.endpoint,
        accountId: pending.accountId,
        ...(pending.accountEmail ? { accountEmail: pending.accountEmail } : {}),
        mountPath: pending.mountPath,
        error: '等待浏览器授权期间内核连接已断开，请重新发起 Google Drive 挂载。',
        message: '等待浏览器授权期间内核连接已断开，请重新发起 Google Drive 挂载。',
        durationMs: Date.now() - startedMs,
      };
    }

    pending.confirming = true;
    try {
      const applied = await this.api.applyDriveCredentialPropagation(
        pending.accountId,
        pending.endpoint,
        {
          xsrfToken: pending.xsrfToken,
          accountEmail: pending.accountEmail,
        }
      );

      if (!applied.ok) {
        const canRetry =
          (applied.status === 400 || applied.status === 403) &&
          !pending.isSettled() &&
          pending.ws.readyState === UndiciWebSocket.OPEN &&
          Date.now() < pending.expiresAtMs;
        if (canRetry) {
          const msg =
            applied.error ||
            'Google Drive 授权校验未通过，请确认在浏览器中使用正确账号同意授权后再点确认。';
          return {
            ok: false,
            status: 'auth_required',
            retryable: true,
            endpoint: pending.endpoint,
            accountId: pending.accountId,
            ...(pending.accountEmail ? { accountEmail: pending.accountEmail } : {}),
            mountPath: pending.mountPath,
            authSessionId: pending.id,
            authUrl: pending.authUrl,
            expiresInSec: Math.max(1, Math.round((pending.expiresAtMs - Date.now()) / 1000)),
            error: msg,
            message: msg,
            durationMs: Date.now() - startedMs,
          };
        }

        this.pendingDriveMounts.delete(cleanId);
        if (pending.expiryTimer) {
          clearTimeout(pending.expiryTimer);
          pending.expiryTimer = null;
        }
        pending.abortAndClose(applied.error || 'Google Drive 凭据传播失败', false);
        return {
          ok: false,
          status: 'failed',
          endpoint: pending.endpoint,
          accountId: pending.accountId,
          ...(pending.accountEmail ? { accountEmail: pending.accountEmail } : {}),
          mountPath: pending.mountPath,
          error: applied.error || 'Google Drive 凭据传播失败',
          message: applied.error || 'Google Drive 凭据传播失败',
          durationMs: Date.now() - startedMs,
        };
      }

      // Propagation succeeded — remove pending entry, unblock kernel, and wait for mount completion
      this.pendingDriveMounts.delete(cleanId);
      if (pending.expiryTimer) {
        clearTimeout(pending.expiryTimer);
        pending.expiryTimer = null;
      }
      pending.armCompletionTimeout(clampTimeoutSec(opts?.timeoutSec ?? DRIVE_MOUNT_DEFAULT_TIMEOUT_SEC));
      pending.sendColabReply();
      return await pending.completionPromise;
    } finally {
      pending.confirming = false;
    }
  }

  async cancelDriveMount(authSessionId: string): Promise<DriveMountResult> {
    const cleanId = (authSessionId || '').trim();
    const startedMs = Date.now();
    const pending = this.pendingDriveMounts.get(cleanId);
    if (!pending) {
      return {
        ok: true,
        status: 'cancelled',
        endpoint: '',
        accountId: '',
        mountPath: '/content/drive',
        message: 'Google Drive 挂载会话已取消或已结束。',
        durationMs: Date.now() - startedMs,
      };
    }

    this.pendingDriveMounts.delete(cleanId);
    if (pending.expiryTimer) {
      clearTimeout(pending.expiryTimer);
      pending.expiryTimer = null;
    }
    pending.abortAndClose('已取消 Google Drive 挂载。', true);
    return {
      ok: true,
      status: 'cancelled',
      endpoint: pending.endpoint,
      accountId: pending.accountId,
      ...(pending.accountEmail ? { accountEmail: pending.accountEmail } : {}),
      mountPath: pending.mountPath,
      message: '已取消 Google Drive 挂载。',
      durationMs: Date.now() - startedMs,
    };
  }

  async inspectRuntimeForKeepAlive(
    endpoint: string,
    signal?: AbortSignal
  ): Promise<KeepAliveKernelInspection> {
    const cleanEndpoint = endpoint.trim();
    const session = cleanEndpoint ? await this.store.getRuntimeSession(cleanEndpoint).catch(() => null) : null;
    const hasShellKernel = Boolean(session?.shellKernelId);
    if (!cleanEndpoint) {
      return { resources: null, kernels: null, hasShellKernel, proxyReady: false };
    }

    try {
      let target = await this.resolveRuntimeTarget(cleanEndpoint);
      const proxyConfig = await this.store.getConfig();
      const probeOpts = {
        signal,
        accountId: target.accountId,
        ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
      };
      let [resources, kernels] = await Promise.all([
        fetchRuntimeResources(target.proxyUrl, target.proxyToken, proxyConfig, probeOpts),
        fetchRuntimeKernels(target.proxyUrl, target.proxyToken, proxyConfig, probeOpts),
      ]);
      if (resources === null && kernels === null && !signal?.aborted) {
        target = await this.resolveRuntimeTarget(cleanEndpoint, { forceRefresh: true });
        [resources, kernels] = await Promise.all([
          fetchRuntimeResources(target.proxyUrl, target.proxyToken, proxyConfig, probeOpts),
          fetchRuntimeKernels(target.proxyUrl, target.proxyToken, proxyConfig, probeOpts),
        ]);
      }
      return {
        resources,
        kernels,
        hasShellKernel: Boolean(hasShellKernel || target.shellKernelId),
        proxyReady: true,
      };
    } catch {
      return { resources: null, kernels: null, hasShellKernel, proxyReady: false };
    }
  }

  async runShellKeepAlive(
    endpoint: string,
    mode: 'noop' | 'probe'
  ): Promise<{ ok: boolean; active?: boolean; error?: string }> {
    const shellKernelId = await this.ensureKernel(endpoint, 'shell');
    if (mode === 'noop') {
      const res = await this.executeWithKernelRecovery(
        endpoint,
        'shell',
        shellKernelId,
        'pass # agy-colab keepalive noop',
        { timeoutSec: 12, maxOutputChars: 1024 }
      );
      return {
        ok: res.ok,
        ...(res.ok ? { active: true } : { error: res.errorValue || res.stderr || 'Kernel noop failed' }),
      };
    }

    const res = await this.executeWithKernelRecovery(
      endpoint,
      'shell',
      shellKernelId,
      REMOTE_ACTIVE_PROBE_PYTHON,
      {
        timeoutSec: 15,
        maxOutputChars: 4096,
      }
    );
    if (!res.ok) {
      return {
        ok: false,
        error: res.errorValue || res.stderr || 'Kernel probe failed',
      };
    }
    if (res.stdout.includes('__AGY_KA__:ACTIVE')) {
      return { ok: true, active: true };
    }
    if (res.stdout.includes('__AGY_KA__:IDLE')) {
      return { ok: true, active: false };
    }
    return {
      ok: false,
      error: 'Kernel probe output missing status marker',
    };
  }
}
