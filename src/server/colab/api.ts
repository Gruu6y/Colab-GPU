import crypto from 'node:crypto';
import { httpRequest, stripXssi } from '../net/http.js';
import { scrubProxyCredentialsFromText, scrubSecretsFromText } from '../net/proxy-pool.js';
import type { PluginStore } from '../state/store.js';
import type { AuthManager } from './auth.js';
import {
  DEFAULT_CRM_DOMAIN,
  DEFAULT_SERVICE_USAGE_DOMAIN,
  QuotaProjectError,
  QuotaProjectManager,
  fetchAuthed,
  isLoopbackDomain,
  parseJsonObjectSafe,
  raceAbort,
  sleepAbortable,
  type AuthedHttpResult,
  type EnsureQuotaProjectOptions,
} from './quota-project.js';
import { formatShapeLabel } from './runtime.js';

export { QuotaProjectError, QuotaProjectManager };
export type { EnsureQuotaProjectOptions };

const COLAB_DOMAIN = 'https://colab.research.google.com';
const PUBLIC_API_DOMAIN = 'https://colaboratory.googleapis.com';
const TUN_ENDPOINT = '/tun/m';
const HTTP_URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const SLASH_RE = /\/+$/;
const PROXY_EP_STRICT_RE = /^\d+-(gpu-|tpu-|cpu-|[a-z0-9]+-[a-z0-9-]+)-[a-z]$/i;
const PROXY_EP_EXTRACT_RE = /^\d+-(.+)-[a-z]$/i;
const CPU_ACC_RE = /^(?:NONE|ACCELERATOR_NONE|ACCELERATOR_UNSPECIFIED|CPU|VARIANT_CPU)$/i;
const DENY_RE = /DENYLIST|PROHIBITED/i;
const QUOTA_RE =
  /TOO_MANY_ACTIVE_RUNTIMES|TOO_MANY_ASSIGNMENTS|TOO_MANY_RUNTIMES|QUOTA_EXCEEDED_USAGE_TIME|INSUFFICIENT_QUOTA|QUOTA_DENIED|QUOTA_EXCEEDED|USAGE_TIME/i;
const CAP_RE = /NO_RUNTIMES|NO_CAPACITY|OUT_OF_CAPACITY|NO_AVAILABLE_RUNTIME/i;
const ENTITL_RE = /ENTITL|INELIGIBLE|TIER|UNSUPPORTED|NOT_ALLOWED/i;
const RATE_RE = /RATE_LIMIT_EXCEEDED|CAPTCHA|RECAPTCHA|UNUSUAL TRAFFIC|GOOGLE\.COM\/SORRY|\/SORRY\/INDEX|AUTOMATED QUERIES/i;
const TIMEOUT_RE = /timeouterror|aborterror|请求超时|und_err_headers_timeout|und_err_body_timeout|timeout/i;
const AUTH_RE = /invalid_grant|revoked|unauthorized_client|\(401\)| 401|缺少 refresh_token|授权已过期|重新登录|凭据已冻结/i;
const GRPC_CODES: Record<string, number> = {
  DEADLINE_EXCEEDED: 4,
  ALREADY_EXISTS: 6,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  UNAVAILABLE: 14,
  UNAUTHENTICATED: 16,
};

const M_CANCEL = '已取消';
const M_NO_CAP = '当前暂无可用显卡库存';
const M_QUOTA = '账号达到并发或配额上限';
const M_ENTITL = '该账号无此卡型权限';
const M_AUTH401 = '账号授权已失效 (401)';
const M_LOGIN = '账号登录态失效，需要重新授权';
const M_EP_REQ = 'endpoint 不能为空';
const M_DRIVE_FAIL = 'Google Drive 凭据传播失败';
const CANCELLED_ASSIGN: AssignFailure = { ok: false, code: 'ERROR', status: 0, message: M_CANCEL };

export const ASSIGN_GET_TIMEOUT_MS = 15_000;
export const ASSIGN_POST_TIMEOUT_MS = 45_000;
export const ASSIGN_RECONNECT_GET_TIMEOUT_MS = 10_000;
export const PUBLIC_API_LRO_WAIT_TIMEOUT_MS = 40_000;
export const PUBLIC_API_LRO_TOTAL_BUDGET_MS = 200_000;
export const PUBLIC_API_LRO_WAIT_PARAM = '30s';
export const PUBLIC_API_METADATA_CACHE_TTL_MS = 30 * 60_000;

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

export interface AssignSuccess {
  ok: true;
  endpoint: string;
  runtimeName?: string;
  accelerator: string;
  machineShape: 'High-RAM' | 'Standard';
  runtimeProxyInfo: RuntimeProxyInfo;
}

export interface AssignFailure {
  ok: false;
  code: AssignErrorCode;
  status: number;
  message: string;
  retryAfterMs?: number | null;
  ambiguousPost?: boolean;
  pendingNotebookHash?: string;
}

export type AssignResult = AssignSuccess | AssignFailure;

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
  runtimeName?: string;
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
  runtimeName?: string;
  variant: string | number;
  machineShape: string | number;
  runtimeProxyInfo: RuntimeProxyInfo;
}

export interface RuntimeSpecItem {
  eligible: boolean;
  variant: string;
  accelerator: string;
  shape: string;
}

export type DetectedSubscriptionTier = 'Pro+' | 'Pro' | 'Free';

