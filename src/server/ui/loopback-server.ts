import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ColabApiClient } from '../colab/api.js';
import { AuthManager } from '../colab/auth.js';
import { KeepAliveManager } from '../colab/keepalive.js';
import { ensureKeepAliveDaemon, resolvePluginVersionOnDisk } from '../colab/keepalive-daemon.js';
import { createRaceNotifier, type RaceNotifier } from '../colab/notifier.js';
import { RaceManager } from '../colab/racer.js';
import { RuntimeExecutor } from '../colab/runtime-exec.js';
import {
  globalProxyPool,
  scrubProxyCredentialsFromText,
  scrubSecretsFromText,
} from '../net/proxy-pool.js';
import { DashboardCache } from '../state/dashboard-cache.js';
import { PluginStore, writeJsonAtomic } from '../state/store.js';
import { registerAppOnlyTools } from '../tools/app-tools.js';
import { PluginUpdater } from '../updater/updater.js';
import {
  LOOPBACK_COOKIE_NAME,
  LOOPBACK_CSP_HEADER,
  LOOPBACK_DEFAULT_IDLE_TIMEOUT_SEC,
  LOOPBACK_HOST,
  LOOPBACK_INTERNAL_RPC_TIMEOUT_MS,
  LOOPBACK_MAX_BODY_BYTES,
  LOOPBACK_MAX_PENDING_NONCES,
  LOOPBACK_MAX_SESSIONS,
  LOOPBACK_NONCE_TTL_MS,
  LOOPBACK_SESSION_TTL_MS,
  LOOPBACK_SPAWN_WAIT_TIMEOUT_MS,
  LOOPBACK_TOOL_CALL_TIMEOUT_MS,
  UI_CONSOLE_LOCK_FILENAME,
  UI_CONSOLE_STATE_FILENAME,
  closeInProcessLoopbackUiServers,
  ensureLoopbackUiConsole as ensureLoopbackUiConsoleBase,
  getLoopbackUiStatus,
  getUiConsoleStatePath,
  openLoopbackUiPanel as openLoopbackUiPanelBase,
  removeUiConsoleInfoIfOwned,
  stopLoopbackUiDaemon,
  tryOpenSystemBrowser,
  unregisterInProcessFallbackServer,
  type EnsureLoopbackUiConsoleBaseOptions,
  type EnsureLoopbackUiConsoleResult,
  type LoopbackUiStatus,
  type OpenLoopbackUiPanelResult,
  type PersistedUiConsoleInfo,
  type StopLoopbackUiDaemonResult,
} from './loopback-client.js';

export {
  LOOPBACK_COOKIE_NAME,
  LOOPBACK_CSP_HEADER,
  LOOPBACK_DEFAULT_IDLE_TIMEOUT_SEC,
  LOOPBACK_HOST,
  LOOPBACK_INTERNAL_RPC_TIMEOUT_MS,
  LOOPBACK_MAX_BODY_BYTES,
  LOOPBACK_MAX_PENDING_NONCES,
  LOOPBACK_MAX_SESSIONS,
  LOOPBACK_NONCE_TTL_MS,
  LOOPBACK_SESSION_TTL_MS,
  LOOPBACK_SPAWN_WAIT_TIMEOUT_MS,
  LOOPBACK_TOOL_CALL_TIMEOUT_MS,
  UI_CONSOLE_LOCK_FILENAME,
  UI_CONSOLE_STATE_FILENAME,
  closeInProcessLoopbackUiServers,
  getLoopbackUiStatus,
  stopLoopbackUiDaemon,
  tryOpenSystemBrowser,
  type EnsureLoopbackUiConsoleResult,
  type LoopbackUiStatus,
  type OpenLoopbackUiPanelResult,
  type PersistedUiConsoleInfo,
  type StopLoopbackUiDaemonResult,
};

const APP_URI = 'ui://agy-colab/panel.html';
const MODULE_ENTRY_PATH = fileURLToPath(import.meta.url);
const MODULE_DIR = path.dirname(MODULE_ENTRY_PATH);

const APP_TOOL_NAME_RE = /^app_[a-z0-9_]+$/;

export interface ReadUiHtmlOptions {
  pluginRoot?: string;
  serverBuildId?: string;
  loopbackConsole?: boolean;
}

