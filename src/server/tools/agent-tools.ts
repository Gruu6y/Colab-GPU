import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ColabApiClient, ListedAssignment, RefreshedProxyToken } from '../colab/api.js';
import type { AuthManager } from '../colab/auth.js';
import type { KeepAliveManager } from '../colab/keepalive.js';
import type { RaceJobSnapshot, RaceManager } from '../colab/racer.js';
import { extractRegionFromProxyUrl, formatShapeLabel } from '../colab/runtime.js';
import type { RuntimeExecutor } from '../colab/runtime-exec.js';
import {
  closeTunnelEndpoint,
  closeTunnelPorts,
  listTunnels,
  openTunnelPorts,
  type TunnelPortInput,
} from '../colab/tunnel.js';
import { scrubProxyCredentialsFromText, scrubSecretsFromText } from '../net/proxy-pool.js';
import type { DashboardCache } from '../state/dashboard-cache.js';
import {
  refreshLegacySessionTokenAsync,
  removeLegacySessionByEndpointAsync,
  upsertLegacySessionAsync,
} from '../state/legacy-sync.js';
import {
  getActiveTaskBoundEndpoints,
  normalizeEndpointList,
  resolveDataDir,
  type DriveAutoMountStatus,
  type LeaseEntry,
  type PluginStore,
  type TaskAutoEta,
} from '../state/store.js';
import type { PluginUpdater } from '../updater/updater.js';
import {
  buildAdoptedSessionName,
  findLiveAssignmentForEndpoint,
  persistAdoptedRuntimeSession,
} from './adopt.js';
import { buildLiveDashboard } from './dashboard.js';

export const AGENT_RACE_MAX_COUNT = 4;
export const AGENT_RACE_MIN_DURATION_SEC = 30;
export const AGENT_RACE_DEFAULT_DURATION_SEC = 300;
export const AGENT_RACE_MAX_DURATION_SEC = 900;
export const AGENT_RACE_MAX_WAIT_SEC = 45;

export interface RegisterAgentToolsOptions {
  taskPingScriptPath?: string;
  colabRunScriptPath?: string;
  executor?: RuntimeExecutor;
  isMcpAppClient?: () => boolean;
  openFallbackPanel?: () => Promise<{
    port: number;
    baseUrl: string;
    openedBrowser: boolean;
    pid: number | null;
  }>;
}

const DEFAULT_TASK_PING_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'task-ping.mjs');
const DEFAULT_COLAB_RUN_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'colab-run.mjs');

const raceGpuSpecSchema = z.enum(['T4', 'L4', 'A100_40', 'A100_80', 'H100', 'G4']);

function isRaceActive(race: RaceJobSnapshot | null): boolean {
  return Boolean(race && (race.status === 'running' || race.status === 'cleaning'));
}

function getActiveRacesSafe(racer?: RaceManager): RaceJobSnapshot[] {
  if (!racer) return [];
  const ext = racer as Partial<RaceManager>;
  if (typeof ext.getActiveSnapshots === 'function') {
    return ext.getActiveSnapshots();
  }
  const snap = racer.getSnapshot();
  return snap && isRaceActive(snap) ? [snap] : [];
}

function getVisibleRacesSafe(racer?: RaceManager): RaceJobSnapshot[] {
  if (!racer) return [];
  const ext = racer as Partial<RaceManager>;
  if (typeof ext.getVisibleSnapshots === 'function') {
    return ext.getVisibleSnapshots();
  }
  const snap = racer.getSnapshot();
  return snap ? [snap] : [];
}

function sanitizeRaceSnapshot(race: RaceJobSnapshot | null): RaceJobSnapshot | null {
  if (!race) return null;
  return {
    ...race,
    selectedSpecs: [...race.selectedSpecs],
    wonCards: race.wonCards.map((c) => ({ ...c })),
    statusMessage: scrubProxyCredentialsFromText(race.statusMessage),
    cleanupWarnings: (race.cleanupWarnings ?? []).map((w) => scrubProxyCredentialsFromText(w)),
    ...(race.owner ? { owner: scrubProxyCredentialsFromText(race.owner) } : {}),
    ...(race.accountIds ? { accountIds: [...race.accountIds] } : {}),
    ...(race.accountLabels ? { accountLabels: [...race.accountLabels] } : {}),
  };
}

function formatRaceSummary(
  race: RaceJobSnapshot | null,
  options?: { skipClaimHint?: boolean }
): string {
  if (!race) {
    return '当前没有正在运行或最近完成的抢卡任务。';
  }
  const ownerPart = race.owner ? ` | 发起方=${race.owner}` : '';
  const acctPart =
    race.accountLabels && race.accountLabels.length > 0
      ? ` | 账号=${race.accountLabels.join('/')}`
      : '';
  const remotePart = race.remote ? ' [跨进程]' : '';
  const lines: string[] = [
    `[${race.id}]${remotePart} 状态=${race.status}${ownerPart}${acctPart} | 目标=${race.tierLabel} | 已留=${race.wonCount}/${race.targetCount} | 活跃账号=${race.activeAccountCount} | 尝试=${race.totalAttempts} | ${race.statusMessage}`,
  ];
  if (race.wonCards.length > 0) {
    lines.push('已到位待用卡 (READY):');
    const nowMs = Date.now();
    for (const c of race.wonCards) {
      const vramPart = c.vramGb != null ? ` ${c.vramGb}G` : '';
      const resUntilMs = c.reservedUntil ? Date.parse(c.reservedUntil) : NaN;
      const resPart =
        c.reservedFor && Number.isFinite(resUntilMs) && resUntilMs > nowMs
          ? ` [预留给 ${c.reservedFor}, 剩 ${Math.max(1, Math.ceil((resUntilMs - nowMs) / 1000))}s]`
          : '';
      const dirPart = c.legacyConfigDir ? ` | COLAB_CLI_CONFIG_DIR=${c.legacyConfigDir}` : '';
      lines.push(
        `  * [${c.sessionName}] ${c.accelerator}${vramPart} (${c.machineShape}) | account=${c.accountLabel} | endpoint=${c.endpoint}${resPart}${dirPart}`
      );
    }
    if (!options?.skipClaimHint) {
      lines.push(
        isRaceActive(race)
          ? '已登记 READY 并受预留保护，可立即调用 colab_claim_card 原子认领（无需等待清尾）。'
          : '请调用 colab_claim_card 原子认领上述待用卡后再运行任务。'
      );
    }
  }
  if (race.cleanupWarnings && race.cleanupWarnings.length > 0) {
    lines.push('⚠️ 告警:');
    for (const warn of race.cleanupWarnings) {
      lines.push(`  - ${warn}`);
    }
  }
  if (isRaceActive(race)) {
    const stopHint = race.owner
      ? `如需中止由发起方调用 colab_race_stop({ raceId: "${race.id}", owner: "${race.owner}" })。`
      : `如需中止请确认归属后调用 colab_race_stop({ raceId: "${race.id}", force: true })。`;
    lines.push(
      `抢卡后台运行中：直接调用 colab_race_status({ raceId: "${race.id}", waitSec: 45, autoClaim: true }) 长轮询等待（勿用定时器轮询）。${stopHint}`
    );
  }
  return lines.join('\n');
}

function inferVramGb(accelerator: string, machineShape: 'High-RAM' | 'Standard'): number {
  const upper = accelerator.toUpperCase();
  if (upper.includes('G4')) return 96;
  if (upper.includes('H100')) return 80;
  if (upper.includes('A100')) return machineShape === 'High-RAM' ? 80 : 40;
  if (upper.includes('L4')) return 24;
  return 16;
}