export interface SubscriptionInfo {
  tier: string;
  detectedTier?: DetectedSubscriptionTier;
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

export interface ColabApiClientOptions {
  colabDomain?: string;
  publicApiDomain?: string;
  crmDomain?: string;
  serviceUsageDomain?: string;
  lroPollIntervalMs?: number;
  lroWaitTimeoutParam?: string;
  lroTotalBudgetMs?: number;
  lroWaitHttpTimeoutMs?: number;
  reaperTotalBudgetMs?: number;
  enablePropagationDelayMs?: number;
}

interface RtSpec {
  variant?: string;
  accelerator?: string;
  shape?: string;
}

interface ConnInfo {
  endpoint?: string | null;
  url?: string;
  token?: string;
  expireTime?: string;
  expire_time?: string;
  tokenExpiresInSeconds?: number;
}

interface PubRt {
  name?: string;
  runtimeSpec?: RtSpec;
  runtime_spec?: RtSpec;
  connectionInfo?: ConnInfo;
  connection_info?: ConnInfo;
}

interface RpcErr {
  code?: number;
  message?: string;
  status?: string;
  reason?: string;
  outcome?: unknown;
  details?: Array<Record<string, unknown>>;
}

interface PubOp {
  name?: string;
  done?: boolean;
  error?: RpcErr;
  response?: PubRt;
}

interface RpcInfo {
  code: number | null;
  st: string;
  rs: string[];
  msg: string;
  all: string;
}

interface ClientCfg {
  s: PluginStore;
  a: AuthManager;
  web: string;
  pub: string;
  qp: QuotaProjectManager;
  local: boolean;
  pollMs: number;
  waitParam: string;
  lroMs: number;
  waitHttpMs: number;
  reapMs: number;
  rnMap: Map<string, string>;
  reapers: Set<Promise<void>>;
  specsCache: Map<string, { at: number; v: RuntimeSpecItem[] }>;
  subCache: Map<string, { at: number; v: SubscriptionInfo }>;
}

export function uuidToWebSafeBase64(uuid: string): string {
  const t = uuid.replace(/-/g, '_');
  return t + '.'.repeat(Math.max(0, 44 - t.length));
}

export function parseEndpointFromProxyUrl(url: string): string | null {
  try {
    const h = new URL((url || '').trim()).hostname.toLowerCase();
    const l = h.split('.')[0] || '';
    return l && (h.endsWith('.colab.dev') || h.endsWith('.googleusercontent.com') || PROXY_EP_STRICT_RE.test(l))
      ? l.match(PROXY_EP_EXTRACT_RE)?.[1] || null
      : null;
  } catch {
    return null;
  }
}

const normRn = (raw?: string | null): string | null => {
  const s = typeof raw === 'string' ? raw.trim().replace(/^\/+/, '') : '';
  return s ? (s.startsWith('runtimes/') ? s : `runtimes/${s}`) : null;
};

const opPath = (name: string) => {
  const s = name.trim().replace(/^\/+/, '');
  return s.startsWith('v1/') || s.startsWith('v1beta/') ? `/${s}` : `/v1/${s}`;
};

const resolveShape = (acc: GpuAccelerator, hm?: boolean): 'SHAPE_HIGHMEM' | 'SHAPE_STANDARD' =>
  Boolean(hm) && (acc === 'A100' || acc === 'T4') ? 'SHAPE_HIGHMEM' : 'SHAPE_STANDARD';

function normAcc(spec?: RtSpec, fb?: string): string {
  const v = (spec?.variant || '').trim();
  const a = (spec?.accelerator || '').trim();
  if (CPU_ACC_RE.test(v) || CPU_ACC_RE.test(a)) return 'CPU';
  if (a) return a;
  if (fb) return CPU_ACC_RE.test(fb.trim()) ? 'CPU' : fb.trim();
  return v.toUpperCase() === 'VARIANT_TPU' ? 'TPU' : 'GPU';
}

function tokenTtl(conn?: ConnInfo): number {
  const raw = conn?.expireTime ?? conn?.expire_time;
  const ms = typeof raw === 'string' && raw.trim() ? Date.parse(raw.trim()) : NaN;
  if (Number.isFinite(ms)) return Math.max(0, Math.round((ms - Date.now()) / 1000));
  return typeof conn?.tokenExpiresInSeconds === 'number' && Number.isFinite(conn.tokenExpiresInSeconds)
    ? Math.max(0, Math.round(conn.tokenExpiresInSeconds))
    : 0;
}

function mapTier(raw: string): DetectedSubscriptionTier | undefined {
  const u = raw.trim().toUpperCase();
  if (u.includes('PRO_PLUS') || u.includes('PRO+')) return 'Pro+';
  if (u.includes('PRO')) return 'Pro';
  return u.includes('NONE') || u.includes('FREE') ? 'Free' : undefined;
}

function hasHost(text: string, host: string): boolean {
  for (const u of text.match(HTTP_URL_RE) || []) {
    try {
      if (new URL(u).hostname.toLowerCase() === host) return true;
    } catch {}
  }
  return false;
}

function rpcFromText(raw: string): RpcErr | null {
  const p = parseJsonObjectSafe(raw);
  return !p ? null : p.error && typeof p.error === 'object' ? (p.error as RpcErr) : (p as RpcErr);
}

function parseRpc(rpc: RpcErr | null | undefined, raw = '', isLro = false): RpcInfo {
  const rs: string[] = [];
  const st = typeof rpc?.status === 'string' ? rpc.status.trim().toUpperCase() : '';
  let code: number | null = st in GRPC_CODES ? GRPC_CODES[st] : null;
  if (typeof rpc?.code === 'number' && Number.isFinite(rpc.code) && (isLro || (rpc.code >= 0 && rpc.code <= 16))) code = rpc.code;
  const add = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) rs.push(v.trim().toUpperCase());
  };
  add(rpc?.reason);
  for (const d of Array.isArray(rpc?.details) ? rpc.details : []) {
    add(d?.reason);
    for (const v of Array.isArray(d?.violations) ? (d.violations as Array<Record<string, unknown>>) : []) add(v?.type || v?.reason);
  }
  const msg = scrubSecretsFromText(typeof rpc?.message === 'string' ? rpc.message.trim() : '');
  return { code, st, rs, msg, all: `${st} ${rs.join(' ')} ${msg} ${rpc ? JSON.stringify(rpc) : ''} ${raw}` };
}

function qp403Reason(raw: string): 'SERVICE_DISABLED' | 'USER_PROJECT_DENIED' | 'PROJECT_DELETED' | null {
  const u = parseRpc(rpcFromText(raw), raw).all.toUpperCase();
  if (DENY_RE.test(u) || /TOO_MANY_ACTIVE_RUNTIMES|QUOTA_EXCEEDED_USAGE_TIME/.test(u)) return null;
  if (/PROJECT_DELETED|PROJECT HAS BEEN DELETED/.test(u)) return 'PROJECT_DELETED';
  if (/USER_PROJECT_DENIED|CONSUMER_INVALID|X-GOOG-USER-PROJECT/.test(u)) return 'USER_PROJECT_DENIED';
  return /SERVICE_DISABLED|HAS NOT BEEN USED IN PROJECT|ENABLE IT BY VISITING/.test(u) ? 'SERVICE_DISABLED' : null;
}

const isExists = (st: number, i: RpcInfo) => st === 409 || i.code === 6 || i.st === 'ALREADY_EXISTS' || i.rs.includes('ALREADY_EXISTS');

function outcomeErr(o: unknown): { code: AssignErrorCode; message: string } | null {
  if (o === undefined || o === null || o === '') return null;
  const s = String(o).trim().toUpperCase();
  if (s === '5' || DENY_RE.test(s)) return { code: 'DENYLISTED', message: `风控 (${s})` };
  if (s === '1' || s === '2' || QUOTA_RE.test(s) || /LIMIT|DENIED|CONCURRENT/.test(s)) {
    return { code: 'TOO_MANY_ASSIGNMENTS', message: `${M_QUOTA} (${s})` };
  }
  return s === '4' || CAP_RE.test(s) || s.includes('UNAVAILABLE') ? { code: 'NO_CAPACITY', message: M_NO_CAP } : null;
}

