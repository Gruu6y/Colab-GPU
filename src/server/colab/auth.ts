import crypto from 'node:crypto';
import { httpRequest } from '../net/http.js';
import type {
  AccountCredentials,
  AccountMeta,
  PluginConfig,
  PluginStore,
} from '../state/store.js';
import { sanitizeId } from '../state/store.js';

// Public Google Cloud SDK / google-colab-cli installed-app OAuth client (RFC 8252 non-confidential desktop client).
// Users may override via AGY_COLAB_OAUTH_CLIENT_ID / AGY_COLAB_OAUTH_CLIENT_SECRET if bringing their own GCP OAuth client.
export const PUBLIC_OAUTH_CONFIG = {
  clientId:
    process.env.AGY_COLAB_OAUTH_CLIENT_ID?.trim() ||
    '764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com',
  clientSecret:
    process.env.AGY_COLAB_OAUTH_CLIENT_SECRET?.trim() ||
    'd-FL95Q19q7MQmFpd7hHD0Ty',
  authUri: 'https://accounts.google.com/o/oauth2/auth',
  tokenUri: 'https://oauth2.googleapis.com/token',
  redirectUri: 'https://sdk.cloud.google.com/applicationdefaultauthcode.html',
  scopes: [
    'openid',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/colaboratory',
    'https://www.googleapis.com/auth/drive.file',
  ],
} as const;

interface PendingLoginSession {
  loginId: string;
  codeVerifier: string;
  state: string;
  createdAt: number;
}

interface CachedAccessToken {
  accessToken: string;
  expiresAtMs: number;
}

const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const LOGIN_TTL_MS = 15 * 60 * 1000;

export class AuthManager {
  private readonly store: PluginStore;
  private readonly pendingLogins = new Map<string, PendingLoginSession>();
  private readonly tokenCache = new Map<string, CachedAccessToken>();
  private readonly inFlightRefreshes = new Map<string, Promise<string>>();

  constructor(store: PluginStore) {
    this.store = store;
  }

