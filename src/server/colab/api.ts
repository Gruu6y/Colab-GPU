import crypto from 'node:crypto';
import { httpRequest, stripXssi } from '../net/http.js';
import { scrubProxyCredentialsFromText } from '../net/proxy-pool.js';
import type { PluginStore } from '../state/store.js';
import type { AuthManager } from './auth.js';

const COLAB_DOMAIN = 'https://colab.research.google.com';
const TUN_ENDPOINT = '/tun/m';
const UUID_HYPHEN_RE = /-/g;
const HTTP_URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const TRAILING_SLASHES_RE = /\/+$/;

export const ASSIGN_GET_TIMEOUT_MS = 15_000;
export const ASSIGN_POST_TIMEOUT_MS = 45_000;
export const ASSIGN_RECONNECT_GET_TIMEOUT_MS = 10_000;

export type GpuAccelerator = 'T4' | 'L4' | 'A100' | 'H100' | 'G4';

export interface AssignRequestOptions {
  accelerator: GpuAccelerator;
  highMem?: boolean;
  notebookHash?: string;
  signal?: AbortSignal;
}

export type AssignErrorCode =
  | 'NO_CAPACITY'
  | 'RATE_LIMITED'
  | 'TOO_MANY_ASSIGNMENTS'
  | 'DENYLISTED'
  | 'NOT_ENTITLED'
  | 'AUTH_ERROR'
  | 'UPSTREAM_TIMEOUT'
  | 'NETWORK_ERROR'
  | 'ERROR';

export type AssignResult =
  | {
      ok: true;
      endpoint: string;
      accelerator: string;
      machineShape: 'High-RAM' | 'Standard';
      runtimeProxyInfo: RuntimeProxyInfo;
    }
  | {
      ok: false;
      code: AssignErrorCode;
      status: number;
      message: string;
      retryAfterMs?: number | null;
      ambiguousPost?: boolean;
      pendingNotebookHash?: string;
    };

export function uuidToWebSafeBase64(uuid: string): string {
  const transformed = uuid.replace(UUID_HYPHEN_RE, '_');
  return transformed + '.'.repeat(Math.max(0, 44 - transformed.length));
}

function resolveHighMemParam(accelerator: GpuAccelerator, highMem?: boolean): boolean {
  return Boolean(highMem) && accelerator !== 'L4';
}

function inspectAssignErrorBody(
  status: number,
  text: string
): { code: AssignErrorCode; message: string } | null {
  const cleaned = stripXssi(text).trim();
  if (!cleaned) return null;

  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const outcomeHit = classifyAssignOutcome(parsed.outcome ?? parsed.error ?? parsed.reason);
      if (outcomeHit) {
        return outcomeHit;
      }
      if (typeof parsed.message === 'string') {
        const msgOutcome = classifyAssignOutcome(parsed.message);
        if (msgOutcome) {
          return msgOutcome;
        }
      }
    }
  } catch {
    // Non-JSON error body (e.g. Google Frontend HTML 503); fall through to safe keyword checks
  }

  const lower = cleaned.toLowerCase();
  if (lower.includes('denylist') || lower.includes('prohibited')) {
    return { code: 'DENYLISTED', message: `账号触发 Colab 风控/黑名单拦截 (${status})` };
  }
  if (
    lower.includes('quota_denied') ||
    lower.includes('quota_exceeded') ||
    lower.includes('too_many_assignments') ||
    lower.includes('too many assignments') ||
    lower.includes('usage_time')
  ) {
    return { code: 'TOO_MANY_ASSIGNMENTS', message: `账号达到并发或配额上限 (${status})` };
  }
  if (
    lower.includes('captcha') ||
    lower.includes('recaptcha') ||
    lower.includes('unusual traffic') ||
    lower.includes('google.com/sorry') ||
    lower.includes('/sorry/index') ||
    lower.includes('automated queries')
  ) {
    return { code: 'RATE_LIMITED', message: `Google 触发人机/频控验证 (${status})，请稍后重试` };
  }
  if (containsHostname(cleaned, 'accounts.google.com') || lower.includes('servicelogin')) {
    return { code: 'AUTH_ERROR', message: '账号登录态失效，需要重新授权' };
  }
  return null;
}