function classifyErr(st: number, i: RpcInfo, raw = '', isLro = false): { code: AssignErrorCode; message: string } {
  const tag = i.rs[0] || i.st || (i.code !== null ? `RPC ${i.code}` : `HTTP ${st}`);
  if (st === 401 || i.code === 16 || i.st === 'UNAUTHENTICATED' || i.rs.includes('UNAUTHENTICATED')) return { code: 'AUTH_ERROR', message: M_AUTH401 };
  if (st === 429 || RATE_RE.test(i.all)) return { code: 'RATE_LIMITED', message: `限流 (${st || 429})` };
  if (DENY_RE.test(i.all)) return { code: 'DENYLISTED', message: `风控 (${tag})` };
  if (st === 412 || QUOTA_RE.test(i.all)) return { code: 'TOO_MANY_ASSIGNMENTS', message: `${M_QUOTA} (${tag})` };
  if (CAP_RE.test(i.all)) return { code: 'NO_CAPACITY', message: M_NO_CAP };
  if (ENTITL_RE.test(`${i.rs.join(' ')} ${i.msg}`)) return { code: 'NOT_ENTITLED', message: `${M_ENTITL} (${tag})` };
  if (i.code === 9 || i.code === 8 || i.code === 4 || i.code === 14) return { code: 'NO_CAPACITY', message: M_NO_CAP };
  if (!isLro) {
    if (st === 400) {
      return /TOO_MANY|QUOTA|CONCURRENT/i.test(i.all)
        ? { code: 'TOO_MANY_ASSIGNMENTS', message: `${M_QUOTA} (400)` }
        : { code: 'NOT_ENTITLED', message: `${M_ENTITL} (400)` };
    }
    if (st === 403) {
      return qp403Reason(raw)
        ? { code: 'ERROR', message: scrubSecretsFromText(i.msg || raw.slice(0, 160) || 'Quota 403') }
        : { code: 'TOO_MANY_ASSIGNMENTS', message: `${M_QUOTA} (403)` };
    }
    if (st >= 500) {
      const p = parseJsonObjectSafe(raw);
      const hit = p ? outcomeErr(p.outcome ?? p.reason) : null;
      if (hit) return hit;
      if (hasHost(raw, 'accounts.google.com') || /servicelogin/i.test(raw)) return { code: 'AUTH_ERROR', message: M_LOGIN };
      if (st === 502 || st === 503 || st === 504) return { code: 'NO_CAPACITY', message: M_NO_CAP };
    }
  }
  return { code: 'ERROR', message: scrubSecretsFromText(i.msg || raw.slice(0, 160) || tag) };
}

function parsePubJson(
  raw: string,
  status: number
): { ok: true; data: Record<string, unknown> } | { ok: false; code: AssignErrorCode; status: number; message: string } {
  const s = stripXssi(raw || '').trim();
  const p = parseJsonObjectSafe(s);
  if (p !== null) return { ok: true, data: p };
  if (RATE_RE.test(s) || /sorry/i.test(s)) return { ok: false, code: 'RATE_LIMITED', status, message: 'Google 频控' };
  if (hasHost(s, 'accounts.google.com') || /servicelogin|sign ?in/i.test(s)) return { ok: false, code: 'AUTH_ERROR', status: status || 401, message: M_LOGIN };
  return { ok: false, code: 'ERROR', status, message: scrubSecretsFromText(`非 JSON (${status || 'unknown'}): ${s.slice(0, 120)}`) };
}

export function parsePropagationResponseJson(rawText: string): Record<string, unknown> {
  const t = rawText || '';
  const a = t.indexOf('\n');
  const b = t.lastIndexOf('\n');
  for (const s of [stripXssi(t).trim(), a >= 0 ? t.slice(a + 1).trim() : '', b >= 0 && b !== a ? t.slice(b + 1).trim() : '']) {
    const p = s ? parseJsonObjectSafe(s) : null;
    if (p) return p;
  }
  return {};
}

export function sanitizeDriveAuthRedirectUri(rawUri: string, accountEmail?: string): string | null {
  try {
    const u = new URL((rawUri || '').trim());
    const h = u.hostname.toLowerCase();
    if (u.protocol !== 'https:' || !(h === 'accounts.google.com' || h === 'colab.research.google.com' || h.endsWith('.google.com'))) return null;
    const em = (accountEmail || '').trim();
    if (h === 'accounts.google.com' && u.pathname.toLowerCase().includes('/oauth2/') && em.includes('@') && !em.includes(' ') && !u.searchParams.has('login_hint')) {
      u.searchParams.set('login_hint', em);
    }
    return u.toString();
  } catch {
    return null;
  }
}

export function buildMultipartFileIdBody(fileId = 'empty.ipynb'): { contentType: string; body: string } {
  const b = `----AgyColabDrive${crypto.randomBytes(12).toString('hex')}`;
  return { contentType: `multipart/form-data; boundary=${b}`, body: `--${b}\r\nContent-Disposition: form-data; name="file_id"\r\n\r\n${fileId}\r\n--${b}--\r\n` };
}

function fmtDriveErr(status: number, data: Record<string, unknown>, email?: string, hint = false): string {
  const raw = (typeof data.error === 'string' && data.error.trim()) || (typeof data.message === 'string' && data.message.trim()) || '';
  const d = raw ? ` (${scrubProxyCredentialsFromText(raw.slice(0, 200))})` : '';
  const base = status > 0 ? `${M_DRIVE_FAIL} (HTTP ${status})${d}` : `${M_DRIVE_FAIL}${d}`;
  if (hint && (status === 400 || status === 403)) {
    return `${base}。请确认浏览器使用 ${(email || '').trim() ? `「${(email || '').trim()}」` : '该卡账号'} 完成授权后重试。`;
  }
  return base;
}

function parseAccList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const s = new Set<string>();
  for (const x of raw) if (typeof x === 'string' && x.trim()) s.add(x.trim().toUpperCase());
  return s.size ? Array.from(s) : undefined;
}

