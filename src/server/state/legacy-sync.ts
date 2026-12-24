import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthManager } from '../colab/auth.js';
import type {
  AccountCredentials,
  AccountMeta,
  PluginStore,
} from '../state/store.js';
import { sleepSyncMs, withFileLock, withFileLockSync } from './file-lock.js';
import { sanitizeId, writeJsonAtomic } from '../state/store.js';

export interface LegacySessionRecord {
  name: string;
  endpoint: string;
  token?: string;
  url?: string;
  token_expires_at?: string | null;
  variant?: string;
  accelerator?: string;
  machine_shape?: string;
  kernel_id?: string | null;
  session_id?: string | null;
  last_execution?: [string | null, string | null, string | null] | null;
  running?: string | null;
}

export interface UpsertLegacySessionInput {
  name: string;
  token: string;
  url: string;
  endpoint: string;
  tokenExpiresInSeconds?: number;
  accelerator: string;
  machineShape: 'High-RAM' | 'Standard';
}

export interface RefreshLegacySessionTokenInput {
  endpoint: string;
  token: string;
  url: string;
  tokenExpiresInSeconds?: number;
  sessionName?: string;
  accelerator?: string;
  machineShape?: 'High-RAM' | 'Standard';
}

const RETRYABLE_WIN_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

interface LegacySessionMapCacheEntry {
  mtimeMs: number;
  size: number;
  value: Record<string, LegacySessionRecord>;
}

const legacySessionMapCache = new Map<string, LegacySessionMapCacheEntry>();

function normalizeLegacyCacheKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function readLegacyRawObjectWithRetry(sessionsPath: string): Record<string, LegacySessionRecord> | null {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      if (!fs.existsSync(sessionsPath)) return {};
      const text = fs.readFileSync(sessionsPath, 'utf8');
      if (!text.trim()) {
        if (attempt < 3) {
          sleepSyncMs(10 * (attempt + 1));
          continue;
        }
        return {};
      }
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, LegacySessionRecord>;
      }
      return {};
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const retryable = (code && RETRYABLE_WIN_FS_CODES.has(code)) || err instanceof SyntaxError;
      if (retryable && attempt < 3) {
        sleepSyncMs(10 * (attempt + 1));
        continue;
      }
      return null;
    }
  }
  return null;
}

function writeLegacySessionsAtomic(sessionsPath: string, data: Record<string, LegacySessionRecord>): void {
  writeJsonAtomic(sessionsPath, data);
  legacySessionMapCache.delete(normalizeLegacyCacheKey(sessionsPath));
}

function getSessionsLockPath(sessionsPath: string): string {
  return path.join(path.dirname(sessionsPath), '.agy-colab-sessions.lock');
}

function applyLegacyUpsert(sessionsPath: string, session: UpsertLegacySessionInput): void {
  const existing = readLegacyRawObjectWithRetry(sessionsPath) ?? {};
  for (const [key, entry] of Object.entries(existing)) {
    if (entry && entry.endpoint === session.endpoint && key !== session.name) {
      delete existing[key];
    }
  }

  existing[session.name] = {
    name: session.name,
    token: session.token,
    url: session.url,
    endpoint: session.endpoint,
    token_expires_at: session.tokenExpiresInSeconds
      ? new Date(Date.now() + session.tokenExpiresInSeconds * 1000).toISOString()
      : null,
    variant: 'GPU',
    accelerator: session.accelerator.toUpperCase(),
    machine_shape: session.machineShape === 'High-RAM' ? 'HIGH_RAM' : 'STANDARD',
    kernel_id: null,
    session_id: null,
    last_execution: null,
    running: null,
  };

  writeLegacySessionsAtomic(sessionsPath, existing);
}

function applyLegacyRemoveByEndpoint(sessionsPath: string, endpoint: string): void {
  if (!fs.existsSync(sessionsPath)) return;
  const existing = readLegacyRawObjectWithRetry(sessionsPath);
  if (!existing) return;

  let changed = false;
  for (const [key, entry] of Object.entries(existing)) {
    if (entry && entry.endpoint === endpoint) {
      delete existing[key];
      changed = true;
    }
  }

  if (changed) {
    writeLegacySessionsAtomic(sessionsPath, existing);
  }
}

function applyLegacyRefreshToken(
  sessionsPath: string,
  input: RefreshLegacySessionTokenInput
): boolean {
  const existing = readLegacyRawObjectWithRetry(sessionsPath) ?? {};
  for (const [key, entry] of Object.entries(existing)) {
    if (entry && entry.endpoint === input.endpoint) {
      const nextExpiresAt = input.tokenExpiresInSeconds
        ? new Date(Date.now() + input.tokenExpiresInSeconds * 1000).toISOString()
        : (entry.token_expires_at ?? null);
      existing[key] = {
        ...entry,
        token: input.token,
        url: input.url,
        token_expires_at: nextExpiresAt,
      };
      writeLegacySessionsAtomic(sessionsPath, existing);
      return true;
    }
  }

  if (!input.sessionName) {
    return false;
  }

  applyLegacyUpsert(sessionsPath, {
    name: input.sessionName,
    token: input.token,
    url: input.url,
    endpoint: input.endpoint,
    tokenExpiresInSeconds: input.tokenExpiresInSeconds,
    accelerator: input.accelerator ?? 'GPU',
    machineShape: input.machineShape ?? 'High-RAM',
  });
  return true;
}