function classifyAssignHttpError(
  status: number,
  text: string
): { code: AssignErrorCode; message: string } {
  const lower = text.toLowerCase();
  if (status === 412) {
    return { code: 'TOO_MANY_ASSIGNMENTS', message: '账号达到并发或配额上限 (412)' };
  }
  if (status === 429) {
    return { code: 'RATE_LIMITED', message: '请求触发限流 (429)' };
  }
  if (status === 403) {
    if (lower.includes('denylist') || lower.includes('prohibited')) {
      return { code: 'DENYLISTED', message: '账号触发 Colab 风控/黑名单拦截 (403)' };
    }
    if (
      lower.includes('too_many') ||
      lower.includes('too many') ||
      lower.includes('quota') ||
      lower.includes('limit') ||
      lower.includes('concurrent') ||
      lower.includes('usage_time') ||
      lower.includes('exceeded')
    ) {
      return { code: 'TOO_MANY_ASSIGNMENTS', message: '账号达到并发或配额上限 (403)' };
    }
    if (
      lower.includes('entitl') ||
      lower.includes('variant') ||
      lower.includes('not_allowed') ||
      lower.includes('unsupported')
    ) {
      return { code: 'NOT_ENTITLED', message: '该账号无此卡型权限 (403)' };
    }
    return { code: 'TOO_MANY_ASSIGNMENTS', message: '账号配额或并发受限 (403)' };
  }
  if (status === 400) {
    if (
      lower.includes('too_many') ||
      lower.includes('quota') ||
      lower.includes('limit') ||
      lower.includes('concurrent')
    ) {
      return { code: 'TOO_MANY_ASSIGNMENTS', message: '账号达到并发或配额上限 (400)' };
    }
    return { code: 'NOT_ENTITLED', message: '该账号无此卡型权限 (400)' };
  }
  if (status === 401) {
    return { code: 'AUTH_ERROR', message: '账号授权已失效 (401)' };
  }
  if (status === 502 || status === 503 || status === 504) {
    const inspected = inspectAssignErrorBody(status, text);
    if (inspected) {
      return inspected;
    }
    return { code: 'NO_CAPACITY', message: '当前暂无可用显卡库存' };
  }
  if (status === 500) {
    const inspected = inspectAssignErrorBody(status, text);
    if (inspected) {
      return inspected;
    }
  }
  return {
    code: 'ERROR',
    message: text.slice(0, 180) || `HTTP ${status}`,
  };
}

function classifyAssignOutcome(
  rawOutcome: unknown
): { code: AssignErrorCode; message: string } | null {
  if (rawOutcome === undefined || rawOutcome === null || rawOutcome === '') {
    return null;
  }
  const normalized = String(rawOutcome).trim().toUpperCase();
  if (!normalized || normalized === '0' || normalized === 'SUCCESS' || normalized === 'OUTCOME_SUCCESS') {
    return null;
  }
  if (normalized === '5' || normalized.includes('DENYLIST') || normalized.includes('PROHIBITED')) {
    return {
      code: 'DENYLISTED',
      message: `账号触发 Colab 风控/黑名单拦截 (${normalized})`,
    };
  }
  if (
    normalized === '1' ||
    normalized === '2' ||
    normalized.includes('TOO_MANY') ||
    normalized.includes('LIMIT') ||
    normalized.includes('QUOTA') ||
    normalized.includes('DENIED') ||
    normalized.includes('EXCEEDED') ||
    normalized.includes('CONCURRENT') ||
    normalized.includes('USAGE_TIME')
  ) {
    return {
      code: 'TOO_MANY_ASSIGNMENTS',
      message: `账号达到并发或配额上限 (${normalized})`,
    };
  }
  if (normalized === '4' || normalized.includes('NO_CAPACITY') || normalized.includes('UNAVAILABLE')) {
    return {
      code: 'NO_CAPACITY',
      message: '当前暂无可用显卡库存',
    };
  }
  return null;
}

function containsHostname(text: string, expectedHost: string): boolean {
  const matches = text.match(HTTP_URL_RE);
  if (!matches) return false;
  for (const rawUrl of matches) {
    try {
      if (new URL(rawUrl).hostname.toLowerCase() === expectedHost) {
        return true;
      }
    } catch {
      // Ignore malformed URL fragments in HTML responses
    }
  }
  return false;
}

function parseAssignResponseJson(
  rawText: string,
  status: number
):
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: AssignErrorCode; status: number; message: string } {
  const cleaned = stripXssi(rawText).trim();
  if (!cleaned) {
    return { ok: true, data: {} };
  }
  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    return { ok: true, data: parsed && typeof parsed === 'object' ? parsed : {} };
  } catch {
    const lower = cleaned.toLowerCase();
    if (lower.includes('captcha') || lower.includes('sorry') || lower.includes('unusual traffic')) {
      return {
        ok: false,
        code: 'RATE_LIMITED',
        status,
        message: 'Google 触发人机/频控验证，请稍后重试',
      };
    }
    if (
      containsHostname(cleaned, 'accounts.google.com') ||
      lower.includes('servicelogin') ||
      lower.includes('signin') ||
      lower.includes('sign in')
    ) {
      return {
        ok: false,
        code: 'AUTH_ERROR',
        status: status || 401,
        message: '账号登录态失效，需要重新授权',
      };
    }
    return {
      ok: false,
      code: 'ERROR',
      status,
      message: `分配接口返回非 JSON 响应 (${status || 'unknown'}): ${cleaned.slice(0, 120)}`,
    };
  }
}