function mapRt(c: ClientCfg, acct: string, rt: PubRt, fb?: { rn?: string; acc?: string; shape?: string }): ListedAssignment | null {
  const rn = normRn(rt.name ?? fb?.rn);
  const conn = rt.connectionInfo ?? rt.connection_info;
  const spec = rt.runtimeSpec ?? rt.runtime_spec;
  const ep = (typeof conn?.endpoint === 'string' && conn.endpoint.trim()) || parseEndpointFromProxyUrl(conn?.url || '') || (rn ? rn.replace(/^runtimes\//, '') : '');
  if (!ep) return null;
  const acc = normAcc(spec, fb?.acc);
  if (rn) c.rnMap.set(`${acct}:${ep}`, rn);
  return {
    accelerator: acc,
    endpoint: ep,
    ...(rn ? { runtimeName: rn } : {}),
    variant: (typeof spec?.variant === 'string' && spec.variant.trim()) || (acc === 'CPU' ? 'VARIANT_CPU' : 'VARIANT_GPU'),
    machineShape: formatShapeLabel(spec?.shape ?? fb?.shape),
    runtimeProxyInfo: {
      url: typeof conn?.url === 'string' ? conn.url : '',
      token: typeof conn?.token === 'string' ? conn.token : '',
      tokenExpiresInSeconds: tokenTtl(conn),
    },
  };
}

function toSuccess(c: ClientCfg, acct: string, rt: PubRt, fb: { rn: string; acc: string; shape: 'SHAPE_HIGHMEM' | 'SHAPE_STANDARD' }): AssignSuccess | null {
  const m = mapRt(c, acct, rt, fb);
  return m?.runtimeProxyInfo.url
    ? { ok: true, endpoint: m.endpoint, runtimeName: m.runtimeName || fb.rn, accelerator: m.accelerator, machineShape: formatShapeLabel(m.machineShape), runtimeProxyInfo: m.runtimeProxyInfo }
    : null;
}

function toRefreshed(acct: string, ep: string, m: ListedAssignment, rnFb?: string): RefreshedProxyToken {
  const exp = Number(m.runtimeProxyInfo.tokenExpiresInSeconds ?? 0);
  const rn = m.runtimeName || rnFb;
  return {
    endpoint: ep,
    ...(rn ? { runtimeName: rn } : {}),
    accountId: acct,
    accelerator: String(m.accelerator || 'GPU'),
    machineShape: m.machineShape,
    proxyUrl: m.runtimeProxyInfo.url,
    proxyToken: m.runtimeProxyInfo.token,
    tokenExpiresInSeconds: Number.isFinite(exp) ? exp : 0,
    refreshedAt: new Date().toISOString(),
  };
}

function pubErr(method: string, path: string, status: number, text: string): Error {
  if (status === 429) return new Error('Colab Public API 429');
  if (status === 502 || status === 503 || status === 504) return new Error(`Colab Public API ${status}`);
  return new Error(`Colab Public API ${method} ${path} (${status}): ${scrubSecretsFromText((text || '').slice(0, 180))}`);
}

/** NEVER appends `?authuser=0`. Attaches `x-goog-user-project`, retries 401 & quota-project 403 once. */
async function reqPub(
  c: ClientCfg,
  acct: string,
  path: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    retries?: number;
    signal?: AbortSignal;
    allowFailover?: boolean;
    recordTimeoutAsNodeFailure?: boolean;
  } = {}
): Promise<AuthedHttpResult> {
  const url = `${c.pub}${path.startsWith('/') ? path : `/${path}`}`;
  let qpId = await c.qp.ensureQuotaProject(acct, { signal: opts.signal });
  for (let i = 0; i < 2; i += 1) {
    const res = await fetchAuthed(c.s, c.a, acct, url, {
      ...opts,
      headers: {
        'X-Colab-Client-Agent': 'colab-cli',
        'x-goog-user-project': qpId,
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...opts.headers,
      },
    });
    if (res.status === 403 && i === 0) {
      const reason = qp403Reason(res.text);
      if (reason) {
        const clear = reason !== 'SERVICE_DISABLED';
        const prev = qpId;
        const inv = await c.qp.invalidate(acct, { clearProject: clear, expectedProjectId: prev });
        qpId = await c.qp.ensureQuotaProject(acct, { forceRefresh: inv, ...(clear ? { excludeProjectId: prev } : {}), signal: opts.signal });
        continue;
      }
    }
    return res;
  }
  return { ok: false, status: 403, text: 'Quota retry exhausted' };
}

function reqWeb(
  c: ClientCfg,
  acct: string,
  path: string,
  opts: { method: string; headers?: Record<string, string>; body?: string; timeoutMs: number; retries?: number; signal?: AbortSignal }
): Promise<AuthedHttpResult> {
  return fetchAuthed(c.s, c.a, acct, `${c.web}${path}${path.includes('?') ? '&' : '?'}authuser=0`, {
    ...opts,
    headers: { 'X-Colab-Client-Agent': 'colab-cli', ...opts.headers },
  });
}

async function reqWebJson<T>(
  c: ClientCfg,
  acct: string,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}
): Promise<T> {
  const method = (opts.method ?? 'GET').toUpperCase();
  const res = await reqWeb(c, acct, path, { method, headers: opts.headers, body: opts.body, timeoutMs: opts.timeoutMs ?? 12_000, retries: method === 'GET' ? 2 : 0 });
  if (!res.ok) throw new Error(scrubSecretsFromText(`Colab API ${method} ${path} (${res.status}): ${res.text.slice(0, 180)}`));
  const s = stripXssi(res.text).trim();
  return (s ? JSON.parse(s) : {}) as T;
}

async function resolveRnLocal(c: ClientCfg, acct: string, ep: string, hint?: string): Promise<string | null> {
  const clean = ep.trim();
  if (!clean) return null;
  const h = normRn(hint);
  if (h) {
    c.rnMap.set(`${acct}:${clean}`, h);
    return h;
  }
  const cached = c.rnMap.get(`${acct}:${clean}`);
  if (cached) return cached;
  const st = c.s as Partial<PluginStore>;
  const sess = typeof st.getRuntimeSession === 'function' ? await st.getRuntimeSession(clean).catch(() => null) : null;
  const leases = !sess?.runtimeName && typeof st.getLeases === 'function'
    ? await st.getLeases().catch(() => ({} as Record<string, { runtimeName?: string }>))
    : null;
  const rn = normRn(sess?.runtimeName || leases?.[clean]?.runtimeName);
  if (rn) c.rnMap.set(`${acct}:${clean}`, rn);
  return rn;
}

async function deleteByRn(c: ClientCfg, acct: string, rn: string): Promise<void> {
  const clean = normRn(rn);
  if (!clean) throw new Error('runtimeName 不能为空');
  const p = `/v1beta/${clean}?allowMissing=true`;
  const res = await reqPub(c, acct, p, { method: 'DELETE', timeoutMs: 15_000 });
  if (!res.ok && res.status !== 404) throw pubErr('DELETE', p, res.status, res.text);
}

async function fetchRtSuccess(c: ClientCfg, acct: string, fb: { rn: string; acc: string; shape: 'SHAPE_HIGHMEM' | 'SHAPE_STANDARD' }): Promise<AssignSuccess | null> {
  const res = await reqPub(c, acct, `/v1beta/${fb.rn}`, { method: 'GET', timeoutMs: 15_000, retries: 1 });
  const rt = res.ok ? (parseJsonObjectSafe(res.text) as PubRt | null) : null;
  return rt ? toSuccess(c, acct, rt, fb) : null;
}

function pollOpHttp(c: ClientCfg, acct: string, opName: string, useWait: boolean, signal?: AbortSignal): Promise<AuthedHttpResult> {
  const base = opPath(opName);
  return reqPub(c, acct, useWait ? `${base}:wait?timeout=${encodeURIComponent(c.waitParam)}` : base, {
    method: 'GET',
    timeoutMs: c.waitHttpMs,
    signal,
    allowFailover: false,
    recordTimeoutAsNodeFailure: false,
  });
}

