import crypto from 'node:crypto';
import { httpRequest, stripXssi } from '../net/http.js';
import { scrubSecretsFromText } from '../net/proxy-pool.js';
import type { PluginStore } from '../state/store.js';
import type { AuthManager } from './auth.js';

export const DEFAULT_CRM_DOMAIN = 'https://cloudresourcemanager.googleapis.com';
export const DEFAULT_SERVICE_USAGE_DOMAIN = 'https://serviceusage.googleapis.com';
export const COLAB_PUBLIC_API_SERVICE = 'colaboratory.googleapis.com';
export const SERVICE_USAGE_API_SERVICE = 'serviceusage.googleapis.com';

const SLASH_RE = /\/+$/;
const TOS_RE = /TOS_NOT_ACCEPTED|TERMS[_ ]OF[_ ]SERVICE|ACCEPT THE TERMS|MUST ACCEPT GOOGLE CLOUD/i;
const SU_DISABLED_RE = /SERVICE_DISABLED|HAS NOT BEEN USED IN PROJECT|IT IS DISABLED/i;
const SU_SVC_RE = /SERVICEUSAGE\.GOOGLEAPIS\.COM|SERVICE USAGE API/i;

export type QuotaProjectErrorCode =
  | 'MISSING_ACCOUNT'
  | 'FROZEN_ACCOUNT'
  | 'TOS_NOT_ACCEPTED'
  | 'AUTH_ERROR'
  | 'BOOTSTRAP_FAILED';

export class QuotaProjectError extends Error {
  readonly code: QuotaProjectErrorCode;
  readonly status?: number;
  constructor(code: QuotaProjectErrorCode, message: string, status?: number) {
    super(scrubSecretsFromText(message));
    this.name = 'QuotaProjectError';
    this.code = code;
    this.status = status;
  }
}

export interface GcpProjectSummary {
  name?: string;
  projectId: string;
  displayName?: string;
  state?: string;
}

export interface QuotaProjectManagerOptions {
  crmDomain?: string;
  serviceUsageDomain?: string;
  enablePropagationDelayMs?: number;
  lroPollIntervalMs?: number;
  lroTimeoutMs?: number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface EnsureQuotaProjectOptions {
  forceRefresh?: boolean;
  excludeProjectId?: string;
  signal?: AbortSignal;
}

export interface AuthedHttpResult {
  ok: boolean;
  status: number;
  text: string;
  retryAfterMs?: number | null;
}

interface GcpOp {
  name?: string;
  done?: boolean;
  error?: { code?: number; message?: string; status?: string; details?: unknown[] };
  response?: Record<string, unknown>;
}

interface QpCtx {
  s: PluginStore;
  a: AuthManager;
  crm: string;
  su: string;
  propMs: number;
  pollMs: number;
  lroMs: number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function isLoopbackDomain(domain: string): boolean {
  try {
    return /^(?:127\.0\.0\.1|localhost|\[?::1\]?)$/i.test(new URL(domain).hostname);
  } catch {
    return false;
  }
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<void>((res, rej) => {
    const onA = () => {
      clearTimeout(t);
      rej(new DOMException('Aborted', 'AbortError'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onA);
      res();
    }, ms);
    signal?.addEventListener('abort', onA, { once: true });
  });
}

export function raceAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) return p.then((value) => ({ aborted: false as const, value }));
  if (signal.aborted) return Promise.resolve({ aborted: true as const });
  return new Promise((res, rej) => {
    const onA = () => res({ aborted: true as const });
    signal.addEventListener('abort', onA, { once: true });
    p.then(
      (value) => {
        signal.removeEventListener('abort', onA);
        res({ aborted: false as const, value });
      },
      (err) => {
        signal.removeEventListener('abort', onA);
        rej(err);
      }
    );
  });
}

export function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  const s = stripXssi(raw || '').trim();
  if (!s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function fetchAuthed(
  store: PluginStore,
  auth: AuthManager,
  accountId: string,
  url: string,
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
  const proxyConfig = await store.getConfig();
  const method = (opts.method ?? 'GET').toUpperCase();
  for (let i = 0; i < 2; i += 1) {
    const token = await auth.getAccessToken(accountId, i > 0);
    const res = await httpRequest(url, {
      ...opts,
      method,
      timeoutMs: opts.timeoutMs ?? 15_000,
      retries: opts.retries ?? 0,
      accountId,
      proxyConfig,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...opts.headers },
    });
    if (res.status === 401 && i === 0) {
      auth.invalidateToken(accountId);
      continue;
    }
    return { ok: res.ok, status: res.status, text: res.text, retryAfterMs: res.retryAfterMs };
  }
  return { ok: false, status: 401, text: 'Unauthorized' };
}