export function upsertLegacySession(
  sessionsPath: string | null | undefined,
  session: UpsertLegacySessionInput
): void {
  if (!sessionsPath) return;
  withFileLockSync(getSessionsLockPath(sessionsPath), 'legacy-sessions', () => {
    applyLegacyUpsert(sessionsPath, session);
  });
}

export async function upsertLegacySessionAsync(
  sessionsPath: string | null | undefined,
  session: UpsertLegacySessionInput
): Promise<void> {
  if (!sessionsPath) return;
  await withFileLock(getSessionsLockPath(sessionsPath), 'legacy-sessions', async () => {
    applyLegacyUpsert(sessionsPath, session);
  });
}

/**
 * Refresh runtime proxy token/url/expiry in legacy sessions.json while
 * strictly preserving active kernel_id, session_id, running, and metadata.
 */
export async function refreshLegacySessionTokenAsync(
  sessionsPath: string | null | undefined,
  input: RefreshLegacySessionTokenInput
): Promise<boolean> {
  if (!sessionsPath) return false;
  return await withFileLock(getSessionsLockPath(sessionsPath), 'legacy-sessions', async () => {
    return applyLegacyRefreshToken(sessionsPath, input);
  });
}

export function removeLegacySessionByEndpoint(
  sessionsPath: string | null | undefined,
  endpoint: string
): void {
  if (!sessionsPath || !fs.existsSync(sessionsPath)) return;
  withFileLockSync(getSessionsLockPath(sessionsPath), 'legacy-sessions', () => {
    applyLegacyRemoveByEndpoint(sessionsPath, endpoint);
  });
}

export async function removeLegacySessionByEndpointAsync(
  sessionsPath: string | null | undefined,
  endpoint: string
): Promise<void> {
  if (!sessionsPath || !fs.existsSync(sessionsPath)) return;
  await withFileLock(getSessionsLockPath(sessionsPath), 'legacy-sessions', async () => {
    applyLegacyRemoveByEndpoint(sessionsPath, endpoint);
  });
}

export interface DiscoveredLegacyAccount {
  idHint: string;
  dirPath: string;
  adcPath: string;
  sessionsPath: string | null;
  activeSessionNames: string[];
  alreadyImported: boolean;
  isReserved: boolean;
}

export function scanLegacyAccounts(
  existingAccounts: AccountMeta[],
  homeDir = os.homedir()
): DiscoveredLegacyAccount[] {
  const roots = [
    path.join(homeDir, '.colab-accounts'),
    path.join(homeDir, '.colab-cinema', 'accounts'),
  ];

  const importedAdcPaths = new Set(
    existingAccounts.map((a) => (a.legacyAdcPath ? path.resolve(a.legacyAdcPath).toLowerCase() : ''))
  );
  const discovered: DiscoveredLegacyAccount[] = [];
  const seenDirs = new Set<string>();

  function visitDir(dirPath: string, depth: number, isReserved: boolean): void {
    const resolved = path.resolve(dirPath);
    if (seenDirs.has(resolved) || !fs.existsSync(resolved)) return;
    seenDirs.add(resolved);

    const adcPath = path.join(resolved, 'adc_credentials.json');
    if (fs.existsSync(adcPath)) {
      const sessionsFile = path.join(resolved, 'sessions.json');
      const hasSessions = fs.existsSync(sessionsFile);
      const sessionMap = hasSessions ? readLegacySessionMap(sessionsFile) : {};
      discovered.push({
        idHint: path.basename(resolved),
        dirPath: resolved,
        adcPath,
        sessionsPath: hasSessions ? sessionsFile : null,
        activeSessionNames: Object.values(sessionMap).map((s) => s.name),
        alreadyImported: importedAdcPaths.has(path.resolve(adcPath).toLowerCase()),
        isReserved,
      });
      return;
    }

    if (depth >= 2) return;
    try {
      const children = fs.readdirSync(resolved, { withFileTypes: true });
      for (const child of children) {
        if (!child.isDirectory()) continue;
        visitDir(
          path.join(resolved, child.name),
          depth + 1,
          isReserved || child.name.toLowerCase() === 'reserved'
        );
      }
    } catch {
      // ignore unreadable dirs
    }
  }

  for (const root of roots) {
    visitDir(root, 0, false);
  }

  return discovered;
}

