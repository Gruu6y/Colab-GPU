import type { ColabApiClient, ListedAssignment } from '../colab/api.js';
import {
  readLegacySessionMap,
  refreshLegacySessionTokenAsync,
  type LegacySessionRecord,
} from '../state/legacy-sync.js';
import type { AccountMeta, PluginStore } from '../state/store.js';

export interface ResolvedLiveAssignmentForAdopt {
  account: AccountMeta;
  assignment: ListedAssignment;
  legacy: LegacySessionRecord | null;
  accelerator: string;
  machineShape: 'High-RAM' | 'Standard';
  runtimeName?: string;
  proxyUrl: string;
  proxyToken: string;
  tokenExpiresInSeconds: number;
}

export function normalizeAdoptedMachineShape(rawShape: unknown): 'High-RAM' | 'Standard' {
  const upper = String(rawShape ?? '').toUpperCase();
  return rawShape === 1 || upper === '1' || upper.includes('HM') || upper.includes('HIGH')
    ? 'High-RAM'
    : 'Standard';
}

export function buildAdoptedSessionName(accelerator: string, endpoint: string): string {
  const accelSlug =
    String(accelerator || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '')
      .slice(0, 8) || 'gpu';
  const epClean = String(endpoint || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
  const suffix = epClean.slice(-6) || 'card';
  return `web-${accelSlug}-${suffix}`;
}

export function isGenericSessionName(sessionName: string | undefined, endpoint: string): boolean {
  const clean = (sessionName ?? '').trim();
  if (!clean) return true;
  if (clean.startsWith('[?]')) return true;
  return clean === endpoint.trim();
}

export async function findLiveAssignmentForEndpoint(
  store: PluginStore,
  api: ColabApiClient,
  endpoint: string,
  preferredAccountId?: string
): Promise<ResolvedLiveAssignmentForAdopt | null> {
  const cleanEndpoint = endpoint.trim();
  if (!cleanEndpoint || typeof api?.listAssignments !== 'function') {
    return null;
  }

  const metas = await store.listAccounts();
  const unfrozen = metas.filter((m) => !m.frozen);
  if (unfrozen.length === 0) return null;

  const preferred = preferredAccountId?.trim();
  const ordered = preferred
    ? [
        ...unfrozen.filter((m) => m.id === preferred),
        ...unfrozen.filter((m) => m.id !== preferred),
      ]
    : unfrozen;

  for (const account of ordered) {
    const active = await api.listAssignments(account.id).catch(() => []);
    const assignment = Array.isArray(active)
      ? active.find((a) => a.endpoint === cleanEndpoint)
      : undefined;
    if (!assignment) continue;

    const legacyMap = readLegacySessionMap(account.legacySessionsPath);
    const legacy = legacyMap[cleanEndpoint] ?? null;
    const accelerator = String(assignment.accelerator || legacy?.accelerator || 'GPU');
    const machineShape = normalizeAdoptedMachineShape(assignment.machineShape);
    const runtimeName =
      typeof assignment.runtimeName === 'string' && assignment.runtimeName.trim()
        ? assignment.runtimeName.trim()
        : undefined;
    const proxyUrl = String(assignment.runtimeProxyInfo?.url || '').trim();
    const proxyToken = String(assignment.runtimeProxyInfo?.token || '').trim();
    const expiresRaw = Number(assignment.runtimeProxyInfo?.tokenExpiresInSeconds ?? 0);
    const tokenExpiresInSeconds =
      Number.isFinite(expiresRaw) && expiresRaw > 0 ? Math.floor(expiresRaw) : 0;

    return {
      account,
      assignment,
      legacy,
      accelerator,
      machineShape,
      ...(runtimeName ? { runtimeName } : {}),
      proxyUrl,
      proxyToken,
      tokenExpiresInSeconds,
    };
  }

  return null;
}

export async function persistAdoptedRuntimeSession(
  store: PluginStore,
  params: {
    endpoint: string;
    account: AccountMeta | null;
    accountId: string;
    sessionName: string;
    accelerator: string;
    machineShape: 'High-RAM' | 'Standard';
    runtimeName?: string;
    proxyUrl: string;
    proxyToken: string;
    tokenExpiresInSeconds: number;
  }
): Promise<{ sessionPersisted: boolean; legacySynced: boolean }> {
  const proxyUrl = params.proxyUrl.trim();
  const proxyToken = params.proxyToken.trim();
  if (!proxyUrl || !proxyToken) {
    return { sessionPersisted: false, legacySynced: false };
  }

  const tokenExpiresAt =
    params.tokenExpiresInSeconds > 0
      ? new Date(Date.now() + params.tokenExpiresInSeconds * 1000).toISOString()
      : undefined;

  let sessionPersisted = false;
  try {
    await store.upsertRuntimeSession(params.endpoint, {
      accountId: params.accountId,
      proxyUrl,
      proxyToken,
      ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
      sessionName: params.sessionName,
      accelerator: params.accelerator,
      machineShape: params.machineShape,
      ...(params.runtimeName ? { runtimeName: params.runtimeName } : {}),
    });
    sessionPersisted = true;
  } catch {
    sessionPersisted = false;
  }

  let legacySynced = false;
  const legacyPath = params.account?.legacySessionsPath;
  if (legacyPath) {
    try {
      legacySynced = await refreshLegacySessionTokenAsync(legacyPath, {
        endpoint: params.endpoint,
        url: proxyUrl,
        token: proxyToken,
        ...(params.tokenExpiresInSeconds > 0
          ? { tokenExpiresInSeconds: params.tokenExpiresInSeconds }
          : {}),
        sessionName: params.sessionName,
        accelerator: params.accelerator,
        machineShape: params.machineShape,
      });
    } catch {
      legacySynced = false;
    }
  }

  return { sessionPersisted, legacySynced };
}