export function registerAgentTools(
  server: McpServer,
  appUri: string,
  store: PluginStore,
  auth: AuthManager,
  api: ColabApiClient,
  cache?: DashboardCache,
  racer?: RaceManager,
  serverBuildId?: string,
  updater?: PluginUpdater,
  keepAlive?: KeepAliveManager,
  options?: RegisterAgentToolsOptions
): void {
  const taskPingScriptPath = options?.taskPingScriptPath || DEFAULT_TASK_PING_PATH;
  const colabRunScriptPath = options?.colabRunScriptPath || DEFAULT_COLAB_RUN_PATH;
  const executor = options?.executor;

  interface ClaimReadyCardsInput {
    endpoint?: string;
    endpoints?: string[];
    sessionName?: string;
    sessionNames?: string[];
    minVramGb?: number;
    count?: number;
    accountId?: string;
    owner: string;
    note?: string;
  }

  interface ClaimedCardResult {
    endpoint: string;
    sessionName: string;
    accountId: string;
    accountLabel: string;
    accelerator: string;
    machineShape: 'High-RAM' | 'Standard';
    vramTotalGb: number;
    region: string;
    proxyUrl: string;
    proxyToken: string;
    tokenExpiresInSeconds: number;
    legacyConfigDir: string | null;
    owner: string;
    colabRunCommand?: string;
    driveMounted?: boolean;
    driveMountPath?: string;
    driveAutoMountStatus?: DriveAutoMountStatus;
  }

  const formatClaimLine = (card: ClaimedCardResult): string => {
    const ttlPart = card.tokenExpiresInSeconds > 0 ? ` | tokenTTL=${card.tokenExpiresInSeconds}s` : '';
    const drivePart = card.driveMounted
      ? ` | Drive=${card.driveMountPath || '/content/drive'}`
      : card.driveAutoMountStatus === 'mounting'
        ? ' | Drive=mounting'
        : card.driveAutoMountStatus === 'auth_required'
          ? ' | Drive=auth_required'
          : '';
    const dirPart = card.legacyConfigDir ? ` | COLAB_CLI_CONFIG_DIR=${card.legacyConfigDir}` : '';
    return `[${card.sessionName}] (${card.accelerator} ${card.vramTotalGb}GB · ${card.accountLabel}) | endpoint=${card.endpoint} | region=${card.region} | accountId=${card.accountId}${ttlPart}${drivePart}${dirPart}`;
  };

  const claimReadyCardsInternal = async (args: ClaimReadyCardsInput) => {
    const cleanOwner = args.owner.trim() || 'agent';
    const requestedEndpoints = normalizeEndpointList([args.endpoint, ...(args.endpoints ?? [])]);
    const requestedSessionNames = normalizeEndpointList([args.sessionName, ...(args.sessionNames ?? [])]);
    const isExplicitTarget = requestedEndpoints.length > 0 || requestedSessionNames.length > 0;
    const explicitCount = requestedEndpoints.length + requestedSessionNames.length;
    if (explicitCount > AGENT_RACE_MAX_COUNT) {
      throw new Error(`单次最多批量认领 ${AGENT_RACE_MAX_COUNT} 张待用卡（收到 ${explicitCount} 个目标）。`);
    }
    const requestedCount = isExplicitTarget ? explicitCount : (args.count ?? 1);

    const [metas, initialLeases] = await Promise.all([store.listAccounts(), store.getLeases()]);
    const metaById = new Map(metas.map((m) => [m.id, m]));

    interface ClaimCandidate {
      targetLabel: string;
      endpoint: string;
      sessionName: string;
      accountId: string;
      accountLabel: string;
      accelerator: string;
      machineShape: 'High-RAM' | 'Standard';
      vramTotalGb: number;
      region?: string;
      proxyUrl?: string;
      tokenExpiresInSeconds?: number;
    }

    const candidates: ClaimCandidate[] = [];
    const failed: Array<{ target: string; reason: string }> = [];
    let leases = initialLeases;

    const findLeaseEntryBySessionName = (name: string): [string, LeaseEntry] | null => {
      const matches = Object.entries(leases).filter(([, entry]) => entry?.sessionName === name);
      if (matches.length === 0) return null;
      matches.sort((a, b) => {
        const aReady = a[1]?.state === 'ready' ? 0 : 1;
        const bReady = b[1]?.state === 'ready' ? 0 : 1;
        if (aReady !== bReady) return aReady - bReady;
        return Date.parse(b[1]?.updatedAt || '') - Date.parse(a[1]?.updatedAt || '');
      });
      return matches[0];
    };

    let unresolvedExplicit = false;
    if (isExplicitTarget) {
      const seenEp = new Set<string>();
      const tryLeaseCandidate = (targetLabel: string, endpoint: string, entry?: LeaseEntry): boolean => {
        if (!entry?.accountId) return false;
        const meta = metaById.get(entry.accountId);
        if (!meta) return false;
        if (meta.frozen) {
          failed.push({
            target: targetLabel,
            reason: `账号「${meta.label}」凭据已冻结，无法认领其显卡 ${endpoint}。`,
          });
          return true;
        }
        if (seenEp.has(endpoint)) return true;
        seenEp.add(endpoint);
        const machineShape: 'High-RAM' | 'Standard' =
          entry.machineShape === 'Standard' ? 'Standard' : 'High-RAM';
        const accelerator = entry.accelerator || 'GPU';
        candidates.push({
          targetLabel,
          endpoint,
          sessionName: entry.sessionName || endpoint,
          accountId: meta.id,
          accountLabel: meta.label,
          accelerator,
          machineShape,
          vramTotalGb: entry.vramGb ?? inferVramGb(accelerator, machineShape),
        });
        return true;
      };

      for (const ep of requestedEndpoints) {
        if (!tryLeaseCandidate(ep, ep, leases[ep])) {
          unresolvedExplicit = true;
        }
      }
      for (const sName of requestedSessionNames) {
        const hit = findLeaseEntryBySessionName(sName);
        if (!hit || !tryLeaseCandidate(sName, hit[0], hit[1])) {
          unresolvedExplicit = true;
        }
      }
    }

    if (!isExplicitTarget || unresolvedExplicit) {
      const data = await buildLiveDashboard(store, auth, api, cache, racer, {
        force: true,
        serverBuildId,
        keepAlive,
      });
      leases = await store.getLeases();
      const readyRuntimes = data.runtimes.filter(
        (r) => r.leaseState === 'ready' && !metaById.get(r.accountId)?.frozen
      );

      if (isExplicitTarget) {
        const alreadyResolvedTargets = new Set([
          ...candidates.map((c) => c.targetLabel),
          ...failed.map((f) => f.target),
        ]);
        const seenEp = new Set(candidates.map((c) => c.endpoint));

        const pushRuntimeCandidate = (targetLabel: string, r: (typeof readyRuntimes)[number]): void => {
          if (seenEp.has(r.endpoint)) return;
          seenEp.add(r.endpoint);
          candidates.push({
            targetLabel,
            endpoint: r.endpoint,
            sessionName: r.sessionName,
            accountId: r.accountId,
            accountLabel: r.accountLabel,
            accelerator: r.accelerator,
            machineShape: r.machineShape,
            vramTotalGb:
              r.resources?.vramTotalGb ??
              leases[r.endpoint]?.vramGb ??
              inferVramGb(r.accelerator, r.machineShape),
            region: r.region,
            proxyUrl: r.proxyUrl,
            tokenExpiresInSeconds: r.tokenExpiresInSeconds,
          });
        };

        for (const ep of requestedEndpoints) {
          if (alreadyResolvedTargets.has(ep)) continue;
          const hit = readyRuntimes.find((r) => r.endpoint === ep);
          if (hit) {
            pushRuntimeCandidate(ep, hit);
          } else {
            failed.push({
              target: ep,
              reason: `没有找到匹配的待用 (READY) Colab GPU (${ep})，请先调用 colab_status 查看可用卡。`,
            });
          }
        }
        for (const sName of requestedSessionNames) {
          if (alreadyResolvedTargets.has(sName)) continue;
          const hit = readyRuntimes.find((r) => r.sessionName === sName);
          if (hit) {
            pushRuntimeCandidate(sName, hit);
          } else {
            failed.push({
              target: sName,
              reason: `没有找到匹配的待用 (READY) Colab GPU (${sName})，请先调用 colab_status 查看可用卡。`,
            });
          }
        }
      } else {
        const minVram = typeof args.minVramGb === 'number' ? args.minVramGb : 0;
        const nowMs = Date.now();
        const scopedReady = args.accountId
          ? readyRuntimes.filter((r) => r.accountId === args.accountId)
          : readyRuntimes;
        const vramMatched = scopedReady
          .map((r) => {
            const lease = leases[r.endpoint];
            const resUntilMs = lease?.reservedUntil ? Date.parse(lease.reservedUntil) : NaN;
            const activeReservedFor =
              lease?.reservedFor && Number.isFinite(resUntilMs) && resUntilMs > nowMs
                ? lease.reservedFor
                : null;
            return {
              runtime: r,
              vram:
                r.resources?.vramTotalGb ??
                lease?.vramGb ??
                inferVramGb(r.accelerator, r.machineShape),
              activeReservedFor,
            };
          })
          .filter((x) => x.vram >= minVram);

        const available = vramMatched.filter(
          (x) => !x.activeReservedFor || x.activeReservedFor === cleanOwner
        );
        if (available.length === 0 && vramMatched.length > 0) {
          const owners = Array.from(
            new Set(vramMatched.map((x) => x.activeReservedFor).filter(Boolean))
          ).join('、');
          throw new Error(
            `符合显存要求的待用 (READY) 卡正为「${owners}」预留中，暂不可自动认领，请等待预留过期或新抢卡。`
          );
        }

        available
          .sort((a, b) => {
            const aMine = a.activeReservedFor === cleanOwner ? 0 : 1;
            const bMine = b.activeReservedFor === cleanOwner ? 0 : 1;
            if (aMine !== bMine) return aMine - bMine;
            return a.vram - b.vram;
          })
          .forEach((x) => {
            const r = x.runtime;
            candidates.push({
              targetLabel: r.endpoint,
              endpoint: r.endpoint,
              sessionName: r.sessionName,
              accountId: r.accountId,
              accountLabel: r.accountLabel,
              accelerator: r.accelerator,
              machineShape: r.machineShape,
              vramTotalGb: x.vram,
              region: r.region,
              proxyUrl: r.proxyUrl,
              tokenExpiresInSeconds: r.tokenExpiresInSeconds,
            });
          });
      }
    }

    if (candidates.length === 0) {
      if (failed.length === 1) {
        throw new Error(failed[0].reason);
      }
      if (failed.length > 1) {
        throw new Error(failed.map((f) => `${f.target}: ${f.reason}`).join('；'));
      }
      throw new Error('没有找到匹配的待用 (READY) Colab GPU，请先调用 colab_status 查看可用卡。');
    }

    const assignmentsCache = new Map<string, Promise<ListedAssignment[]>>();
    const getLiveAssignments = (accountId: string): Promise<ListedAssignment[]> => {
      let pending = assignmentsCache.get(accountId);
      if (!pending) {
        pending = api.listAssignments(accountId);
        assignmentsCache.set(accountId, pending);
      }
      return pending;
    };

    const claimedCards: ClaimedCardResult[] = [];
    let cacheNeedsInvalidate = false;
    let lastErr: unknown = null;

    for (const target of candidates) {
      if (!isExplicitTarget && claimedCards.length >= requestedCount) {
        break;
      }
      let assignments: ListedAssignment[];
      try {
        assignments = await getLiveAssignments(target.accountId);
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err || '查询远端显卡失败');
        if (isExplicitTarget) {
          failed.push({ target: target.targetLabel, reason: msg });
          if (explicitCount === 1) throw err;
        }
        continue;
      }

      const liveAssignment = assignments.find((a) => a.endpoint === target.endpoint);
      if (!liveAssignment) {
        keepAlive?.untrackEndpoint(target.endpoint);
        await store.removeLease(target.endpoint);
        cacheNeedsInvalidate = true;
        const err = new Error(`目标显卡已不在远端存活 (${target.endpoint})，请重新发现其他待用卡。`);
        lastErr = err;
        if (isExplicitTarget) {
          failed.push({ target: target.targetLabel, reason: err.message });
          if (explicitCount === 1) throw err;
        }
        continue;
      }

      const liveAccelerator = String(liveAssignment.accelerator || target.accelerator || 'GPU');
      const liveShape = liveAssignment.machineShape
        ? formatShapeLabel(liveAssignment.machineShape)
        : target.machineShape;
      const liveRuntimeName = liveAssignment.runtimeName || leases[target.endpoint]?.runtimeName;
      const vramTotalGb =
        target.vramTotalGb || leases[target.endpoint]?.vramGb || inferVramGb(liveAccelerator, liveShape);

      try {
        await store.claimReadyCard(target.endpoint, cleanOwner, args.note, {
          sessionName: target.sessionName,
          accountId: target.accountId,
          accelerator: liveAccelerator,
          machineShape: liveShape,
          vramGb: vramTotalGb,
          ...(liveRuntimeName ? { runtimeName: liveRuntimeName } : {}),
        });
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err || '认领失败');
        if (isExplicitTarget) {
          failed.push({ target: target.targetLabel, reason: msg });
          if (explicitCount === 1) throw err;
        }
        continue;
      }

      const proxyUrl = liveAssignment.runtimeProxyInfo?.url || target.proxyUrl || '';
      const proxyToken = liveAssignment.runtimeProxyInfo?.token || '';
      const tokenExpiresInSeconds = Number(
        liveAssignment.runtimeProxyInfo?.tokenExpiresInSeconds ?? target.tokenExpiresInSeconds ?? 0
      );

      cacheNeedsInvalidate = true;
      void keepAlive?.onLeaseUpdated({
        endpoint: target.endpoint,
        accountId: target.accountId,
        isGhost: false,
        leaseState: 'in_use',
        leaseKeepAlive: leases[target.endpoint]?.keepAliveEnabled,
        ...(liveRuntimeName ? { runtimeName: liveRuntimeName } : {}),
        tokenExpiresInSeconds,
      });

      const meta = metaById.get(target.accountId) ?? (await store.getAccountMeta(target.accountId));
      let persistedSession = null;
      if (proxyUrl && proxyToken) {
        persistedSession = await store
          .upsertRuntimeSession(target.endpoint, {
            accountId: target.accountId,
            proxyUrl,
            proxyToken,
            tokenExpiresAt:
              tokenExpiresInSeconds > 0
                ? new Date(Date.now() + tokenExpiresInSeconds * 1000).toISOString()
                : undefined,
            accelerator: liveAccelerator,
            machineShape: liveShape,
            ...(liveRuntimeName ? { runtimeName: liveRuntimeName } : {}),
            sessionName: target.sessionName,
          })
          .catch(() => null);
      } else {
        persistedSession = await store.getRuntimeSession(target.endpoint).catch(() => null);
      }
      if (meta?.legacySessionsPath && proxyUrl && proxyToken) {
        try {
          await upsertLegacySessionAsync(meta.legacySessionsPath, {
            name: target.sessionName,
            token: proxyToken,
            url: proxyUrl,
            endpoint: target.endpoint,
            tokenExpiresInSeconds,
            accelerator: liveAccelerator,
            machineShape: liveShape,
          });
        } catch {
          // Non-fatal: lease is already committed in PluginStore.
        }
      }

      const legacyConfigDir = meta?.legacySessionsPath ? path.dirname(meta.legacySessionsPath) : null;
      const colabRunCommand = `node "${colabRunScriptPath}" exec --endpoint ${target.endpoint} --shell "nvidia-smi"`;
      claimedCards.push({
        endpoint: target.endpoint,
        sessionName: target.sessionName,
        accountId: target.accountId,
        accountLabel: target.accountLabel,
        accelerator: liveAccelerator,
        machineShape: liveShape,
        vramTotalGb,
        region: target.region || extractRegionFromProxyUrl(proxyUrl),
        proxyUrl,
        proxyToken,
        tokenExpiresInSeconds,
        legacyConfigDir,
        owner: cleanOwner,
        colabRunCommand,
        ...(persistedSession?.driveMounted
          ? {
              driveMounted: true,
              driveMountPath: persistedSession.driveMountPath || '/content/drive',
            }
          : {}),
        ...(persistedSession?.driveAutoMountStatus
          ? { driveAutoMountStatus: persistedSession.driveAutoMountStatus }
          : {}),
      });
    }

    if (cacheNeedsInvalidate) {
      cache?.invalidateAll();
    }

    if (claimedCards.length === 0) {
      if (failed.length === 1) {
        throw new Error(failed[0].reason);
      }
      if (failed.length > 1) {
        throw new Error(failed.map((f) => `${f.target}: ${f.reason}`).join('；'));
      }
      throw lastErr instanceof Error
        ? lastErr
        : new Error('没有找到可用的待用 (READY) Colab GPU，请重试。');
    }

    const textLines: string[] = [];
    if (requestedCount === 1 && claimedCards.length === 1 && failed.length === 0) {
      const card = claimedCards[0];
      textLines.push(
        `已认领待用卡 [${card.sessionName}] (${card.accelerator} ${card.vramTotalGb}GB · ${card.accountLabel}) -> 归属「${card.owner}」`
      );
      textLines.push(`  * ${formatClaimLine(card)}`);
    } else {
      textLines.push(
        `已批量认领 ${claimedCards.length}/${requestedCount} 张待用卡 -> 归属「${cleanOwner}」:`
      );
      for (const card of claimedCards) {
        textLines.push(`  * ${formatClaimLine(card)}`);
      }
      if (failed.length > 0) {
        textLines.push('未认领成功:');
        for (const item of failed) {
          textLines.push(`  - ${item.target}: ${item.reason}`);
        }
      }
    }

    return { claimedCards, requestedCount, failed, textLines };
  };

  const autoClaimWonCardsIfRequested = async (
    race: RaceJobSnapshot | null,
    explicitOwner: string | undefined,
    note: string | undefined
  ): Promise<{
    claimedCards: ClaimedCardResult[];
    claimErrors: string[];
    remainingReadyCount: number;
  }> => {
    if (!race || race.wonCards.length === 0) {
      return { claimedCards: [], claimErrors: [], remainingReadyCount: 0 };
    }
    const leases = await store.getLeases();
    const readyEndpoints = race.wonCards
      .map((c) => c.endpoint)
      .filter((ep) => leases[ep]?.state === 'ready');
    if (readyEndpoints.length === 0) {
      return { claimedCards: [], claimErrors: [], remainingReadyCount: 0 };
    }
    const effectiveOwner = explicitOwner?.trim() || race.owner?.trim();
    if (!effectiveOwner) {
      return {
        claimedCards: [],
        claimErrors: ['已到位待用卡但缺少 owner，请传入 owner 调用 colab_claim_card 认领。'],
        remainingReadyCount: readyEndpoints.length,
      };
    }
    try {
      const res = await claimReadyCardsInternal({
        endpoints: readyEndpoints,
        owner: effectiveOwner,
        note,
      });
      const claimErrors = res.failed.map((f) => `${f.target}: ${f.reason}`);
      return {
        claimedCards: res.claimedCards,
        claimErrors,
        remainingReadyCount: Math.max(0, readyEndpoints.length - res.claimedCards.length),
      };
    } catch (err) {
      const msg = scrubProxyCredentialsFromText(
        err instanceof Error ? err.message : String(err || '自动认领失败')
      );
      return {
        claimedCards: [],
        claimErrors: [msg],
        remainingReadyCount: readyEndpoints.length,
      };
    }
  };

  const formatAutoClaimOutputs = (
    race: RaceJobSnapshot | null,
    autoResult: {
      claimedCards: ClaimedCardResult[];
      claimErrors: string[];
      remainingReadyCount: number;
    }
  ): { text: string; extraStructured: Record<string, unknown> } => {
    const claimedAllWon =
      Boolean(race && race.wonCards.length > 0) &&
      autoResult.remainingReadyCount === 0 &&
      autoResult.claimErrors.length === 0;
    const textLines = [formatRaceSummary(race, { skipClaimHint: claimedAllWon })];
    const extraStructured: Record<string, unknown> = {};

    if (autoResult.claimedCards.length > 0) {
      textLines.push(
        `已自动认领 ${autoResult.claimedCards.length} 张卡 -> 归属「${autoResult.claimedCards[0].owner}」:`
      );
      for (const card of autoResult.claimedCards) {
        textLines.push(`  * ${formatClaimLine(card)}`);
      }
      extraStructured.card = autoResult.claimedCards[0];
      extraStructured.cards = autoResult.claimedCards;
      extraStructured.claimedCards = autoResult.claimedCards;
      extraStructured.claimedCount = autoResult.claimedCards.length;
    }
    if (autoResult.claimErrors.length > 0) {
      textLines.push('⚠️ 自动认领告警:');
      for (const errMsg of autoResult.claimErrors) {
        textLines.push(`  - ${errMsg}`);
      }
      extraStructured.claimErrors = autoResult.claimErrors;
    }
    return { text: textLines.join('\n'), extraStructured };
  };
  registerAppTool(
    server,
    'colab_open_panel',
    {
      title: 'Colab GPU',
      description:
        'Open or refresh the interactive Colab GPU monitor and control panel in the Antigravity global view.',
      inputSchema: {},
      _meta: {
        ui: { resourceUri: appUri },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'Colab GPU' },
          ],
        },
      },
    },
    async () => {
      const data = await buildLiveDashboard(store, auth, api, cache, racer, {
        serverBuildId,
        pluginVersion: updater?.getCurrentVersion(),
        updatePendingVersion: updater?.getAppliedVersion() ?? null,
        keepAlive,
      });
      const frozenCount = data.accounts.filter((a) => a.frozen).length;
      let summary =
        data.accounts.length === 0
          ? 'Colab GPU 面板已打开（当前尚未导入或登录账号，可在面板中一键登录 Google 账号或导入本机账号）。'
          : `Colab GPU：${data.accounts.length} 个账号${frozenCount > 0 ? `（含 ${frozenCount} 个已冻结）` : ''}，总余额 ${data.totals.totalBalance.toFixed(2)} CU，活跃 GPU ${data.totals.activeRuntimeCount} 张（${data.totals.totalHourlyBurn.toFixed(2)} CU/hr）${data.totals.ghostCount > 0 ? `，⚠️ 发现 ${data.totals.ghostCount} 张幽灵卡！` : ''}。`;
      const visibleRaces = getVisibleRacesSafe(racer)
        .map((r) => sanitizeRaceSnapshot(r))
        .filter((r): r is RaceJobSnapshot => Boolean(r));

      let loopbackStructured: Record<string, unknown> = {};
      if (options?.isMcpAppClient && options.isMcpAppClient() === false && options.openFallbackPanel) {
        const panel = await options.openFallbackPanel();
        const fallbackLine = panel.openedBrowser
          ? `已在系统浏览器打开本地 Colab GPU 控制台（${panel.baseUrl}）。`
          : `当前环境无法自动拉起浏览器，请在本机终端执行 \`node "${colabRunScriptPath}" ui\`（支持 SSH 本地端口转发）打开控制台。`;
        summary = `${summary}\n${fallbackLine}`;
        loopbackStructured = {
          panelMode: 'loopback',
          panelBaseUrl: panel.baseUrl,
          browserOpened: panel.openedBrowser,
        };
      }

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          ...data,
          activeRace: sanitizeRaceSnapshot(racer?.getSnapshot() ?? null),
          activeRaces: visibleRaces,
          ...loopbackStructured,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_status',
    {
      title: 'Colab Status Summary',
      description: 'Get live CU balances, hourly burn rates, active GPUs, VRAM usage, and any [?] ghost GPUs across accounts.',
      inputSchema: {
        accountId: z.string().optional(),
      },
    },
    async (args) => {
      const [data, accountMetas] = await Promise.all([
        buildLiveDashboard(store, auth, api, cache, racer, {
          serverBuildId,
          keepAlive,
        }),
        store.listAccounts(),
      ]);
      const legacyDirByAccountId = new Map(
        accountMetas.map((m) => [
          m.id,
          m.legacySessionsPath ? path.dirname(m.legacySessionsPath) : null,
        ])
      );
      const activeAccounts = data.accounts.filter((a) => !a.frozen);
      const activeAccountIds = new Set(activeAccounts.map((a) => a.id));
      const filterAccountId = args.accountId?.trim() || undefined;
      const filteredAccounts = filterAccountId
        ? activeAccounts.filter((a) => a.id === filterAccountId)
        : activeAccounts;
      const filteredRuntimes = filterAccountId
        ? data.runtimes.filter((r) => r.accountId === filterAccountId && activeAccountIds.has(r.accountId))
        : data.runtimes.filter((r) => activeAccountIds.has(r.accountId));
      const filteredAlerts = filterAccountId
        ? data.alerts.filter((al) => al.accountId === filterAccountId && activeAccountIds.has(al.accountId))
        : data.alerts.filter((al) => !al.accountId || activeAccountIds.has(al.accountId));

      let totals = data.totals;
      if (filterAccountId) {
        let ghostCount = 0;
        let idleBurnCount = 0;
        let readyCount = 0;
        let inUseCount = 0;
        for (const rt of filteredRuntimes) {
          if (rt.isGhost) {
            ghostCount += 1;
          } else if (rt.idleReason && !rt.keepConfirmed) {
            idleBurnCount += 1;
          } else if (rt.leaseState === 'ready') {
            readyCount += 1;
          } else {
            inUseCount += 1;
          }
        }
        const totalBalance = filteredAccounts.reduce(
          (sum, a) => sum + (a.ccu?.currentBalance ?? 0),
          0
        );
        const totalHourlyBurn = filteredAccounts.reduce(
          (sum, a) => sum + (a.ccu?.consumptionRateHourly ?? 0),
          0
        );
        totals = {
          totalBalance: Math.round(totalBalance * 100) / 100,
          totalHourlyBurn: Math.round(totalHourlyBurn * 100) / 100,
          activeRuntimeCount: filteredRuntimes.length,
          readyCount,
          inUseCount,
          idleBurnCount,
          ghostCount,
        };
      }

      const lines: string[] = [];
      if (filteredAccounts.length === 0) {
        lines.push(
          filterAccountId && activeAccounts.length > 0
            ? `Account "${filterAccountId}" not found.`
            : filterAccountId && data.accounts.length > 0
              ? `Account "${filterAccountId}" is not available.`
              : data.accounts.length > 0
                ? 'No active Colab accounts currently available. Ask the user to enable or sign in to an account in the Colab GPU panel.'
                : 'No Colab accounts configured yet. Open Colab GPU panel to sign in or import ~/.colab-accounts.'
        );
      } else {
        for (const a of filteredAccounts) {
          const eligibleList = a.eligibleGpus ?? a.ccu?.eligibleGpus;
          const eligiblePart =
            eligibleList && eligibleList.length > 0 ? ` | eligible=${eligibleList.join('/')}` : '';
          const rateLimitPart = a.rateLimited412 ? ' [412-cooldown]' : '';
          const autoDrivePart = a.autoMountDrive ? ' | autoDrive=ON' : '';
          if (a.ccu) {
            lines.push(
              `- [${a.label}] (${a.email}): ${a.ccu.currentBalance.toFixed(2)} CU | ${a.ccu.consumptionRateHourly.toFixed(2)} CU/hr | active=${a.activeGpuCount ?? a.ccu.assignmentsCount}${eligiblePart}${rateLimitPart}${autoDrivePart}`
            );
          } else {
            lines.push(`- [${a.label}] (${a.email}): ERROR ${a.error || 'unknown'}${rateLimitPart}${autoDrivePart}`);
          }
        }
      }
      if (filteredRuntimes.length > 0) {
        lines.push('Active runtimes:');
        for (const r of filteredRuntimes) {
          const vram =
            r.resources?.vramUsedGb != null && r.resources?.vramTotalGb != null
              ? `VRAM ${r.resources.vramUsedGb}/${r.resources.vramTotalGb} GB, GPU ${r.resources.gpuUtilPct ?? '?'}%`
              : 'VRAM probing unavailable';
          const statusTag =
            r.leaseState === 'ready'
              ? r.reservedFor
                ? ` [READY/待用] [预留给 ${r.reservedFor}]`
                : ' [READY/待用]'
              : r.owner && r.owner !== '未登记归属'
                ? ` [owner=${r.owner}]`
                : '';
          const legacyDir =
            r.leaseState === 'ready' ? legacyDirByAccountId.get(r.accountId) : null;
          const driveTag = r.driveMounted
            ? ` [Drive:${r.driveMountPath || '/content/drive'}]`
            : r.driveAutoMountStatus === 'mounting'
              ? ' [Drive:mounting]'
              : r.driveAutoMountStatus === 'auth_required'
                ? ' [Drive:auth_required]'
                : '';
          const tunnelTag =
            r.tunnels && r.tunnels.ports.length > 0
              ? ` [Tunnel:${r.tunnels.ports.map((p) => (p.localPort === p.remotePort ? String(p.localPort) : `${p.localPort}->${p.remotePort}`)).join(',')}(${r.tunnels.status})]`
              : '';
          const dirPart = legacyDir ? ` | COLAB_CLI_CONFIG_DIR=${legacyDir}` : '';
          lines.push(
            `  * ${r.sessionName} (${r.accelerator} ${r.machineShape}, ${r.region}) [${r.accountLabel}] | endpoint=${r.endpoint} -> ${vram}${statusTag}${driveTag}${tunnelTag}${r.isGhost ? ' [GHOST]' : ''}${dirPart}`
          );
        }
        const readyCount = filteredRuntimes.filter((r) => r.leaseState === 'ready').length;
        if (readyCount > 0) {
          lines.push(
            `Ready (待用) cards: ${readyCount} available — claim directly via colab_claim_card (no extra discover call needed).`
          );
        }
        const ghostCount = filteredRuntimes.filter((r) => r.isGhost).length;
        if (ghostCount > 0) {
          lines.push(
            `Unregistered [GHOST] / Web-UI cards: ${ghostCount} detected — adopt into READY pool (enables keep-alive & proxy session) via colab_release_card({ endpoint, action: "ready" }), or stop via action: "stop".`
          );
        }
      }

      const activeRaces = getActiveRacesSafe(racer)
        .map((r) => sanitizeRaceSnapshot(r))
        .filter((r): r is RaceJobSnapshot => Boolean(r));
      const activeRace = activeRaces[0] ?? sanitizeRaceSnapshot(racer?.getSnapshot() ?? null);
      for (const ar of activeRaces) {
        const ownerPart = ar.owner ? ` owner=${ar.owner}` : '';
        const acctPart =
          ar.accountLabels && ar.accountLabels.length > 0 ? ` [${ar.accountLabels.join(',')}]` : '';
        lines.push(
          `Active GPU race: [${ar.id}] ${ar.tierLabel}${ownerPart}${acctPart} (${ar.wonCount}/${ar.targetCount}, ${ar.status}) — poll colab_race_status or abort via colab_race_stop.`
        );
      }

      const hubSummary = data.hubSummary ?? (await store.getHubPublicState()).summary;
      if (hubSummary.totalTokens > 0) {
        const defPart = hubSummary.defaultTokenLabel
          ? `default=${hubSummary.defaultTokenLabel}${hubSummary.defaultUsername ? ` (@${hubSummary.defaultUsername})` : ''}`
          : 'no-default';
        lines.push(
          `Model Hub: ${hubSummary.totalTokens} HF token(s) (${hubSummary.verifiedCount} verified, ${defPart}, autoInject=${hubSummary.autoInjectOnExec ? 'ON' : 'OFF'}, hfTransfer=${hubSummary.enableHfTransfer ? 'ON' : 'OFF'}).`
        );
      } else {
        lines.push(
          'Model Hub: 未配置 HuggingFace Token（如需拉取 gated/private 模型，请在面板「🤗 模型凭据」页添加；普通执行可直接调用 colab_exec 或 zero-token CLI）。'
        );
      }

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: {
          accounts: filteredAccounts,
          runtimes: filteredRuntimes,
          alerts: filteredAlerts,
          totals,
          activeRace,
          activeRaces,
          hubSummary,
          colabRunScriptPath,
          fetchedAt: data.fetchedAt,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_discover_ready_cards',
    {
      title: 'Discover Ready Colab GPUs',
      description:
        'List active Colab GPUs in READY (待用) state that are pre-allocated and available for an Agent to claim and run tasks on.',
      inputSchema: {
        minVramGb: z.number().optional(),
        accountId: z.string().optional(),
        owner: z.string().min(1).optional(),
      },
    },
    async (args) => {
      const data = await buildLiveDashboard(store, auth, api, cache, racer, {
        force: true,
        serverBuildId,
        keepAlive,
      });
      const [metas, leases] = await Promise.all([store.listAccounts(), store.getLeases()]);
      const metaById = new Map(metas.map((m) => [m.id, m]));
      const callerOwner = args.owner?.trim() || undefined;
      const nowMs = Date.now();

      const readyCards = data.runtimes
        .filter((r) => {
          if (r.leaseState !== 'ready') return false;
          if (metaById.get(r.accountId)?.frozen) return false;
          if (args.accountId && r.accountId !== args.accountId) return false;
          const vram = r.resources?.vramTotalGb ?? leases[r.endpoint]?.vramGb ?? inferVramGb(r.accelerator, r.machineShape);
          if (typeof args.minVramGb === 'number' && vram < args.minVramGb) return false;
          return true;
        })
        .map((r) => {
          const meta = metaById.get(r.accountId);
          const legacyConfigDir = meta?.legacySessionsPath ? path.dirname(meta.legacySessionsPath) : null;
          const lease = leases[r.endpoint];
          const vramTotalGb =
            r.resources?.vramTotalGb ?? lease?.vramGb ?? inferVramGb(r.accelerator, r.machineShape);
          const resUntilMs = lease?.reservedUntil ? Date.parse(lease.reservedUntil) : NaN;
          const hasActiveReservation = Boolean(
            lease?.reservedFor && Number.isFinite(resUntilMs) && resUntilMs > nowMs
          );
          const reservedFor = hasActiveReservation ? lease!.reservedFor! : null;
          const reservedUntil = hasActiveReservation ? lease!.reservedUntil! : null;
          const reservedByOther = Boolean(
            hasActiveReservation && callerOwner && reservedFor !== callerOwner
          );
          return {
            endpoint: r.endpoint,
            sessionName: r.sessionName,
            accountId: r.accountId,
            accountLabel: r.accountLabel,
            accountEmail: r.accountEmail,
            accelerator: r.accelerator,
            machineShape: r.machineShape,
            vramTotalGb,
            region: r.region,
            proxyUrl: r.proxyUrl,
            tokenExpiresInSeconds: r.tokenExpiresInSeconds,
            reservedFor,
            reservedUntil,
            reservedByOther,
            legacyConfigDir,
            cliHint: legacyConfigDir
              ? `COLAB_CLI_CONFIG_DIR="${legacyConfigDir}" colab run -s ${r.sessionName} ...`
              : null,
          };
        });

      const lines =
        readyCards.length === 0
          ? [
              `当前没有处于 READY（待用）状态的 Colab GPU。可在征得用户明确确认后调用 colab_race_start 异步抢卡（单次最多 ${AGENT_RACE_MAX_COUNT} 张），或引导用户在 Colab GPU 面板点击「⚡ 抢卡」。`,
            ]
          : readyCards.map(
              (c) =>
                `- [${c.sessionName}] ${c.accelerator} (${c.vramTotalGb}GB, ${c.region}) | account=${c.accountLabel} | endpoint=${c.endpoint}${c.reservedFor ? ` | reservedFor=${c.reservedFor}` : ''}${c.legacyConfigDir ? ` | COLAB_CLI_CONFIG_DIR=${c.legacyConfigDir}` : ''}`
            );

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: {
          readyCards,
          count: readyCards.length,
          fetchedAt: data.fetchedAt,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_claim_card',
    {
      title: 'Claim Ready Colab GPU',
      description:
        'Atomically claim 1 to 4 READY (待用) Colab GPU cards for an Agent task in one call, marking them in_use and returning full connection details (endpoint, sessionName, COLAB_CLI_CONFIG_DIR / legacyConfigDir, region, accountId, tokenExpiresInSeconds; structuredContent also includes proxyUrl & proxyToken). Fast-path skips full dashboard probing when explicit endpoint(s)/sessionName(s) already exist in local leases.',
      inputSchema: {
        endpoint: z.string().optional(),
        endpoints: z.array(z.string().min(1)).min(1).max(AGENT_RACE_MAX_COUNT).optional(),
        sessionName: z.string().optional(),
        sessionNames: z.array(z.string().min(1)).min(1).max(AGENT_RACE_MAX_COUNT).optional(),
        minVramGb: z.number().optional(),
        count: z.number().int().min(1).max(AGENT_RACE_MAX_COUNT).optional(),
        accountId: z.string().min(1).optional(),
        owner: z.string().min(1),
        note: z.string().optional(),
      },
    },
    async (args) => {
      const [{ claimedCards, requestedCount, failed, textLines }, hubState] = await Promise.all([
        claimReadyCardsInternal(args),
        store.getHubPublicState(),
      ]);
      const lines = [...textLines];
      if (claimedCards[0]?.colabRunCommand) {
        lines.push(`Data-plane ready: 使用 colab_exec/colab_files 或零 Token CLI: ${claimedCards[0].colabRunCommand}`);
      }
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: {
          card: claimedCards[0],
          cards: claimedCards,
          claimedCount: claimedCards.length,
          requestedCount,
          hubSummary: hubState.summary,
          colabRunScriptPath,
          ...(failed.length > 0 ? { failed } : {}),
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_refresh_card_token',
    {
      title: 'Refresh Colab Runtime Proxy Token',
      description:
        'Refresh the runtime proxy token for an active Colab GPU endpoint, record freshness in the background keep-alive manager, and sync sessions.json (preserving kernel_id/session_id/running). Background auto-renewal already refreshes claimed/ready cards ~15m before expiry.',
      inputSchema: {
        endpoint: z.string().min(1),
        accountId: z.string().optional(),
      },
    },
    async (args) => {
      const endpoint = args.endpoint.trim();
      if (!endpoint) {
        throw new Error('endpoint 不能为空');
      }

      const explicitAccountId = args.accountId?.trim() || undefined;
      const [existingSession, initialLeases] = await Promise.all([
        store.getRuntimeSession(endpoint).catch(() => null),
        store.getLeases().catch(() => ({} as Record<string, LeaseEntry>)),
      ]);
      const storedRuntimeName = existingSession?.runtimeName || initialLeases[endpoint]?.runtimeName;
      let refreshed: RefreshedProxyToken | null = null;

      if (explicitAccountId) {
        const meta = await store.getAccountMeta(explicitAccountId);
        if (meta?.frozen) {
          throw new Error(`账号 ${meta.label || explicitAccountId} 凭据已冻结，无法刷新令牌`);
        }
        const hintForExplicit =
          (!existingSession?.accountId || existingSession.accountId === explicitAccountId) &&
          (!initialLeases[endpoint]?.accountId || initialLeases[endpoint]?.accountId === explicitAccountId)
            ? storedRuntimeName
            : undefined;
        refreshed = hintForExplicit
          ? await api.refreshRuntimeProxyToken(explicitAccountId, endpoint, hintForExplicit)
          : await api.refreshRuntimeProxyToken(explicitAccountId, endpoint);
      } else {
        const leaseAccountId = initialLeases[endpoint]?.accountId || existingSession?.accountId;
        if (leaseAccountId) {
          const leaseMeta = await store.getAccountMeta(leaseAccountId);
          if (!leaseMeta?.frozen) {
            refreshed = storedRuntimeName
              ? await api.refreshRuntimeProxyToken(leaseAccountId, endpoint, storedRuntimeName).catch(() => null)
              : await api.refreshRuntimeProxyToken(leaseAccountId, endpoint).catch(() => null);
          }
        }
        if (!refreshed) {
          const metas = await store.listAccounts();
          for (const m of metas) {
            if (m.id === leaseAccountId || m.frozen) continue;
            const candidate = await api.refreshRuntimeProxyToken(m.id, endpoint).catch(() => null);
            if (candidate) {
              refreshed = candidate;
              break;
            }
          }
        }
      }

      if (!refreshed) {
        throw new Error(
          explicitAccountId
            ? `账号 ${explicitAccountId} 下未找到活跃显卡或无法刷新代理令牌: ${endpoint}`
            : `未在任何账号下找到活跃显卡: ${endpoint}`
        );
      }

      keepAlive?.recordTokenFreshness(refreshed.endpoint, refreshed.tokenExpiresInSeconds);
      const [accountMeta, leasesMap] = await Promise.all([
        store.getAccountMeta(refreshed.accountId),
        store.getLeases(),
      ]);
      const leaseEntry = leasesMap[refreshed.endpoint];
      const resolvedRuntimeName = refreshed.runtimeName || storedRuntimeName;
      await store
        .upsertRuntimeSession(refreshed.endpoint, {
          accountId: refreshed.accountId,
          proxyUrl: refreshed.proxyUrl,
          proxyToken: refreshed.proxyToken,
          tokenExpiresAt:
            refreshed.tokenExpiresInSeconds > 0
              ? new Date(Date.now() + refreshed.tokenExpiresInSeconds * 1000).toISOString()
              : undefined,
          ...(resolvedRuntimeName ? { runtimeName: resolvedRuntimeName } : {}),
          sessionName: leaseEntry?.sessionName,
          accelerator: leaseEntry?.accelerator,
          machineShape: leaseEntry?.machineShape,
        })
        .catch(() => {});
      let legacySynced = false;
      if (accountMeta?.legacySessionsPath) {
        legacySynced = await refreshLegacySessionTokenAsync(accountMeta.legacySessionsPath, {
          endpoint: refreshed.endpoint,
          url: refreshed.proxyUrl,
          token: refreshed.proxyToken,
          tokenExpiresInSeconds: refreshed.tokenExpiresInSeconds,
          sessionName: leaseEntry?.sessionName,
          accelerator: leaseEntry?.accelerator,
          machineShape: leaseEntry?.machineShape,
        });
      }

      return {
        content: [
          {
            type: 'text',
            text: `已刷新 ${refreshed.endpoint} (${refreshed.accountId}) 的代理令牌（有效期约 ${refreshed.tokenExpiresInSeconds}s${legacySynced ? '，已同步 sessions.json' : ''}）`,
          },
        ],
        structuredContent: {
          endpoint: refreshed.endpoint,
          accountId: refreshed.accountId,
          proxyUrl: refreshed.proxyUrl,
          proxyToken: refreshed.proxyToken,
          tokenExpiresInSeconds: refreshed.tokenExpiresInSeconds,
          refreshedAt: refreshed.refreshedAt,
          legacySynced,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_release_card',
    {
      title: 'Release, Adopt, or Stop Colab GPU',
      description:
        'Release a claimed Colab GPU back to READY (待用) standby pool, adopt an unregistered [GHOST] / Web-UI GPU into READY (syncing proxy session & enabling keep-alive), or stop/unassign it completely.',
      inputSchema: {
        endpoint: z.string(),
        action: z
          .enum(['ready', 'release_to_ready', 'stop'])
          .optional()
          .describe(
            'Use "ready" (default; return card or adopt an unregistered Web-UI GPU into READY standby pool) or "stop" (stop/unassign billing). "release_to_ready" is accepted as a legacy alias for "ready".'
          ),
      },
    },
    async (args) => {
      const action = args.action ?? 'ready';
      if (action === 'ready' || action === 'release_to_ready') {
        let updated = await store.releaseCardToReady(args.endpoint);
        let adopted = false;
        let sessionPersisted = false;
        let adoptedTokenExpiresInSeconds = 0;
        let adoptedSummaryTag = '';

        if (!updated) {
          const live = await findLiveAssignmentForEndpoint(store, api, args.endpoint);
          if (live) {
            adopted = true;
            const sessionName =
              live.legacy?.name || buildAdoptedSessionName(live.accelerator, args.endpoint);
            updated = await store.registerReadyCard({
              endpoint: args.endpoint,
              sessionName,
              accountId: live.account.id,
              accelerator: live.accelerator,
              machineShape: live.machineShape,
              ...(live.runtimeName ? { runtimeName: live.runtimeName } : {}),
              note: '接管网页/外部显卡进入待用池',
            });
            if (live.proxyUrl && live.proxyToken) {
              const persisted = await persistAdoptedRuntimeSession(store, {
                endpoint: args.endpoint,
                account: live.account,
                accountId: live.account.id,
                sessionName,
                accelerator: live.accelerator,
                machineShape: live.machineShape,
                ...(live.runtimeName ? { runtimeName: live.runtimeName } : {}),
                proxyUrl: live.proxyUrl,
                proxyToken: live.proxyToken,
                tokenExpiresInSeconds: live.tokenExpiresInSeconds,
              });
              sessionPersisted = persisted.sessionPersisted;
              adoptedTokenExpiresInSeconds = live.tokenExpiresInSeconds;
            }
            adoptedSummaryTag = `${live.accelerator} · ${live.account.label}`;
          }
        }
        cache?.invalidateAll();
        if (!updated) {
          throw new Error(`未找到该显卡租约记录，且未在任何活跃账号下检测到运行中的显卡: ${args.endpoint}`);
        }
        if (updated.accountId) {
          await keepAlive
            ?.onLeaseUpdated({
              endpoint: args.endpoint,
              accountId: updated.accountId,
              isGhost: false,
              leaseState: 'ready',
              leaseKeepAlive: updated.keepAliveEnabled,
              ...(updated.runtimeName ? { runtimeName: updated.runtimeName } : {}),
              ...(adoptedTokenExpiresInSeconds > 0
                ? { tokenExpiresInSeconds: adoptedTokenExpiresInSeconds }
                : {}),
            })
            .catch(() => {});
        }
        return {
          content: [
            {
              type: 'text',
              text: adopted
                ? `已接管网页/外部显卡 ${args.endpoint}${adoptedSummaryTag ? ` (${adoptedSummaryTag})` : ''} 放入 READY（待用）池（会话 ${updated.sessionName}${sessionPersisted ? '，已同步代理凭据并启用后台保活' : '，已启用后台保活'}）`
                : `已将 ${args.endpoint} 放回 READY（待用）池`,
            },
          ],
          structuredContent: {
            endpoint: args.endpoint,
            lease: updated,
            adopted,
            sessionPersisted,
          } as unknown as Record<string, unknown>,
        };
      }

      const [leases, existingSession] = await Promise.all([
        store.getLeases(),
        store.getRuntimeSession(args.endpoint).catch(() => null),
      ]);
      let accountId = leases[args.endpoint]?.accountId || existingSession?.accountId;
      let runtimeNameHint = leases[args.endpoint]?.runtimeName || existingSession?.runtimeName;
      if (!accountId) {
        const metas = await store.listAccounts();
        for (const m of metas) {
          if (m.frozen) continue;
          const active = await api.listAssignments(m.id).catch(() => []);
          const match = active.find((a) => a.endpoint === args.endpoint);
          if (match) {
            accountId = m.id;
            runtimeNameHint = match.runtimeName || runtimeNameHint;
            break;
          }
        }
      }
      if (!accountId) {
        throw new Error(`未在任何账号下找到活跃显卡: ${args.endpoint}`);
      }

      const stopped = runtimeNameHint
        ? await api.stopAndVerify(accountId, args.endpoint, runtimeNameHint)
        : await api.stopAndVerify(accountId, args.endpoint);
      if (stopped.stopped) {
        keepAlive?.untrackEndpoint(args.endpoint);
        await closeTunnelEndpoint(store, args.endpoint);
        await store.removeLease(args.endpoint);
        await store.removeRuntimeSession(args.endpoint);
        const meta = await store.getAccountMeta(accountId);
        if (meta?.legacySessionsPath) {
          await removeLegacySessionByEndpointAsync(meta.legacySessionsPath, args.endpoint);
        }
      }
      cache?.invalidateEndpoint(args.endpoint);
      cache?.invalidateAccount(accountId);
      cache?.invalidateAll();

      return {
        content: [
          {
            type: 'text',
            text: stopped.stopped
              ? `已停机并释放 ${args.endpoint}（剩余 ${stopped.remainingCount} 张卡）`
              : `停机核验未归零: ${args.endpoint}`,
          },
        ],
        structuredContent: stopped as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_race_start',
    {
      title: 'Start Colab GPU Race',
      description:
        `Start a risk-controlled concurrent GPU race across eligible funded Colab accounts. Won GPUs enter the READY standby pool. GUARDRAILS: (1) Check colab_status first; (2) Obtain explicit user confirmation for specs, count, and CU billing impact before passing userConfirmed=true; (3) Specify specs or minVramGb explicitly; (4) Enforced Agent caps: max ${AGENT_RACE_MAX_COUNT} cards per race and ${AGENT_RACE_MIN_DURATION_SEC}-${AGENT_RACE_MAX_DURATION_SEC}s wall-clock timeout; (5) owner is REQUIRED for cross-session isolation and 120s anti-hijack reservations. ZERO-WASTE MODE: pass waitSec: 45 and autoClaim: true so the server waits for the first win/finish and atomically claims won cards in one RPC (continue with colab_race_status({ raceId, waitSec: 45, autoClaim: true }) if still running, instead of schedule timer polling).`,
      inputSchema: {
        specs: z
          .array(raceGpuSpecSchema)
          .min(1)
          .optional()
          .describe(
            'Target GPU spec IDs to race concurrently in priority order (G4 > H100 > A100_80 > A100_40 > L4 > T4). Takes precedence over minVramGb when both are provided.'
          ),
        minVramGb: z
          .number()
          .positive()
          .optional()
          .describe(
            'Minimum VRAM tier in GB (16, 24, 40, 80, 96) used to expand specs when specs is omitted. At least one of specs or minVramGb is required.'
          ),
        count: z
          .number()
          .int()
          .min(1)
          .max(AGENT_RACE_MAX_COUNT)
          .optional()
          .describe(
            `Number of GPUs to keep (default 1, hard cap ${AGENT_RACE_MAX_COUNT} for Agent-initiated races).`
          ),
        accountId: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Optional specific account ID; omit in single-session races to disperse across all idle active accounts with 1-IP-per-account affinity.'
          ),
        maxAccounts: z
          .number()
          .int()
          .min(1)
          .max(16)
          .optional()
          .describe(
            'Optional maximum number of free accounts to lock (ignored when accountId is provided). Omit in single-session races for best anti-risk-control hit rate; pass maxAccounts=1 only when sibling sessions must race concurrently on separate accounts.'
          ),
        maxDurationSec: z
          .number()
          .int()
          .min(AGENT_RACE_MIN_DURATION_SEC)
          .max(AGENT_RACE_MAX_DURATION_SEC)
          .optional()
          .describe(
            `Maximum async race timeout in seconds (default ${AGENT_RACE_DEFAULT_DURATION_SEC}, min ${AGENT_RACE_MIN_DURATION_SEC}, max ${AGENT_RACE_MAX_DURATION_SEC}).`
          ),
        waitSec: z
          .number()
          .int()
          .min(0)
          .max(AGENT_RACE_MAX_WAIT_SEC)
          .optional()
          .describe(
            `Optional server-side long-poll wait in seconds (0-${AGENT_RACE_MAX_WAIT_SEC}). Pass 45 to block until a GPU is won, the race finishes, or 45s elapses without wasting LLM turns.`
          ),
        autoClaim: z
          .boolean()
          .optional()
          .describe(
            'Optional: when true, automatically claim any won READY cards for `owner` before returning.'
          ),
        owner: z
          .string()
          .trim()
          .min(1)
          .describe(
            'REQUIRED: Unique Agent/session owner identifier (e.g. "cinema-director", "bamaomao-ops"). Protects this race from accidental stops by other sessions and reserves won READY cards for 120s (auto-renewed while multi-card racing continues).'
          ),
        note: z
          .string()
          .optional()
          .describe('Optional lease note recorded when autoClaim=true claims won cards.'),
        userConfirmed: z
          .boolean()
          .describe(
            'REQUIRED: Must be true ONLY after the user explicitly confirmed the GPU specs, card count, and CU billing impact.'
          ),
      },
    },
    async (args) => {
      if (args.userConfirmed !== true) {
        throw new Error(
          '启动抢卡会立即产生 Colab CU 计费：请先向用户确认目标卡型、张数和计费影响，获得明确同意后再传入 userConfirmed: true。'
        );
      }
      if (!racer) {
        throw new Error('抢卡引擎尚未初始化');
      }
      const owner = typeof args.owner === 'string' ? args.owner.trim() : '';
      if (!owner) {
        throw new Error(
          '必须提供 owner（当前会话/Agent 唯一标识），以启用跨会话停抢保护与 120s 防截胡预留。'
        );
      }
      if ((!args.specs || args.specs.length === 0) && args.minVramGb === undefined) {
        throw new Error(
          '请明确指定 specs（如 ["L4"] / ["A100_80", "H100", "G4"]）或 minVramGb（16/24/40/80/96），避免误按默认高显存规格抢卡。'
        );
      }

      const count = args.count ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > AGENT_RACE_MAX_COUNT) {
        throw new Error(
          `Agent 单次抢卡数量必须在 1~${AGENT_RACE_MAX_COUNT} 张之间（收到: ${String(args.count)}）。`
        );
      }

      const maxDurationSec = args.maxDurationSec ?? AGENT_RACE_DEFAULT_DURATION_SEC;
      if (
        !Number.isInteger(maxDurationSec) ||
        maxDurationSec < AGENT_RACE_MIN_DURATION_SEC ||
        maxDurationSec > AGENT_RACE_MAX_DURATION_SEC
      ) {
        throw new Error(
          `Agent 抢卡最长等待时间必须在 ${AGENT_RACE_MIN_DURATION_SEC}~${AGENT_RACE_MAX_DURATION_SEC} 秒之间（收到: ${String(args.maxDurationSec)}）。`
        );
      }

      let maxAccounts: number | undefined;
      if (args.maxAccounts !== undefined) {
        if (!Number.isInteger(args.maxAccounts) || args.maxAccounts < 1 || args.maxAccounts > 16) {
          throw new Error(`maxAccounts 必须在 1~16 之间（收到: ${String(args.maxAccounts)}）。`);
        }
        maxAccounts = args.maxAccounts;
      }

      const waitSec =
        args.waitSec !== undefined ? Math.min(AGENT_RACE_MAX_WAIT_SEC, Math.max(0, args.waitSec)) : 0;
      const accountId = args.accountId?.trim() || undefined;
      let race: RaceJobSnapshot;
      try {
        race = await racer.start({
          specs: args.specs,
          minVramGb: args.minVramGb,
          count,
          accountId,
          ...(maxAccounts !== undefined ? { maxAccounts } : {}),
          maxDurationMs: maxDurationSec * 1000,
          owner,
          reserveForOwner: true,
        });
      } catch (err) {
        const safeMsg = scrubProxyCredentialsFromText(
          err instanceof Error ? err.message : String(err || '启动抢卡失败')
        );
        throw new Error(safeMsg);
      }

      if (waitSec > 0 && isRaceActive(race) && race.wonCount === 0 && typeof racer.waitForUpdate === 'function') {
        race =
          (await racer.waitForUpdate(race.id, {
            waitMs: waitSec * 1000,
            baselineWonCount: 0,
          })) ?? race;
      }

      const sanitized = sanitizeRaceSnapshot(race);
      const activeRaces = getActiveRacesSafe(racer)
        .map((r) => sanitizeRaceSnapshot(r))
        .filter((r): r is RaceJobSnapshot => Boolean(r));

      let text = formatRaceSummary(sanitized);
      let extraStructured: Record<string, unknown> = {};
      if (args.autoClaim === true) {
        const autoResult = await autoClaimWonCardsIfRequested(sanitized, owner, args.note);
        const formatted = formatAutoClaimOutputs(sanitized, autoResult);
        text = formatted.text;
        extraStructured = formatted.extraStructured;
      }

      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          active: isRaceActive(sanitized),
          limits: {
            maxCount: AGENT_RACE_MAX_COUNT,
            minDurationSec: AGENT_RACE_MIN_DURATION_SEC,
            maxDurationSec: AGENT_RACE_MAX_DURATION_SEC,
            appliedDurationSec: maxDurationSec,
          },
          race: sanitized,
          activeRaces,
          ...extraStructured,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_race_status',
    {
      title: 'Get Colab GPU Race Status',
      description:
        `Query or server-side long-poll a Colab GPU race (pass waitSec: 45 and autoClaim: true to wait inside this single RPC until a new card wins or the race finishes, instead of scheduling frequent timer polls).`,
      inputSchema: {
        raceId: z
          .string()
          .min(1)
          .optional()
          .describe('Optional race job ID returned by colab_race_start to query a specific session race.'),
        waitSec: z
          .number()
          .int()
          .min(0)
          .max(AGENT_RACE_MAX_WAIT_SEC)
          .optional()
          .describe(
            `Optional server-side long-poll timeout in seconds (0-${AGENT_RACE_MAX_WAIT_SEC}). Returns immediately on a new won card or race completion.`
          ),
        knownWonCount: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            'Optional last wonCount seen by the caller so waitSec returns immediately if a card was won before this call started.'
          ),
        autoClaim: z
          .boolean()
          .optional()
          .describe(
            'Optional: when true, automatically claim any won READY cards as soon as available.'
          ),
        owner: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Optional owner identifier used when autoClaim=true (defaults to race.owner).'),
        note: z
          .string()
          .optional()
          .describe('Optional lease note recorded when autoClaim=true claims won cards.'),
      },
    },
    async (args) => {
      const targetRaceId = args.raceId?.trim() || undefined;
      let rawRace = racer?.getSnapshot(targetRaceId) ?? null;
      const waitSec =
        args.waitSec !== undefined ? Math.min(AGENT_RACE_MAX_WAIT_SEC, Math.max(0, args.waitSec)) : 0;

      if (waitSec > 0 && rawRace && isRaceActive(rawRace) && typeof racer?.waitForUpdate === 'function') {
        let hasUnclaimedWon = false;
        if (args.autoClaim === true && rawRace.wonCards.length > 0) {
          const leases = await store.getLeases();
          hasUnclaimedWon = rawRace.wonCards.some((c) => leases[c.endpoint]?.state === 'ready');
        }
        const baselineWonCount = args.knownWonCount ?? rawRace.wonCount;
        if (!hasUnclaimedWon && rawRace.wonCount <= baselineWonCount) {
          rawRace =
            (await racer.waitForUpdate(rawRace.id, {
              waitMs: waitSec * 1000,
              baselineWonCount,
            })) ?? rawRace;
        }
      }

      const race = sanitizeRaceSnapshot(rawRace);
      const activeRaces = getActiveRacesSafe(racer)
        .map((r) => sanitizeRaceSnapshot(r))
        .filter((r): r is RaceJobSnapshot => Boolean(r));

      let text =
        !targetRaceId && activeRaces.length > 1
          ? activeRaces.map((r) => formatRaceSummary(r)).join('\n\n')
          : formatRaceSummary(race);
      let extraStructured: Record<string, unknown> = {};

      if (args.autoClaim === true) {
        const autoResult = await autoClaimWonCardsIfRequested(race, args.owner, args.note);
        if (!targetRaceId && activeRaces.length > 1) {
          extraStructured = formatAutoClaimOutputs(race, autoResult).extraStructured;
        } else {
          const formatted = formatAutoClaimOutputs(race, autoResult);
          text = formatted.text;
          extraStructured = formatted.extraStructured;
        }
      }

      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          active: isRaceActive(race),
          race,
          activeRaces,
          ...extraStructured,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_race_stop',
    {
      title: 'Stop Colab GPU Race',
      description:
        'Abort a running asynchronous GPU race and run double-pass orphan cleanup while preserving any already-won READY cards. Pass raceId (or matching owner) to avoid stopping another session’s race.',
      inputSchema: {
        raceId: z
          .string()
          .min(1)
          .optional()
          .describe('Specific race job ID to abort.'),
        owner: z
          .string()
          .min(1)
          .optional()
          .describe('Session owner identifier matching the race to stop.'),
        force: z
          .boolean()
          .optional()
          .describe('Set true only when explicitly instructed by the user to stop another session’s or multiple concurrent races.'),
      },
    },
    async (args) => {
      if (!racer) {
        throw new Error('抢卡引擎尚未初始化');
      }
      const raceId = args.raceId?.trim() || undefined;
      const owner = args.owner?.trim() || undefined;
      const force = Boolean(args.force);

      const existingById = raceId ? sanitizeRaceSnapshot(racer.getSnapshot(raceId)) : null;
      if (raceId && existingById && !isRaceActive(existingById)) {
        const activeRaces = getActiveRacesSafe(racer)
          .map((r) => sanitizeRaceSnapshot(r))
          .filter((r): r is RaceJobSnapshot => Boolean(r));
        return {
          content: [{ type: 'text', text: `抢卡任务 [${raceId}] 已结束，未中断其他任务。\n${formatRaceSummary(existingById)}` }],
          structuredContent: {
            active: false,
            stopped: false,
            race: existingById,
            activeRaces,
          } as unknown as Record<string, unknown>,
        };
      }

      if (!raceId && !racer.isRunning()) {
        const existing = sanitizeRaceSnapshot(racer.getSnapshot());
        const text = existing
          ? `当前没有运行中的抢卡任务。\n${formatRaceSummary(existing)}`
          : '当前没有运行中的抢卡任务。';
        return {
          content: [{ type: 'text', text }],
          structuredContent: {
            active: false,
            stopped: false,
            race: existing,
            activeRaces: [],
          } as unknown as Record<string, unknown>,
        };
      }

      let race: RaceJobSnapshot | null;
      try {
        race = await racer.stop({ raceId, owner, force });
      } catch (err) {
        const safeMsg = scrubProxyCredentialsFromText(
          err instanceof Error ? err.message : String(err || '停止抢卡失败')
        );
        throw new Error(safeMsg);
      }

      const sanitized = sanitizeRaceSnapshot(race);
      const activeRaces = getActiveRacesSafe(racer)
        .map((r) => sanitizeRaceSnapshot(r))
        .filter((r): r is RaceJobSnapshot => Boolean(r));
      return {
        content: [{ type: 'text', text: formatRaceSummary(sanitized) }],
        structuredContent: {
          active: isRaceActive(sanitized),
          stopped: true,
          race: sanitized,
          activeRaces,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  const taskStatusSchema = z.enum(['queued', 'running', 'done', 'failed']);
  const stepStatusSchema = z.enum(['pending', 'running', 'done', 'failed']);

  const taskStepInputSchema = z.object({
    id: z.string().optional(),
    name: z.string().min(1),
    status: stepStatusSchema.optional(),
    note: z.string().optional(),
    minVramGb: z.number().positive().optional(),
    assignedGpu: z.string().optional(),
    assignedEndpoint: z.string().optional(),
    estMinutes: z.number().positive().optional(),
  });

  const stepPatchSchema = z.object({
    id: z.string().optional(),
    index: z.number().int().min(0).optional(),
    name: z.string().optional(),
    status: stepStatusSchema.optional(),
    note: z.string().optional(),
    assignedGpu: z.string().optional(),
    assignedEndpoint: z.string().nullable().optional(),
    estMinutes: z.number().positive().optional(),
  });

  const formatTaskEtaLabel = (task: {
    estimatedMinutes?: number;
    estimatedFinishAt?: string;
    autoEta?: TaskAutoEta;
  }): string => {
    const parts: string[] = [];
    if (task.estimatedMinutes !== undefined) parts.push(`预计 ${task.estimatedMinutes}m`);
    if (task.estimatedFinishAt) parts.push(`ETA ${task.estimatedFinishAt}`);
    if (task.autoEta) parts.push(`自动ETA ${task.autoEta.finishAt} (${task.autoEta.source})`);
    return parts.length > 0 ? ` | ${parts.join(' · ')}` : '';
  };

  server.registerTool(
    'colab_task_create',
    {
      title: 'Add Task to Colab Task Pool',
      description:
        'Drop a negotiated task agreed between the user and Agent into the Colab Task Pool for live progress display and ETA-aware idle-burn watchdog protection. REQUIRED: report realistic estimatedMinutes (> 0) once; the plugin then auto-calibrates the ETA locally at zero token cost (tqdm / AGY_PROGRESS log lines via `colab-run logs --follow --task-id`, step timings, progress rate, per-agent history), so do NOT spend turns re-estimating. Bind GPUs via assignedEndpoints/assignedEndpoint and optional step.assignedEndpoint. Use the returned zero-token `taskPingCommand` (`task-ping.mjs`) from remote/background scripts so progress stays fresh without LLM timer turns.',
      inputSchema: {
        id: z.string().optional(),
        title: z.string().min(1),
        summary: z.string().optional(),
        sourceAgent: z.string().optional(),
        status: taskStatusSchema.optional(),
        progress: z.number().min(0).max(100).optional(),
        statusText: z.string().optional(),
        assignedEndpoint: z.string().optional(),
        assignedEndpoints: z.array(z.string().min(1)).optional(),
        assignedGpu: z.string().optional(),
        accountLabel: z.string().optional(),
        estimatedMinutes: z
          .number()
          .positive()
          .describe('REQUIRED: Agent-estimated total duration in minutes (must be > 0).'),
        estimatedFinishAt: z
          .string()
          .optional()
          .describe('Optional ISO 8601 timestamp overriding calculated completion time.'),
        steps: z.array(taskStepInputSchema).optional(),
      },
    },
    async (args) => {
      const task = await store.upsertTask(args);
      const hasEnvOverride = Boolean(process.env.AGY_COLAB_DATA_DIR?.trim());
      const defaultDir = path.resolve(resolveDataDir());
      const currentDir = path.resolve(store.dataDir);
      const sameAsDefault =
        !hasEnvOverride &&
        (process.platform === 'win32'
          ? defaultDir.toLowerCase() === currentDir.toLowerCase()
          : defaultDir === currentDir);
      const dataDirFlag = sameAsDefault ? '' : ` --data-dir "${store.dataDir}"`;
      const taskPingCommand = `node "${taskPingScriptPath}" ${task.id}${dataDirFlag} --progress <pct> --text "<状态>"`;
      return {
        content: [
          {
            type: 'text',
            text: `已写入任务池: [${task.id}] ${task.title} (${task.status}, ${task.progress}%${formatTaskEtaLabel(task)})\n零 Token 进度上报 CLI: ${taskPingCommand}`,
          },
        ],
        structuredContent: {
          task,
          taskPingScript: taskPingScriptPath,
          taskPingCommand,
        } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_task_update',
    {
      title: 'Update Colab Task Pool Progress',
      description:
        'Event-driven update for progress, status, live statusText, ETA, bound GPUs, or step states of an existing Task Pool entry. Call on genuine phase transitions or completion — or use `task-ping.mjs` from shell/remote scripts for zero-token periodic updates.',
      inputSchema: {
        id: z.string().min(1),
        title: z.string().optional(),
        summary: z.string().optional(),
        sourceAgent: z.string().optional(),
        status: taskStatusSchema.optional(),
        progress: z.number().min(0).max(100).optional(),
        statusText: z.string().optional(),
        assignedEndpoint: z.string().nullable().optional(),
        assignedEndpoints: z.array(z.string().min(1)).nullable().optional(),
        assignedGpu: z.string().nullable().optional(),
        accountLabel: z.string().nullable().optional(),
        estimatedMinutes: z
          .number()
          .positive()
          .optional()
          .describe(
            'Updated remaining duration in minutes from now (recalculates estimatedFinishAt when running); or provide exact ISO 8601 estimatedFinishAt.'
          ),
        estimatedFinishAt: z
          .string()
          .optional()
          .describe('Exact ISO 8601 expected completion timestamp (overrides estimatedMinutes calculation).'),
        steps: z.array(taskStepInputSchema).optional(),
        stepUpdates: z.array(stepPatchSchema).optional(),
      },
    },
    async (args) => {
      const { id, ...patch } = args;
      const task = await store.updateTask(id, patch);
      if (!task) {
        throw new Error(`未找到任务: ${id}`);
      }
      return {
        content: [
          {
            type: 'text',
            text: `已更新任务 [${task.id}] ${task.title} -> ${task.status} (${task.progress}%)${formatTaskEtaLabel(task)}${task.statusText ? ` · ${task.statusText}` : ''}`,
          },
        ],
        structuredContent: { task } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_task_list',
    {
      title: 'List Colab Task Pool',
      description: 'List tasks currently tracked in the Colab Task Pool, optionally filtered by status.',
      inputSchema: {
        status: taskStatusSchema.optional(),
      },
    },
    async (args) => {
      const tasks = await store.listTasks(args?.status);
      const summary =
        tasks.length === 0
          ? '任务池当前为空。'
          : tasks
              .map((t) => {
                const eps = getActiveTaskBoundEndpoints(t);
                const cardsPart = eps.length > 1 ? ` (${eps.length} cards: ${eps.join(', ')})` : '';
                const gpuPart = t.assignedGpu
                  ? ` | ${t.assignedGpu}${cardsPart}`
                  : cardsPart
                    ? ` |${cardsPart}`
                    : '';
                return `- [${t.id}] ${t.title} | ${t.status} (${t.progress}%)${formatTaskEtaLabel(t)}${gpuPart}${t.statusText ? ` | ${t.statusText}` : ''}`;
              })
              .join('\n');
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: { tasks } as unknown as Record<string, unknown>,
      };
    }
  );

  server.registerTool(
    'colab_task_remove',
    {
      title: 'Remove Task from Colab Task Pool',
      description: 'Remove a cancelled or obsolete task from the Colab Task Pool by id.',
      inputSchema: {
        id: z.string().min(1),
      },
    },
    async (args) => {
      const removed = await store.removeTask(args.id);
      return {
        content: [
          {
            type: 'text',
            text: removed ? `已从任务池移除任务 ${args.id}` : `任务池中未找到 ${args.id}`,
          },
        ],
        structuredContent: { removed, id: args.id } as unknown as Record<string, unknown>,
      };
    }
  );

  // ---- Native Colab Data-Plane Tools (v1.3.2) ----

  server.registerTool(
    'colab_exec',
    {
      title: 'Execute Python or Shell on Colab GPU',
      description:
        'Execute Python or bash shell code directly inside an active claimed Colab GPU runtime over the Colab Jupyter proxy/WebSocket data plane (no colab-cli required). Supports persistent stateful Python variables, isolated shell execution on a companion kernel, detached background jobs (background=true returning jobId/logPath), and silent HuggingFace credential injection (never exposing raw HF tokens).',
      inputSchema: {
        endpoint: z.string().min(1).describe('Colab GPU runtime endpoint (e.g. m-s-xxxxx).'),
        code: z.string().min(1).describe('Python code (mode="python") or bash command (mode="shell") to execute.'),
        mode: z.enum(['python', 'shell']).optional().describe('Execution mode: "python" (default) or "shell".'),
        background: z
          .boolean()
          .optional()
          .describe('Launch detached in /tmp/agy_jobs/<jobId>/ on the runtime and return immediately with jobId & logPath.'),
        timeoutSec: z
          .number()
          .int()
          .min(5)
          .max(300)
          .optional()
          .describe('Synchronous execution timeout in seconds (5-300, default 120).'),
        cwd: z.string().optional().describe('Working directory inside the runtime (default "/content").'),
        env: z.record(z.string(), z.string()).optional().describe('Additional environment variables.'),
        jobId: z.string().optional().describe('Custom jobId when background=true.'),
        injectHf: z
          .boolean()
          .optional()
          .describe('Whether to silently inject saved HuggingFace token (defaults to Model Hub autoInjectOnExec setting).'),
        hfProfile: z
          .string()
          .optional()
          .describe('Optional HuggingFace token ID or label from Model Hub (uses default token when omitted).'),
        maxOutputChars: z
          .number()
          .int()
          .min(512)
          .max(64000)
          .optional()
          .describe('Max stdout/stderr characters returned (default 16000).'),
      },
    },
    async (args) => {
      if (!executor) {
        throw new Error('RuntimeExecutor 尚未初始化，无法执行远端代码。');
      }
      const secrets = await store.listHubSecretValues().catch(() => []);
      try {
        const result = await executor.exec(args);
        const parts: string[] = [];
        if (result.background) {
          parts.push(result.stdout);
        } else {
          const header = `[${result.endpoint}] ${result.mode}${result.timedOut ? ' [TIMEOUT]' : result.ok ? ' [OK]' : ` [EXIT ${result.exitCode ?? 1}]`} (${result.durationMs}ms${result.hfProfileLabel ? `, HF=${result.hfProfileLabel}` : ''})`;
          parts.push(header);
          if (result.stdout) parts.push(`--- stdout ---\n${result.stdout}`);
          if (result.resultText) parts.push(`--- result ---\n${result.resultText}`);
          if (result.stderr) parts.push(`--- stderr ---\n${result.stderr}`);
          if (result.errorName || result.errorValue) {
            parts.push(`--- error ---\n${result.errorName || 'Error'}: ${result.errorValue || ''}`);
          }
          if (result.traceback && result.traceback.length > 0) {
            parts.push(result.traceback.join('\n'));
          }
        }
        return {
          content: [{ type: 'text', text: scrubSecretsFromText(parts.join('\n'), secrets) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (err) {
        throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
      }
    }
  );

  server.registerTool(
    'colab_exec_logs',
    {
      title: 'Inspect or Stop Background Colab Job',
      description:
        'Read incremental or tailed logs from a background job launched with colab_exec(background=true), long-poll (waitSec 0-45) until new bytes or exit without timer sleeps, or terminate the background process group with kill=true.',
      inputSchema: {
        endpoint: z.string().min(1),
        jobId: z.string().min(1),
        tailLines: z.number().int().min(1).max(2000).optional(),
        offsetBytes: z.number().int().min(0).optional(),
        waitSec: z.number().int().min(0).max(45).optional(),
        kill: z.boolean().optional(),
      },
    },
    async (args) => {
      if (!executor) {
        throw new Error('RuntimeExecutor 尚未初始化。');
      }
      const secrets = await store.listHubSecretValues().catch(() => []);
      try {
        if (args.kill) {
          const res = await executor.killJob(args.endpoint, args.jobId);
          return {
            content: [{ type: 'text', text: `[${res.jobId}] ${res.message} (status=${res.status}${res.pid ? `, pid=${res.pid}` : ''})` }],
            structuredContent: res as unknown as Record<string, unknown>,
          };
        }
        const logs = await executor.getJobLogs(args.endpoint, args.jobId, {
          tailLines: args.tailLines,
          offsetBytes: args.offsetBytes,
          waitSec: args.waitSec,
        });
        const header = `[${logs.jobId}] status=${logs.status}${logs.exitCode != null ? ` exitCode=${logs.exitCode}` : ''} bytes=${logs.offsetBytes}..${logs.nextOffsetBytes}/${logs.totalBytes}`;
        const text = logs.text ? `${header}\n${logs.text}` : `${header}\n(无新增日志输出)`;
        return {
          content: [{ type: 'text', text: scrubSecretsFromText(text, secrets) }],
          structuredContent: logs as unknown as Record<string, unknown>,
        };
      } catch (err) {
        throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
      }
    }
  );

  server.registerTool(
    'colab_files',
    {
      title: 'Manage Files on Colab GPU',
      description:
        'List directories, read/write remote text or base64 files, chunk-upload large local files, stream-download remote checkpoints/artifacts to local paths, mkdir, or delete files inside an active Colab GPU via Jupyter /api/contents & /files.',
      inputSchema: {
        endpoint: z.string().min(1),
        action: z.enum(['ls', 'read', 'write', 'upload', 'download', 'delete', 'mkdir']),
        remotePath: z.string().min(1).describe('Path inside the Colab container (e.g. "/content/train.py").'),
        localPath: z.string().optional().describe('Required local file path for action="upload" or "download".'),
        content: z.string().optional().describe('File content for action="write".'),
        encoding: z.enum(['utf8', 'base64']).optional().describe('Encoding for "read" or "write" (default "utf8").'),
        maxBytes: z.number().int().min(1024).max(4194304).optional().describe('Max bytes to read (default 262144).'),
      },
    },
    async (args) => {
      if (!executor) {
        throw new Error('RuntimeExecutor 尚未初始化。');
      }
      const secrets = await store.listHubSecretValues().catch(() => []);
      try {
        switch (args.action) {
          case 'ls': {
            const entries = await executor.listDir(args.endpoint, args.remotePath);
            const lines =
              entries.length === 0
                ? [`${args.remotePath}: (空目录)`]
                : entries.map(
                    (e) =>
                      `${e.type === 'directory' ? '[DIR] ' : '[FILE]'} ${e.path}${e.size != null ? ` (${e.size} B)` : ''}`
                  );
            return {
              content: [{ type: 'text', text: lines.join('\n') }],
              structuredContent: { action: 'ls', remotePath: args.remotePath, entries } as unknown as Record<string, unknown>,
            };
          }
          case 'read': {
            const res = await executor.readFile(args.endpoint, args.remotePath, {
              maxBytes: args.maxBytes,
              encoding: args.encoding,
            });
            return {
              content: [
                {
                  type: 'text',
                  text: `[${res.path}] (${res.size} B, ${res.encoding}${res.truncated ? ', truncated' : ''})\n${res.content}`,
                },
              ],
              structuredContent: { action: 'read', ...res } as unknown as Record<string, unknown>,
            };
          }
          case 'write': {
            if (args.content === undefined) {
              throw new Error('action="write" 必须提供 content');
            }
            const res = await executor.writeFile(args.endpoint, args.remotePath, args.content, args.encoding);
            return {
              content: [{ type: 'text', text: `已写入 ${res.path} (${res.bytesWritten} B)` }],
              structuredContent: { action: 'write', ...res } as unknown as Record<string, unknown>,
            };
          }
          case 'upload': {
            if (!args.localPath) {
              throw new Error('action="upload" 必须提供 localPath');
            }
            const res = await executor.uploadLocalFile(args.endpoint, args.localPath, args.remotePath);
            return {
              content: [
                {
                  type: 'text',
                  text: `已上传 ${res.localPath} -> ${res.remotePath} (${res.bytes} B, ${res.chunks} chunk${res.chunks > 1 ? 's' : ''})`,
                },
              ],
              structuredContent: { action: 'upload', ...res } as unknown as Record<string, unknown>,
            };
          }
          case 'download': {
            if (!args.localPath) {
              throw new Error('action="download" 必须提供 localPath');
            }
            const res = await executor.downloadToLocalFile(args.endpoint, args.remotePath, args.localPath);
            return {
              content: [{ type: 'text', text: `已下载 ${res.remotePath} -> ${res.localPath} (${res.bytes} B)` }],
              structuredContent: { action: 'download', ...res } as unknown as Record<string, unknown>,
            };
          }
          case 'delete': {
            await executor.deletePath(args.endpoint, args.remotePath);
            return {
              content: [{ type: 'text', text: `已删除远端路径 ${args.remotePath}` }],
              structuredContent: { action: 'delete', remotePath: args.remotePath, deleted: true } as unknown as Record<string, unknown>,
            };
          }
          case 'mkdir': {
            await executor.mkdir(args.endpoint, args.remotePath);
            return {
              content: [{ type: 'text', text: `已创建远端目录 ${args.remotePath}` }],
              structuredContent: { action: 'mkdir', remotePath: args.remotePath, ok: true } as unknown as Record<string, unknown>,
            };
          }
        }
      } catch (err) {
        throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
      }
    }
  );

  server.registerTool(
    'colab_kernel',
    {
      title: 'Manage Colab Jupyter Kernels & HF Sync',
      description:
        'List active Jupyter kernels on a Colab GPU runtime, ensure main/shell kernels exist, interrupt stuck execution, restart kernels, or force silent sync of Model Hub HuggingFace credentials into the runtime.',
      inputSchema: {
        endpoint: z.string().min(1),
        action: z.enum(['list', 'interrupt', 'restart', 'ensure', 'sync_hf']),
        target: z.enum(['python', 'shell', 'all']).optional(),
        hfProfile: z.string().optional().describe('Optional HuggingFace token ID or label for action="sync_hf".'),
      },
    },
    async (args) => {
      if (!executor) {
        throw new Error('RuntimeExecutor 尚未初始化。');
      }
      const secrets = await store.listHubSecretValues().catch(() => []);
      try {
        switch (args.action) {
          case 'list': {
            const kernels = await executor.listKernels(args.endpoint);
            const lines =
              kernels.length === 0
                ? [`[${args.endpoint}] 当前没有活跃 Kernel。`]
                : kernels.map(
                    (k) =>
                      `- ${k.id} (${k.name}) | role=${k.role} | state=${k.executionState || 'unknown'}`
                  );
            return {
              content: [{ type: 'text', text: lines.join('\n') }],
              structuredContent: { action: 'list', endpoint: args.endpoint, kernels } as unknown as Record<string, unknown>,
            };
          }
          case 'ensure': {
            const role = args.target === 'shell' ? 'shell' : 'python';
            const kernelId = await executor.ensureKernel(args.endpoint, role);
            return {
              content: [{ type: 'text', text: `[${args.endpoint}] ${role} kernel ready: ${kernelId}` }],
              structuredContent: { action: 'ensure', endpoint: args.endpoint, role, kernelId } as unknown as Record<string, unknown>,
            };
          }
          case 'interrupt': {
            const ids = await executor.interruptKernel(args.endpoint, args.target ?? 'python');
            return {
              content: [{ type: 'text', text: `[${args.endpoint}] 已中断 Kernel: ${ids.join(', ') || 'none'}` }],
              structuredContent: { action: 'interrupt', endpoint: args.endpoint, interruptedIds: ids } as unknown as Record<string, unknown>,
            };
          }
          case 'restart': {
            const ids = await executor.restartKernel(args.endpoint, args.target ?? 'python');
            return {
              content: [{ type: 'text', text: `[${args.endpoint}] 已重启 Kernel: ${ids.join(', ') || 'none'}` }],
              structuredContent: { action: 'restart', endpoint: args.endpoint, restartedIds: ids } as unknown as Record<string, unknown>,
            };
          }
          case 'sync_hf': {
            const res = await executor.syncHfToRuntime(args.endpoint, {
              hfProfile: args.hfProfile,
              force: true,
            });
            if (!res.ok) {
              throw new Error(res.error || '同步 HuggingFace 凭据失败');
            }
            return {
              content: [
                {
                  type: 'text',
                  text: `[${res.endpoint}] 已静默注入 HF 凭据「${res.tokenLabel}」${res.username ? ` (@${res.username})` : ''} -> ${res.hfHome}`,
                },
              ],
              structuredContent: { action: 'sync_hf', ...res } as unknown as Record<string, unknown>,
            };
          }
        }
      } catch (err) {
        throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
      }
    }
  );

  server.registerTool(
    'colab_mount_drive',
    {
      title: 'Mount Native Google Drive on Colab Runtime',
      description:
        'Mount the owning Google account\'s native Google Drive onto a claimed Colab GPU runtime (default /content/drive). If the Google account has already authorized Colab Drive access, mounts silently without user interaction. If first-time browser authorization is needed, returns status="auth_required" with authUrl, accountEmail (the exact Google account that must approve), and authSessionId; after the user approves in browser, call colab_mount_drive again with the same endpoint and authSessionId to finish mounting (or cancel: true to abort).',
      inputSchema: {
        endpoint: z.string().min(1).describe('Target Colab runtime endpoint.'),
        mountPath: z
          .string()
          .optional()
          .describe('Remote mount directory inside the runtime (default "/content/drive").'),
        forceRemount: z
          .boolean()
          .optional()
          .describe('Pass true to force remount even if already mounted.'),
        authSessionId: z
          .string()
          .optional()
          .describe('Pending authorization session ID returned by a previous auth_required response.'),
        cancel: z
          .boolean()
          .optional()
          .describe('When true together with authSessionId, cancels the pending mount and unblocks the kernel.'),
        timeoutSec: z
          .number()
          .int()
          .min(15)
          .max(300)
          .optional()
          .describe('Optional mount completion timeout in seconds (15..300, default 120).'),
      },
    },
    async (args) => {
      if (!executor) {
        throw new Error('RuntimeExecutor 尚未初始化。');
      }
      const secrets = await store.listHubSecretValues().catch(() => []);
      try {
        const cleanAuthSessionId = args.authSessionId?.trim();
        const res = cleanAuthSessionId
          ? args.cancel
            ? await executor.cancelDriveMount(cleanAuthSessionId)
            : await executor.confirmDriveMount(cleanAuthSessionId, {
                timeoutSec: args.timeoutSec,
              })
          : await executor.startDriveMount(args.endpoint, {
              mountPath: args.mountPath,
              forceRemount: args.forceRemount,
              timeoutSec: args.timeoutSec,
            });

        if (res.status === 'mounted') {
          cache?.invalidateAll();
        }

        const lines: string[] = [];
        if (res.status === 'mounted') {
          lines.push(
            `[${res.endpoint}] Google Drive 已挂载至 ${res.mountPath}${res.alreadyMounted ? ' (已挂载复用)' : ''}${res.accountEmail ? ` (账号: ${res.accountEmail})` : ''}`
          );
          if (res.sampleEntries && res.sampleEntries.length > 0) {
            lines.push(`MyDrive 目录预览: ${res.sampleEntries.join(', ')}`);
          }
        } else if (res.status === 'auth_required') {
          lines.push(
            `[${res.endpoint}] 首次挂载 Google Drive (${res.mountPath}) 需要浏览器授权：`
          );
          if (res.accountEmail) {
            lines.push(
              `⚠️ 请务必使用该实例所属的 Google 账号「${res.accountEmail}」打开链接并同意授权（切勿切换成其他 Google 账号）。`
            );
          }
          if (res.retryable && res.error) {
            lines.push(`上次校验提示: ${res.error}`);
          }
          if (res.authUrl) {
            lines.push(`授权链接: ${res.authUrl}`);
          }
          if (res.authSessionId) {
            lines.push(
              `authSessionId: ${res.authSessionId} (有效期约 ${res.expiresInSec ?? 480}s)`
            );
            lines.push(
              `用户同意授权后，请调用 colab_mount_drive({ endpoint: "${res.endpoint}", authSessionId: "${res.authSessionId}" }) 继续完成挂载；若取消请传 cancel: true。用户也可在 Sidecar 面板显卡卡片上直接点击「📁 挂载 Drive」。`
            );
          }
        } else if (res.status === 'cancelled') {
          lines.push(`[${res.endpoint || args.endpoint}] ${res.message}`);
        } else {
          lines.push(
            `[${res.endpoint || args.endpoint}] Google Drive 挂载失败: ${res.error || res.message}`
          );
        }

        const cleanText = scrubSecretsFromText(lines.join('\n'), secrets);
        return {
          content: [{ type: 'text', text: cleanText }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      } catch (err) {
        throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
      }
    }
  );

  const tunnelPortArgSchema = z.union([
    z.number().int().min(1).max(65535),
    z.object({
      remotePort: z.number().int().min(1).max(65535),
      localPort: z.number().int().min(1).max(65535).optional(),
      label: z.string().max(40).optional(),
    }),
  ]);

  server.registerTool(
    'colab_tunnel',
    {
      title: 'Manage Colab Local Port Forwarding',
      description:
        'Open, list, or close native local port forwards (strictly bound to 127.0.0.1) to services running inside a claimed Colab GPU container (e.g. vLLM/SGLang 8000, ComfyUI 8188, TensorBoard 6006, Gradio 7860) over Colab /colab/ssh WebSocket + OpenSSH multiplexing. Preserves Authorization headers, real-time SSE streaming, WebSockets, and 1-IP-per-account proxy affinity; survives MCP hot-reloads via detached singleton tunnel daemon and auto-tears down on card stop. Pass force=true to clear stale sshd child sessions if Colab returns HTTP 429 already-active-session.',
      inputSchema: {
        action: z.enum(['open', 'close', 'list']).describe('Tunnel action: open | close | list'),
        endpoint: z
          .string()
          .optional()
          .describe('Target runtime endpoint (required for open and close; optional filter for list)'),
        ports: z
          .array(tunnelPortArgSchema)
          .min(1)
          .max(16)
          .optional()
          .describe('Ports to forward or close, e.g. [8000, 8188] or [{ remotePort: 8000, localPort: 18000, label: "vLLM" }]'),
        force: z
          .boolean()
          .optional()
          .describe('When opening, terminate stale child sshd sessions inside the container to recover from Colab /colab/ssh 1-slot 429 lock'),
      },
    },
    async (args) => {
      const secrets = await store.listHubSecretValues().catch(() => []);
      try {
        if (args.action === 'list') {
          const res = await listTunnels(store, args.endpoint);
          return {
            content: [{ type: 'text', text: scrubSecretsFromText(res.message, secrets) }],
            structuredContent: res as unknown as Record<string, unknown>,
          };
        }

        const endpoint = args.endpoint?.trim();
        if (!endpoint) {
          throw new Error(`colab_tunnel action="${args.action}" 需要传入 endpoint 参数`);
        }

        if (args.action === 'close') {
          const res = await closeTunnelPorts(store, {
            endpoint,
            ...(args.ports ? { ports: args.ports as TunnelPortInput[] } : {}),
          });
          cache?.invalidateAll();
          return {
            content: [{ type: 'text', text: scrubSecretsFromText(res.message, secrets) }],
            structuredContent: res as unknown as Record<string, unknown>,
          };
        }

        if (!args.ports || args.ports.length === 0) {
          throw new Error('colab_tunnel action="open" 至少需要指定一个 ports（例如 [8000]）');
        }
        const res = await openTunnelPorts(
          {
            store,
            executor,
            colabRunScriptPath,
          },
          {
            endpoint,
            ports: args.ports as TunnelPortInput[],
            force: args.force,
          }
        );
        cache?.invalidateAll();
        return {
          content: [{ type: 'text', text: scrubSecretsFromText(res.message, secrets) }],
          structuredContent: res as unknown as Record<string, unknown>,
        };
      } catch (err) {
        throw new Error(scrubSecretsFromText(err instanceof Error ? err.message : String(err), secrets));
      }
    }
  );
}
