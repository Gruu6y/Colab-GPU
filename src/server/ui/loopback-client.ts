import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePluginVersionOnDisk } from '../colab/keepalive-daemon.js';
import { isPidAlive, withFileLock } from '../state/file-lock.js';
import { PluginStore, probeTcpPort } from '../state/store.js';

const MODULE_ENTRY_PATH = fileURLToPath(import.meta.url);
const MODULE_DIR = path.dirname(MODULE_ENTRY_PATH);

export const UI_CONSOLE_STATE_FILENAME = 'ui-console.json';
export const UI_CONSOLE_LOCK_FILENAME = 'ui-console.lock';
export const LOOPBACK_HOST = '127.0.0.1' as const;
export const LOOPBACK_COOKIE_NAME = 'agy_colab_sid';
export const LOOPBACK_NONCE_TTL_MS = 60_000;
export const LOOPBACK_MAX_PENDING_NONCES = 32;
export const LOOPBACK_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const LOOPBACK_MAX_SESSIONS = 64;
export const LOOPBACK_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const LOOPBACK_DEFAULT_IDLE_TIMEOUT_SEC = 1800;
export const LOOPBACK_INTERNAL_RPC_TIMEOUT_MS = 1500;
export const LOOPBACK_SPAWN_WAIT_TIMEOUT_MS = 5000;
export const LOOPBACK_TOOL_CALL_TIMEOUT_MS = 330_000;

export const LOOPBACK_CSP_HEADER =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

export interface PersistedUiConsoleInfo {
  pid: number;
  port: number;
  adminSecret: string;
  pluginVersion: string;
  startedAt: string;
  platform: NodeJS.Platform;
}

export interface LoopbackUiStatus {
  running: boolean;
  stale: boolean;
  pid: number | null;
  port: number | null;
  baseUrl: string | null;
  pluginVersion: string | null;
  startedAt: string | null;
  platform: NodeJS.Platform | null;
}

export interface StopLoopbackUiDaemonResult {
  stopped: boolean;
  alreadyStopped: boolean;
  previousPid: number | null;
  previousPort: number | null;
}

export interface EnsureLoopbackUiConsoleResult {
  reused: boolean;
  started: boolean;
  inProcess: boolean;
  port: number;
  pid: number | null;
  baseUrl: string;
  nonce: string;
  pluginVersion: string;
}

export interface OpenLoopbackUiPanelResult {
  port: number;
  baseUrl: string;
  openedBrowser: boolean;
  pid: number | null;
}

export interface InProcessLoopbackFallbackHandle {
  port: number;
  pid: number;
  baseUrl: string;
  pluginVersion: string;
  mintNonce(): string;
  isClosed(): boolean;
  close(reason?: string): Promise<void>;
}

export interface EnsureLoopbackUiConsoleBaseOptions {
  store: PluginStore;
  colabRunScriptPath?: string;
  pluginVersion?: string;
  pluginRoot?: string;
  port?: number;
  idleTimeoutSec?: number;
  nowFn?: () => number;
  isPidAliveFn?: (pid: number) => boolean;
  spawnFn?: typeof spawn;
  startInProcessFallback?: (params: {
    requestedPort: number;
    pluginRoot: string;
    expectedVersion: string;
  }) => Promise<InProcessLoopbackFallbackHandle>;
}

const inProcessFallbackServers = new Map<string, InProcessLoopbackFallbackHandle>();