async function runReaper(c: ClientCfg, acct: string, runtimeName: string, opInit = '', pendingPost?: Promise<AuthedHttpResult>): Promise<void> {
  const rn = normRn(runtimeName) || runtimeName;
  let opName = opInit.trim();
  const del = async (t: string) => {
    await deleteByRn(c, acct, t).catch(async () => {
      await sleepAbortable(c.local ? 25 : 1_000);
      await deleteByRn(c, acct, t).catch(() => {});
    });
  };
  const finishOp = async (op: PubOp) => {
    if (!op.error || isExists(200, parseRpc(op.error, '', true))) await del(normRn(op.response?.name) || rn);
  };

  if (pendingPost) {
    try {
      const r = await pendingPost;
      if (!r.ok) {
        if (isExists(r.status, parseRpc(rpcFromText(r.text), r.text))) await del(rn);
        return;
      }
      const op = (parseJsonObjectSafe(r.text) ?? {}) as PubOp;
      if (op.done) return finishOp(op);
      opName = typeof op.name === 'string' ? op.name.trim() : '';
    } catch {
      return del(rn);
    }
  }
  if (!opName) return del(rn);

  const deadline = Date.now() + c.reapMs;
  let useWait = true;
  while (Date.now() < deadline) {
    try {
      const r = await pollOpHttp(c, acct, opName, useWait);
      if (useWait && (r.status === 404 || r.status === 501)) {
        useWait = false;
        continue;
      }
      if (r.status === 404 || r.status === 410) return del(rn);
      if (!r.ok) {
        await sleepAbortable(Math.min(c.pollMs || 50, 1_000));
        continue;
      }
      const op = (parseJsonObjectSafe(r.text) ?? {}) as PubOp;
      if (op.done) return finishOp(op);
      if (!useWait && c.pollMs > 0) await sleepAbortable(c.pollMs);
    } catch {
      await sleepAbortable(c.local ? 25 : 1_000);
    }
  }
  return del(rn);
}

async function cachedMeta<T>(
  c: ClientCfg,
  cache: Map<string, { at: number; v: T }>,
  acct: string,
  force: boolean,
  empty: T,
  path: string,
  parse: (d: Record<string, unknown>) => T,
  clone: (v: T) => T
): Promise<T> {
  const meta = await c.s.getAccountMeta(acct);
  if (!meta || meta.frozen) return empty;
  const now = Date.now();
  const hit = cache.get(acct);
  if (!force && hit && now - hit.at < PUBLIC_API_METADATA_CACHE_TTL_MS) return clone(hit.v);
  const res = await reqPub(c, acct, path, { method: 'GET', timeoutMs: 15_000, retries: 1 });
  if (!res.ok) throw pubErr('GET', path, res.status, res.text);
  const v = parse(parseJsonObjectSafe(res.text) ?? {});
  cache.set(acct, { at: now, v });
  return clone(v);
}

const drivePath = (ep: string, dry: boolean) =>
  `${TUN_ENDPOINT}/credentials-propagation/${encodeURIComponent(ep)}?authtype=dfs_ephemeral&version=2&dryrun=${dry}&propagate=true&record=false`;

async function fetchDriveXsrf(c: ClientCfg, acct: string, ep: string, signal?: AbortSignal) {
  const res = await reqWeb(c, acct, drivePath(ep, true), { method: 'GET', timeoutMs: 15_000, signal });
  const data = parsePropagationResponseJson(res.text);
  const token = typeof data.token === 'string' ? data.token.trim() : '';
  return res.ok && token ? ({ ok: true as const, token, status: res.status }) : ({ ok: false as const, status: res.status, error: fmtDriveErr(res.status, data) });
}

function postDriveProp(c: ClientCfg, acct: string, path: string, token: string, timeoutMs: number, signal?: AbortSignal) {
  const mp = buildMultipartFileIdBody();
  return reqWeb(c, acct, path, {
    method: 'POST',
    headers: { 'x-goog-colab-token': token, 'Content-Type': mp.contentType },
    body: mp.body,
    timeoutMs,
    signal,
  });
}

export class ColabApiClient {
  private readonly c: ClientCfg;

  constructor(store: PluginStore, auth: AuthManager, options: ColabApiClientOptions = {}) {
    const pub = (options.publicApiDomain || PUBLIC_API_DOMAIN).replace(SLASH_RE, '');
    const crm = (options.crmDomain || DEFAULT_CRM_DOMAIN).replace(SLASH_RE, '');
    const su = (options.serviceUsageDomain || DEFAULT_SERVICE_USAGE_DOMAIN).replace(SLASH_RE, '');
    const local = isLoopbackDomain(pub) || isLoopbackDomain(crm) || isLoopbackDomain(su);
    this.c = {
      s: store,
      a: auth,
      web: (options.colabDomain || COLAB_DOMAIN).replace(SLASH_RE, ''),
      pub,
      qp: new QuotaProjectManager(store, auth, {
        crmDomain: crm,
        serviceUsageDomain: su,
        enablePropagationDelayMs: options.enablePropagationDelayMs,
        lroPollIntervalMs: options.lroPollIntervalMs,
      }),
      local,
      pollMs: Math.max(0, options.lroPollIntervalMs ?? (local ? 15 : 2_000)),
      waitParam: options.lroWaitTimeoutParam || PUBLIC_API_LRO_WAIT_PARAM,
      lroMs: Math.max(1_000, options.lroTotalBudgetMs ?? PUBLIC_API_LRO_TOTAL_BUDGET_MS),
      waitHttpMs: Math.max(1_000, options.lroWaitHttpTimeoutMs ?? PUBLIC_API_LRO_WAIT_TIMEOUT_MS),
      reapMs: Math.max(1_000, options.reaperTotalBudgetMs ?? PUBLIC_API_LRO_TOTAL_BUDGET_MS),
      rnMap: new Map(),
      reapers: new Set(),
      specsCache: new Map(),
      subCache: new Map(),
    };
  }

  ensureQuotaProject(accountId: string, options?: EnsureQuotaProjectOptions): Promise<string> {
    return this.c.qp.ensureQuotaProject(accountId, options);
  }

  getPendingReaperCount(): number {
    return this.c.reapers.size;
  }

  async waitForDetachedReapersForTest(): Promise<void> {
    while (this.c.reapers.size > 0) await Promise.allSettled(Array.from(this.c.reapers));
  }

  async resolveRuntimeName(accountId: string, endpoint: string, hint?: string): Promise<string | null> {
    const ep = endpoint.trim();
    if (!ep) return null;
    const local = await resolveRnLocal(this.c, accountId, ep, hint);
    if (local) return local;
    const m = (await this.listAssignments(accountId)).find((a) => a.endpoint === ep || a.runtimeName === ep || a.runtimeName === `runtimes/${ep}`);
    const rn = normRn(m?.runtimeName);
    if (rn) this.c.rnMap.set(`${accountId}:${ep}`, rn);
    return rn;
  }

  async getCcuInfo(accountId: string): Promise<CcuInfo> {
    const d = await reqWebJson<Record<string, unknown>>(this.c, accountId, `${TUN_ENDPOINT}/ccu-info`);
    const g = parseAccList(d.eligibleGpus);
    const t = parseAccList(d.eligibleTpus);
    const bal = typeof d.currentBalance === 'number'
      ? d.currentBalance
      : typeof d.currentBalance === 'string' && d.currentBalance.trim() !== ''
        ? Number(d.currentBalance)
        : NaN;
    const rate = Number(d.consumptionRateHourly ?? 0);
    const cnt = Number(d.assignmentsCount ?? 0);
    return {
      currentBalance: Number.isFinite(bal) ? bal : 0,
      balanceKnown: Number.isFinite(bal),
      consumptionRateHourly: Number.isFinite(rate) ? rate : 0,
      assignmentsCount: Number.isFinite(cnt) ? cnt : 0,
      ...(g ? { eligibleGpus: g } : {}),
      ...(t ? { eligibleTpus: t } : {}),
    };
  }