const strSafe = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));

export function isTosNotAcceptedError(raw: unknown): boolean {
  return TOS_RE.test(strSafe(raw));
}

const isSuDisabled = (text: string) => SU_DISABLED_RE.test(text) && SU_SVC_RE.test(text);

function freePrio(p: GcpProjectSummary): number {
  const id = typeof p?.projectId === 'string' ? p.projectId.trim() : '';
  const st = typeof p?.state === 'string' ? p.state.trim().toUpperCase() : '';
  if (!id || (st && st !== 'ACTIVE')) return -1;
  if (id.startsWith('agy-colab-api-')) return 1;
  if (id.startsWith('colab-cli-public-api-')) return 2;
  return p.displayName === 'Default Gemini Project' && id.startsWith('gen-lang-client-') ? 3 : -1;
}

export function isSafeFreeQuotaProject(project: GcpProjectSummary): boolean {
  return freePrio(project) > 0;
}

export function selectSafeFreeQuotaProjects(projects: readonly GcpProjectSummary[]): string[] {
  const b: [string[], string[], string[]] = [[], [], []];
  const seen = new Set<string>();
  for (const p of projects) {
    const prio = freePrio(p);
    if (prio < 1) continue;
    const id = p.projectId.trim();
    if (!seen.has(id)) {
      seen.add(id);
      b[prio - 1].push(id);
    }
  }
  return [...b[0], ...b[1], ...b[2]];
}

const tosErr = () =>
  new QuotaProjectError(
    'TOS_NOT_ACCEPTED',
    '账号未同意 GCP 服务条款 (TOS_NOT_ACCEPTED)，请访问 https://console.cloud.google.com 同意条款后重试 (Accept GCP Terms of Service at https://console.cloud.google.com)',
    403
  );

/** NEVER attaches `x-goog-user-project` or `?authuser=0`. */
async function gcpReq(
  ctx: QpCtx,
  id: string,
  url: string,
  method = 'GET',
  body?: string,
  timeoutMs = 15_000
): Promise<AuthedHttpResult> {
  const res = await fetchAuthed(ctx.s, ctx.a, id, url, {
    method,
    body,
    timeoutMs,
    retries: method === 'GET' ? 1 : 0,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
  });
  if (res.status === 401) throw new QuotaProjectError('AUTH_ERROR', 'OAuth 授权失效 (401)', 401);
  if (isTosNotAcceptedError(res.text)) throw tosErr();
  return res;
}

async function pollGcpLro(
  ctx: QpCtx,
  id: string,
  domain: string,
  ver: 'v1' | 'v3',
  op: GcpOp
): Promise<{ ok: true; op: GcpOp } | { ok: false; status: number; reason: string }> {
  const deadline = Date.now() + ctx.lroMs;
  while (!op.done) {
    if (!op.name) return { ok: true, op };
    if (Date.now() >= deadline) return { ok: false, status: 0, reason: `LRO timeout (${op.name})` };
    await ctx.sleep(ctx.pollMs);
    const n = op.name.trim().replace(/^\/+/, '');
    const res = await gcpReq(ctx, id, n.startsWith(`${ver}/`) ? `${domain}/${n}` : `${domain}/${ver}/${n}`);
    if (!res.ok) return { ok: false, status: res.status, reason: scrubSecretsFromText(res.text.slice(0, 160) || `HTTP ${res.status}`) };
    op = (parseJsonObjectSafe(res.text) ?? {}) as GcpOp;
  }
  if (op.error) {
    if (isTosNotAcceptedError(op.error)) throw tosErr();
    return {
      ok: false,
      status: typeof op.error.code === 'number' ? op.error.code : 500,
      reason: scrubSecretsFromText(op.error.message || strSafe(op.error).slice(0, 160)),
    };
  }
  return { ok: true, op };
}