interface UiHtmlCacheEntry {
  htmlPath: string;
  mtimeMs: number;
  serverBuildId: string;
  loopbackConsole: boolean;
  rendered: string;
}

const uiHtmlCache = new Map<string, UiHtmlCacheEntry>();
const MAX_UI_HTML_CACHE_ENTRIES = 16;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function computeDefaultBuildId(pluginRoot?: string): string {
  const candidates: string[] = [];
  if (pluginRoot) {
    candidates.push(path.join(pluginRoot, 'dist', 'server.mjs'));
  }
  candidates.push(path.join(MODULE_DIR, 'server.mjs'), MODULE_ENTRY_PATH);
  for (const candidate of candidates) {
    try {
      return fs.statSync(candidate).mtimeMs.toString(36);
    } catch {
      // try next candidate
    }
  }
  return 'dev';
}

function resolveUiHtmlPath(pluginRoot?: string): string {
  const override = (process.env.AGY_COLAB_UI_HTML || '').trim();
  if (override && fs.existsSync(override)) {
    return override;
  }
  const candidates: string[] = [];
  if (pluginRoot) {
    candidates.push(
      path.join(pluginRoot, 'dist', 'ui', 'index.html'),
      path.join(pluginRoot, 'ui', 'index.html')
    );
  }
  candidates.push(
    path.join(MODULE_DIR, 'ui', 'index.html'),
    path.resolve(MODULE_DIR, '..', 'dist', 'ui', 'index.html'),
    path.resolve(MODULE_DIR, '..', '..', 'dist', 'ui', 'index.html'),
    path.resolve(MODULE_DIR, '..', '..', '..', 'dist', 'ui', 'index.html')
  );
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

export function readUiHtml(options?: ReadUiHtmlOptions): string {
  const loopbackConsole = Boolean(options?.loopbackConsole);
  const htmlPath = resolveUiHtmlPath(options?.pluginRoot);
  const cacheKey = `${htmlPath}\0${loopbackConsole ? '1' : '0'}`;

  let htmlMtimeMs: number;
  try {
    htmlMtimeMs = fs.statSync(htmlPath).mtimeMs;
  } catch {
    uiHtmlCache.delete(cacheKey);
    return `<!doctype html><html><body style="font-family:sans-serif;padding:24px;"><h3>agy-colab UI bundle not found</h3><p>Expected at: ${escapeHtml(htmlPath)}</p><p>Run <code>npm run build</code> to generate dist/ui/index.html.</p></body></html>`;
  }

  const serverBuildId = options?.serverBuildId ?? computeDefaultBuildId(options?.pluginRoot);
  const cached = uiHtmlCache.get(cacheKey);
  if (
    cached &&
    cached.htmlPath === htmlPath &&
    cached.mtimeMs === htmlMtimeMs &&
    cached.serverBuildId === serverBuildId &&
    cached.loopbackConsole === loopbackConsole
  ) {
    return cached.rendered;
  }

  const html = fs.readFileSync(htmlPath, 'utf8');
  const injectedScript = loopbackConsole
    ? `<script>window.__AGY_DISK_BUILD_ID__=${JSON.stringify(serverBuildId)};window.__AGY_LOOPBACK_CONSOLE__=true;</script>`
    : `<script>window.__AGY_DISK_BUILD_ID__=${JSON.stringify(serverBuildId)};</script>`;
  const headCloseIdx = html.toLowerCase().lastIndexOf('</head>');
  const rendered =
    headCloseIdx >= 0
      ? `${html.slice(0, headCloseIdx)}${injectedScript}${html.slice(headCloseIdx)}`
      : `${injectedScript}${html}`;

  if (uiHtmlCache.size >= MAX_UI_HTML_CACHE_ENTRIES) {
    const oldestKey = uiHtmlCache.keys().next().value;
    if (oldestKey !== undefined) {
      uiHtmlCache.delete(oldestKey);
    }
  }
  uiHtmlCache.set(cacheKey, {
    htmlPath,
    mtimeMs: htmlMtimeMs,
    serverBuildId,
    loopbackConsole,
    rendered,
  });
  return rendered;
}

export interface StartLoopbackUiServerOptions {
  store: PluginStore;
  port?: number;
  pluginRoot?: string;
  pluginVersion?: string;
  serverBuildId?: string;
  colabRunScriptPath?: string;
  idleTimeoutSec?: number;
  persistState?: boolean;
  startKeepAlive?: boolean;
  nowFn?: () => number;
  auth?: AuthManager;
  api?: ColabApiClient;
  cache?: DashboardCache;
  racer?: RaceManager;
  updater?: PluginUpdater;
  keepAlive?: KeepAliveManager;
  executor?: RuntimeExecutor;
  notifier?: RaceNotifier;
}

export interface LoopbackUiServerHandle {
  port: number;
  host: typeof LOOPBACK_HOST;
  baseUrl: string;
  pid: number;
  pluginVersion: string;
  adminSecret: string;
  mintNonce(): string;
  buildBootstrapUrl(nonce?: string): string;
  getLastActivityMs(): number;
  isClosed(): boolean;
  waitUntilClosed(): Promise<string>;
  close(reason?: string): Promise<void>;
}

export interface EnsureLoopbackUiConsoleOptions extends Omit<EnsureLoopbackUiConsoleBaseOptions, 'startInProcessFallback'> {
  auth?: AuthManager;
  api?: ColabApiClient;
  cache?: DashboardCache;
  racer?: RaceManager;
  updater?: PluginUpdater;
  keepAlive?: KeepAliveManager;
  executor?: RuntimeExecutor;
  notifier?: RaceNotifier;
}

export interface RunLoopbackUiServerLoopOptions extends StartLoopbackUiServerOptions {
  daemon?: boolean;
  onReady?: (handle: LoopbackUiServerHandle) => void;
}

interface SessionRecord {
  csrfToken: string;
  expiresAtMs: number;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request payload exceeds maximum allowed size (1 MiB)');
    this.name = 'PayloadTooLargeError';
  }
}