  async listAssignments(accountId: string): Promise<ListedAssignment[]> {
    const res = await reqPub(this.c, accountId, '/v1beta/runtimes', { method: 'GET', timeoutMs: 15_000, retries: 1 });
    if (!res.ok) throw pubErr('GET', '/v1beta/runtimes', res.status, res.text);
    const rts = (parseJsonObjectSafe(res.text) ?? {}).runtimes;
    const out: ListedAssignment[] = [];
    for (const rt of Array.isArray(rts) ? (rts as PubRt[]) : []) {
      const m = rt && typeof rt === 'object' ? mapRt(this.c, accountId, rt) : null;
      if (m) out.push(m);
    }
    return out;
  }

  async refreshRuntimeProxyToken(accountId: string, endpoint: string, runtimeName?: string): Promise<RefreshedProxyToken | null> {
    const ep = endpoint.trim();
    if (!ep) return null;
    const rn = await resolveRnLocal(this.c, accountId, ep, runtimeName);
    if (rn) {
      const res = await reqPub(this.c, accountId, `/v1beta/${rn}`, { method: 'GET', timeoutMs: 15_000, retries: 1 });
      if (res.status === 404) {
        this.c.rnMap.delete(`${accountId}:${ep}`);
        return null;
      }
      if (res.ok) {
        const m = mapRt(this.c, accountId, (parseJsonObjectSafe(res.text) ?? {}) as PubRt, { rn });
        if (m?.runtimeProxyInfo.url && m.runtimeProxyInfo.token) {
          this.c.rnMap.set(`${accountId}:${ep}`, m.runtimeName || rn);
          return toRefreshed(accountId, ep, m, rn);
        }
      }
    }
    const match = (await this.listAssignments(accountId)).find((a) => a.endpoint === ep || (rn && a.runtimeName === rn));
    return match?.runtimeProxyInfo?.url && match.runtimeProxyInfo.token ? toRefreshed(accountId, match.endpoint, match) : null;
  }

  unassignByRuntimeName(accountId: string, runtimeName: string): Promise<void> {
    return deleteByRn(this.c, accountId, runtimeName);
  }

  async unassignEndpoint(accountId: string, endpoint: string, runtimeName?: string): Promise<void> {
    const ep = endpoint.trim();
    const rn = await this.resolveRuntimeName(accountId, ep, runtimeName).catch(() => null);
    if (rn) {
      await deleteByRn(this.c, accountId, rn);
    } else {
      const p = `${TUN_ENDPOINT}/unassign/${encodeURIComponent(ep)}`;
      const g = await reqWebJson<{ token?: string }>(this.c, accountId, p);
      if (!g.token) throw new Error(`Colab unassign missing token (${ep})`);
      await reqWebJson(this.c, accountId, p, { method: 'POST', headers: { 'X-Goog-Colab-Token': g.token }, body: '{}' });
    }
    this.c.rnMap.delete(`${accountId}:${ep}`);
  }

