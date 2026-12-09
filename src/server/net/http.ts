import {
  fetch as undiciFetch,
  type BodyInit as UndiciBodyInit,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
  type Response as UndiciResponse,
} from 'undici';
import {
  globalProxyPool,
  maskProxyUrl,
  normalizeProxyPoolNodes,
  probeEndpointsWithEphemeralProxy,
  scrubSecretsFromText,
  type EndpointProbeDetail,
  type ProxyNodeConfig,
  type ProxyPoolManager,
  type ProxyPoolStrategy,
  type ProxyRoutingConfig,
  type SelectedProxyNode,
} from './proxy-pool.js';

export type { ProxyNodeConfig, ProxyPoolStrategy, ProxyRoutingConfig };

export function stripXssi(text: string): string {
  if (text.startsWith(")]}'\n")) {
    return text.slice(5);
  }
  if (text.startsWith(")]}'\r\n")) {
    return text.slice(6);
  }
  return text;
}

export function recycleProxyAgent(urlOrId?: string): void {
  globalProxyPool.recycleNode(urlOrId);
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function collectErrorText(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur; depth += 1) {
    if (cur instanceof Error) {
      parts.push(cur.name, cur.message);
      const anyErr = cur as Error & { code?: unknown; cause?: unknown };
      if (typeof anyErr.code === 'string') parts.push(anyErr.code);
      cur = anyErr.cause;
    } else if (typeof cur === 'object') {
      const obj = cur as Record<string, unknown>;
      if (typeof obj.code === 'string') parts.push(obj.code);
      if (typeof obj.message === 'string') parts.push(obj.message);
      cur = obj.cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return parts.filter(Boolean).join(' ');
}

function isProxyAuthUpper(upper: string): boolean {
  return upper.includes('PROXY AUTHENTICATION') || upper.includes('(407)');
}

function isRetryableUpper(text: string): boolean {
  return (
    text.includes('TIMEOUTERROR') ||
    text.includes('ABORTERROR') ||
    text.includes('ECONNRESET') ||
    text.includes('ECONNREFUSED') ||
    text.includes('ECONNABORTED') ||
    text.includes('ETIMEDOUT') ||
    text.includes('EPIPE') ||
    text.includes('EHOSTUNREACH') ||
    text.includes('ENETUNREACH') ||
    text.includes('EAI_AGAIN') ||
    text.includes('UND_ERR_SOCKET') ||
    text.includes('UND_ERR_CLOSED') ||
    text.includes('UND_ERR_CONNECT_TIMEOUT') ||
    text.includes('UND_ERR_HEADERS_TIMEOUT') ||
    text.includes('UND_ERR_BODY_TIMEOUT') ||
    text.includes('CLIENT IS CLOSED') ||
    text.includes('FETCH FAILED') ||
    text.includes('OTHER SIDE CLOSED') ||
    text.includes('SOCKET HANG UP')
  );
}

export function isRetryableNetworkError(err: unknown): boolean {
  return isRetryableUpper(collectErrorText(err).toUpperCase());
}

function formatReadableNetworkErrorWithUpper(err: unknown, upper: string): string {
  const rawDetail = err instanceof Error ? err.message : String(err);
  const detail = scrubSecretsFromText(rawDetail);

  if (isProxyAuthUpper(upper)) {
    return `代理认证失败 (407) (${detail})`;
  }
  if (upper.includes('TIMEOUT') || upper.includes('ABORTERROR')) {
    return `请求超时 (${detail})`;
  }
  if (
    upper.includes('ECONNRESET') ||
    upper.includes('UND_ERR_SOCKET') ||
    upper.includes('OTHER SIDE CLOSED') ||
    upper.includes('SOCKET HANG UP')
  ) {
    return `代理连接抖动已重置 (${detail})`;
  }
  if (upper.includes('ECONNREFUSED')) {
    return `代理或目标连接被拒绝 (${detail})`;
  }
  return `网络连接失败 (${detail})`;
}

export function formatReadableNetworkError(err: unknown): string {
  return formatReadableNetworkErrorWithUpper(err, collectErrorText(err).toUpperCase());
}

export interface HttpOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  signal?: AbortSignal;
  proxyConfig: ProxyRoutingConfig;
  accountId?: string;
  allowFailover?: boolean;
  recordTimeoutAsNodeFailure?: boolean;
  /** Optional proxy pool override (defaults to globalProxyPool; useful for isolated tests). */
  proxyPool?: ProxyPoolManager;
  /** Optional fetch implementation override (defaults to undici fetch; useful for isolated tests). */
  fetchFn?: typeof undiciFetch;
}

export interface HttpResponse {
  ok: boolean;
  status: number;
  statusText: string;
  text: string;
  retryAfterMs?: number | null;
  proxyNodeId?: string;
}

function parseRetryAfterMs(headerVal: string | null, maxMs = 3000): number | null {
  if (!headerVal) return null;
  const sec = Number(headerVal.trim());
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(maxMs, Math.round(sec * 1000));
  }
  return null;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const EMPTY_EXCLUDE_IDS: ReadonlySet<string> = new Set();

export async function httpRequest(url: string, opts: HttpOptions): Promise<HttpResponse> {
  const pool = opts.proxyPool ?? globalProxyPool;
  const fetchImpl = opts.fetchFn ?? undiciFetch;
  const maxRetries = Math.max(0, opts.retries ?? 0);
  const baseDelayMs = Math.max(50, opts.retryDelayMs ?? 350);
  const timeoutMs = opts.timeoutMs ?? 15000;
  const allowFailover = opts.allowFailover ?? true;

  let excludedNodeIds: Set<string> | undefined;
  let cachedPoolSize: number | undefined;
  const getPoolSize = (): number => {
    if (cachedPoolSize === undefined) {
      cachedPoolSize = opts.proxyConfig.proxyEnabled
        ? pool.getEnabledNodeCount(opts.proxyConfig)
        : 0;
    }
    return cachedPoolSize;
  };
  let failoverUsed = false;
  let attempt = 0;

  while (true) {
    if (opts.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    let selected: SelectedProxyNode | null = null;
    if (opts.proxyConfig.proxyEnabled) {
      selected = pool.selectNode(opts.proxyConfig, {
        accountId: opts.accountId,
        excludeNodeIds: excludedNodeIds && excludedNodeIds.size > 0 ? excludedNodeIds : undefined,
      });

      // On normal retries (e.g. single-proxy setup with retries > 0), relax exclusion if all nodes were tried
      if (!selected && excludedNodeIds && excludedNodeIds.size > 0 && !failoverUsed && attempt <= maxRetries) {
        selected = pool.selectNode(opts.proxyConfig, {
          accountId: opts.accountId,
        });
      }
    }

    const localController = new AbortController();
    let localTimedOut = false;
    const timeoutId = setTimeout(() => {
      localTimedOut = true;
      localController.abort();
    }, timeoutMs);
    const onCallerAbort = () => localController.abort();
    opts.signal?.addEventListener('abort', onCallerAbort, { once: true });

    const init: UndiciRequestInit = {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      body: opts.body,
      signal: localController.signal,
    };
    if (selected) {
      init.dispatcher = selected.dispatcher;
    }

    const startedAt = performance.now();
    try {
      const resp = await fetchImpl(url, init);
      const text = await resp.text();
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      const rawRetryHeader = resp.headers.get('retry-after');
      const retryAfterMs = parseRetryAfterMs(rawRetryHeader, 60000);

      if (selected) {
        if (resp.status === 429) {
          pool.recordFailure(selected.node.id, 'HTTP 429 触发限流', true, { poolSize: getPoolSize() });
          excludedNodeIds ??= new Set<string>();
          excludedNodeIds.add(selected.node.id);
        } else if (resp.status === 407) {
          pool.recordFailure(selected.node.id, '代理认证失败 (HTTP 407)', false, {
            poolSize: getPoolSize(),
            immediateCooldown: true,
          });
          excludedNodeIds ??= new Set<string>();
          excludedNodeIds.add(selected.node.id);
          if (
            allowFailover &&
            !failoverUsed &&
            !opts.signal?.aborted &&
            pool.hasHealthyAlternate(opts.proxyConfig, excludedNodeIds)
          ) {
            failoverUsed = true;
            continue;
          }
        } else if (resp.status > 0 && resp.status < 500) {
          pool.recordSuccess(selected.node.id, latencyMs);
        } else if (resp.status >= 500) {
          // Avoid pinning retries to a potentially bad gateway proxy
          excludedNodeIds ??= new Set<string>();
          excludedNodeIds.add(selected.node.id);
        }
      }

      if (isRetryableStatus(resp.status) && attempt < maxRetries && !opts.signal?.aborted) {
        const retryDelay = parseRetryAfterMs(rawRetryHeader, 3000);
        const delay = retryDelay ?? baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
        await abortableSleep(delay, opts.signal);
        attempt += 1;
        continue;
      }

      return {
        ok: resp.ok,
        status: resp.status,
        statusText: resp.statusText,
        text,
        retryAfterMs,
        ...(selected ? { proxyNodeId: selected.node.id } : {}),
      };
    } catch (err) {
      if (opts.signal?.aborted) {
        throw err;
      }

      const upperErr = collectErrorText(err).toUpperCase();
      const retryable = isRetryableUpper(upperErr);
      const proxyAuth = isProxyAuthUpper(upperErr);
      const skipTimeoutNodeFailure = localTimedOut && opts.recordTimeoutAsNodeFailure === false;

      if (selected && (retryable || proxyAuth) && !skipTimeoutNodeFailure) {
        const poolSize = getPoolSize();
        // Solo-proxy request timeout must NOT recycle the ProxyAgent and break unrelated concurrent requests
        pool.recordFailure(selected.node.id, formatReadableNetworkErrorWithUpper(err, upperErr), false, {
          poolSize,
          immediateCooldown: proxyAuth,
          skipRecycle: localTimedOut && poolSize === 1,
        });
        excludedNodeIds ??= new Set<string>();
        excludedNodeIds.add(selected.node.id);
      }

      if (retryable && attempt < maxRetries) {
        const delay = baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
        await abortableSleep(delay, opts.signal);
        attempt += 1;
        continue;
      }

      // Even when retries === 0, allow 1 automatic failover onto another healthy node in the pool
      if (
        (retryable || proxyAuth) &&
        allowFailover &&
        !failoverUsed &&
        selected &&
        opts.proxyConfig.proxyEnabled &&
        pool.hasHealthyAlternate(opts.proxyConfig, excludedNodeIds ?? EMPTY_EXCLUDE_IDS)
      ) {
        failoverUsed = true;
        continue;
      }

      if (retryable || proxyAuth) {
        throw new Error(formatReadableNetworkErrorWithUpper(err, upperErr));
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      opts.signal?.removeEventListener('abort', onCallerAbort);
    }
  }
}

export interface HttpRawFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: UndiciBodyInit;
  timeoutMs?: number;
  signal?: AbortSignal;
  proxyConfig: ProxyRoutingConfig;
  accountId?: string;
  allowFailover?: boolean;
  proxyPool?: ProxyPoolManager;
  fetchFn?: typeof undiciFetch;
}

export interface HttpRawFetchResponse {
  ok: boolean;
  status: number;
  statusText: string;
  response: UndiciResponse;
  proxyNodeId?: string;
  cleanup: () => void;
}

/**
 * Select the current active proxy dispatcher (if proxy routing is enabled) so callers like
 * `undici.WebSocket` can share the exact same proxy pool & per-account stickiness.
 */
export function selectProxyDispatcher(
  proxyConfig: ProxyRoutingConfig,
  accountId?: string,
  proxyPool?: ProxyPoolManager
): { dispatcher: Dispatcher; nodeId: string } | null {
  if (!proxyConfig.proxyEnabled) return null;
  const pool = proxyPool ?? globalProxyPool;
  const selected = pool.selectNode(proxyConfig, { accountId });
  if (!selected) return null;
  return { dispatcher: selected.dispatcher, nodeId: selected.node.id };
}

/**
 * Streaming HTTP fetch routed through the configured ProxyPoolManager without pre-reading the body.
 * Callers MUST invoke `result.cleanup()` after reading or discarding `result.response`.
 */
export async function httpFetchRaw(
  url: string,
  opts: HttpRawFetchOptions
): Promise<HttpRawFetchResponse> {
  const pool = opts.proxyPool ?? globalProxyPool;
  const fetchImpl = opts.fetchFn ?? undiciFetch;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const allowFailover = opts.allowFailover ?? true;
  let excludedNodeIds: Set<string> | undefined;
  let cachedPoolSize: number | undefined;
  const getPoolSize = (): number => {
    if (cachedPoolSize === undefined) {
      cachedPoolSize = opts.proxyConfig.proxyEnabled
        ? pool.getEnabledNodeCount(opts.proxyConfig)
        : 0;
    }
    return cachedPoolSize;
  };
  let failoverUsed = false;

  while (true) {
    if (opts.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const selected: SelectedProxyNode | null = opts.proxyConfig.proxyEnabled
      ? pool.selectNode(opts.proxyConfig, {
          accountId: opts.accountId,
          excludeNodeIds: excludedNodeIds && excludedNodeIds.size > 0 ? excludedNodeIds : undefined,
        })
      : null;

    const localController = new AbortController();
    let localTimedOut = false;
    const timeoutId = setTimeout(() => {
      localTimedOut = true;
      localController.abort();
    }, timeoutMs);
    const onCallerAbort = () => localController.abort();
    opts.signal?.addEventListener('abort', onCallerAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeoutId);
      opts.signal?.removeEventListener('abort', onCallerAbort);
    };

    const init: UndiciRequestInit = {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      body: opts.body,
      signal: localController.signal,
    };
    if (selected) {
      init.dispatcher = selected.dispatcher;
    }

    const startedAt = performance.now();
    try {
      const resp = await fetchImpl(url, init);
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

      if (selected) {
        if (resp.status === 407) {
          pool.recordFailure(selected.node.id, '代理认证失败 (HTTP 407)', false, {
            poolSize: getPoolSize(),
            immediateCooldown: true,
          });
          excludedNodeIds ??= new Set<string>();
          excludedNodeIds.add(selected.node.id);
          if (
            allowFailover &&
            !failoverUsed &&
            !opts.signal?.aborted &&
            pool.hasHealthyAlternate(opts.proxyConfig, excludedNodeIds)
          ) {
            await resp.body?.cancel().catch(() => {});
            cleanup();
            failoverUsed = true;
            continue;
          }
        } else if (resp.status === 429) {
          pool.recordFailure(selected.node.id, 'HTTP 429 触发限流', true, { poolSize: getPoolSize() });
        } else if (resp.status > 0 && resp.status < 500) {
          pool.recordSuccess(selected.node.id, latencyMs);
        }
      }

      return {
        ok: resp.ok,
        status: resp.status,
        statusText: resp.statusText,
        response: resp,
        proxyNodeId: selected?.node.id,
        cleanup,
      };
    } catch (err) {
      cleanup();
      const upperErr = collectErrorText(err).toUpperCase();
      const proxyAuth = isProxyAuthUpper(upperErr);
      const retryable = localTimedOut || (isRetryableUpper(upperErr) && !opts.signal?.aborted);
      if (selected && (retryable || proxyAuth)) {
        const poolSize = getPoolSize();
        pool.recordFailure(
          selected.node.id,
          formatReadableNetworkErrorWithUpper(err, upperErr),
          false,
          proxyAuth ? { poolSize, immediateCooldown: true } : { poolSize }
        );
        excludedNodeIds ??= new Set<string>();
        excludedNodeIds.add(selected.node.id);
        if (
          allowFailover &&
          !failoverUsed &&
          !opts.signal?.aborted &&
          pool.hasHealthyAlternate(opts.proxyConfig, excludedNodeIds)
        ) {
          failoverUsed = true;
          continue;
        }
      }
      if (retryable || proxyAuth) {
        throw new Error(formatReadableNetworkErrorWithUpper(err, upperErr));
      }
      throw err;
    }
  }
}

export type EndpointProbeResult = EndpointProbeDetail;

export interface ProxyConnectivityReport {
  proxyEnabled: boolean;
  proxyUrl: string;
  checkedAt: string;
  overallOk: boolean;
  probes: EndpointProbeResult[];
}

export async function testProxyConnectivity(
  proxyConfig: ProxyRoutingConfig,
  options?: { timeoutMs?: number; fetchFn?: typeof undiciFetch }
): Promise<ProxyConnectivityReport> {
  let targetProxyUrl: string | null = null;
  if (proxyConfig.proxyEnabled) {
    const rawExplicit = typeof proxyConfig.proxyUrl === 'string' ? proxyConfig.proxyUrl.trim() : '';
    if (rawExplicit) {
      targetProxyUrl = rawExplicit;
    } else {
      const enabledPoolNodes = normalizeProxyPoolNodes(proxyConfig.proxyPool).filter((n) => n.enabled);
      if (enabledPoolNodes.length > 0) {
        targetProxyUrl = enabledPoolNodes[0].url;
      }
    }
  }

  // Uses a strictly ephemeral ProxyAgent closed in finally — NEVER touches globalProxyPool!
  const result = await probeEndpointsWithEphemeralProxy({
    proxyUrl: targetProxyUrl,
    timeoutMs: options?.timeoutMs ?? 8000,
    fetchFn: options?.fetchFn,
  });

  return {
    proxyEnabled: Boolean(proxyConfig.proxyEnabled),
    proxyUrl: maskProxyUrl(targetProxyUrl ?? proxyConfig.proxyUrl ?? ''),
    checkedAt: new Date().toISOString(),
    overallOk: result.ok,
    probes: result.probes,
  };
}