export interface CcuInfo {
  currentBalance: number;
  balanceKnown?: boolean;
  consumptionRateHourly: number;
  assignmentsCount: number;
  eligibleGpus?: string[];
  eligibleTpus?: string[];
}

export interface RuntimeProxyInfo {
  token: string;
  tokenExpiresInSeconds: number;
  url: string;
}

export interface RefreshedProxyToken {
  endpoint: string;
  accountId: string;
  accelerator: string;
  machineShape: string | number;
  proxyUrl: string;
  proxyToken: string;
  tokenExpiresInSeconds: number;
  refreshedAt: string;
}

export interface ListedAssignment {
  accelerator: string;
  endpoint: string;
  variant: string | number;
  machineShape: string | number;
  runtimeProxyInfo: RuntimeProxyInfo;
}

export interface KeepAlivePingResult {
  ok: boolean;
  status: number;
  notFound?: boolean;
  error?: string;
}

export interface DrivePropagationDryRunResult {
  ok: boolean;
  authorized: boolean;
  xsrfToken?: string;
  unauthorizedRedirectUri?: string;
  status: number;
  error?: string;
}

export interface DrivePropagationApplyResult {
  ok: boolean;
  status: number;
  error?: string;
}

export function parsePropagationResponseJson(rawText: string): Record<string, unknown> {
  const text = rawText || '';
  const candidates: string[] = [stripXssi(text).trim()];
  const firstNl = text.indexOf('\n');
  if (firstNl >= 0) {
    candidates.push(text.slice(firstNl + 1).trim());
  }
  const lastNl = text.lastIndexOf('\n');
  if (lastNl >= 0 && lastNl !== firstNl) {
    candidates.push(text.slice(lastNl + 1).trim());
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON bodies such as HTML error pages
    }
  }
  return {};
}

function isTrustedGoogleAuthHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'accounts.google.com' ||
    lower === 'colab.research.google.com' ||
    lower.endsWith('.google.com')
  );
}

export function sanitizeDriveAuthRedirectUri(
  rawUri: string,
  accountEmail?: string
): string | null {
  const trimmed = (rawUri || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (!isTrustedGoogleAuthHost(parsed.hostname)) return null;
    const cleanEmail = (accountEmail || '').trim();
    if (
      parsed.hostname.toLowerCase() === 'accounts.google.com' &&
      parsed.pathname.toLowerCase().includes('/oauth2/') &&
      cleanEmail.includes('@') &&
      !cleanEmail.includes(' ') &&
      !parsed.searchParams.has('login_hint')
    ) {
      parsed.searchParams.set('login_hint', cleanEmail);
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function buildMultipartFileIdBody(fileId = 'empty.ipynb'): {
  contentType: string;
  body: string;
} {
  const boundary = `----AgyColabDrive${crypto.randomBytes(12).toString('hex')}`;
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file_id"\r\n\r\n` +
    `${fileId}\r\n` +
    `--${boundary}--\r\n`;
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body,
  };
}

function formatDrivePropagationError(
  status: number,
  data: Record<string, unknown>,
  accountEmail?: string,
  includeAccountHint = false
): string {
  const detailRaw =
    typeof data.error === 'string' && data.error.trim()
      ? data.error.trim()
      : typeof data.message === 'string' && data.message.trim()
        ? data.message.trim()
        : '';
  const detail = detailRaw ? ` (${scrubProxyCredentialsFromText(detailRaw.slice(0, 220))})` : '';
  const base =
    status > 0
      ? `Google Drive 凭据传播失败 (HTTP ${status})${detail}`
      : `Google Drive 凭据传播失败${detail}`;
  if (includeAccountHint && (status === 400 || status === 403)) {
    const cleanEmail = (accountEmail || '').trim();
    const who = cleanEmail ? `「${cleanEmail}」` : '该卡所属 Google 账号';
    return `${base}。若浏览器已登录多个 Google 账号，请确认已使用 ${who} 完成 Drive 授权（建议在无痕窗口打开链接）后重试。`;
  }
  return base;
}

function parseAcceleratorList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const set = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      set.add(item.trim().toUpperCase());
    }
  }
  return set.size > 0 ? Array.from(set) : undefined;
}