async function enableSvc(
  ctx: QpCtx,
  id: string,
  pid: string,
  svc: string
): Promise<{ ok: true } | { ok: false; reason: string; suDisabled?: boolean }> {
  const res = await gcpReq(
    ctx,
    id,
    `${ctx.su}/v1/projects/${encodeURIComponent(pid)}/services/${encodeURIComponent(svc)}:enable`,
    'POST',
    '{}',
    20_000
  );
  if (!res.ok) {
    return {
      ok: false,
      reason: scrubSecretsFromText(res.text.slice(0, 160) || `HTTP ${res.status}`),
      suDisabled: res.status === 403 && isSuDisabled(res.text),
    };
  }
  const polled = await pollGcpLro(ctx, id, ctx.su, 'v1', (parseJsonObjectSafe(res.text) ?? {}) as GcpOp);
  if (!polled.ok) return { ok: false, reason: polled.reason };
  if (ctx.propMs > 0) await ctx.sleep(ctx.propMs);
  return { ok: true };
}

async function ensureColab(ctx: QpCtx, id: string, pid: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const url = `${ctx.su}/v1/projects/${encodeURIComponent(pid)}/services/${COLAB_PUBLIC_API_SERVICE}`;
  let triedSu = false;
  const trySu = async () => {
    if (triedSu) return { ok: false as const, reason: '' };
    triedSu = true;
    return enableSvc(ctx, id, pid, SERVICE_USAGE_API_SERVICE);
  };
  for (let pass = 0; pass < 2; pass += 1) {
    const res = await gcpReq(ctx, id, url);
    if (res.status === 403 && isSuDisabled(res.text) && !triedSu) {
      const su = await trySu();
      if (su.ok) continue;
      return { ok: false, reason: su.reason };
    }
    if (!res.ok) return { ok: false, reason: scrubSecretsFromText(`HTTP ${res.status}: ${res.text.slice(0, 160)}`) };
    if (String((parseJsonObjectSafe(res.text) ?? {}).state || '').trim().toUpperCase() === 'ENABLED') return { ok: true };
    const en = await enableSvc(ctx, id, pid, COLAB_PUBLIC_API_SERVICE);
    if (en.ok) return { ok: true };
    if (en.suDisabled && !triedSu) {
      const su = await trySu();
      if (su.ok) continue;
    }
    return { ok: false, reason: en.reason };
  }
  return { ok: false, reason: `enable failed (${pid})` };
}

async function searchFree(ctx: QpCtx, id: string): Promise<string[]> {
  const all: GcpProjectSummary[] = [];
  let tok = '';
  for (let i = 0; i < 3; i += 1) {
    const res = await gcpReq(
      ctx,
      id,
      `${ctx.crm}/v3/projects:search?query=state%3AACTIVE${tok ? `&pageToken=${encodeURIComponent(tok)}` : ''}`
    );
    if (!res.ok) throw new QuotaProjectError('BOOTSTRAP_FAILED', `CRM HTTP ${res.status}: ${res.text.slice(0, 140)}`, res.status);
    const data = parseJsonObjectSafe(res.text) ?? {};
    if (Array.isArray(data.projects)) all.push(...(data.projects as GcpProjectSummary[]));
    tok = typeof data.nextPageToken === 'string' ? data.nextPageToken.trim() : '';
    if (!tok) break;
  }
  return selectSafeFreeQuotaProjects(all);
}

async function createFree(ctx: QpCtx, id: string): Promise<string> {
  for (let i = 0; i < 2; i += 1) {
    const projectId = `agy-colab-api-${crypto.randomBytes(4).toString('hex')}`;
    const res = await gcpReq(
      ctx,
      id,
      `${ctx.crm}/v3/projects`,
      'POST',
      JSON.stringify({ projectId, displayName: 'Agy Colab Public API' }),
      20_000
    );
    if (res.status === 409 && i === 0) continue;
    if (!res.ok) throw new QuotaProjectError('BOOTSTRAP_FAILED', `create ${projectId} (${res.status}): ${res.text.slice(0, 140)}`, res.status);
    const polled = await pollGcpLro(ctx, id, ctx.crm, 'v3', (parseJsonObjectSafe(res.text) ?? {}) as GcpOp);
    if (!polled.ok) throw new QuotaProjectError('BOOTSTRAP_FAILED', `create ${projectId}: ${polled.reason}`, polled.status || undefined);
    return (typeof polled.op.response?.projectId === 'string' && polled.op.response.projectId.trim()) || projectId;
  }
  throw new QuotaProjectError('BOOTSTRAP_FAILED', 'projectId conflict');
}