class InvalidJsonBodyError extends Error {
  constructor(message = 'Invalid JSON request body') {
    super(message);
    this.name = 'InvalidJsonBodyError';
  }
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', LOOPBACK_CSP_HEADER);
}

function scrubErrorMessage(err: unknown, extraSecrets: readonly string[] = []): string {
  const raw = err instanceof Error ? err.message : String(err || 'Internal server error');
  return scrubSecretsFromText(scrubProxyCredentialsFromText(raw), extraSecrets);
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string | string[]>,
  onFinish?: () => void
): void {
  applySecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  const payload = JSON.stringify(body);
  res.end(payload, onFinish);
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  applySecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(html);
}

function getCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

function readJsonBody(req: IncomingMessage, maxBytes = LOOPBACK_MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim()) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(new PayloadTooLargeError());
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        chunks.length = 0;
        finishError(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new InvalidJsonBodyError('JSON request body must be an object'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new InvalidJsonBodyError('Invalid JSON request body'));
      }
    });

    req.on('error', (err) => {
      finishError(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

export async function startLoopbackUiServer(
  options: StartLoopbackUiServerOptions
): Promise<LoopbackUiServerHandle> {
  const { store } = options;
  await store.ensureInitialized();
  const initialAccounts = await store.listAccounts().catch(() => []);
  globalProxyPool.setAffinityAccounts(initialAccounts.filter((a) => !a.frozen).map((a) => a.id));

  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`无效端口号: ${requestedPort}（必须为 0-65535 之间的整数）`);
  }

  const nowFn = options.nowFn ?? (() => Date.now());
  const pluginRoot = options.pluginRoot ?? path.resolve(MODULE_DIR, '..');
  const pluginVersion = options.pluginVersion ?? resolvePluginVersionOnDisk(pluginRoot) ?? '1.3.4';
  const bootServerBuildId = options.serverBuildId ?? computeDefaultBuildId(pluginRoot);
  const persistState = options.persistState !== false;
  const idleTimeoutSec =
    typeof options.idleTimeoutSec === 'number' && Number.isFinite(options.idleTimeoutSec) && options.idleTimeoutSec > 0
      ? options.idleTimeoutSec
      : 0;
  const idleTimeoutMs = idleTimeoutSec > 0 ? Math.round(idleTimeoutSec * 1000) : 0;

  const ownsAuth = !options.auth;
  const ownsApi = !options.api;
  const ownsCache = !options.cache;
  const ownsKeepAlive = !options.keepAlive;
  const ownsExecutor = !options.executor;
  const ownsRacer = !options.racer;

  const auth = options.auth ?? new AuthManager(store);
  const api = options.api ?? new ColabApiClient(store, auth);
  const cache = options.cache ?? new DashboardCache();
  const keepAlive =
    options.keepAlive ??
    new KeepAliveManager(store, api, {
      ...(options.colabRunScriptPath
        ? {
            ensureDaemonFn: async () => {
              await ensureKeepAliveDaemon({
                store,
                colabRunScriptPath: options.colabRunScriptPath!,
                pluginVersion,
              });
            },
          }
        : {}),
    });
  const executor = options.executor ?? new RuntimeExecutor(store, api, keepAlive);
  if (ownsKeepAlive) {
    keepAlive.setKernelBridge(executor);
  }
  const notifier = options.notifier ?? createRaceNotifier();
  const racer =
    options.racer ??
    new RaceManager(store, api, cache, {
      keepAlive,
      notifier,
      autoMountDriveFn: async (card) => {
        await executor.trySilentAutoMountDrive(card.endpoint);
      },
    });
  const updater =
    options.updater ??
    new PluginUpdater({
      pluginRoot,
      currentVersion: pluginVersion,
      store,
      racer,
    });

  const mcpServer = new McpServer(
    {
      name: 'agy-colab-loopback',
      version: pluginVersion,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  registerAppOnlyTools(
    mcpServer,
    APP_URI,
    store,
    auth,
    api,
    cache,
    racer,
    bootServerBuildId,
    updater,
    keepAlive,
    executor,
    notifier,
    options.colabRunScriptPath
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const inMemoryClient = new Client(
    {
      name: 'agy-colab-loopback-http',
      version: pluginVersion,
    },
    {
      capabilities: {},
    }
  );
  await mcpServer.connect(serverTransport);
  await inMemoryClient.connect(clientTransport);

  const adminSecret = crypto.randomBytes(32).toString('hex');
  const pendingNonces = new Map<string, number>();
  const sessions = new Map<string, SessionRecord>();
  let lastActivityMs = nowFn();

  const pruneExpiredNonces = (nowMs: number): void => {
    for (const [nonce, expiresAtMs] of pendingNonces.entries()) {
      if (expiresAtMs <= nowMs) {
        pendingNonces.delete(nonce);
      }
    }
  };

  const pruneExpiredSessions = (nowMs: number): void => {
    for (const [sid, session] of sessions.entries()) {
      if (session.expiresAtMs <= nowMs) {
        sessions.delete(sid);
      }
    }
  };

  const mintNonce = (): string => {
    const nowMs = nowFn();
    lastActivityMs = nowMs;
    pruneExpiredNonces(nowMs);
    while (pendingNonces.size >= LOOPBACK_MAX_PENDING_NONCES) {
      const oldest = pendingNonces.keys().next().value;
      if (oldest === undefined) break;
      pendingNonces.delete(oldest);
    }
    const nonce = crypto.randomBytes(32).toString('hex');
    pendingNonces.set(nonce, nowMs + LOOPBACK_NONCE_TTL_MS);
    return nonce;
  };

  const consumeNonce = (candidate: string, nowMs: number): boolean => {
    if (!candidate) return false;
    pruneExpiredNonces(nowMs);
    let matchedNonce: string | null = null;
    for (const nonce of pendingNonces.keys()) {
      if (timingSafeEqualStr(nonce, candidate)) {
        matchedNonce = nonce;
      }
    }
    if (!matchedNonce) return false;
    pendingNonces.delete(matchedNonce);
    return true;
  };

  const createSession = (nowMs: number): { sid: string; csrfToken: string } => {
    pruneExpiredSessions(nowMs);
    while (sessions.size >= LOOPBACK_MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
    const sid = crypto.randomBytes(32).toString('hex');
    const csrfToken = crypto.randomBytes(32).toString('hex');
    sessions.set(sid, {
      csrfToken,
      expiresAtMs: nowMs + LOOPBACK_SESSION_TTL_MS,
    });
    return { sid, csrfToken };
  };

  const validateSession = (sid: string | null, nowMs: number): SessionRecord | null => {
    if (!sid) return null;
    let matchedSid: string | null = null;
    for (const key of sessions.keys()) {
      if (timingSafeEqualStr(key, sid)) {
        matchedSid = key;
      }
    }
    if (!matchedSid) return null;
    const record = sessions.get(matchedSid);
    if (!record) return null;
    if (record.expiresAtMs <= nowMs) {
      sessions.delete(matchedSid);
      return null;
    }
    record.expiresAtMs = nowMs + LOOPBACK_SESSION_TTL_MS;
    return record;
  };

  let actualPort = 0;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let resolveClosed!: (reason: string) => void;
  const closedPromise = new Promise<string>((resolve) => {
    resolveClosed = resolve;
  });
  let idleTimer: NodeJS.Timeout | null = null;

  const hasActiveRace = (): boolean => {
    try {
      return racer.isRunning();
    } catch {
      return false;
    }
  };

  const scrubResultIfError = (result: Record<string, unknown>): Record<string, unknown> => {
    if (!result || result.isError !== true || !Array.isArray(result.content)) {
      return result;
    }
    return {
      ...result,
      content: result.content.map((item) => {
        if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
          return {
            ...item,
            text: scrubSecretsFromText(scrubProxyCredentialsFromText(item.text), [adminSecret]),
          };
        }
        return item;
      }),
    };
  };

  const httpServer = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: scrubErrorMessage(err, [adminSecret]),
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  const close = (reason = 'manual'): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      if (idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const forceTimer = setTimeout(() => {
          httpServer.closeAllConnections?.();
          done();
        }, 500);
        forceTimer.unref?.();
        httpServer.close(() => {
          clearTimeout(forceTimer);
          done();
        });
        httpServer.closeIdleConnections?.();
      });

      await Promise.allSettled([inMemoryClient.close(), mcpServer.close()]);

      try {
        if (ownsExecutor) executor.dispose();
        if (ownsKeepAlive) keepAlive.stop();
        if (ownsRacer) await racer.stopAndWait(8000);
      } catch {
        // ignore shutdown cleanup errors
      } finally {
        if (ownsApi && ownsAuth && ownsCache) {
          try {
            globalProxyPool.recycleNode();
          } catch {
            // ignore proxy pool cleanup errors
          }
        }
        if (persistState && actualPort > 0) {
          removeUiConsoleInfoIfOwned(store.dataDir, process.pid, actualPort);
        }
      }

      unregisterInProcessFallbackServer(store.dataDir, actualPort);
      resolveClosed(reason);
    })();
    return closePromise;
  };

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const expectedHost = `${LOOPBACK_HOST}:${actualPort}`;
    const expectedOrigin = `http://${LOOPBACK_HOST}:${actualPort}`;
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : '';

    if (hostHeader !== expectedHost) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host header' });
      return;
    }

    let pathname: string;
    try {
      const parsedUrl = new URL(req.url || '/', expectedOrigin);
      pathname = parsedUrl.pathname;
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid request URL' });
      return;
    }

    const method = (req.method || 'GET').toUpperCase();

    if (pathname === '/' || pathname === '/index.html') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }
      const html = readUiHtml({
        pluginRoot,
        serverBuildId: options.serverBuildId ?? computeDefaultBuildId(pluginRoot),
        loopbackConsole: true,
      });
      if (method === 'HEAD') {
        applySecurityHeaders(res);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end();
        return;
      }
      sendHtml(res, 200, html);
      return;
    }

    if (pathname === '/favicon.ico') {
      applySecurityHeaders(res);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (pathname.startsWith('/api/internal/')) {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }
      const rawSecret = req.headers['x-agy-internal-secret'];
      const secretHeader = typeof rawSecret === 'string' ? rawSecret : '';
      if (!secretHeader || !timingSafeEqualStr(secretHeader, adminSecret)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden internal request' });
        return;
      }

      if (pathname === '/api/internal/mint-nonce') {
        const nonce = mintNonce();
        sendJson(res, 200, {
          ok: true,
          nonce,
          port: actualPort,
          pid: process.pid,
          pluginVersion,
        });
        return;
      }

      if (pathname === '/api/internal/shutdown') {
        sendJson(res, 200, { ok: true }, undefined, () => {
          setImmediate(() => {
            void close('rpc_shutdown');
          });
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
      return;
    }

    if (pathname === '/api/auth/bootstrap') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      if (origin !== expectedOrigin) {
        sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
        return;
      }

      lastActivityMs = nowFn();

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req, LOOPBACK_MAX_BODY_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { ok: false, error: err.message }, { Connection: 'close' });
          return;
        }
        sendJson(res, 400, { ok: false, error: scrubErrorMessage(err, [adminSecret]) });
        return;
      }

      const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';
      const nowMs = nowFn();
      if (!consumeNonce(nonce, nowMs)) {
        sendJson(res, 401, { ok: false, error: 'Invalid or expired bootstrap nonce' });
        return;
      }

      const { sid, csrfToken } = createSession(nowMs);
      sendJson(
        res,
        200,
        { ok: true, csrfToken },
        {
          'Set-Cookie': `${LOOPBACK_COOKIE_NAME}=${sid}; HttpOnly; SameSite=Strict; Path=/`,
        }
      );
      return;
    }

    if (pathname === '/api/auth/session') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      if (origin && origin !== expectedOrigin) {
        sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
        return;
      }

      const nowMs = nowFn();
      lastActivityMs = nowMs;

      const sid = getCookieValue(req.headers.cookie, LOOPBACK_COOKIE_NAME);
      const session = validateSession(sid, nowMs);
      if (!session) {
        sendJson(res, 401, { ok: false, error: 'Session unauthorized or expired' });
        return;
      }

      sendJson(res, 200, { ok: true, csrfToken: session.csrfToken });
      return;
    }

    if (pathname === '/api/app-tool') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      if (origin !== expectedOrigin) {
        sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
        return;
      }

      const nowMs = nowFn();

      const sid = getCookieValue(req.headers.cookie, LOOPBACK_COOKIE_NAME);
      const session = validateSession(sid, nowMs);
      if (!session) {
        sendJson(res, 401, { ok: false, error: 'Session unauthorized or expired' });
        return;
      }

      const rawCsrf = req.headers['x-agy-csrf'];
      const csrfHeader = typeof rawCsrf === 'string' ? rawCsrf : '';
      if (!csrfHeader || !timingSafeEqualStr(csrfHeader, session.csrfToken)) {
        sendJson(res, 403, { ok: false, error: 'Invalid or missing CSRF token' });
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req, LOOPBACK_MAX_BODY_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { ok: false, error: err.message }, { Connection: 'close' });
          return;
        }
        sendJson(res, 400, { ok: false, error: scrubErrorMessage(err, [adminSecret]) });
        return;
      }

      const toolName = typeof body.name === 'string' ? body.name : '';
      if (!APP_TOOL_NAME_RE.test(toolName)) {
        sendJson(res, 403, {
          ok: false,
          error: 'Forbidden tool name: only app_* tools are allowed',
        });
        return;
      }

      const rawArgs = body.arguments;
      if (
        rawArgs !== undefined &&
        (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))
      ) {
        sendJson(res, 400, { ok: false, error: 'Tool arguments must be a JSON object' });
        return;
      }

      const toolArgs = (rawArgs as Record<string, unknown> | undefined) ?? {};
      const isPassiveBackgroundPoll =
        toolName === 'app_get_dashboard' && toolArgs.background === true;

      if (!isPassiveBackgroundPoll) {
        lastActivityMs = nowFn();
      }

      try {
        const result = await inMemoryClient.callTool(
          {
            name: toolName,
            arguments: toolArgs,
          },
          undefined,
          { timeout: LOOPBACK_TOOL_CALL_TIMEOUT_MS }
        );
        if (!isPassiveBackgroundPoll) {
          lastActivityMs = nowFn();
        }
        sendJson(res, 200, {
          ok: true,
          result: scrubResultIfError(result as Record<string, unknown>),
        });
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          error: scrubErrorMessage(err, [adminSecret]),
        });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.removeListener('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(requestedPort, LOOPBACK_HOST);
    });
  } catch (err) {
    await Promise.allSettled([inMemoryClient.close(), mcpServer.close()]);
    if (ownsExecutor) executor.dispose();
    if (ownsKeepAlive) keepAlive.stop();
    throw err;
  }

  const addr = httpServer.address() as AddressInfo | null;
  if (!addr || typeof addr !== 'object' || !addr.port) {
    await close('bind_failed');
    throw new Error('Failed to bind loopback UI console port on 127.0.0.1');
  }
  actualPort = addr.port;
  const baseUrl = `http://${LOOPBACK_HOST}:${actualPort}/`;

  if (persistState) {
    const info: PersistedUiConsoleInfo = {
      pid: process.pid,
      port: actualPort,
      adminSecret,
      pluginVersion,
      startedAt: new Date(nowFn()).toISOString(),
      platform: process.platform,
    };
    writeJsonAtomic(getUiConsoleStatePath(store.dataDir), info, { mode: 0o600 });
  }

  if (ownsKeepAlive && options.startKeepAlive) {
    keepAlive.start();
  }

  if (idleTimeoutMs > 0) {
    const checkEveryMs = Math.min(10_000, Math.max(50, Math.floor(idleTimeoutMs / 4)));
    idleTimer = setInterval(() => {
      if (closed) return;
      const elapsed = nowFn() - lastActivityMs;
      if (elapsed >= idleTimeoutMs && !hasActiveRace()) {
        void close('idle_timeout');
      }
    }, checkEveryMs);
    idleTimer.unref?.();
  }

  const handle: LoopbackUiServerHandle = {
    port: actualPort,
    host: LOOPBACK_HOST,
    baseUrl,
    pid: process.pid,
    pluginVersion,
    adminSecret,
    mintNonce,
    buildBootstrapUrl(nonce?: string): string {
      const token = nonce ?? mintNonce();
      return `http://${LOOPBACK_HOST}:${actualPort}/#bootstrap=${token}`;
    },
    getLastActivityMs: () => lastActivityMs,
    isClosed: () => closed,
    waitUntilClosed: () => closedPromise,
    close,
  };

  return handle;
}