export function normalizeDirKey(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function registerInProcessFallbackServer(
  dataDir: string,
  handle: InProcessLoopbackFallbackHandle
): void {
  inProcessFallbackServers.set(normalizeDirKey(dataDir), handle);
}

export function unregisterInProcessFallbackServer(dataDir: string, port: number): void {
  const key = normalizeDirKey(dataDir);
  if (inProcessFallbackServers.get(key)?.port === port) {
    inProcessFallbackServers.delete(key);
  }
}

export async function closeInProcessLoopbackUiServers(): Promise<void> {
  const servers = Array.from(inProcessFallbackServers.values());
  inProcessFallbackServers.clear();
  await Promise.allSettled(servers.map((s) => s.close('process_shutdown')));
}

export function getUiConsoleStatePath(dataDir: string): string {
  return path.join(dataDir, UI_CONSOLE_STATE_FILENAME);
}

export function getUiConsoleLockPath(dataDir: string): string {
  return path.join(dataDir, '.locks', UI_CONSOLE_LOCK_FILENAME);
}

export function readUiConsoleInfo(dataDir: string): PersistedUiConsoleInfo | null {
  const filePath = getUiConsoleStatePath(dataDir);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedUiConsoleInfo>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.port !== 'number' ||
      !Number.isInteger(parsed.port) ||
      parsed.port <= 0 ||
      parsed.port > 65535 ||
      typeof parsed.adminSecret !== 'string' ||
      parsed.adminSecret.length < 16
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      port: parsed.port,
      adminSecret: parsed.adminSecret,
      pluginVersion: typeof parsed.pluginVersion === 'string' ? parsed.pluginVersion : '',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      platform: (parsed.platform as NodeJS.Platform) || process.platform,
    };
  } catch {
    return null;
  }
}

export function removeUiConsoleInfoIfOwned(
  dataDir: string,
  expectedPid: number,
  expectedPort?: number
): void {
  const filePath = getUiConsoleStatePath(dataDir);
  try {
    const info = readUiConsoleInfo(dataDir);
    if (!info) return;
    if (info.pid !== expectedPid) return;
    if (expectedPort !== undefined && info.port !== expectedPort) return;
    fs.unlinkSync(filePath);
  } catch {
    // ignore ENOENT or cleanup race
  }
}

export function callInternalLoopbackApi<T extends Record<string, unknown>>(params: {
  port: number;
  apiPath: string;
  adminSecret: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; status: number; data: T | null }> {
  const timeoutMs = Math.max(200, params.timeoutMs ?? LOOPBACK_INTERNAL_RPC_TIMEOUT_MS);
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: { ok: boolean; status: number; data: T | null }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request(
      {
        host: LOOPBACK_HOST,
        port: params.port,
        path: params.apiPath,
        method: 'POST',
        headers: {
          Host: `${LOOPBACK_HOST}:${params.port}`,
          'X-Agy-Internal-Secret': params.adminSecret,
          'Content-Length': '0',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString('utf8').trim();
          let data: T | null = null;
          if (text) {
            try {
              const parsed = JSON.parse(text) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                data = parsed as T;
              }
            } catch {
              data = null;
            }
          }
          done({ ok: status >= 200 && status < 300, status, data });
        });
        res.on('error', () => done({ ok: false, status: 0, data: null }));
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Internal loopback RPC timeout'));
      done({ ok: false, status: 0, data: null });
    });
    req.on('error', () => done({ ok: false, status: 0, data: null }));
    req.end();
  });
}

export function tryOpenSystemBrowser(
  rawUrl: string,
  options?: { spawnFn?: typeof spawn }
): boolean {
  if (!options?.spawnFn && process.env.AGY_COLAB_NO_BROWSER === '1') {
    return false;
  }
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    return false;
  }
  let safeUrl: string;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    safeUrl = parsed.toString();
  } catch {
    return false;
  }

  if (
    !options?.spawnFn &&
    process.platform === 'linux' &&
    !process.env.DISPLAY &&
    !process.env.WAYLAND_DISPLAY &&
    !process.env.WSL_DISTRO_NAME &&
    !process.env.WSL_INTEROP
  ) {
    return false;
  }

  try {
    let command: string;
    let args: string[];
    if (process.platform === 'win32') {
      command = 'rundll32.exe';
      args = ['url.dll,FileProtocolHandler', safeUrl];
    } else if (process.platform === 'darwin') {
      command = 'open';
      args = [safeUrl];
    } else {
      command = 'xdg-open';
      args = [safeUrl];
    }
    const spawnFn = options?.spawnFn ?? spawn;
    const child = spawnFn(command, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
    });
    child.on?.('error', () => {
      // Ignore asynchronous spawn errors (e.g. ENOENT when xdg-open is absent)
    });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