export class ColabApiClient {
  private readonly store: PluginStore;
  private readonly auth: AuthManager;
  private readonly colabDomain: string;

  constructor(store: PluginStore, auth: AuthManager, options?: { colabDomain?: string }) {
    this.store = store;
    this.auth = auth;
    this.colabDomain = (options?.colabDomain || COLAB_DOMAIN).replace(TRAILING_SLASHES_RE, '');
  }

  async getCcuInfo(accountId: string): Promise<CcuInfo> {
    const data = await this.requestJson<{
      currentBalance?: unknown;
      consumptionRateHourly?: unknown;
      assignmentsCount?: unknown;
      eligibleGpus?: unknown;
      eligibleTpus?: unknown;
    }>(accountId, `${TUN_ENDPOINT}/ccu-info`);

    const eligibleGpus = parseAcceleratorList(data.eligibleGpus);
    const eligibleTpus = parseAcceleratorList(data.eligibleTpus);

    const parsedBalance =
      typeof data.currentBalance === 'number'
        ? data.currentBalance
        : typeof data.currentBalance === 'string' && data.currentBalance.trim() !== ''
          ? Number(data.currentBalance)
          : NaN;
    const balanceKnown = Number.isFinite(parsedBalance);
    const parsedRate = Number(data.consumptionRateHourly ?? 0);
    const parsedCount = Number(data.assignmentsCount ?? 0);

    return {
      currentBalance: balanceKnown ? parsedBalance : 0,
      balanceKnown,
      consumptionRateHourly: Number.isFinite(parsedRate) ? parsedRate : 0,
      assignmentsCount: Number.isFinite(parsedCount) ? parsedCount : 0,
      ...(eligibleGpus ? { eligibleGpus } : {}),
      ...(eligibleTpus ? { eligibleTpus } : {}),
    };
  }

  async listAssignments(accountId: string): Promise<ListedAssignment[]> {
    const data = await this.requestJson<{ assignments?: ListedAssignment[] }>(
      accountId,
      `${TUN_ENDPOINT}/assignments`
    );
    return Array.isArray(data.assignments) ? data.assignments : [];
  }

  async refreshRuntimeProxyToken(
    accountId: string,
    endpoint: string
  ): Promise<RefreshedProxyToken | null> {
    const targetEndpoint = endpoint.trim();
    if (!targetEndpoint) return null;
    const assignments = await this.listAssignments(accountId);
    const match = assignments.find((a) => a.endpoint === targetEndpoint);
    if (!match || !match.runtimeProxyInfo?.url || !match.runtimeProxyInfo?.token) {
      return null;
    }
    const expiresRaw = Number(match.runtimeProxyInfo.tokenExpiresInSeconds ?? 0);
    return {
      endpoint: match.endpoint,
      accountId,
      accelerator: String(match.accelerator || 'GPU'),
      machineShape: match.machineShape,
      proxyUrl: match.runtimeProxyInfo.url,
      proxyToken: match.runtimeProxyInfo.token,
      tokenExpiresInSeconds: Number.isFinite(expiresRaw) ? expiresRaw : 0,
      refreshedAt: new Date().toISOString(),
    };
  }

  async unassignEndpoint(accountId: string, endpoint: string): Promise<void> {
    const getResp = await this.requestJson<{ token?: string }>(
      accountId,
      `${TUN_ENDPOINT}/unassign/${encodeURIComponent(endpoint)}`
    );
    if (!getResp.token) {
      throw new Error(`Colab unassign 未返回 XSRF token (endpoint=${endpoint})`);
    }
    await this.requestJson<Record<string, unknown>>(
      accountId,
      `${TUN_ENDPOINT}/unassign/${encodeURIComponent(endpoint)}`,
      {
        method: 'POST',
        headers: { 'X-Goog-Colab-Token': getResp.token },
        body: '{}',
      }
    );
  }

