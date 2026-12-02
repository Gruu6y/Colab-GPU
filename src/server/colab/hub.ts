import crypto from 'node:crypto';
import { httpRequest, type HttpOptions, type ProxyRoutingConfig } from '../net/http.js';
import { scrubSecretsFromText } from '../net/proxy-pool.js';
import type { HfTokenRecord } from '../state/store.js';

export interface VerifyHfTokenResult {
  ok: boolean;
  username?: string;
  fullname?: string;
  tokenType?: HfTokenRecord['tokenType'];
  error?: string;
  checkedAt: string;
  endpoint: string;
}

export function computeHfInjectionHash(input: {
  token: string;
  hfHomeDir: string;
  enableHfTransfer: boolean;
  defaultMirrorEndpoint: string;
}): string {
  const payload = JSON.stringify([
    input.token,
    input.hfHomeDir,
    input.enableHfTransfer ? '1' : '0',
    input.defaultMirrorEndpoint,
  ]);
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

function normalizeHfRole(rawRole: unknown): HfTokenRecord['tokenType'] {
  const clean = typeof rawRole === 'string' ? rawRole.trim().toLowerCase() : '';
  if (clean === 'finegrained' || clean === 'fine-grained') return 'fine-grained';
  if (clean === 'read') return 'read';
  if (clean === 'write') return 'write';
  return clean ? 'unknown' : undefined;
}

export async function verifyHfToken(
  token: string,
  proxyConfig: ProxyRoutingConfig,
  options?: {
    mirrorEndpoint?: string;
    timeoutMs?: number;
    fetchFn?: HttpOptions['fetchFn'];
  }
): Promise<VerifyHfTokenResult> {
  const checkedAt = new Date().toISOString();
  const base = (options?.mirrorEndpoint?.trim() || 'https://huggingface.co').replace(/\/+$/, '');
  const endpoint = `${base}/api/whoami-v2`;
  const cleanToken = token.trim();
  if (!cleanToken) {
    return {
      ok: false,
      error: 'HuggingFace Token 不能为空',
      checkedAt,
      endpoint,
    };
  }

  try {
    const resp = await httpRequest(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cleanToken}`,
        Accept: 'application/json',
      },
      timeoutMs: options?.timeoutMs ?? 12_000,
      retries: 1,
      proxyConfig,
      ...(options?.fetchFn ? { fetchFn: options.fetchFn } : {}),
    });

    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const errJson = JSON.parse(resp.text) as { error?: string };
        if (typeof errJson?.error === 'string' && errJson.error.trim()) {
          detail = `${detail}: ${errJson.error.trim()}`;
        }
      } catch {
        if (resp.text.trim()) {
          detail = `${detail}: ${resp.text.trim().slice(0, 180)}`;
        }
      }
      return {
        ok: false,
        error: scrubSecretsFromText(detail, [cleanToken]),
        checkedAt,
        endpoint,
      };
    }

    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(resp.text) as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        error: 'HuggingFace 返回了非 JSON 响应',
        checkedAt,
        endpoint,
      };
    }

    const username = typeof parsed.name === 'string' ? parsed.name.trim() : undefined;
    const fullname = typeof parsed.fullname === 'string' ? parsed.fullname.trim() : undefined;
    const authObj = parsed.auth as { accessToken?: { role?: unknown } } | undefined;
    const tokenType = normalizeHfRole(authObj?.accessToken?.role);

    return {
      ok: true,
      ...(username ? { username } : {}),
      ...(fullname ? { fullname } : {}),
      ...(tokenType ? { tokenType } : {}),
      checkedAt,
      endpoint,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err || '网络请求失败');
    return {
      ok: false,
      error: scrubSecretsFromText(rawMsg, [cleanToken]),
      checkedAt,
      endpoint,
    };
  }
}