  async stopAndVerify(
    accountId: string,
    endpoint: string,
    runtimeName?: string
  ): Promise<{ stopped: boolean; remainingCount: number; remainingEndpoints: string[] }> {
    const ep = endpoint.trim();
    const rn = await this.resolveRuntimeName(accountId, ep, runtimeName).catch(() => normRn(runtimeName));
    await this.unassignEndpoint(accountId, ep, rn || runtimeName);
    let rem: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      if (i > 0) await sleepAbortable(this.c.local ? 50 : 1_500);
      const active = await this.listAssignments(accountId);
      rem = active.map((a) => a.endpoint);
      if (!rem.includes(ep)) return { stopped: true, remainingCount: rem.length, remainingEndpoints: rem };
      if (i === 1) await this.unassignEndpoint(accountId, ep, active.find((a) => a.endpoint === ep)?.runtimeName || rn || runtimeName).catch(() => {});
    }
    return { stopped: !rem.includes(ep), remainingCount: rem.length, remainingEndpoints: rem };
  }

  listRuntimeSpecs(accountId: string, options?: { forceRefresh?: boolean }): Promise<RuntimeSpecItem[]> {
    return cachedMeta(
      this.c,
      this.c.specsCache,
      accountId,
      Boolean(options?.forceRefresh),
      [],
      '/v1beta/runtimespecs',
      (data) => {
        const list = Array.isArray(data.runtimeSpecs) ? data.runtimeSpecs : Array.isArray(data.specs) ? data.specs : [];
        const items: RuntimeSpecItem[] = [];
        for (const e of list as Array<Record<string, unknown>>) {
          if (!e || typeof e !== 'object') continue;
          const src = ((e.runtimeSpec ?? e.runtime_spec) as Record<string, unknown> | undefined) || e;
          const v = typeof src.variant === 'string' ? src.variant.trim() : '';
          const a = typeof src.accelerator === 'string' ? src.accelerator.trim() : '';
          if (!v && !a) continue;
          const acc = normAcc({ variant: v, accelerator: a });
          items.push({
            eligible: typeof e.eligible === 'boolean' ? e.eligible : true,
            variant: v || (acc === 'CPU' ? 'VARIANT_CPU' : 'VARIANT_GPU'),
            accelerator: acc,
            shape: (typeof src.shape === 'string' && src.shape.trim()) || 'SHAPE_STANDARD',
          });
        }
        return items;
      },
      (items) => items.map((x) => ({ ...x }))
    );
  }

  getSubscription(accountId: string, options?: { forceRefresh?: boolean }): Promise<SubscriptionInfo> {
    return cachedMeta(
      this.c,
      this.c.subCache,
      accountId,
      Boolean(options?.forceRefresh),
      { tier: 'UNKNOWN' },
      '/v1beta/subscription',
      (d) => {
        const tier =
          (typeof d.subscriptionTier === 'string' && d.subscriptionTier.trim()) ||
          (typeof d.subscription_tier === 'string' && d.subscription_tier.trim()) ||
          (typeof d.tier === 'string' && d.tier.trim()) ||
          'SUBSCRIPTION_TIER_UNSPECIFIED';
        const dt = mapTier(tier);
        return { tier, ...(dt ? { detectedTier: dt } : {}) };
      },
      (v) => ({ ...v })
    );
  }

  async assignGpu(accountId: string, opts: AssignRequestOptions): Promise<AssignResult> {
    if (opts.signal?.aborted) return CANCELLED_ASSIGN;
    const c = this.c;
    const shape = resolveShape(opts.accelerator, opts.highMem);
    const pObj = opts.notebookHash?.trim().startsWith('{') ? parseJsonObjectSafe(opts.notebookHash) : null;
    const pReq = typeof pObj?.requestId === 'string' ? pObj.requestId.trim() : '';
    const pRid = typeof pObj?.runtimeId === 'string' ? pObj.runtimeId.trim() : '';
    const hasPend = Boolean(pReq && pRid);
    const requestId = hasPend ? pReq : crypto.randomUUID();
    const runtimeId = hasPend ? pRid : `r-${crypto.randomUUID()}`;
    const rn = normRn(runtimeId)!;
    const fb = { rn, acc: opts.accelerator, shape };
    let opName = hasPend && typeof pObj?.operationName === 'string' ? pObj.operationName.trim() : '';
    let postStarted = hasPend;
    let reaped = false;

    const pHash = () => JSON.stringify({ requestId, runtimeId, ...(opName ? { operationName: opName } : {}) });
    const reapOnce = (post?: Promise<AuthedHttpResult>, targetRn = rn) => {
      if (reaped) return;
      reaped = true;
      const p = runReaper(c, accountId, targetRn, opName, post).catch(() => {}).finally(() => { c.reapers.delete(p); });
      c.reapers.add(p);
    };

    const recoverIfExists = async (st: number, info: RpcInfo): Promise<AssignResult | null> => {
      if (!isExists(st, info)) return null;
      const rec = await fetchRtSuccess(c, accountId, fb);
      if (!rec) return null;
      if (opts.signal?.aborted) {
        reapOnce();
        return CANCELLED_ASSIGN;
      }
      return rec;
    };

    const handleHttpErr = async (res: AuthedHttpResult, allow504 = false): Promise<AssignResult> => {
      const info = parseRpc(rpcFromText(res.text), res.text);
      const rec = await recoverIfExists(res.status, info);
      if (rec) return rec;
      if (allow504 && res.status === 504) {
        return { ok: false, code: 'UPSTREAM_TIMEOUT', status: 504, retryAfterMs: res.retryAfterMs, message: scrubSecretsFromText(info.msg || 'LRO 504'), ambiguousPost: true, pendingNotebookHash: pHash() };
      }
      return { ok: false, status: res.status, retryAfterMs: res.retryAfterMs, ...classifyErr(res.status, info, res.text) };
    };

    const createPost = async (): Promise<{ op?: PubOp; early?: AssignResult }> => {
      if (opts.signal?.aborted) return { early: CANCELLED_ASSIGN };
      await c.qp.ensureQuotaProject(accountId, { signal: opts.signal });
      if (opts.signal?.aborted) return { early: CANCELLED_ASSIGN };
      postStarted = true;
      const post = reqPub(c, accountId, `/v1beta/runtimes?runtimeId=${encodeURIComponent(runtimeId)}&requestId=${encodeURIComponent(requestId)}`, {
        method: 'POST',
        body: JSON.stringify({ runtimeSpec: { variant: 'VARIANT_GPU', accelerator: opts.accelerator, shape } }),
        timeoutMs: ASSIGN_POST_TIMEOUT_MS,
        allowFailover: false,
        recordTimeoutAsNodeFailure: false,
      });
      const raced = await raceAbort(post, opts.signal);
      if (raced.aborted) {
        reapOnce(post);
        return { early: CANCELLED_ASSIGN };
      }
      if (!raced.value.ok) return { early: await handleHttpErr(raced.value) };
      const parsed = parsePubJson(raced.value.text, raced.value.status);
      if (!parsed.ok) return { early: { ...parsed, retryAfterMs: raced.value.retryAfterMs } };
      const op = parsed.data as PubOp;
      if (typeof op.name === 'string' && op.name.trim()) opName = op.name.trim();
      return { op };
    };

    try {
      let op: PubOp | undefined = opName ? { name: opName, done: false } : undefined;
      let resumed = Boolean(opName);
      if (!op) {
        const cr = await createPost();
        if (cr.early) return cr.early;
        op = cr.op;
      }

      const deadline = Date.now() + c.lroMs;
      let useWait = true;
      while (op && !op.done) {
        if (opts.signal?.aborted) {
          reapOnce();
          return CANCELLED_ASSIGN;
        }
        if (!opName) {
          const direct = toSuccess(c, accountId, op as unknown as PubRt, fb);
          if (direct) return direct;
          const hit = outcomeErr((op as Record<string, unknown>).outcome ?? (op as Record<string, unknown>).reason);
          return hit ? { ok: false, status: 200, ...hit } : { ok: false, code: 'NO_CAPACITY', status: 200, message: M_NO_CAP };
        }
        if (Date.now() >= deadline) {
          return { ok: false, code: 'UPSTREAM_TIMEOUT', status: 0, message: 'LRO timeout', ambiguousPost: true, pendingNotebookHash: pHash() };
        }
        const pollRes = await pollOpHttp(c, accountId, opName, useWait, opts.signal);
        if (useWait && (pollRes.status === 404 || pollRes.status === 501)) {
          useWait = false;
          continue;
        }
        if (resumed && !useWait && pollRes.status === 404) {
          const rec = await fetchRtSuccess(c, accountId, fb);
          if (rec) return rec;
          resumed = false;
          opName = '';
          useWait = true;
          const cr = await createPost();
          if (cr.early) return cr.early;
          op = cr.op;
          continue;
        }
        if (!pollRes.ok) return await handleHttpErr(pollRes, true);
        const parsed = parsePubJson(pollRes.text, pollRes.status);
        if (!parsed.ok) return { ...parsed, retryAfterMs: pollRes.retryAfterMs };
        op = parsed.data as PubOp;
        if (typeof op.name === 'string' && op.name.trim()) opName = op.name.trim();
        if (!op.done && !useWait && c.pollMs > 0) await sleepAbortable(c.pollMs, opts.signal);
      }

      if (op?.error) {
        const info = parseRpc(op.error, '', true);
        return (await recoverIfExists(200, info)) || { ok: false, status: typeof op.error.code === 'number' ? op.error.code : 200, ...classifyErr(200, info, '', true) };
      }

      const finalRn = normRn(op?.response?.name) || rn;
      if (opts.signal?.aborted) {
        reapOnce(undefined, finalRn);
        return CANCELLED_ASSIGN;
      }
      const doneFb = { ...fb, rn: finalRn };
      return (op?.response && toSuccess(c, accountId, op.response, doneFb)) || (await fetchRtSuccess(c, accountId, doneFb)) || { ok: false, code: 'NO_CAPACITY', status: 200, message: M_NO_CAP };
    } catch (err) {
      if (opts.signal?.aborted) {
        if (postStarted) reapOnce();
        return CANCELLED_ASSIGN;
      }
      if (err instanceof QuotaProjectError) {
        const isAuth = err.code === 'AUTH_ERROR' || err.code === 'FROZEN_ACCOUNT' || err.code === 'MISSING_ACCOUNT';
        return { ok: false, code: isAuth ? 'AUTH_ERROR' : 'ERROR', status: err.status ?? (isAuth ? 401 : 403), message: err.message };
      }
      const msg = scrubSecretsFromText(err instanceof Error ? err.message : String(err));
      if (AUTH_RE.test(msg)) return { ok: false, code: 'AUTH_ERROR', status: 401, message: msg };
      if (postStarted && TIMEOUT_RE.test(msg)) return { ok: false, code: 'UPSTREAM_TIMEOUT', status: 0, message: msg, ambiguousPost: true, pendingNotebookHash: pHash() };
      return { ok: false, code: 'NETWORK_ERROR', status: 0, message: msg, ambiguousPost: postStarted, ...(postStarted ? { pendingNotebookHash: pHash() } : {}) };
    }
  }

  async sendKeepAlive(accountId: string, endpoint: string, options?: { signal?: AbortSignal; runtimeName?: string }): Promise<KeepAlivePingResult> {
    const ep = endpoint.trim();
    if (!ep) return { ok: false, status: 400, error: M_EP_REQ };
    try {
      const res = await reqWeb(this.c, accountId, `${TUN_ENDPOINT}/${encodeURIComponent(ep)}/keep-alive/`, {
        method: 'GET',
        headers: { 'X-Colab-Tunnel': 'Google' },
        timeoutMs: 10_000,
        signal: options?.signal,
      });
      if (res.ok) return { ok: true, status: res.status };
      if ((res.status === 404 || res.status === 410 || res.status >= 500) && !options?.signal?.aborted) {
        const meta = await this.c.s.getAccountMeta(accountId).catch(() => null);
        const rn = meta && !meta.frozen ? await this.resolveRuntimeName(accountId, ep, options?.runtimeName).catch(() => null) : null;
        if (rn) {
          const v1 = await reqPub(this.c, accountId, `/v1beta/${rn}`, { method: 'GET', timeoutMs: 10_000, signal: options?.signal }).catch(() => null);
          if (options?.signal?.aborted) return { ok: false, status: 0, error: M_CANCEL };
          if (v1?.status === 404) {
            this.c.rnMap.delete(`${accountId}:${ep}`);
            return { ok: false, status: 404, notFound: true, error: 'Runtime not found (404)' };
          }
          if (v1?.ok) {
            const rt = (parseJsonObjectSafe(v1.text) ?? {}) as PubRt;
            const conn = rt.connectionInfo ?? rt.connection_info;
            const url = typeof conn?.url === 'string' ? conn.url.trim() : '';
            const token = typeof conn?.token === 'string' ? conn.token.trim() : '';
            if (url && token) {
              this.c.rnMap.set(`${accountId}:${ep}`, normRn(rt.name) || rn);
              await httpRequest(`${url.replace(SLASH_RE, '')}/api/kernels`, {
                method: 'GET',
                timeoutMs: 5_000,
                retries: 0,
                signal: options?.signal,
                accountId,
                proxyConfig: await this.c.s.getConfig(),
                headers: { Accept: 'application/json', 'X-Colab-Runtime-Proxy-Token': token, 'X-Colab-Client-Agent': 'colab-cli' },
              }).catch(() => {});
              return options?.signal?.aborted ? { ok: false, status: 0, error: M_CANCEL } : { ok: true, status: 200 };
            }
          }
        }
      }
      if (res.status === 404 || res.status === 410) return { ok: false, status: res.status, notFound: true, error: `Runtime not found (${res.status})` };
      if (res.status === 401) return { ok: false, status: 401, error: M_AUTH401 };
      if (res.status === 429) return { ok: false, status: 429, error: 'Keep-alive 429' };
      return { ok: false, status: res.status, error: scrubSecretsFromText(res.text.slice(0, 180) || `HTTP ${res.status}`) };
    } catch (err) {
      return options?.signal?.aborted
        ? { ok: false, status: 0, error: M_CANCEL }
        : { ok: false, status: 0, error: scrubSecretsFromText(err instanceof Error ? err.message : String(err)) };
    }
  }

  async probeDriveCredentialPropagation(accountId: string, endpoint: string, options?: { accountEmail?: string; signal?: AbortSignal }): Promise<DrivePropagationDryRunResult> {
    const ep = endpoint.trim();
    if (!ep) return { ok: false, authorized: false, status: 400, error: M_EP_REQ };
    try {
      const xsrf = await fetchDriveXsrf(this.c, accountId, ep, options?.signal);
      if (!xsrf.ok) return { ok: false, authorized: false, status: xsrf.status, error: xsrf.error };
      const postRes = await postDriveProp(this.c, accountId, drivePath(ep, true), xsrf.token, 15_000, options?.signal);
      const data = parsePropagationResponseJson(postRes.text);
      if (postRes.ok && data.success === true) return { ok: true, authorized: true, xsrfToken: xsrf.token, status: postRes.status };
      const redir = typeof data.unauthorized_redirect_uri === 'string' ? data.unauthorized_redirect_uri.trim() : '';
      if (redir) {
        const safe = sanitizeDriveAuthRedirectUri(redir, options?.accountEmail);
        return safe
          ? { ok: true, authorized: false, xsrfToken: xsrf.token, unauthorizedRedirectUri: safe, status: postRes.status }
          : { ok: false, authorized: false, status: postRes.status, error: 'Google 返回了不受信任的 Drive 授权跳转地址，已拒绝打开。' };
      }
      return { ok: false, authorized: false, status: postRes.status, error: fmtDriveErr(postRes.status, data, options?.accountEmail, true) };
    } catch (err) {
      return { ok: false, authorized: false, status: 0, error: scrubSecretsFromText(err instanceof Error ? err.message : String(err)) };
    }
  }

  async applyDriveCredentialPropagation(accountId: string, endpoint: string, options?: { xsrfToken?: string; accountEmail?: string; signal?: AbortSignal }): Promise<DrivePropagationApplyResult> {
    const ep = endpoint.trim();
    if (!ep) return { ok: false, status: 400, error: M_EP_REQ };
    try {
      let token = options?.xsrfToken?.trim() || '';
      let cached = Boolean(token);
      if (!token) {
        const xsrf = await fetchDriveXsrf(this.c, accountId, ep, options?.signal);
        if (!xsrf.ok) return { ok: false, status: xsrf.status, error: xsrf.error };
        token = xsrf.token;
      }
      const p = drivePath(ep, false);
      for (let i = 0; i < 2; i += 1) {
        const postRes = await postDriveProp(this.c, accountId, p, token, 20_000, options?.signal);
        if (postRes.ok) return { ok: true, status: postRes.status };
        if (i === 0 && cached && (postRes.status === 401 || postRes.status === 403)) {
          const ref = await fetchDriveXsrf(this.c, accountId, ep, options?.signal);
          if (ref.ok) {
            token = ref.token;
            cached = false;
            continue;
          }
        }
        return { ok: false, status: postRes.status, error: fmtDriveErr(postRes.status, parsePropagationResponseJson(postRes.text), options?.accountEmail, true) };
      }
      return { ok: false, status: 500, error: M_DRIVE_FAIL };
    } catch (err) {
      return { ok: false, status: 0, error: scrubSecretsFromText(err instanceof Error ? err.message : String(err)) };
    }
  }
}