  async stopAndVerify(
    accountId: string,
    endpoint: string
  ): Promise<{ stopped: boolean; remainingCount: number; remainingEndpoints: string[] }> {
    await this.unassignEndpoint(accountId, endpoint);

    let remainingEndpoints: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, 1500));
      }
      const active = await this.listAssignments(accountId);
      remainingEndpoints = active.map((a) => a.endpoint);
      if (!remainingEndpoints.includes(endpoint)) {
        return {
          stopped: true,
          remainingCount: remainingEndpoints.length,
          remainingEndpoints,
        };
      }
      if (attempt === 1) {
        await this.unassignEndpoint(accountId, endpoint).catch(() => {});
      }
    }

    return {
      stopped: !remainingEndpoints.includes(endpoint),
      remainingCount: remainingEndpoints.length,
      remainingEndpoints,
    };
  }

  async assignGpu(accountId: string, opts: AssignRequestOptions): Promise<AssignResult> {
    const rawNotebookHash = opts.notebookHash || crypto.randomUUID();
    const nbh = uuidToWebSafeBase64(rawNotebookHash);
    const useHm = resolveHighMemParam(opts.accelerator, opts.highMem);
    const machineShape: 'High-RAM' | 'Standard' = useHm ? 'High-RAM' : 'Standard';
    const assignPath = `${TUN_ENDPOINT}/assign?nbh=${encodeURIComponent(nbh)}&variant=GPU&accelerator=${encodeURIComponent(opts.accelerator)}${useHm ? '&shape=hm' : ''}`;
    let postStarted = false;
    let getSucceeded = false;

    try {
      const getRes = await this.requestAssignRaw(accountId, assignPath, {
        method: 'GET',
        timeoutMs: ASSIGN_GET_TIMEOUT_MS,
        signal: opts.signal,
      });
      if (!getRes.ok) {
        return {
          ok: false,
          status: getRes.status,
          retryAfterMs: getRes.retryAfterMs,
          ...classifyAssignHttpError(getRes.status, getRes.text),
        };
      }

      getSucceeded = true;
      const parsedGetRes = parseAssignResponseJson(getRes.text, getRes.status);
      if (!parsedGetRes.ok) {
        return {
          ok: false,
          code: parsedGetRes.code,
          status: parsedGetRes.status,
          retryAfterMs: getRes.retryAfterMs,
          message: parsedGetRes.message,
        };
      }
      const parsedGet = parsedGetRes.data;
      const existingProxy = parsedGet.runtimeProxyInfo as RuntimeProxyInfo | undefined;
      if (typeof parsedGet.endpoint === 'string' && parsedGet.endpoint && existingProxy?.url) {
        return {
          ok: true,
          endpoint: parsedGet.endpoint,
          accelerator: String(parsedGet.accelerator || opts.accelerator),
          machineShape,
          runtimeProxyInfo: existingProxy,
        };
      }

      if (opts.signal?.aborted) {
        return {
          ok: false,
          code: 'ERROR',
          status: 0,
          message: '已取消',
        };
      }

      const xsrfToken = typeof parsedGet.token === 'string' ? parsedGet.token : '';
      if (!xsrfToken) {
        const getOutcome = classifyAssignOutcome(
          parsedGet.outcome ?? parsedGet.error ?? parsedGet.reason
        );
        if (getOutcome) {
          return {
            ok: false,
            code: getOutcome.code,
            status: getRes.status,
            retryAfterMs: getRes.retryAfterMs,
            message: getOutcome.message,
          };
        }
        return {
          ok: false,
          code: 'NO_CAPACITY',
          status: getRes.status,
          retryAfterMs: getRes.retryAfterMs,
          message: '未获取到分配令牌',
        };
      }

      // Intentionally do NOT forward opts.signal to POST so any in-flight allocation returns its endpoint for deterministic unassign
      postStarted = true;
      const postRes = await this.requestAssignRaw(accountId, assignPath, {
        method: 'POST',
        headers: { 'X-Goog-Colab-Token': xsrfToken },
        body: '{}',
        timeoutMs: ASSIGN_POST_TIMEOUT_MS,
        allowFailover: false,
        recordTimeoutAsNodeFailure: false,
      });
      if (!postRes.ok) {
        return {
          ok: false,
          status: postRes.status,
          retryAfterMs: postRes.retryAfterMs,
          ...classifyAssignHttpError(postRes.status, postRes.text),
        };
      }

      const parsedPostRes = parseAssignResponseJson(postRes.text, postRes.status);
      if (!parsedPostRes.ok) {
        return {
          ok: false,
          code: parsedPostRes.code,
          status: parsedPostRes.status,
          retryAfterMs: postRes.retryAfterMs,
          message: parsedPostRes.message,
        };
      }
      const data = parsedPostRes.data;
      const proxyInfo = data.runtimeProxyInfo as RuntimeProxyInfo | undefined;
      if (typeof data.endpoint !== 'string' || !data.endpoint || !proxyInfo?.url) {
        const postOutcome = classifyAssignOutcome(data.outcome ?? data.error ?? data.reason);
        if (postOutcome) {
          return {
            ok: false,
            code: postOutcome.code,
            status: postRes.status,
            message: postOutcome.message,
          };
        }
        return {
          ok: false,
          code: 'NO_CAPACITY',
          status: postRes.status,
          message: '当前暂无可用显卡库存',
        };
      }

      return {
        ok: true,
        endpoint: String(data.endpoint),
        accelerator: String(data.accelerator || opts.accelerator),
        machineShape,
        runtimeProxyInfo: proxyInfo,
      };
    } catch (err) {
      if (opts.signal?.aborted) {
        return {
          ok: false,
          code: 'ERROR',
          status: 0,
          message: '已取消',
        };
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const msg = scrubProxyCredentialsFromText(rawMsg);
      const lower = msg.toLowerCase();
      if (
        lower.includes('invalid_grant') ||
        lower.includes('revoked') ||
        lower.includes('unauthorized_client') ||
        lower.includes('(401)') ||
        lower.includes(' 401') ||
        lower.includes('缺少 refresh_token') ||
        lower.includes('授权已过期') ||
        lower.includes('重新登录')
      ) {
        return {
          ok: false,
          code: 'AUTH_ERROR',
          status: 401,
          message: msg,
        };
      }
      if (postStarted && getSucceeded && !opts.signal?.aborted) {
        try {
          const probeRes = await this.requestAssignRaw(accountId, assignPath, {
            method: 'GET',
            timeoutMs: ASSIGN_RECONNECT_GET_TIMEOUT_MS,
            signal: opts.signal,
          });
          if (probeRes.ok) {
            const parsedProbe = parseAssignResponseJson(probeRes.text, probeRes.status);
            if (parsedProbe.ok) {
              const probeData = parsedProbe.data;
              const probeProxy = probeData.runtimeProxyInfo as RuntimeProxyInfo | undefined;
              if (typeof probeData.endpoint === 'string' && probeData.endpoint && probeProxy?.url) {
                return {
                  ok: true,
                  endpoint: String(probeData.endpoint),
                  accelerator: String(probeData.accelerator || opts.accelerator),
                  machineShape,
                  runtimeProxyInfo: probeProxy,
                };
              }
            }
          }
        } catch {
          // Ignore probe errors and fall through to aborted / timeout / network error handling
        }
        if (opts.signal?.aborted) {
          return {
            ok: false,
            code: 'ERROR',
            status: 0,
            message: '已取消',
          };
        }
      }
      if (
        postStarted &&
        getSucceeded &&
        (lower.includes('timeouterror') ||
          lower.includes('aborterror') ||
          lower.includes('请求超时') ||
          lower.includes('und_err_headers_timeout') ||
          lower.includes('und_err_body_timeout') ||
          lower.includes('timeout'))
      ) {
        return {
          ok: false,
          code: 'UPSTREAM_TIMEOUT',
          status: 0,
          message: msg,
          ambiguousPost: true,
          pendingNotebookHash: rawNotebookHash,
        };
      }
      return {
        ok: false,
        code: 'NETWORK_ERROR',
        status: 0,
        message: msg,
        ambiguousPost: postStarted,
        ...(postStarted ? { pendingNotebookHash: rawNotebookHash } : {}),
      };
    }
  }

  /**
   * Send a Google Colab Tunnel Frontend (TFE) 60s keep-alive heartbeat without
   * disturbing the Jupyter kernel or idle-burn watchdog signals.
   */
  async sendKeepAlive(
    accountId: string,
    endpoint: string,
    options?: { signal?: AbortSignal }
  ): Promise<KeepAlivePingResult> {
    const targetEndpoint = endpoint.trim();
    if (!targetEndpoint) {
      return { ok: false, status: 400, error: 'endpoint 不能为空' };
    }
    try {
      const res = await this.requestAssignRaw(
        accountId,
        `${TUN_ENDPOINT}/${encodeURIComponent(targetEndpoint)}/keep-alive/`,
        {
          method: 'GET',
          headers: {
            'X-Colab-Tunnel': 'Google',
          },
          timeoutMs: 10_000,
          signal: options?.signal,
        }
      );
      if (res.ok) {
        return { ok: true, status: res.status };
      }
      if (res.status === 404 || res.status === 410) {
        return {
          ok: false,
          status: res.status,
          notFound: true,
          error: `Runtime not found (${res.status})`,
        };
      }
      if (res.status === 401) {
        return {
          ok: false,
          status: 401,
          error: '账号授权已失效 (401)',
        };
      }
      if (res.status === 429) {
        return {
          ok: false,
          status: 429,
          error: 'Keep-alive 请求触发限流 (429)',
        };
      }
      return {
        ok: false,
        status: res.status,
        error: scrubProxyCredentialsFromText(res.text.slice(0, 180) || `HTTP ${res.status}`),
      };
    } catch (err) {
      if (options?.signal?.aborted) {
        return { ok: false, status: 0, error: '已取消' };
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 0,
        error: scrubProxyCredentialsFromText(rawMsg),
      };
    }
  }

  private async fetchDrivePropagationXsrfToken(
    accountId: string,
    endpoint: string,
    signal?: AbortSignal
  ): Promise<{ ok: true; token: string; status: number } | { ok: false; status: number; error: string }> {
    const targetEndpoint = endpoint.trim();
    const pathWithQuery =
      `${TUN_ENDPOINT}/credentials-propagation/${encodeURIComponent(targetEndpoint)}` +
      '?authtype=dfs_ephemeral&version=2&dryrun=true&propagate=true&record=false';
    const res = await this.requestAssignRaw(accountId, pathWithQuery, {
      method: 'GET',
      timeoutMs: 15_000,
      signal,
    });
    const data = parsePropagationResponseJson(res.text);
    const token = typeof data.token === 'string' && data.token.trim() ? data.token.trim() : '';
    if (!res.ok || !token) {
      return {
        ok: false,
        status: res.status,
        error: formatDrivePropagationError(res.status, data),
      };
    }
    return { ok: true, token, status: res.status };
  }

  async probeDriveCredentialPropagation(
    accountId: string,
    endpoint: string,
    options?: { accountEmail?: string; signal?: AbortSignal }
  ): Promise<DrivePropagationDryRunResult> {
    const targetEndpoint = endpoint.trim();
    if (!targetEndpoint) {
      return { ok: false, authorized: false, status: 400, error: 'endpoint 不能为空' };
    }
    try {
      const xsrf = await this.fetchDrivePropagationXsrfToken(accountId, targetEndpoint, options?.signal);
      if (!xsrf.ok) {
        return {
          ok: false,
          authorized: false,
          status: xsrf.status,
          error: xsrf.error,
        };
      }

      const multipart = buildMultipartFileIdBody('empty.ipynb');
      const pathWithQuery =
        `${TUN_ENDPOINT}/credentials-propagation/${encodeURIComponent(targetEndpoint)}` +
        '?authtype=dfs_ephemeral&version=2&dryrun=true&propagate=true&record=false';
      const postRes = await this.requestAssignRaw(accountId, pathWithQuery, {
        method: 'POST',
        headers: {
          'x-goog-colab-token': xsrf.token,
          'Content-Type': multipart.contentType,
        },
        body: multipart.body,
        timeoutMs: 15_000,
        signal: options?.signal,
      });

      const data = parsePropagationResponseJson(postRes.text);
      if (postRes.ok && data.success === true) {
        return {
          ok: true,
          authorized: true,
          xsrfToken: xsrf.token,
          status: postRes.status,
        };
      }

      const rawRedirect =
        typeof data.unauthorized_redirect_uri === 'string' ? data.unauthorized_redirect_uri.trim() : '';
      if (rawRedirect) {
        const safeUri = sanitizeDriveAuthRedirectUri(rawRedirect, options?.accountEmail);
        if (!safeUri) {
          return {
            ok: false,
            authorized: false,
            status: postRes.status,
            error: 'Google 返回了不受信任的 Drive 授权跳转地址，已拒绝打开。',
          };
        }
        return {
          ok: true,
          authorized: false,
          xsrfToken: xsrf.token,
          unauthorizedRedirectUri: safeUri,
          status: postRes.status,
        };
      }

      return {
        ok: false,
        authorized: false,
        status: postRes.status,
        error: formatDrivePropagationError(postRes.status, data, options?.accountEmail, true),
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        authorized: false,
        status: 0,
        error: scrubProxyCredentialsFromText(rawMsg),
      };
    }
  }

  async applyDriveCredentialPropagation(
    accountId: string,
    endpoint: string,
    options?: { xsrfToken?: string; accountEmail?: string; signal?: AbortSignal }
  ): Promise<DrivePropagationApplyResult> {
    const targetEndpoint = endpoint.trim();
    if (!targetEndpoint) {
      return { ok: false, status: 400, error: 'endpoint 不能为空' };
    }
    try {
      let token = options?.xsrfToken?.trim() || '';
      let usedCachedToken = Boolean(token);
      if (!token) {
        const xsrf = await this.fetchDrivePropagationXsrfToken(accountId, targetEndpoint, options?.signal);
        if (!xsrf.ok) {
          return { ok: false, status: xsrf.status, error: xsrf.error };
        }
        token = xsrf.token;
        usedCachedToken = false;
      }

      const pathWithQuery =
        `${TUN_ENDPOINT}/credentials-propagation/${encodeURIComponent(targetEndpoint)}` +
        '?authtype=dfs_ephemeral&version=2&dryrun=false&propagate=true&record=false';

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const multipart = buildMultipartFileIdBody('empty.ipynb');
        const postRes = await this.requestAssignRaw(accountId, pathWithQuery, {
          method: 'POST',
          headers: {
            'x-goog-colab-token': token,
            'Content-Type': multipart.contentType,
          },
          body: multipart.body,
          timeoutMs: 20_000,
          signal: options?.signal,
        });

        if (postRes.ok) {
          return { ok: true, status: postRes.status };
        }

        // If a reused XSRF token expired while the user completed browser auth, fetch a fresh XSRF token once.
        if (attempt === 0 && usedCachedToken && (postRes.status === 401 || postRes.status === 403)) {
          const refreshed = await this.fetchDrivePropagationXsrfToken(
            accountId,
            targetEndpoint,
            options?.signal
          );
          if (refreshed.ok) {
            token = refreshed.token;
            usedCachedToken = false;
            continue;
          }
        }

        const data = parsePropagationResponseJson(postRes.text);
        return {
          ok: false,
          status: postRes.status,
          error: formatDrivePropagationError(postRes.status, data, options?.accountEmail, true),
        };
      }

      return { ok: false, status: 500, error: 'Google Drive 凭据传播失败' };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 0,
        error: scrubProxyCredentialsFromText(rawMsg),
      };
    }
  }

  private async requestAssignRaw(
    accountId: string,
    pathWithQuery: string,
    options: {
      method: string;
      headers?: Record<string, string>;
      body?: string;
      timeoutMs: number;
      signal?: AbortSignal;
      allowFailover?: boolean;
      recordTimeoutAsNodeFailure?: boolean;
    }
  ): Promise<{ ok: boolean; status: number; text: string; retryAfterMs?: number | null }> {
    const config = await this.store.getConfig();
    const sep = pathWithQuery.includes('?') ? '&' : '?';
    const url = `${this.colabDomain}${pathWithQuery}${sep}authuser=0`;

    for (let retry = 0; retry < 2; retry += 1) {
      const accessToken = await this.auth.getAccessToken(accountId, retry > 0);
      const res = await httpRequest(url, {
        method: options.method,
        timeoutMs: options.timeoutMs,
        retries: 0,
        signal: options.signal,
        accountId,
        proxyConfig: config,
        ...(options.allowFailover !== undefined ? { allowFailover: options.allowFailover } : {}),
        ...(options.recordTimeoutAsNodeFailure !== undefined
          ? { recordTimeoutAsNodeFailure: options.recordTimeoutAsNodeFailure }
          : {}),
        ...(options.body !== undefined ? { body: options.body } : {}),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'X-Colab-Client-Agent': 'colab-cli',
          ...(options.headers || {}),
        },
      });

      if (res.status === 401 && retry === 0) {
        this.auth.invalidateToken(accountId);
        continue;
      }

      return { ok: res.ok, status: res.status, text: res.text, retryAfterMs: res.retryAfterMs };
    }

    return { ok: false, status: 401, text: 'Unauthorized after token refresh' };
  }

  private async requestJson<T>(
    accountId: string,
    pathWithQuery: string,
    options: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}
  ): Promise<T> {
    const config = await this.store.getConfig();
    const sep = pathWithQuery.includes('?') ? '&' : '?';
    const url = `${this.colabDomain}${pathWithQuery}${sep}authuser=0`;
    const method = (options.method ?? 'GET').toUpperCase();
    const retries = method === 'GET' ? 2 : 0;

    for (let retry = 0; retry < 2; retry += 1) {
      const accessToken = await this.auth.getAccessToken(accountId, retry > 0);
      const res = await httpRequest(url, {
        method,
        timeoutMs: options.timeoutMs ?? 12000,
        retries,
        accountId,
        proxyConfig: config,
        body: options.body,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'X-Colab-Client-Agent': 'colab-cli',
          ...(options.headers || {}),
        },
      });

      if (res.status === 401 && retry === 0) {
        this.auth.invalidateToken(accountId);
        continue;
      }

      if (!res.ok) {
        if (res.status === 429) {
          throw new Error('Colab 接口触发限流 (429)');
        }
        if (res.status === 502 || res.status === 503 || res.status === 504) {
          throw new Error(`Colab 服务暂时繁忙 (${res.status})`);
        }
        throw new Error(`Colab API ${method} ${pathWithQuery} failed (${res.status}): ${res.text.slice(0, 240)}`);
      }

      const cleaned = stripXssi(res.text).trim();
      if (!cleaned) {
        return {} as T;
      }
      return JSON.parse(cleaned) as T;
    }

    throw new Error(`Colab API ${pathWithQuery} failed after token refresh`);
  }
}