async function bootstrapQuota(ctx: QpCtx, id: string, opts?: EnsureQuotaProjectOptions): Promise<string> {
  const creds = await ctx.s.getAccountCredentials(id);
  const cur = creds?.quota_project_id?.trim() || '';
  if (!opts?.forceRefresh && cur && creds?.colab_api_enabled === true) return cur;

  const tried = new Set<string>(opts?.excludeProjectId?.trim() ? [opts.excludeProjectId.trim()] : []);
  let lastErr = '';
  const tryId = async (pid: string): Promise<string | null> => {
    if (!pid || tried.has(pid)) return null;
    tried.add(pid);
    const r = await ensureColab(ctx, id, pid);
    if (r.ok) {
      const st = ctx.s as Partial<PluginStore>;
      if (typeof st.updateAccountCredentials === 'function') {
        await st.updateAccountCredentials(id, { quota_project_id: pid, colab_api_enabled: true });
      }
      return pid;
    }
    lastErr = r.reason;
    return null;
  };

  const hitCur = await tryId(cur);
  if (hitCur) return hitCur;

  let list: string[] = [];
  try {
    list = await searchFree(ctx, id);
  } catch (e) {
    if (e instanceof QuotaProjectError && (e.code === 'AUTH_ERROR' || e.code === 'TOS_NOT_ACCEPTED')) throw e;
    lastErr = scrubSecretsFromText(e instanceof Error ? e.message : String(e));
  }
  for (const pid of list) {
    const hit = await tryId(pid);
    if (hit) return hit;
  }

  const created = await createFree(ctx, id);
  const hitNew = await tryId(created);
  if (hitNew) return hitNew;
  throw new QuotaProjectError('BOOTSTRAP_FAILED', `GCP Quota Project (${created}): ${lastErr}`);
}

export class QuotaProjectManager {
  private readonly c: QpCtx;
  private readonly f = new Map<string, Promise<string>>();

  constructor(store: PluginStore, auth: AuthManager, options: QuotaProjectManagerOptions = {}) {
    const crm = (options.crmDomain || DEFAULT_CRM_DOMAIN).replace(SLASH_RE, '');
    const su = (options.serviceUsageDomain || DEFAULT_SERVICE_USAGE_DOMAIN).replace(SLASH_RE, '');
    const local = isLoopbackDomain(crm) || isLoopbackDomain(su);
    this.c = {
      s: store,
      a: auth,
      crm,
      su,
      propMs: Math.max(0, options.enablePropagationDelayMs ?? (local ? 10 : 2_000)),
      pollMs: Math.max(0, options.lroPollIntervalMs ?? (local ? 10 : 1_500)),
      lroMs: Math.max(1_000, options.lroTimeoutMs ?? 45_000),
      sleep: options.sleepFn ?? sleepAbortable,
    };
  }

  async invalidate(accountId: string, options?: { clearProject?: boolean; expectedProjectId?: string }): Promise<boolean> {
    const st = this.c.s as Partial<PluginStore>;
    if (typeof st.updateAccountCredentials !== 'function') return true;
    const expected = options?.expectedProjectId?.trim();
    if (expected) {
      const cur = await this.c.s.getAccountCredentials(accountId).catch(() => null);
      const curId = cur?.quota_project_id?.trim();
      if (curId && curId !== expected && cur?.colab_api_enabled === true) return false;
    }
    await st
      .updateAccountCredentials(
        accountId,
        options?.clearProject ? { quota_project_id: undefined, colab_api_enabled: false } : { colab_api_enabled: false }
      )
      .catch(() => null);
    return true;
  }

  async ensureQuotaProject(accountId: string, options?: EnsureQuotaProjectOptions): Promise<string> {
    const id = accountId.trim();
    const meta = id ? await this.c.s.getAccountMeta(id) : null;
    if (!meta) throw new QuotaProjectError('MISSING_ACCOUNT', `账号 ${id} 不存在`);
    if (meta.frozen) throw new QuotaProjectError('FROZEN_ACCOUNT', `账号 ${meta.label || id} 凭据已冻结`);
    if (options?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!options?.forceRefresh) {
      const creds = await this.c.s.getAccountCredentials(id);
      const cached = creds?.quota_project_id?.trim();
      if (cached && creds?.colab_api_enabled === true) return cached;
    }
    let flight = this.f.get(id);
    if (!flight) {
      const next = bootstrapQuota(this.c, id, options).finally(() => {
        if (this.f.get(id) === next) this.f.delete(id);
      });
      this.f.set(id, next);
      flight = next;
    }
    const r = await raceAbort(flight, options?.signal);
    if (r.aborted) throw new DOMException('Aborted', 'AbortError');
    return r.value;
  }
}