  startOAuthLogin(): { loginId: string; authUrl: string; expiresInSec: number } {
    this.pruneExpiredLogins();
    const loginId = crypto.randomUUID();
    const codeVerifier = base64Url(crypto.randomBytes(48));
    const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
    const state = base64Url(crypto.randomBytes(24));

    this.pendingLogins.set(loginId, {
      loginId,
      codeVerifier,
      state,
      createdAt: Date.now(),
    });

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: PUBLIC_OAUTH_CONFIG.clientId,
      redirect_uri: PUBLIC_OAUTH_CONFIG.redirectUri,
      scope: PUBLIC_OAUTH_CONFIG.scopes.join(' '),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
      token_usage: 'remote',
    });

    return {
      loginId,
      authUrl: `${PUBLIC_OAUTH_CONFIG.authUri}?${params.toString()}`,
      expiresInSec: Math.round(LOGIN_TTL_MS / 1000),
    };
  }

  async completeOAuthLogin(params: {
    loginId: string;
    code: string;
    label?: string;
    note?: string;
  }): Promise<AccountMeta> {
    this.pruneExpiredLogins();
    const session = this.pendingLogins.get(params.loginId);
    if (!session) {
      throw new Error('登录会话已过期或不存在，请重新点击「生成授权链接」');
    }

    const cleanCode = params.code.trim();
    if (!cleanCode) {
      throw new Error('授权码不能为空');
    }

    const config = await this.store.getConfig();
    const body = new URLSearchParams({
      code: cleanCode,
      client_id: PUBLIC_OAUTH_CONFIG.clientId,
      client_secret: PUBLIC_OAUTH_CONFIG.clientSecret,
      redirect_uri: PUBLIC_OAUTH_CONFIG.redirectUri,
      code_verifier: session.codeVerifier,
      grant_type: 'authorization_code',
    }).toString();

    const tokenRes = await httpRequest(PUBLIC_OAUTH_CONFIG.tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      timeoutMs: 15000,
      proxyConfig: config,
    });

    if (!tokenRes.ok) {
      throw new Error(`Google OAuth 换取 Token 失败 (${tokenRes.status}): ${tokenRes.text.slice(0, 260)}`);
    }

    const tokenJson = JSON.parse(tokenRes.text) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };

    if (!tokenJson.access_token || !tokenJson.refresh_token) {
      throw new Error('Google 未返回 refresh_token，请确认已完整同意授权并重新登录');
    }

    this.pendingLogins.delete(params.loginId);

    const fetchedEmail = await this.fetchUserEmail(tokenJson.access_token, config);
    let id: string;
    let email: string;
    let defaultLabel: string;

    if (fetchedEmail) {
      email = fetchedEmail;
      const localPrefix = email.split('@')[0] || 'colab';
      id = await this.pickUniqueAccountId(localPrefix, email);
      defaultLabel = localPrefix;
    } else {
      id = await this.generateFallbackOAuthId();
      email = `${id} (OAuth)`;
      defaultLabel = id;
    }

    const [existing, existingCreds] = await Promise.all([
      this.store.getAccountMeta(id),
      this.store.getAccountCredentials(id),
    ]);

    const existingQuotaProjectId =
      typeof existingCreds?.quota_project_id === 'string' && existingCreds.quota_project_id.trim()
        ? existingCreds.quota_project_id.trim()
        : undefined;
    const creds: AccountCredentials = {
      type: 'authorized_user',
      client_id: PUBLIC_OAUTH_CONFIG.clientId,
      client_secret: PUBLIC_OAUTH_CONFIG.clientSecret,
      refresh_token: tokenJson.refresh_token,
      ...(existingQuotaProjectId ? { quota_project_id: existingQuotaProjectId } : {}),
      ...(typeof existingCreds?.colab_api_enabled === 'boolean'
        ? { colab_api_enabled: existingCreds.colab_api_enabled }
        : {}),
    };

    const meta: AccountMeta = {
      ...(existing || {}),
      id,
      label: params.label?.trim() || existing?.label || defaultLabel,
      email: fetchedEmail || existing?.email || email,
      note: params.note?.trim() || existing?.note || '',
      ...(existing?.tierTag ? { tierTag: existing.tierTag } : {}),
      ...(existing?.legacySessionsPath ? { legacySessionsPath: existing.legacySessionsPath } : {}),
      ...(existing?.legacyAdcPath ? { legacyAdcPath: existing.legacyAdcPath } : {}),
      source: 'oauth',
      createdAt: existing?.createdAt || new Date().toISOString(),
    };
    delete meta.frozen;
    delete meta.frozenAt;

    await this.store.saveAccount(meta, creds);
    this.tokenCache.set(meta.id, {
      accessToken: tokenJson.access_token,
      expiresAtMs: Date.now() + (tokenJson.expires_in ?? 3600) * 1000,
    });

    return meta;
  }

  async getAccessToken(accountId: string, forceRefresh = false): Promise<string> {
    const meta = await this.store.getAccountMeta(accountId);
    if (!meta) {
      this.tokenCache.delete(accountId);
      throw new Error(`账号 ${accountId} 不存在或已被移除`);
    }
    if (meta.frozen) {
      this.tokenCache.delete(accountId);
      throw new Error(`账号 ${meta.label || accountId} 凭据已冻结，已禁止刷新或使用令牌，请先解冻`);
    }

    const cached = this.tokenCache.get(accountId);
    if (!forceRefresh && cached && cached.expiresAtMs - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
      return cached.accessToken;
    }

    const existingFlight = this.inFlightRefreshes.get(accountId);
    if (existingFlight) {
      return existingFlight;
    }

    const flight = this.refreshAccessToken(accountId).finally(() => {
      if (this.inFlightRefreshes.get(accountId) === flight) {
        this.inFlightRefreshes.delete(accountId);
      }
    });
    this.inFlightRefreshes.set(accountId, flight);
    return flight;
  }

  async fetchUserEmail(
    accessToken: string,
    proxyConfig: Pick<PluginConfig, 'proxyEnabled' | 'proxyUrl'> &
      Partial<Pick<PluginConfig, 'proxyPool' | 'proxyPoolStrategy'>>,
    accountId?: string
  ): Promise<string | null> {
    try {
      const res = await httpRequest('https://www.googleapis.com/oauth2/v2/userinfo', {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        timeoutMs: 10000,
        proxyConfig,
        ...(accountId ? { accountId } : {}),
      });
      if (!res.ok) return null;
      const data = JSON.parse(res.text) as { email?: string };
      const trimmed = typeof data.email === 'string' ? data.email.trim() : '';
      return trimmed || null;
    } catch {
      return null;
    }
  }

  invalidateToken(accountId: string): void {
    this.tokenCache.delete(accountId);
  }

  private async refreshAccessToken(accountId: string): Promise<string> {
    const [creds, config] = await Promise.all([
      this.store.getAccountCredentials(accountId),
      this.store.getConfig(),
    ]);
    if (!creds || !creds.refresh_token) {
      throw new Error(`账号 ${accountId} 缺少 refresh_token 凭证`);
    }

    const body = new URLSearchParams({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token,
      grant_type: 'refresh_token',
    }).toString();

    const res = await httpRequest(PUBLIC_OAUTH_CONFIG.tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      timeoutMs: 15000,
      retries: 2,
      proxyConfig: config,
      accountId,
    });

    if (!res.ok) {
      const lowerText = res.text.toLowerCase();
      if (
        lowerText.includes('invalid_grant') ||
        lowerText.includes('unauthorized_client') ||
        lowerText.includes('revoked')
      ) {
        throw new Error('Google 授权已过期或被撤销 (invalid_grant)，请重新登录');
      }
      throw new Error(`刷新 OAuth Token 失败 (${res.status}): ${res.text.slice(0, 220)}`);
    }

    const data = JSON.parse(res.text) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new Error('Google Token 接口未返回 access_token');
    }

    const latestMeta = await this.store.getAccountMeta(accountId);
    if (!latestMeta) {
      this.tokenCache.delete(accountId);
      throw new Error(`账号 ${accountId} 不存在或已被移除`);
    }
    if (latestMeta.frozen) {
      this.tokenCache.delete(accountId);
      throw new Error(`账号 ${latestMeta.label || accountId} 凭据已冻结，已禁止刷新或使用令牌，请先解冻`);
    }

    this.tokenCache.set(accountId, {
      accessToken: data.access_token,
      expiresAtMs: Date.now() + (data.expires_in ?? 3600) * 1000,
    });
    return data.access_token;
  }

  private async generateFallbackOAuthId(): Promise<string> {
    const existing = await this.store.listAccounts();
    const taken = new Set(existing.map((a) => a.id));
    const base = `oauth-${Date.now().toString(36)}`;
    if (!taken.has(base)) return base;
    let i = 2;
    while (taken.has(`${base}-${i}`)) i += 1;
    return `${base}-${i}`;
  }

  private async pickUniqueAccountId(prefix: string, email: string): Promise<string> {
    const existing = await this.store.listAccounts();
    const byEmail = existing.find((a) => a.email.toLowerCase() === email.toLowerCase());
    if (byEmail) return byEmail.id;

    const base = sanitizeId(prefix);
    const taken = new Set(existing.map((a) => a.id));
    if (!taken.has(base)) return base;
    let i = 2;
    while (taken.has(`${base}-${i}`)) i += 1;
    return `${base}-${i}`;
  }

  private pruneExpiredLogins(): void {
    const now = Date.now();
    for (const [id, session] of this.pendingLogins.entries()) {
      if (now - session.createdAt > LOGIN_TTL_MS) {
        this.pendingLogins.delete(id);
      }
    }
  }
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64url');
}