function buildLegacySessionMap(raw: Record<string, LegacySessionRecord>): Record<string, LegacySessionRecord> {
  const byEndpoint: Record<string, LegacySessionRecord> = {};
  for (const [sessionName, entry] of Object.entries(raw)) {
    if (entry && typeof entry.endpoint === 'string' && entry.endpoint) {
      byEndpoint[entry.endpoint] = {
        ...entry,
        name: entry.name || sessionName,
      };
    }
  }
  return byEndpoint;
}

export function readLegacySessionMap(sessionsPath?: string | null): Record<string, LegacySessionRecord> {
  if (!sessionsPath) return {};
  const key = normalizeLegacyCacheKey(sessionsPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(sessionsPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    legacySessionMapCache.delete(key);
    if (code === 'ENOENT') {
      return {};
    }
    const fallbackRaw = readLegacyRawObjectWithRetry(sessionsPath);
    return fallbackRaw ? buildLegacySessionMap(fallbackRaw) : {};
  }

  const cached = legacySessionMapCache.get(key);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return structuredClone(cached.value);
  }

  const raw = readLegacyRawObjectWithRetry(sessionsPath);
  if (!raw) {
    legacySessionMapCache.delete(key);
    return {};
  }
  const byEndpoint = buildLegacySessionMap(raw);
  legacySessionMapCache.set(key, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    value: byEndpoint,
  });
  return structuredClone(byEndpoint);
}

export async function importLegacyAccount(
  store: PluginStore,
  auth: AuthManager,
  opts: { dirPath: string; label?: string; note?: string }
): Promise<AccountMeta> {
  const resolvedDir = path.resolve(opts.dirPath);
  const adcPath = path.join(resolvedDir, 'adc_credentials.json');
  if (!fs.existsSync(adcPath)) {
    throw new Error(`未找到凭证文件: ${adcPath}`);
  }

  const rawCreds = JSON.parse(fs.readFileSync(adcPath, 'utf8')) as Partial<AccountCredentials>;
  if (!rawCreds.client_id || !rawCreds.client_secret || !rawCreds.refresh_token) {
    throw new Error(`凭证文件缺少必要字段 (client_id / client_secret / refresh_token): ${adcPath}`);
  }

  const sessionsPath = path.join(resolvedDir, 'sessions.json');
  const existing = await store.listAccounts();
  const baseId = sanitizeId(path.basename(resolvedDir));
  const reused = existing.find(
    (a) =>
      a.id === baseId ||
      (a.legacyAdcPath && path.resolve(a.legacyAdcPath).toLowerCase() === path.resolve(adcPath).toLowerCase())
  );
  const id = reused ? reused.id : baseId;
  const existingCreds = await store.getAccountCredentials(id);
  const existingQuotaProjectId =
    typeof existingCreds?.quota_project_id === 'string' && existingCreds.quota_project_id.trim()
      ? existingCreds.quota_project_id.trim()
      : undefined;
  const rawQuotaProjectId =
    typeof rawCreds.quota_project_id === 'string' && rawCreds.quota_project_id.trim()
      ? rawCreds.quota_project_id.trim()
      : undefined;
  const resolvedQuotaProjectId = existingQuotaProjectId ?? rawQuotaProjectId;
  const preserveApiEnabled =
    typeof existingCreds?.colab_api_enabled === 'boolean' &&
    (!resolvedQuotaProjectId || resolvedQuotaProjectId === existingQuotaProjectId);

  const creds: AccountCredentials = {
    type: 'authorized_user',
    client_id: rawCreds.client_id,
    client_secret: rawCreds.client_secret,
    refresh_token: rawCreds.refresh_token,
    ...(resolvedQuotaProjectId ? { quota_project_id: resolvedQuotaProjectId } : {}),
    ...(preserveApiEnabled ? { colab_api_enabled: existingCreds!.colab_api_enabled } : {}),
  };

  const meta: AccountMeta = {
    id,
    label: opts.label?.trim() || reused?.label || path.basename(resolvedDir),
    email: reused?.email || `${path.basename(resolvedDir)} (ADC)`,
    note: opts.note?.trim() || reused?.note || '',
    ...(reused?.tierTag ? { tierTag: reused.tierTag } : {}),
    source: 'imported',
    legacyAdcPath: adcPath,
    legacySessionsPath: sessionsPath,
    createdAt: reused?.createdAt || new Date().toISOString(),
  };

  await store.saveAccount(meta, creds);

  // Best-effort resolve real email via proxy without failing import if offline
  try {
    const token = await auth.getAccessToken(meta.id, true);
    const config = await store.getConfig();
    const resolvedEmail = await auth.fetchUserEmail(token, config, meta.id);
    if (resolvedEmail) {
      return (await store.updateAccountMeta(meta.id, { email: resolvedEmail })) || meta;
    }
  } catch {
    // keep fallback email
  }

  return meta;
}
