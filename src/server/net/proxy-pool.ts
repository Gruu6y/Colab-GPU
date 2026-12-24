import { ProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';

export type ProxyPoolStrategy = 'per_account' | 'fastest' | 'round_robin';

export interface ProxyNodeConfig {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
}

export interface ProxyNodeHealth {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  healthy: boolean;
  latencyMs: number | null;
  consecutiveFailures: number;
  successCount: number;
  failureCount: number;
  rateLimit429Count: number;
  cooldownUntil: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface ProxyPoolSnapshot {
  enabled: boolean;
  strategy: ProxyPoolStrategy;
  totalCount: number;
  enabledCount: number;
  healthyCount: number;
  nodes: ProxyNodeHealth[];
}

export interface ProxyRoutingConfig {
  proxyEnabled: boolean;
  proxyUrl: string;
  proxyPool?: ProxyNodeConfig[];
  proxyPoolStrategy?: ProxyPoolStrategy;
}

export type ValidateProxyUrlResult =
  | { ok: true; normalized: string }
  | { ok: false; error: string };

export interface EndpointProbeDetail {
  name: string;
  url: string;
  ok: boolean;
  status: number | null;
  latencyMs: number;
  error?: string;
}

export interface ProxyProbeResult {
  ok: boolean;
  oauthStatus: number | null;
  colabStatus: number | null;
  latencyMs: number;
  error: string | null;
}

export interface ProxyPoolProbeResult {
  nodes: ProxyNodeHealth[];
  healthyCount: number;
  totalCount: number;
}

export interface SelectedProxyNode {
  node: ProxyNodeConfig;
  dispatcher: ProxyAgent;
  isFallback: boolean;
}

export interface SelectNodeOptions {
  accountId?: string;
  excludeNodeIds?: ReadonlySet<string>;
}

export interface RecordFailureOptions {
  poolSize?: number;
  immediateCooldown?: boolean;
  skipRecycle?: boolean;
}

export interface ProxyPoolManagerOptions {
  now?: () => number;
  fetchFn?: typeof undiciFetch;
  agentFactory?: (uri: string, connectTimeoutMs?: number) => ProxyAgent;
}

export const LEGACY_DEFAULT_NODE_ID = 'legacy-default';

export const PROXY_PROBE_TARGETS = [
  { name: 'Google OAuth2', url: 'https://www.googleapis.com/oauth2/v3/certs' },
  { name: 'Colab API (/tun/m)', url: 'https://colab.research.google.com/tun/m/ccu-info?authuser=0' },
  { name: 'Colab Public API (v1beta)', url: 'https://colaboratory.googleapis.com/v1beta/runtimes' },
] as const;

const VALID_STRATEGIES = new Set<ProxyPoolStrategy>(['per_account', 'fastest', 'round_robin']);
const BASE_NETWORK_COOLDOWN_MS = 15_000;
const MAX_NETWORK_COOLDOWN_MS = 180_000;
const BASE_429_COOLDOWN_MS = 10_000;
const MAX_429_COOLDOWN_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const MAX_CONCURRENT_PROBES = 8;

interface InternalNodeState {
  url: string;
  healthy: boolean;
  latencyMs: number | null;
  consecutiveFailures: number;
  consecutive429s: number;
  successCount: number;
  failureCount: number;
  rateLimit429Count: number;
  cooldownUntilMs: number | null;
  cooldownReason: 'network' | '429' | null;
  lastCheckedAt: string | null;
  lastError: string | null;
}

const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001F\u007F]/;
const MASK_PROXY_FALLBACK_RE = /(\/\/|^)([^/\s?#]+)@/g;
const PROXY_CREDENTIAL_TEXT_RE = /(https?:\/\/)([^/\s?#]+)@/gi;
const BEARER_TOKEN_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const HF_TOKEN_RE = /\bhf_[A-Za-z0-9]{10,}\b/g;
const NAMED_SECRET_RE =
  /((?:HF_TOKEN|HUGGINGFACE_HUB_TOKEN|HUGGING_FACE_HUB_TOKEN|X-Colab-Runtime-Proxy-Token|proxyToken|refresh_token|client_secret|access_token)\s*[:=]\s*['"]?)([^\s'"`\\,;}{]{4,})/gi;

interface PoolSnapshotEntry {
  kind: 0 | 1 | 2 | 3; // 0: null/undef, 1: string, 2: object, 3: other
  str: string;
  id: unknown;
  name: unknown;
  url: unknown;
  enabled: unknown;
}

interface MemoizedPoolNodes {
  isArray: boolean;
  entries: PoolSnapshotEntry[];
  allNodes: ProxyNodeConfig[];
  enabledNodes: ProxyNodeConfig[];
}

interface MemoizedActiveResolution {
  proxyEnabled: boolean;
  proxyUrl: string;
  pool: MemoizedPoolNodes | null;
  activeNodes: ProxyNodeConfig[];
  nodeIdsSignature: string;
  nodeIndexById: Map<string, number>;
  errorMsg: string | null;
}

const EMPTY_PROXY_NODES: ProxyNodeConfig[] = [];
const EMPTY_NODE_INDEX_MAP = new Map<string, number>();
const DISABLED_ACTIVE_RESOLUTION: MemoizedActiveResolution = {
  proxyEnabled: false,
  proxyUrl: '',
  pool: null,
  activeNodes: EMPTY_PROXY_NODES,
  nodeIdsSignature: '',
  nodeIndexById: EMPTY_NODE_INDEX_MAP,
  errorMsg: null,
};

function poolSnapshotMatches(cached: MemoizedPoolNodes, rawPool: unknown): boolean {
  const isArr = Array.isArray(rawPool);
  if (cached.isArray !== isArr) return false;
  if (!isArr) return true;
  const entries = cached.entries;
  if (entries.length !== rawPool.length) return false;
  for (let i = 0; i < rawPool.length; i += 1) {
    const item = rawPool[i] as unknown;
    const entry = entries[i];
    if (item === null || item === undefined) {
      if (entry.kind !== 0) return false;
    } else if (typeof item === 'string') {
      if (entry.kind !== 1 || entry.str !== item) return false;
    } else if (typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      if (
        entry.kind !== 2 ||
        entry.id !== rec.id ||
        entry.name !== rec.name ||
        entry.url !== rec.url ||
        entry.enabled !== rec.enabled
      ) {
        return false;
      }
    } else if (entry.kind !== 3) {
      return false;
    }
  }
  return true;
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function defaultAgentFactory(uri: string, connectTimeoutMs = 10_000): ProxyAgent {
  return new ProxyAgent({
    uri,
    keepAliveTimeout: 15_000,
    keepAliveMaxTimeout: 60_000,
    connections: 32,
    connectTimeout: connectTimeoutMs,
  });
}

function formatNormalizedUrl(parsed: URL): string {
  if (parsed.pathname === '/' && !parsed.search && !parsed.hash) {
    return parsed.href.endsWith('/') ? parsed.href.slice(0, -1) : parsed.href;
  }
  return parsed.href;
}

export function isValidProxyPoolStrategy(value: unknown): value is ProxyPoolStrategy {
  return typeof value === 'string' && VALID_STRATEGIES.has(value as ProxyPoolStrategy);
}

export function normalizeProxyPoolStrategy(value: unknown): ProxyPoolStrategy {
  return isValidProxyPoolStrategy(value) ? value : 'per_account';
}

export function validateProxyUrl(raw: string): ValidateProxyUrlResult {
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

  if (CONTROL_OR_SPACE_RE.test(trimmed)) {
    return {
      ok: false,
      error: '代理地址包含非法空白或控制字符，请检查输入',
    };
  }

  if (!SCHEME_PREFIX_RE.test(trimmed)) {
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

  return {
    ok: true,
    normalized: formatNormalizedUrl(parsed),
  };
}

export function maskProxyUrl(raw: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  if (SCHEME_PREFIX_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const hasAuth = Boolean(parsed.username || parsed.password);
      const authPart = parsed.password ? '***:***' : parsed.username ? '***' : '';
      const suffix =
        parsed.pathname === '/' && !parsed.search && !parsed.hash
          ? ''
          : `${parsed.pathname}${parsed.search}${parsed.hash}`;
      if (!hasAuth) {
        return `${parsed.protocol}//${parsed.host}${suffix}`;
      }
      return `${parsed.protocol}//${authPart}@${parsed.host}${suffix}`;
    } catch {
      // fall through to regex masking
    }
  }
  return trimmed.includes('@') ? trimmed.replace(MASK_PROXY_FALLBACK_RE, '$1***@') : trimmed;
}

export function scrubProxyCredentialsFromText(text: string): string {
  if (!text || !text.includes('@') || !text.includes('://')) return text;
  return text.replace(PROXY_CREDENTIAL_TEXT_RE, '$1***@');
}

export function maskHfToken(token: string): string {
  const clean = String(token || '').trim();
  if (!clean) return '****';
  if (clean.length <= 10) {
    return `${clean.slice(0, 3)}****`;
  }
  return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
}

export function scrubSecretsFromText(text: string, extraSecrets: readonly string[] = []): string {
  if (!text) return text;
  let out = scrubProxyCredentialsFromText(text);
  // Mask Bearer / Colab proxy / HF / OAuth token-like patterns after cheap character pre-checks
  if (
    out.length >= 15 &&
    (out.includes('B') || out.includes('b')) &&
    (out.includes('e') || out.includes('E')) &&
    (out.includes('r') || out.includes('R'))
  ) {
    out = out.replace(BEARER_TOKEN_RE, '$1***');
  }
  if (out.length >= 13 && out.includes('hf_')) {
    out = out.replace(HF_TOKEN_RE, 'hf_***');
  }
  if (
    out.length >= 13 &&
    (out.includes(':') || out.includes('=')) &&
    (out.includes('t') || out.includes('T'))
  ) {
    out = out.replace(NAMED_SECRET_RE, '$1***');
  }
  if (extraSecrets.length > 0) {
    for (const secret of extraSecrets) {
      const trimmed = typeof secret === 'string' ? secret.trim() : '';
      if (trimmed.length >= 6 && out.includes(trimmed)) {
        out = out.split(trimmed).join('***');
      }
    }
  }
  return out;
}

function buildDefaultNodeName(normalizedUrl: string): string {
  try {
    const parsed = new URL(normalizedUrl);
    return parsed.host || maskProxyUrl(normalizedUrl);
  } catch {
    return maskProxyUrl(normalizedUrl);
  }
}

function buildUniqueNodeId(candidateId: string, normalizedUrl: string, seenIds: Set<string>): string {
  const cleaned = candidateId.trim();
  let base = cleaned || `proxy-${fnv1a32(normalizedUrl).toString(16).padStart(8, '0')}`;
  if (!seenIds.has(base)) {
    seenIds.add(base);
    return base;
  }
  let suffix = 2;
  while (seenIds.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  base = `${base}-${suffix}`;
  seenIds.add(base);
  return base;
}

export function normalizeProxyPoolNodes(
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

  const result: ProxyNodeConfig[] = [];
  const seenUrls = new Set<string>();
  const seenIds = new Set<string>();

  for (let i = 0; i < nodes.length; i += 1) {
    const item = nodes[i];
    if (item === null || item === undefined) {
      if (strict) {
        throw new Error(`代理节点 #${i + 1} 为空`);
      }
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
      if (strict) {
        throw new Error(`代理节点 #${i + 1} 格式无效`);
      }
      continue;
    }

    if (!rawUrl) {
      if (strict) {
        throw new Error(`代理节点 #${i + 1} 缺少代理地址`);
      }
      continue;
    }

    const validation = validateProxyUrl(rawUrl);
    if (!validation.ok) {
      if (strict) {
        throw new Error(`代理节点 #${i + 1} (${maskProxyUrl(rawUrl)}) 无效：${validation.error}`);
      }
      continue;
    }

    if (seenUrls.has(validation.normalized)) {
      continue;
    }
    seenUrls.add(validation.normalized);

    const id = buildUniqueNodeId(rawId, validation.normalized, seenIds);
    const name = rawName || buildDefaultNodeName(validation.normalized);

    result.push({
      id,
      name,
      url: validation.normalized,
      enabled,
    });
  }

  return result;
}

function isImmediateSocketDeathError(errorMsg: string): boolean {
  const upper = errorMsg.toUpperCase();
  return (
    upper.includes('ECONNREFUSED') ||
    upper.includes('ENOTFOUND') ||
    upper.includes('EHOSTUNREACH') ||
    upper.includes('ENETUNREACH') ||
    upper.includes('ECONNRESET') ||
    upper.includes('EPIPE') ||
    upper.includes('UND_ERR_SOCKET') ||
    upper.includes('UND_ERR_CONNECT_TIMEOUT') ||
    upper.includes('OTHER SIDE CLOSED') ||
    upper.includes('SOCKET HANG UP') ||
    upper.includes('PROXY AUTHENTICATION') ||
    upper.includes('(407)') ||
    upper.includes('代理连接抖动已重置') ||
    upper.includes('连接被拒绝')
  );
}

function formatProbeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return scrubProxyCredentialsFromText(raw);
}

export interface EphemeralEndpointsProbeOutput {
  ok: boolean;
  oauthStatus: number | null;
  colabStatus: number | null;
  latencyMs: number;
  error: string | null;
  probes: EndpointProbeDetail[];
}

export async function probeEndpointsWithEphemeralProxy(options: {
  proxyUrl?: string | null;
  timeoutMs?: number;
  fetchFn?: typeof undiciFetch;
  agentFactory?: (uri: string, connectTimeoutMs?: number) => ProxyAgent;
}): Promise<EphemeralEndpointsProbeOutput> {
  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const fetchImpl = options.fetchFn ?? undiciFetch;
  const makeAgent = options.agentFactory ?? defaultAgentFactory;

  let ephemeralAgent: ProxyAgent | undefined;
  const rawProxyUrl = typeof options.proxyUrl === 'string' ? options.proxyUrl.trim() : '';

  if (rawProxyUrl) {
    const validation = validateProxyUrl(rawProxyUrl);
    if (!validation.ok) {
      const probes: EndpointProbeDetail[] = PROXY_PROBE_TARGETS.map((target) => ({
        name: target.name,
        url: target.url,
        ok: false,
        status: null,
        latencyMs: 0,
        error: validation.error,
      }));
      return {
        ok: false,
        oauthStatus: null,
        colabStatus: null,
        latencyMs: 0,
        error: validation.error,
        probes,
      };
    }

    try {
      ephemeralAgent = makeAgent(validation.normalized, Math.min(timeoutMs, 10_000));
    } catch (err) {
      const msg = formatProbeError(err);
      const probes: EndpointProbeDetail[] = PROXY_PROBE_TARGETS.map((target) => ({
        name: target.name,
        url: target.url,
        ok: false,
        status: null,
        latencyMs: 0,
        error: msg,
      }));
      return {
        ok: false,
        oauthStatus: null,
        colabStatus: null,
        latencyMs: 0,
        error: msg,
        probes,
      };
    }
  }

  const overallStart = performance.now();
  try {
    const probes = await Promise.all(
      PROXY_PROBE_TARGETS.map(async (target): Promise<EndpointProbeDetail> => {
        const started = performance.now();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const init: UndiciRequestInit = {
            method: 'GET',
            signal: controller.signal,
            headers: {
              Accept: 'application/json',
              'X-Colab-Client-Agent': 'colab-cli',
            },
            ...(ephemeralAgent ? { dispatcher: ephemeralAgent } : {}),
          };
          const resp = await fetchImpl(target.url, init);
          await resp.body?.cancel().catch(() => {});
          const latencyMs = Math.max(0, Math.round(performance.now() - started));
          // 401/403 from Colab without auth header still proves full TLS + route reachability
          const reachable = resp.status > 0 && resp.status < 500;
          return {
            name: target.name,
            url: target.url,
            ok: reachable,
            status: resp.status,
            latencyMs,
            ...(reachable ? {} : { error: `HTTP ${resp.status} ${resp.statusText}`.trim() }),
          };
        } catch (err) {
          const latencyMs = Math.max(0, Math.round(performance.now() - started));
          return {
            name: target.name,
            url: target.url,
            ok: false,
            status: null,
            latencyMs,
            error: formatProbeError(err),
          };
        } finally {
          clearTimeout(timer);
        }
      })
    );

    const overallLatencyMs = Math.max(0, Math.round(performance.now() - overallStart));
    const oauthProbe = probes[0];
    const colabProbe = probes[1];
    const ok = probes.every((p) => p.ok);
    const errors = probes
      .filter((p) => !p.ok)
      .map((p) => `${p.name}: ${p.error ?? `HTTP ${p.status ?? 'N/A'}`}`);

    return {
      ok,
      oauthStatus: oauthProbe?.status ?? null,
      colabStatus: colabProbe?.status ?? null,
      latencyMs: overallLatencyMs,
      error: ok ? null : errors.join('；'),
      probes,
    };
  } finally {
    if (ephemeralAgent) {
      await ephemeralAgent.close().catch(() => {});
    }
  }
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        results[idx] = await worker(items[idx], idx);
      }
    })
  );
  return results;
}

export class ProxyPoolManager {
  private readonly agents = new Map<string, ProxyAgent>();
  private readonly healthMap = new Map<string, InternalNodeState>();
  private readonly nodeIdToUrl = new Map<string, string>();
  private readonly now: () => number;
  private readonly fetchFn: typeof undiciFetch;
  private readonly agentFactory: (uri: string, connectTimeoutMs?: number) => ProxyAgent;
  private rrCursor = 0;
  private fastestTieCursor = 0;
  private lastEnabledNodeCount = 0;
  private memoizedPool: MemoizedPoolNodes | null = null;
  private memoizedActive: MemoizedActiveResolution | null = null;
  private affinityPoolSignature: string | null = null;
  private affinityRoster: string[] = [];
  private affinityRosterBound = false;
  private readonly accountSlotBindings = new Map<string, string>();

  constructor(options?: ProxyPoolManagerOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.fetchFn = options?.fetchFn ?? undiciFetch;
    this.agentFactory = options?.agentFactory ?? defaultAgentFactory;
  }

  private createFreshState(url: string): InternalNodeState {
    return {
      url,
      healthy: true,
      latencyMs: null,
      consecutiveFailures: 0,
      consecutive429s: 0,
      successCount: 0,
      failureCount: 0,
      rateLimit429Count: 0,
      cooldownUntilMs: null,
      cooldownReason: null,
      lastCheckedAt: null,
      lastError: null,
    };
  }

  private ensureState(nodeId: string, url?: string): InternalNodeState {
    const existing = this.healthMap.get(nodeId);
    if (existing) {
      if (url && existing.url && existing.url !== url) {
        const fresh = this.createFreshState(url);
        this.healthMap.set(nodeId, fresh);
        this.nodeIdToUrl.set(nodeId, url);
        return fresh;
      }
      if (url && !existing.url) {
        existing.url = url;
      }
      if (url) {
        this.nodeIdToUrl.set(nodeId, url);
      }
      return existing;
    }

    const resolvedUrl = url ?? this.nodeIdToUrl.get(nodeId) ?? '';
    const state = this.createFreshState(resolvedUrl);
    this.healthMap.set(nodeId, state);
    if (resolvedUrl) {
      this.nodeIdToUrl.set(nodeId, resolvedUrl);
    }
    return state;
  }

  private isCooling(state: InternalNodeState, nowMs: number): boolean {
    if (state.cooldownUntilMs === null) return false;
    if (state.cooldownUntilMs > nowMs) return true;
    // Cooldown expired: clear timer and restore healthy=true for half-open recovery
    // (keep consecutiveFailures intact so an immediate repeat failure escalates backoff)
    state.cooldownUntilMs = null;
    state.cooldownReason = null;
    state.healthy = true;
    return false;
  }

  private getOrCreateAgent(rawUrl: string): ProxyAgent {
    const directCached = this.agents.get(rawUrl);
    if (directCached) {
      return directCached;
    }
    const validation = validateProxyUrl(rawUrl);
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    const normalized = validation.normalized;
    const cached = this.agents.get(normalized);
    if (cached) {
      return cached;
    }
    // Construct BEFORE writing to cache so construction failures never corrupt cache state
    const created = this.agentFactory(normalized, 10_000);
    this.agents.set(normalized, created);
    return created;
  }

  private getMemoizedPool(rawPool: unknown): MemoizedPoolNodes {
    if (this.memoizedPool && poolSnapshotMatches(this.memoizedPool, rawPool)) {
      return this.memoizedPool;
    }
    const isArray = Array.isArray(rawPool);
    const entries: PoolSnapshotEntry[] = isArray ? new Array(rawPool.length) : [];
    if (isArray) {
      for (let i = 0; i < rawPool.length; i += 1) {
        const item = rawPool[i] as unknown;
        if (item === null || item === undefined) {
          entries[i] = { kind: 0, str: '', id: undefined, name: undefined, url: undefined, enabled: undefined };
        } else if (typeof item === 'string') {
          entries[i] = { kind: 1, str: item, id: undefined, name: undefined, url: undefined, enabled: undefined };
        } else if (typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          entries[i] = { kind: 2, str: '', id: rec.id, name: rec.name, url: rec.url, enabled: rec.enabled };
        } else {
          entries[i] = { kind: 3, str: '', id: undefined, name: undefined, url: undefined, enabled: undefined };
        }
      }
    }
    const allNodes = normalizeProxyPoolNodes(rawPool);
    const enabledNodes = allNodes.filter((n) => n.enabled);
    const next: MemoizedPoolNodes = { isArray, entries, allNodes, enabledNodes };
    this.memoizedPool = next;
    return next;
  }

  private getMemoizedActive(config: ProxyRoutingConfig): MemoizedActiveResolution {
    if (!config.proxyEnabled) {
      return DISABLED_ACTIVE_RESOLUTION;
    }
    const rawProxyUrl = typeof config.proxyUrl === 'string' ? config.proxyUrl : '';
    const pool = this.getMemoizedPool(config.proxyPool);
    const cached = this.memoizedActive;
    if (cached && cached.proxyEnabled && cached.proxyUrl === rawProxyUrl && cached.pool === pool) {
      return cached;
    }

    let activeNodes: ProxyNodeConfig[] = EMPTY_PROXY_NODES;
    let errorMsg: string | null = null;

    if (pool.enabledNodes.length > 0) {
      activeNodes = pool.enabledNodes;
      for (const node of activeNodes) {
        this.ensureState(node.id, node.url);
      }
    } else {
      const legacyRaw = rawProxyUrl.trim();
      if (legacyRaw) {
        const validation = validateProxyUrl(legacyRaw);
        if (!validation.ok) {
          errorMsg = validation.error;
        } else {
          const legacyNode: ProxyNodeConfig = {
            id: LEGACY_DEFAULT_NODE_ID,
            name: '默认代理',
            url: validation.normalized,
            enabled: true,
          };
          this.ensureState(legacyNode.id, legacyNode.url);
          activeNodes = [legacyNode];
        }
      }
    }

    const nodeIndexById = new Map<string, number>();
    for (let i = 0; i < activeNodes.length; i += 1) {
      nodeIndexById.set(activeNodes[i].id, i);
    }
    const nodeIdsSignature = activeNodes.map((n) => n.id).join('\0');

    const next: MemoizedActiveResolution = {
      proxyEnabled: true,
      proxyUrl: rawProxyUrl,
      pool,
      activeNodes,
      nodeIdsSignature,
      nodeIndexById,
      errorMsg,
    };
    this.memoizedActive = next;
    return next;
  }

  /**
   * Sync the active (unfrozen) account roster used by `per_account` affinity so accounts
   * receive deterministic, collision-free 1-IP-per-account bindings whenever enabled nodes
   * >= active accounts, and frozen/removed accounts immediately release their IP slots.
   */
  public setAffinityAccounts(accountIds: Iterable<string>): void {
    const unique = new Set<string>();
    for (const raw of accountIds) {
      const id = typeof raw === 'string' ? raw.trim() : '';
      if (id) unique.add(id);
    }
    const nextRoster = Array.from(unique).sort();
    if (
      nextRoster.length === this.affinityRoster.length &&
      nextRoster.every((id, i) => id === this.affinityRoster[i])
    ) {
      return;
    }
    this.affinityRoster = nextRoster;
    this.affinityRosterBound = false;
    const allowed = new Set(nextRoster);
    for (const boundId of Array.from(this.accountSlotBindings.keys())) {
      if (!allowed.has(boundId)) {
        this.accountSlotBindings.delete(boundId);
      }
    }
  }

  public getAccountAffinityMap(config: ProxyRoutingConfig): Record<string, string> {
    const resolved = this.getMemoizedActive(config);
    if (resolved.errorMsg !== null || resolved.activeNodes.length === 0) {
      return {};
    }
    if (this.affinityRoster.length > 0) {
      this.resolvePerAccountPreferredIndex(resolved, this.affinityRoster[0]);
    } else if (this.accountSlotBindings.size > 0) {
      const firstBound = this.accountSlotBindings.keys().next().value;
      if (firstBound !== undefined) {
        this.resolvePerAccountPreferredIndex(resolved, firstBound);
      }
    }
    const result: Record<string, string> = {};
    for (const [acctId, nodeId] of this.accountSlotBindings.entries()) {
      if (resolved.nodeIndexById.has(nodeId)) {
        result[acctId] = nodeId;
      }
    }
    return result;
  }

  private resolvePerAccountPreferredIndex(
    resolved: MemoizedActiveResolution,
    accountId: string
  ): number {
    const activeNodes = resolved.activeNodes;
    const nodeCount = activeNodes.length;
    if (nodeCount <= 1) {
      return 0;
    }

    const signature = resolved.nodeIdsSignature;
    const nodeIndexById = resolved.nodeIndexById;

    // O(1) zero-allocation steady-state fast path
    if (signature === this.affinityPoolSignature && this.affinityRosterBound) {
      const existingNodeId = this.accountSlotBindings.get(accountId);
      if (existingNodeId !== undefined) {
        const existingIdx = nodeIndexById.get(existingNodeId);
        if (existingIdx !== undefined) {
          return existingIdx;
        }
      }
    }

    if (signature !== this.affinityPoolSignature) {
      this.affinityPoolSignature = signature;
      this.affinityRosterBound = false;
      for (const [acctId, boundNodeId] of Array.from(this.accountSlotBindings.entries())) {
        if (!nodeIndexById.has(boundNodeId)) {
          this.accountSlotBindings.delete(acctId);
        }
      }
      // If pool grew or changed so an existing node is now over-subscribed vs ideal balance,
      // evict excess bindings from overloaded nodes to immediately restore 1-IP-per-account isolation.
      const totalKnown = Math.max(this.accountSlotBindings.size, this.affinityRoster.length);
      const maxIdealLoad = Math.max(1, Math.ceil(totalKnown / nodeCount));
      const seenPerNode = new Map<string, number>();
      for (const acctId of Array.from(this.accountSlotBindings.keys()).sort()) {
        const boundNodeId = this.accountSlotBindings.get(acctId)!;
        const count = (seenPerNode.get(boundNodeId) ?? 0) + 1;
        if (count > maxIdealLoad) {
          this.accountSlotBindings.delete(acctId);
        } else {
          seenPerNode.set(boundNodeId, count);
        }
      }
    }

    const loads = new Array<number>(nodeCount).fill(0);
    for (const boundNodeId of this.accountSlotBindings.values()) {
      const idx = nodeIndexById.get(boundNodeId);
      if (idx !== undefined) {
        loads[idx] += 1;
      }
    }

    const assignAccount = (targetId: string): number => {
      const existingNodeId = this.accountSlotBindings.get(targetId);
      if (existingNodeId !== undefined) {
        const existingIdx = nodeIndexById.get(existingNodeId);
        if (existingIdx !== undefined) {
          return existingIdx;
        }
      }
      let minLoad = loads[0];
      for (let i = 1; i < nodeCount; i += 1) {
        if (loads[i] < minLoad) minLoad = loads[i];
      }
      const startIdx = fnv1a32(targetId) % nodeCount;
      let chosenIdx = startIdx;
      for (let offset = 0; offset < nodeCount; offset += 1) {
        const idx = (startIdx + offset) % nodeCount;
        if (loads[idx] === minLoad) {
          chosenIdx = idx;
          break;
        }
      }
      this.accountSlotBindings.set(targetId, activeNodes[chosenIdx].id);
      loads[chosenIdx] += 1;
      return chosenIdx;
    };

    if (!this.affinityRosterBound) {
      for (const rosterId of this.affinityRoster) {
        if (!this.accountSlotBindings.has(rosterId)) {
          assignAccount(rosterId);
        }
      }
      this.affinityRosterBound = true;
    }

    return assignAccount(accountId);
  }

  /**
   * Resolve active enabled proxy nodes for live traffic.
   * - If !proxyEnabled -> [] (direct mode)
   * - If proxyPool has enabled nodes -> those nodes
   * - Else if proxyUrl is non-empty -> synthetic 'legacy-default' node (throws on invalid proxyUrl)
   * - Else -> [] (direct mode)
   */
  public resolveActiveNodes(config: ProxyRoutingConfig): ProxyNodeConfig[] {
    const resolved = this.getMemoizedActive(config);
    if (resolved.errorMsg !== null) {
      throw new Error(resolved.errorMsg);
    }
    if (resolved.proxyEnabled) {
      this.lastEnabledNodeCount = resolved.activeNodes.length;
    }
    return resolved.activeNodes.length === 0 ? [] : resolved.activeNodes.slice();
  }

  public getEnabledNodeCount(config: ProxyRoutingConfig): number {
    const resolved = this.getMemoizedActive(config);
    return resolved.errorMsg !== null ? 0 : resolved.activeNodes.length;
  }

  public hasHealthyAlternate(
    config: ProxyRoutingConfig,
    excludeNodeIds: ReadonlySet<string>
  ): boolean {
    const resolved = this.getMemoizedActive(config);
    if (resolved.errorMsg !== null) {
      return false;
    }
    const activeNodes = resolved.activeNodes;
    if (resolved.proxyEnabled) {
      this.lastEnabledNodeCount = activeNodes.length;
    }
    if (activeNodes.length === 0) {
      return false;
    }
    const nowMs = this.now();
    return activeNodes.some((node) => {
      if (excludeNodeIds.has(node.id)) return false;
      const state = this.ensureState(node.id, node.url);
      const cooling = this.isCooling(state, nowMs);
      return !cooling && state.healthy;
    });
  }

  public selectNode(
    config: ProxyRoutingConfig,
    options?: SelectNodeOptions
  ): SelectedProxyNode | null {
    const resolved = this.getMemoizedActive(config);
    if (resolved.errorMsg !== null) {
      throw new Error(resolved.errorMsg);
    }
    const activeNodes = resolved.activeNodes;
    if (resolved.proxyEnabled) {
      this.lastEnabledNodeCount = activeNodes.length;
    }
    if (activeNodes.length === 0) {
      return null;
    }

    const exclude = options?.excludeNodeIds;
    const candidates = exclude && exclude.size > 0
      ? activeNodes.filter((n) => !exclude.has(n.id))
      : activeNodes;

    if (candidates.length === 0) {
      return null;
    }

    const nowMs = this.now();
    const strategy = normalizeProxyPoolStrategy(config.proxyPoolStrategy);

    const nonCooling: ProxyNodeConfig[] = [];
    const healthyNonCooling: ProxyNodeConfig[] = [];
    const cooling: ProxyNodeConfig[] = [];

    for (const node of candidates) {
      const state = this.ensureState(node.id, node.url);
      if (this.isCooling(state, nowMs)) {
        cooling.push(node);
      } else {
        nonCooling.push(node);
        if (state.healthy) {
          healthyNonCooling.push(node);
        }
      }
    }

    let chosen: ProxyNodeConfig;
    let isFallback = false;

    if (strategy === 'per_account' && options?.accountId) {
      const preferredIdx = this.resolvePerAccountPreferredIndex(resolved, options.accountId);
      const preferred = activeNodes[preferredIdx];
      const preferredState = this.ensureState(preferred.id, preferred.url);
      const preferredExcluded = Boolean(exclude?.has(preferred.id));
      const preferredCooling = this.isCooling(preferredState, nowMs);

      if (!preferredExcluded && !preferredCooling) {
        chosen = preferred;
        isFallback = !preferredState.healthy;
      } else if (healthyNonCooling.length > 0) {
        // Consistent-ring failover: prefer unclaimed spare nodes not bound to another active account
        const claimedByOthers = new Set<string>();
        for (const [acctId, nodeId] of this.accountSlotBindings.entries()) {
          if (acctId !== options.accountId) {
            claimedByOthers.add(nodeId);
          }
        }
        const unclaimedHealthyIds = new Set<string>();
        for (const n of healthyNonCooling) {
          if (!claimedByOthers.has(n.id)) {
            unclaimedHealthyIds.add(n.id);
          }
        }
        const failoverIds =
          unclaimedHealthyIds.size > 0
            ? unclaimedHealthyIds
            : new Set(healthyNonCooling.map((n) => n.id));
        chosen = this.pickFromRing(activeNodes, preferredIdx, failoverIds);
        isFallback = true;
      } else if (nonCooling.length > 0) {
        chosen = this.pickFromRing(activeNodes, preferredIdx, new Set(nonCooling.map((n) => n.id)));
        isFallback = true;
      } else {
        chosen = this.pickEarliestCooling(cooling);
        isFallback = true;
      }
    } else if (strategy === 'fastest') {
      if (healthyNonCooling.length > 0) {
        chosen = this.pickFastest(healthyNonCooling);
      } else if (nonCooling.length > 0) {
        chosen = this.pickFastest(nonCooling);
        isFallback = true;
      } else {
        chosen = this.pickEarliestCooling(cooling);
        isFallback = true;
      }
    } else {
      // round_robin (also used by per_account when no accountId is supplied)
      if (healthyNonCooling.length > 0) {
        chosen = this.pickRoundRobin(healthyNonCooling);
      } else if (nonCooling.length > 0) {
        chosen = this.pickRoundRobin(nonCooling);
        isFallback = true;
      } else {
        chosen = this.pickEarliestCooling(cooling);
        isFallback = true;
      }
    }

    const dispatcher = this.getOrCreateAgent(chosen.url);
    return {
      node: chosen,
      dispatcher,
      isFallback,
    };
  }

  private pickFromRing(
    allNodes: ProxyNodeConfig[],
    startIdx: number,
    allowedIds: Set<string>
  ): ProxyNodeConfig {
    for (let offset = 1; offset <= allNodes.length; offset += 1) {
      const candidate = allNodes[(startIdx + offset) % allNodes.length];
      if (allowedIds.has(candidate.id)) {
        return candidate;
      }
    }
    return allNodes[startIdx];
  }

  private pickFastest(pool: ProxyNodeConfig[]): ProxyNodeConfig {
    let bestScore = Number.POSITIVE_INFINITY;
    let bestNodes: ProxyNodeConfig[] = [];

    for (const node of pool) {
      const state = this.ensureState(node.id, node.url);
      const score = state.latencyMs ?? Number.POSITIVE_INFINITY;
      if (score < bestScore) {
        bestScore = score;
        bestNodes = [node];
      } else if (score === bestScore) {
        bestNodes.push(node);
      }
    }

    if (bestNodes.length === 1) {
      return bestNodes[0];
    }
    const idx = this.fastestTieCursor % bestNodes.length;
    this.fastestTieCursor = (this.fastestTieCursor + 1) % 0x7fffffff;
    return bestNodes[idx];
  }

  private pickRoundRobin(pool: ProxyNodeConfig[]): ProxyNodeConfig {
    const idx = this.rrCursor % pool.length;
    this.rrCursor = (this.rrCursor + 1) % 0x7fffffff;
    return pool[idx];
  }

  private pickEarliestCooling(cooling: ProxyNodeConfig[]): ProxyNodeConfig {
    let best = cooling[0];
    let bestUntil = this.ensureState(best.id, best.url).cooldownUntilMs ?? Number.POSITIVE_INFINITY;
    let bestFailures = this.ensureState(best.id, best.url).consecutiveFailures;

    for (let i = 1; i < cooling.length; i += 1) {
      const node = cooling[i];
      const state = this.ensureState(node.id, node.url);
      const until = state.cooldownUntilMs ?? Number.POSITIVE_INFINITY;
      if (until < bestUntil || (until === bestUntil && state.consecutiveFailures < bestFailures)) {
        best = node;
        bestUntil = until;
        bestFailures = state.consecutiveFailures;
      }
    }

    return best;
  }

  public recordSuccess(nodeId: string, latencyMs: number): void {
    const nowMs = this.now();
    const state = this.ensureState(nodeId);
    const clampedMs = Number.isFinite(latencyMs) ? Math.max(0, Math.round(latencyMs)) : 0;

    state.latencyMs =
      state.latencyMs === null
        ? clampedMs
        : Math.round(state.latencyMs * 0.6 + clampedMs * 0.4);
    state.consecutiveFailures = 0;
    state.consecutive429s = 0;
    state.successCount += 1;
    state.cooldownUntilMs = null;
    state.cooldownReason = null;
    state.healthy = true;
    state.lastCheckedAt = new Date(nowMs).toISOString();
    state.lastError = null;
  }

  public recordFailure(
    nodeId: string,
    errorMsg: string,
    isRateLimit429 = false,
    options?: RecordFailureOptions
  ): void {
    const nowMs = this.now();
    const state = this.ensureState(nodeId);
    const sanitizedError = scrubProxyCredentialsFromText(errorMsg || (isRateLimit429 ? 'HTTP 429 触发限流' : '代理请求失败'));

    state.lastCheckedAt = new Date(nowMs).toISOString();
    state.lastError = sanitizedError;

    if (isRateLimit429) {
      state.rateLimit429Count += 1;
      state.consecutive429s += 1;
      const effectivePoolSize = options?.poolSize ?? this.lastEnabledNodeCount;
      // Apply short 429 cooldown when pool has >1 enabled nodes (or unknown pool size in isolated unit tests)
      if (effectivePoolSize !== 1) {
        const cooldownMs = Math.min(
          MAX_429_COOLDOWN_MS,
          BASE_429_COOLDOWN_MS * Math.min(3, state.consecutive429s)
        );
        const nextUntil = nowMs + cooldownMs;
        if (state.cooldownUntilMs === null || nextUntil > state.cooldownUntilMs) {
          state.cooldownUntilMs = nextUntil;
          state.cooldownReason = '429';
        }
      }
      return;
    }

    // Network / proxy transport failure: recycle ONLY this node's ProxyAgent
    state.failureCount += 1;
    state.consecutiveFailures += 1;
    if (!options?.skipRecycle) {
      this.recycleNode(nodeId);
    }

    const immediateDeath = Boolean(options?.immediateCooldown) || isImmediateSocketDeathError(sanitizedError);
    if (state.consecutiveFailures >= 2 || immediateDeath) {
      state.healthy = false;
      const exponent = immediateDeath
        ? Math.max(0, state.consecutiveFailures - 1)
        : Math.max(0, state.consecutiveFailures - 2);
      const cooldownMs = Math.min(
        MAX_NETWORK_COOLDOWN_MS,
        BASE_NETWORK_COOLDOWN_MS * Math.pow(2, exponent)
      );
      state.cooldownUntilMs = nowMs + cooldownMs;
      state.cooldownReason = 'network';
    }
  }

  public recycleNode(urlOrId?: string): void {
    if (!urlOrId || !urlOrId.trim()) {
      for (const agent of this.agents.values()) {
        void agent.close().catch(() => {});
      }
      this.agents.clear();
      return;
    }

    const key = urlOrId.trim();
    const urlsToClose = new Set<string>();

    const mappedUrl = this.nodeIdToUrl.get(key);
    if (mappedUrl) {
      urlsToClose.add(mappedUrl);
    }
    if (this.agents.has(key)) {
      urlsToClose.add(key);
    }
    const validation = validateProxyUrl(key);
    if (validation.ok && this.agents.has(validation.normalized)) {
      urlsToClose.add(validation.normalized);
    }

    for (const url of urlsToClose) {
      const agent = this.agents.get(url);
      if (agent) {
        this.agents.delete(url);
        void agent.close().catch(() => {});
      }
    }
  }

  public getCachedAgentCount(): number {
    return this.agents.size;
  }

  public hasCachedAgent(url: string): boolean {
    const validation = validateProxyUrl(url);
    return this.agents.has(validation.ok ? validation.normalized : url.trim());
  }

  private resolveSnapshotNodes(config: ProxyRoutingConfig): Array<ProxyNodeConfig & { validationError?: string }> {
    const pool = this.getMemoizedPool(config.proxyPool);
    const poolNodes = pool.allNodes;
    const hasEnabledPoolNode = pool.enabledNodes.length > 0;
    const result: Array<ProxyNodeConfig & { validationError?: string }> = [...poolNodes];

    const legacyRaw = typeof config.proxyUrl === 'string' ? config.proxyUrl.trim() : '';
    const shouldIncludeLegacy =
      legacyRaw.length > 0 && (poolNodes.length === 0 || (config.proxyEnabled && !hasEnabledPoolNode));

    if (shouldIncludeLegacy) {
      const validation = validateProxyUrl(legacyRaw);
      if (validation.ok) {
        const alreadyPresent = result.some((n) => n.url === validation.normalized);
        if (!alreadyPresent) {
          result.push({
            id: LEGACY_DEFAULT_NODE_ID,
            name: '默认代理',
            url: validation.normalized,
            enabled: true,
          });
        }
      } else {
        result.push({
          id: LEGACY_DEFAULT_NODE_ID,
          name: '默认代理',
          url: legacyRaw,
          enabled: true,
          validationError: validation.error,
        });
      }
    }

    return result;
  }

  private buildNodeHealth(
    node: ProxyNodeConfig & { validationError?: string },
    nowMs: number
  ): ProxyNodeHealth {
    if (node.validationError) {
      return {
        id: node.id,
        name: node.name,
        url: maskProxyUrl(node.url),
        enabled: node.enabled,
        healthy: false,
        latencyMs: null,
        consecutiveFailures: 0,
        successCount: 0,
        failureCount: 0,
        rateLimit429Count: 0,
        cooldownUntil: null,
        lastCheckedAt: null,
        lastError: node.validationError,
      };
    }

    const state = this.ensureState(node.id, node.url);
    const cooling = this.isCooling(state, nowMs);
    const effectiveHealthy = node.enabled && state.healthy && !cooling;

    return {
      id: node.id,
      name: node.name,
      url: maskProxyUrl(node.url),
      enabled: node.enabled,
      healthy: effectiveHealthy,
      latencyMs: state.latencyMs,
      consecutiveFailures: state.consecutiveFailures,
      successCount: state.successCount,
      failureCount: state.failureCount,
      rateLimit429Count: state.rateLimit429Count,
      cooldownUntil: cooling && state.cooldownUntilMs !== null
        ? new Date(state.cooldownUntilMs).toISOString()
        : null,
      lastCheckedAt: state.lastCheckedAt,
      lastError: state.lastError,
    };
  }

  public getSnapshot(config: ProxyRoutingConfig): ProxyPoolSnapshot {
    const nowMs = this.now();
    const resolved = this.resolveSnapshotNodes(config);
    const nodes = resolved.map((node) => this.buildNodeHealth(node, nowMs));
    const enabledCount = nodes.filter((n) => n.enabled).length;
    const healthyCount = nodes.filter((n) => n.enabled && n.healthy).length;

    return {
      enabled: Boolean(config.proxyEnabled),
      strategy: normalizeProxyPoolStrategy(config.proxyPoolStrategy),
      totalCount: nodes.length,
      enabledCount,
      healthyCount,
      nodes,
    };
  }

  public async probeProxyNode(
    url: string,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
  ): Promise<ProxyProbeResult> {
    const output = await probeEndpointsWithEphemeralProxy({
      proxyUrl: url,
      timeoutMs,
      fetchFn: this.fetchFn,
      agentFactory: this.agentFactory,
    });
    return {
      ok: output.ok,
      oauthStatus: output.oauthStatus,
      colabStatus: output.colabStatus,
      latencyMs: output.latencyMs,
      error: output.error,
    };
  }

  public async probeProxyPool(
    config: ProxyRoutingConfig,
    overrideNodes?: ProxyNodeConfig[],
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
  ): Promise<ProxyPoolProbeResult> {
    const isOverride = Array.isArray(overrideNodes);
    const nowMs = this.now();
    const checkedAtIso = new Date(nowMs).toISOString();

    if (isOverride) {
      // Probe caller-supplied draft nodes using ephemeral agents WITHOUT mutating live healthMap
      const seenUrls = new Set<string>();
      const seenIds = new Set<string>();
      const normalizedDrafts: Array<ProxyNodeConfig & { validationError?: string }> = [];

      for (let i = 0; i < overrideNodes.length; i += 1) {
        const raw = overrideNodes[i];
        const rawUrl = typeof raw?.url === 'string' ? raw.url.trim() : '';
        const rawId = typeof raw?.id === 'string' ? raw.id.trim() : '';
        const rawName = typeof raw?.name === 'string' ? raw.name.trim() : '';
        const enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : true;

        const validation = validateProxyUrl(rawUrl);
        if (!validation.ok) {
          const fallbackId = buildUniqueNodeId(rawId || `invalid-${i + 1}`, rawUrl || `invalid-${i + 1}`, seenIds);
          normalizedDrafts.push({
            id: fallbackId,
            name: rawName || maskProxyUrl(rawUrl) || `节点 #${i + 1}`,
            url: rawUrl,
            enabled,
            validationError: validation.error,
          });
          continue;
        }

        if (seenUrls.has(validation.normalized)) continue;
        seenUrls.add(validation.normalized);

        normalizedDrafts.push({
          id: buildUniqueNodeId(rawId, validation.normalized, seenIds),
          name: rawName || buildDefaultNodeName(validation.normalized),
          url: validation.normalized,
          enabled,
        });
      }

      const probedNodes = await runWithConcurrency(
        normalizedDrafts,
        MAX_CONCURRENT_PROBES,
        async (node): Promise<ProxyNodeHealth> => {
          if (node.validationError) {
            return {
              id: node.id,
              name: node.name,
              url: maskProxyUrl(node.url),
              enabled: node.enabled,
              healthy: false,
              latencyMs: null,
              consecutiveFailures: 0,
              successCount: 0,
              failureCount: 0,
              rateLimit429Count: 0,
              cooldownUntil: null,
              lastCheckedAt: checkedAtIso,
              lastError: node.validationError,
            };
          }

          if (!node.enabled) {
            return {
              id: node.id,
              name: node.name,
              url: maskProxyUrl(node.url),
              enabled: false,
              healthy: false,
              latencyMs: null,
              consecutiveFailures: 0,
              successCount: 0,
              failureCount: 0,
              rateLimit429Count: 0,
              cooldownUntil: null,
              lastCheckedAt: null,
              lastError: null,
            };
          }

          const res = await this.probeProxyNode(node.url, timeoutMs);
          return {
            id: node.id,
            name: node.name,
            url: maskProxyUrl(node.url),
            enabled: true,
            healthy: res.ok,
            latencyMs: res.ok ? res.latencyMs : null,
            consecutiveFailures: res.ok ? 0 : 1,
            successCount: res.ok ? 1 : 0,
            failureCount: res.ok ? 0 : 1,
            rateLimit429Count: 0,
            cooldownUntil: null,
            lastCheckedAt: new Date(this.now()).toISOString(),
            lastError: res.error,
          };
        }
      );

      const healthyCount = probedNodes.filter((n) => n.enabled && n.healthy).length;
      return {
        nodes: probedNodes,
        healthyCount,
        totalCount: probedNodes.length,
      };
    }

    // Probing configured pool: use ephemeral agents & update live in-memory health stats
    const configuredNodes = this.resolveSnapshotNodes(config);
    const enabledCount = configuredNodes.filter((n) => n.enabled && !n.validationError).length;
    this.lastEnabledNodeCount = enabledCount;

    const probedNodes = await runWithConcurrency(
      configuredNodes,
      MAX_CONCURRENT_PROBES,
      async (node): Promise<ProxyNodeHealth> => {
        if (node.validationError) {
          return this.buildNodeHealth(node, this.now());
        }
        if (!node.enabled) {
          return this.buildNodeHealth(node, this.now());
        }

        this.ensureState(node.id, node.url);
        const res = await this.probeProxyNode(node.url, timeoutMs);
        if (res.ok) {
          this.recordSuccess(node.id, res.latencyMs);
        } else {
          this.recordFailure(node.id, res.error ?? '代理连通性探测失败', false, {
            poolSize: enabledCount,
            immediateCooldown: true,
          });
        }
        return this.buildNodeHealth(node, this.now());
      }
    );

    const healthyCount = probedNodes.filter((n) => n.enabled && n.healthy).length;
    return {
      nodes: probedNodes,
      healthyCount,
      totalCount: probedNodes.length,
    };
  }
}

export const globalProxyPool = new ProxyPoolManager();

export function probeProxyNode(
  url: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
): Promise<ProxyProbeResult> {
  return globalProxyPool.probeProxyNode(url, timeoutMs);
}

export function probeProxyPool(
  config: ProxyRoutingConfig,
  overrideNodes?: ProxyNodeConfig[],
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
): Promise<ProxyPoolProbeResult> {
  return globalProxyPool.probeProxyPool(config, overrideNodes, timeoutMs);
}