export async function runLoopbackUiServerLoop(
  options: RunLoopbackUiServerLoopOptions
): Promise<{ exitReason: string; port: number; pid: number }> {
  const isDaemon = Boolean(options.daemon);
  const idleTimeoutSec =
    options.idleTimeoutSec !== undefined
      ? options.idleTimeoutSec
      : isDaemon
        ? LOOPBACK_DEFAULT_IDLE_TIMEOUT_SEC
        : 0;

  const handle = await startLoopbackUiServer({
    ...options,
    idleTimeoutSec,
    persistState: options.persistState ?? true,
    startKeepAlive: options.startKeepAlive ?? true,
  });

  const onSigInt = () => {
    void handle.close('SIGINT');
  };
  const onSigTerm = () => {
    void handle.close('SIGTERM');
  };
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  try {
    options.onReady?.(handle);
    const exitReason = await handle.waitUntilClosed();
    return {
      exitReason,
      port: handle.port,
      pid: handle.pid,
    };
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
  }
}

function buildFallbackStarter(
  options: EnsureLoopbackUiConsoleOptions
): EnsureLoopbackUiConsoleBaseOptions['startInProcessFallback'] {
  return ({ requestedPort, pluginRoot, expectedVersion }) =>
    startLoopbackUiServer({
      store: options.store,
      port: requestedPort,
      pluginRoot,
      pluginVersion: expectedVersion,
      idleTimeoutSec: options.idleTimeoutSec ?? 0,
      persistState: true,
      startKeepAlive: false,
      nowFn: options.nowFn,
      auth: options.auth,
      api: options.api,
      cache: options.cache,
      racer: options.racer,
      updater: options.updater,
      keepAlive: options.keepAlive,
      executor: options.executor,
      notifier: options.notifier,
    });
}

export async function ensureLoopbackUiConsole(
  options: EnsureLoopbackUiConsoleOptions
): Promise<EnsureLoopbackUiConsoleResult> {
  return ensureLoopbackUiConsoleBase({
    ...options,
    startInProcessFallback: buildFallbackStarter(options),
  });
}

export async function openLoopbackUiPanel(
  options: EnsureLoopbackUiConsoleOptions
): Promise<OpenLoopbackUiPanelResult> {
  return openLoopbackUiPanelBase({
    ...options,
    startInProcessFallback: buildFallbackStarter(options),
  });
}