export async function getLoopbackUiStatus(
  store: PluginStore,
  options?: {
    isPidAliveFn?: (pid: number) => boolean;
    probeTimeoutMs?: number;
  }
): Promise<LoopbackUiStatus> {
  const isPidAliveFn = options?.isPidAliveFn ?? isPidAlive;
  const info = readUiConsoleInfo(store.dataDir);
  if (!info) {
    return {
      running: false,
      stale: false,
      pid: null,
      port: null,
      baseUrl: null,
      pluginVersion: null,
      startedAt: null,
      platform: null,
    };
  }

  const alive = isPidAliveFn(info.pid);
  const reachable = alive
    ? await probeTcpPort(LOOPBACK_HOST, info.port, options?.probeTimeoutMs ?? 300)
    : false;
  const running = alive && reachable;

  return {
    running,
    stale: !running,
    pid: info.pid,
    port: info.port,
    baseUrl: running ? `http://${LOOPBACK_HOST}:${info.port}/` : null,
    pluginVersion: info.pluginVersion || null,
    startedAt: info.startedAt || null,
    platform: info.platform || null,
  };
}

export async function stopLoopbackUiDaemon(options: {
  store: PluginStore;
  timeoutMs?: number;
  isPidAliveFn?: (pid: number) => boolean;
  killFn?: (pid: number, signal?: NodeJS.Signals | number) => void;
}): Promise<StopLoopbackUiDaemonResult> {
  const { store } = options;
  const timeoutMs = Math.max(200, options.timeoutMs ?? 3000);
  const isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
  const killFn = options.killFn ?? ((pid, sig) => process.kill(pid, sig));

  const dirKey = normalizeDirKey(store.dataDir);
  const inProc = inProcessFallbackServers.get(dirKey);
  const info = readUiConsoleInfo(store.dataDir);

  if (!info && inProc && !inProc.isClosed()) {
    const prevPort = inProc.port;
    await inProc.close('stop_requested');
    return {
      stopped: true,
      alreadyStopped: false,
      previousPid: process.pid,
      previousPort: prevPort,
    };
  }

  if (!info) {
    return {
      stopped: true,
      alreadyStopped: true,
      previousPid: null,
      previousPort: null,
    };
  }

  if (info.pid === process.pid) {
    if (inProc && !inProc.isClosed()) {
      await inProc.close('stop_requested');
    } else {
      await callInternalLoopbackApi({
        port: info.port,
        apiPath: '/api/internal/shutdown',
        adminSecret: info.adminSecret,
        timeoutMs: LOOPBACK_INTERNAL_RPC_TIMEOUT_MS,
      });
      removeUiConsoleInfoIfOwned(store.dataDir, info.pid, info.port);
    }
    return {
      stopped: true,
      alreadyStopped: false,
      previousPid: info.pid,
      previousPort: info.port,
    };
  }

  if (!isPidAliveFn(info.pid)) {
    removeUiConsoleInfoIfOwned(store.dataDir, info.pid, info.port);
    return {
      stopped: true,
      alreadyStopped: true,
      previousPid: info.pid,
      previousPort: info.port,
    };
  }

  const rpcRes = await callInternalLoopbackApi({
    port: info.port,
    apiPath: '/api/internal/shutdown',
    adminSecret: info.adminSecret,
    timeoutMs: Math.min(LOOPBACK_INTERNAL_RPC_TIMEOUT_MS, timeoutMs),
  });

  const startMs = Date.now();
  const sigtermAtMs = startMs + (rpcRes.ok ? Math.min(1200, Math.floor(timeoutMs / 2)) : 0);
  const deadlineMs = startMs + timeoutMs;
  let sentSigterm = false;

  while (Date.now() < deadlineMs) {
    if (!isPidAliveFn(info.pid)) {
      break;
    }
    if (!sentSigterm && Date.now() >= sigtermAtMs) {
      sentSigterm = true;
      try {
        killFn(info.pid, 'SIGTERM');
      } catch {
        // Ignore ESRCH race
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  const aliveAfter = isPidAliveFn(info.pid);
  if (!aliveAfter) {
    removeUiConsoleInfoIfOwned(store.dataDir, info.pid, info.port);
  }

  return {
    stopped: !aliveAfter,
    alreadyStopped: false,
    previousPid: info.pid,
    previousPort: info.port,
  };
}

export async function ensureLoopbackUiConsole(
  options: EnsureLoopbackUiConsoleBaseOptions
): Promise<EnsureLoopbackUiConsoleResult> {
  const { store } = options;
  await store.ensureInitialized();

  const isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
  const spawnFn = options.spawnFn ?? spawn;
  const pluginRoot = options.pluginRoot ?? path.resolve(MODULE_DIR, '..');
  const expectedVersion = options.pluginVersion ?? resolvePluginVersionOnDisk(pluginRoot) ?? '1.3.4';
  const requestedPort = options.port && options.port > 0 ? options.port : 0;

  return withFileLock(
    getUiConsoleLockPath(store.dataDir),
    'ui-console',
    async () => {
      const existing = readUiConsoleInfo(store.dataDir);
      if (existing) {
        const alive = isPidAliveFn(existing.pid);
        const versionMismatch = Boolean(
          expectedVersion && existing.pluginVersion && existing.pluginVersion !== expectedVersion
        );
        const portMismatch = Boolean(requestedPort > 0 && existing.port !== requestedPort);

        if (alive && !versionMismatch && !portMismatch) {
          const minted = await callInternalLoopbackApi<{
            ok?: boolean;
            nonce?: string;
            port?: number;
            pid?: number;
            pluginVersion?: string;
          }>({
            port: existing.port,
            apiPath: '/api/internal/mint-nonce',
            adminSecret: existing.adminSecret,
            timeoutMs: LOOPBACK_INTERNAL_RPC_TIMEOUT_MS,
          });
          if (minted.ok && minted.data?.ok && typeof minted.data.nonce === 'string') {
            const port = typeof minted.data.port === 'number' ? minted.data.port : existing.port;
            const pid = typeof minted.data.pid === 'number' ? minted.data.pid : existing.pid;
            return {
              reused: true,
              started: false,
              inProcess: pid === process.pid,
              port,
              pid,
              baseUrl: `http://${LOOPBACK_HOST}:${port}/`,
              nonce: minted.data.nonce,
              pluginVersion:
                typeof minted.data.pluginVersion === 'string' && minted.data.pluginVersion
                  ? minted.data.pluginVersion
                  : existing.pluginVersion || expectedVersion,
            };
          }
        }

        if (alive) {
          await stopLoopbackUiDaemon({
            store,
            timeoutMs: 2500,
            isPidAliveFn,
          }).catch(() => {});
        } else {
          removeUiConsoleInfoIfOwned(store.dataDir, existing.pid, existing.port);
        }
      }

      const dirKey = normalizeDirKey(store.dataDir);
      const existingInProc = inProcessFallbackServers.get(dirKey);
      if (existingInProc && !existingInProc.isClosed()) {
        const versionOk = !expectedVersion || existingInProc.pluginVersion === expectedVersion;
        const portOk = requestedPort === 0 || existingInProc.port === requestedPort;
        if (versionOk && portOk) {
          const nonce = existingInProc.mintNonce();
          return {
            reused: true,
            started: false,
            inProcess: true,
            port: existingInProc.port,
            pid: existingInProc.pid,
            baseUrl: existingInProc.baseUrl,
            nonce,
            pluginVersion: existingInProc.pluginVersion,
          };
        }
        await existingInProc.close('restarting');
      }

      const scriptPath = options.colabRunScriptPath?.trim();
      if (scriptPath && fs.existsSync(scriptPath)) {
        const spawnArgs = [scriptPath, 'ui', '--daemon', '--data-dir', store.dataDir];
        if (requestedPort > 0) {
          spawnArgs.push('--port', String(requestedPort));
        }
        if (
          typeof options.idleTimeoutSec === 'number' &&
          Number.isFinite(options.idleTimeoutSec) &&
          options.idleTimeoutSec >= 0
        ) {
          spawnArgs.push('--idle-timeout', String(Math.trunc(options.idleTimeoutSec)));
        }

        const child: ChildProcess = spawnFn(process.execPath, spawnArgs, {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: {
            ...process.env,
            AGY_COLAB_DATA_DIR: store.dataDir,
          },
        });
        child.on?.('error', () => {
          // handled by startup polling timeout below
        });
        child.unref?.();

        const spawnedPid = child.pid ?? null;
        const deadlineMs = Date.now() + LOOPBACK_SPAWN_WAIT_TIMEOUT_MS;
        let childExitedEarly = false;

        while (Date.now() < deadlineMs) {
          const info = readUiConsoleInfo(store.dataDir);
          if (info && isPidAliveFn(info.pid)) {
            const minted = await callInternalLoopbackApi<{
              ok?: boolean;
              nonce?: string;
              port?: number;
              pid?: number;
              pluginVersion?: string;
            }>({
              port: info.port,
              apiPath: '/api/internal/mint-nonce',
              adminSecret: info.adminSecret,
              timeoutMs: LOOPBACK_INTERNAL_RPC_TIMEOUT_MS,
            });
            if (minted.ok && minted.data?.ok && typeof minted.data.nonce === 'string') {
              const port = typeof minted.data.port === 'number' ? minted.data.port : info.port;
              const pid = typeof minted.data.pid === 'number' ? minted.data.pid : info.pid;
              return {
                reused: false,
                started: true,
                inProcess: false,
                port,
                pid,
                baseUrl: `http://${LOOPBACK_HOST}:${port}/`,
                nonce: minted.data.nonce,
                pluginVersion:
                  typeof minted.data.pluginVersion === 'string' && minted.data.pluginVersion
                    ? minted.data.pluginVersion
                    : info.pluginVersion || expectedVersion,
              };
            }
          }

          if (spawnedPid && !isPidAliveFn(spawnedPid)) {
            if (childExitedEarly) {
              break;
            }
            childExitedEarly = true;
          }
          await new Promise((r) => setTimeout(r, 80));
        }

        throw new Error(
          '启动本地 Colab GPU 控制台守护进程超时，请尝试在终端运行 colab-run.mjs ui --foreground 排查。'
        );
      }

      if (options.startInProcessFallback) {
        const handle = await options.startInProcessFallback({
          requestedPort,
          pluginRoot,
          expectedVersion,
        });
        registerInProcessFallbackServer(store.dataDir, handle);
        const nonce = handle.mintNonce();
        return {
          reused: false,
          started: true,
          inProcess: true,
          port: handle.port,
          pid: handle.pid,
          baseUrl: handle.baseUrl,
          nonce,
          pluginVersion: handle.pluginVersion,
        };
      }

      throw new Error(
        `未找到 colab-run.mjs 入口脚本（${scriptPath || '未指定'}），请先执行 npm run build。`
      );
    },
    { staleMs: 15_000, timeoutMs: 12_000 }
  );
}

export async function openLoopbackUiPanel(
  options: EnsureLoopbackUiConsoleBaseOptions
): Promise<OpenLoopbackUiPanelResult> {
  const ensured = await ensureLoopbackUiConsole(options);
  const bootstrapUrl = `http://${LOOPBACK_HOST}:${ensured.port}/#bootstrap=${ensured.nonce}`;
  const openedBrowser =
    process.env.AGY_COLAB_NO_BROWSER === '1' ? false : tryOpenSystemBrowser(bootstrapUrl);
  // Deliberately discard nonce & bootstrapUrl; NEVER return credentials to LLM/MCP callers.
  return {
    port: ensured.port,
    baseUrl: `http://${LOOPBACK_HOST}:${ensured.port}/`,
    openedBrowser,
    pid: ensured.pid,
  };
}
