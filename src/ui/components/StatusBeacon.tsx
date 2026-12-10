import React from 'react';
import { useI18n } from '../lib/i18n';
import type { PollPauseMode } from '../lib/idle-policy';
import { mcpClient } from '../lib/mcp-client';
import type {
  ActiveRaceState,
  AppPage,
  DashboardAlert,
  HubPublicSummary,
  ProxyPoolSnapshot,
  ProxyPoolStrategy,
  UpdateCheckResult,
} from '../types';

interface StatusBeaconProps {
  activePage: AppPage;
  hostConnected: boolean;
  loading: boolean;
  backgroundSyncing?: boolean;
  backendStale?: boolean;
  updateInfo?: UpdateCheckResult | null;
  fetchedAt?: string;
  syncSummary?: {
    freshCount: number;
    staleCount: number;
    errorCount: number;
  };
  pollIntervalSec?: number;
  pollMode?: PollPauseMode;
  lastPollError?: string | null;
  proxyPoolStatus?: ProxyPoolSnapshot | null;
  totals: {
    totalBalance: number;
    totalHourlyBurn: number;
    activeRuntimeCount: number;
    inUseCount: number;
    readyCount?: number;
    idleBurnCount: number;
    ghostCount: number;
  };
  runningTaskCount: number;
  queuedTaskCount: number;
  totalTaskCount: number;
  hubSummary?: HubPublicSummary | null;
  race: ActiveRaceState | null;
  races?: ActiveRaceState[];
  racerOpen?: boolean;
  alerts: DashboardAlert[];
  onChangePage: (page: AppPage) => void;
  onRefresh: () => void;
  onToggleRacer: () => void;
  onOpenSettings: () => void;
  onOpenUpdateTab?: () => void;
  onEmergencyStopAlert: (alert: DashboardAlert) => void;
}

const STRATEGY_LABELS_ZH: Record<ProxyPoolStrategy, string> = {
  per_account: '按账号亲和',
  fastest: '最低延迟优先',
  round_robin: '轮询均衡',
};

const STRATEGY_LABELS_EN: Record<ProxyPoolStrategy, string> = {
  per_account: 'Per-Account Affinity',
  fastest: 'Fastest Latency',
  round_robin: 'Round Robin',
};

function formatSyncTimeHm(iso?: string): string {
  if (!iso) return '--:--';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '--:--';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export const StatusBeacon = React.memo(function StatusBeacon({
  activePage,
  hostConnected,
  loading,
  backgroundSyncing = false,
  backendStale = false,
  updateInfo = null,
  fetchedAt,
  syncSummary,
  pollIntervalSec,
  pollMode,
  lastPollError,
  proxyPoolStatus,
  totals,
  runningTaskCount,
  queuedTaskCount,
  totalTaskCount,
  hubSummary = null,
  race,
  races,
  racerOpen = false,
  alerts,
  onChangePage,
  onRefresh,
  onToggleRacer,
  onOpenSettings,
  onOpenUpdateTab,
  onEmergencyStopAlert,
}: StatusBeaconProps) {
  const { isEn, toggleLocale, pick } = useI18n();
  const isLoopbackConsole = mcpClient.isLoopbackConsole();
  const hasCritical = alerts.some((a) => a.severity === 'critical');
  const effectiveRaces = races ?? (race ? [race] : []);
  const runningRaces = effectiveRaces.filter(
    (r) => r.status === 'running' || r.status === 'cleaning'
  );
  const isRacing = runningRaces.length > 0;
  const primaryRace = runningRaces[0] ?? race;

  const readyCount = Math.max(0, totals.readyCount ?? 0);
  const inUseCount = Math.max(0, totals.inUseCount ?? 0);

  let dotClass = 'idle';
  let statusText = isEn ? 'Idle · 0 Active GPUs (0.00 CU/hr)' : '空闲 · 0 张卡未烧费';

  const burnText = Number(totals.totalHourlyBurn || 0).toFixed(2);
  if (hasCritical) {
    dotClass = 'crit';
    statusText =
      totals.ghostCount > 0
        ? isEn
          ? `CRITICAL · ${totals.ghostCount} Unregistered Ghost GPU(s) Burning!`
          : `异常告警 · 发现 ${totals.ghostCount} 张幽灵卡正在计费！`
        : isEn
          ? `ALERT · ${burnText} CU/hr`
          : `异常告警 · ${burnText} CU/hr`;
  } else if (runningRaces.length > 1 && totals.activeRuntimeCount > 0) {
    const totalWon = runningRaces.reduce((s, r) => s + r.wonCount, 0);
    const totalTarget = runningRaces.reduce((s, r) => s + r.targetCount, 0);
    dotClass = 'run';
    statusText = isEn
      ? `Burning ${totals.activeRuntimeCount} GPUs · ${burnText} CU/hr · ${runningRaces.length} Parallel Races (${totalWon}/${totalTarget})`
      : `烧费中 ${totals.activeRuntimeCount} 卡 · ${burnText} CU/hr · ${runningRaces.length} 组并行抢卡 (${totalWon}/${totalTarget})`;
  } else if (runningRaces.length > 1) {
    const totalWon = runningRaces.reduce((s, r) => s + r.wonCount, 0);
    const totalTarget = runningRaces.reduce((s, r) => s + r.targetCount, 0);
    dotClass = 'race';
    statusText = isEn
      ? `${runningRaces.length} Parallel Races · Won ${totalWon}/${totalTarget}`
      : `${runningRaces.length} 组并行抢卡 · 已到位 ${totalWon}/${totalTarget}`;
  } else if (isRacing && primaryRace && totals.activeRuntimeCount > 0) {
    dotClass = 'run';
    statusText = isEn
      ? `Burning ${totals.activeRuntimeCount} GPUs · ${burnText} CU/hr · Racing ${primaryRace.tierLabel} (${primaryRace.wonCount}/${primaryRace.targetCount})`
      : `烧费中 ${totals.activeRuntimeCount} 卡 · ${burnText} CU/hr · 抢卡 ${primaryRace.tierLabel} (${primaryRace.wonCount}/${primaryRace.targetCount})`;
  } else if (isRacing && primaryRace) {
    dotClass = 'race';
    statusText = isEn
      ? `Racing ${primaryRace.tierLabel} · Won ${primaryRace.wonCount}/${primaryRace.targetCount}`
      : `抢卡中 ${primaryRace.tierLabel} · 已到位 ${primaryRace.wonCount}/${primaryRace.targetCount}`;
  } else if (totals.idleBurnCount > 0) {
    dotClass = 'run';
    statusText = isEn
      ? `Idle Suspect · ${totals.idleBurnCount} Low-Util GPU(s) · ${burnText} CU/hr`
      : `空烧待确认 · ${totals.idleBurnCount} 张卡低利用率 · ${burnText} CU/hr`;
  } else if (totals.activeRuntimeCount > 0) {
    dotClass = 'run';
    if (inUseCount > 0 && readyCount > 0) {
      statusText = isEn
        ? `Active · ${inUseCount} In Use · ${readyCount} Ready · ${burnText} CU/hr`
        : `烧费中 · ${inUseCount} 张在用 · ${readyCount} 张待用 · ${burnText} CU/hr`;
    } else if (inUseCount === 0 && readyCount > 0) {
      statusText = isEn
        ? `Standby · ${readyCount} Ready · ${burnText} CU/hr`
        : `待用计费中 · ${readyCount} 张待用 · ${burnText} CU/hr`;
    } else if (inUseCount > 0) {
      statusText = isEn
        ? `Active · ${inUseCount} In Use · ${burnText} CU/hr`
        : `烧费中 · ${inUseCount} 张在用 · ${burnText} CU/hr`;
    } else {
      statusText = isEn
        ? `Active · ${totals.activeRuntimeCount} Running · ${burnText} CU/hr`
        : `烧费中 · ${totals.activeRuntimeCount} 张卡运行中 · ${burnText} CU/hr`;
    }
  }

  const poolsBadge =
    totals.ghostCount > 0
      ? { cls: 'crit', text: isEn ? `${totals.ghostCount} Ghost` : `${totals.ghostCount} 幽灵` }
      : totals.idleBurnCount > 0
        ? { cls: 'run', text: isEn ? `${totals.idleBurnCount} Idle` : `${totals.idleBurnCount} 空烧` }
        : inUseCount > 0 && readyCount > 0
          ? {
              cls: 'ok',
              text: isEn ? `${inUseCount} In Use · ${readyCount} Ready` : `${inUseCount} 在用 · ${readyCount} 待用`,
            }
          : inUseCount > 0
            ? { cls: 'ok', text: isEn ? `${inUseCount} In Use` : `${inUseCount} 在用` }
            : readyCount > 0
              ? { cls: 'race', text: isEn ? `${readyCount} Ready` : `${readyCount} 待用` }
              : totals.activeRuntimeCount > 0
                ? {
                    cls: 'ok',
                    text: isEn ? `${totals.activeRuntimeCount} Active` : `${totals.activeRuntimeCount} 卡在烧`,
                  }
                : { cls: '', text: isEn ? 'Idle' : '空闲' };

  const tasksBadge =
    runningTaskCount > 0
      ? { cls: 'race', text: isEn ? `Running ${runningTaskCount}` : `进行中 ${runningTaskCount}` }
      : queuedTaskCount > 0
        ? { cls: '', text: isEn ? `Queued ${queuedTaskCount}` : `排队 ${queuedTaskCount}` }
        : totalTaskCount > 0
          ? { cls: 'ok', text: isEn ? `${totalTaskCount} Total` : `${totalTaskCount} 条` }
          : { cls: '', text: isEn ? 'Idle' : '空闲' };

  const effectivePollMode: PollPauseMode =
    pollMode ??
    (pollIntervalSec === 0
      ? 'manual'
      : (syncSummary?.staleCount ?? 0) > 0 || Boolean(lastPollError)
        ? 'retrying'
        : 'active');
  const isRetryingMode = hostConnected && effectivePollMode === 'retrying';
  const isIdleQuietMode =
    hostConnected && (effectivePollMode === 'idle_empty' || effectivePollMode === 'idle_sleep');
  const syncTimeText = formatSyncTimeHm(fetchedAt);
  const syncLabel =
    effectivePollMode === 'retrying'
      ? isEn
        ? 'Cached · Retrying'
        : '缓存 · 重试中'
      : effectivePollMode === 'idle_empty'
        ? isEn
          ? 'Quiet · Idle'
          : '空池静默'
        : effectivePollMode === 'idle_sleep'
          ? isEn
            ? 'Idle · Paused'
            : '空闲休眠'
          : effectivePollMode === 'manual'
            ? isEn
              ? `Manual · ${syncTimeText}`
              : `手动 · ${syncTimeText}`
            : syncTimeText;
  const syncTitle =
    effectivePollMode === 'retrying'
      ? isEn
        ? `Colab API hiccup — retrying in background with cached snapshot (last synced ${syncTimeText}${lastPollError ? ` · ${lastPollError}` : ''})`
        : `Colab 接口短暂波动，正在后台自动重试并保留上次成功快照（上次同步 ${syncTimeText}${lastPollError ? ` · ${lastPollError}` : ''}）`
      : effectivePollMode === 'idle_empty'
        ? isEn
          ? `No active GPUs or tasks — auto-polling paused to avoid unnecessary external requests. Click here or Refresh to sync (last synced ${syncTimeText})`
          : `当前无在跑 GPU 或活跃任务，已暂停自动轮询以减少不必要的外部请求；点击此处或「刷新」可随时同步（上次同步 ${syncTimeText}）`
        : effectivePollMode === 'idle_sleep'
          ? isEn
            ? `Auto-polling paused after 5m inactivity — interact or click here to resume & refresh (last synced ${syncTimeText})`
            : `连续 5 分钟无操作已暂停自动轮询；操作界面或点击此处即可恢复并同步（上次同步 ${syncTimeText}）`
          : effectivePollMode === 'manual'
            ? isEn
              ? `Manual refresh mode (last synced ${syncTimeText})`
              : `当前已设为仅手动刷新（上次同步 ${syncTimeText}）`
            : isEn
              ? `Auto-syncing silently every ${pollIntervalSec || 30}s (last synced ${syncTimeText})`
              : `自动每 ${pollIntervalSec || 30}s 静默同步（上次同步 ${syncTimeText}）`;

  const proxyPill = (() => {
    if (!proxyPoolStatus || !proxyPoolStatus.enabled) return null;
    const enabledCount = Math.max(0, proxyPoolStatus.enabledCount ?? 0);
    const healthyCount = Math.max(0, proxyPoolStatus.healthyCount ?? 0);
    const labels = isEn ? STRATEGY_LABELS_EN : STRATEGY_LABELS_ZH;
    const strategyName = labels[proxyPoolStatus.strategy] || proxyPoolStatus.strategy;
    if (enabledCount === 0) {
      return {
        cls: 'warn',
        text: isEn ? 'Proxy 0 Nodes' : '代理池 0 节点',
        title: isEn
          ? `Proxy pool enabled (${strategyName}), but no nodes are active`
          : `代理池已启用（策略：${strategyName}），但尚无启用节点`,
      };
    }
    if (healthyCount === 0) {
      return {
        cls: 'crit',
        text: isEn ? `⚠ Proxy 0/${enabledCount} Up` : `⚠ 代理池 0/${enabledCount} 健康`,
        title: isEn
          ? `Strategy: ${strategyName} · No healthy proxy nodes; open Settings to probe`
          : `代理池策略：${strategyName} · 当前无健康代理节点，请打开设置测速或检查代理状态`,
      };
    }
    if (healthyCount < enabledCount) {
      return {
        cls: 'warn',
        text: isEn ? `Proxy ${healthyCount}/${enabledCount} Up` : `代理池 ${healthyCount}/${enabledCount} 健康`,
        title: isEn
          ? `Strategy: ${strategyName} · Some nodes offline or cooling down`
          : `代理池策略：${strategyName} · 部分节点不可用或熔断冷却中`,
      };
    }
    return {
      cls: 'ok',
      text: isEn ? `Proxy ${healthyCount}/${enabledCount} Up` : `代理池 ${healthyCount}/${enabledCount} 健康`,
      title: isEn
        ? `Strategy: ${strategyName} · All enabled proxy nodes healthy`
        : `代理池策略：${strategyName} · 全部启用节点健康`,
    };
  })();

  return (
    <header className="beacon-wrap">
      <div className="beacon-bar">
        <div className="beacon-left">
          <span className={`status-dot ${dotClass}`} />
          <span className="beacon-title tabular">{statusText}</span>
        </div>

        <div className="beacon-actions">
          {proxyPill && (
            <span className={`proxy-pill ${proxyPill.cls} tabular`} title={proxyPill.title}>
              {proxyPill.text}
            </span>
          )}

          {hostConnected &&
            (isIdleQuietMode ? (
              <button
                type="button"
                className={`sync-pill tabular stale ${backgroundSyncing ? 'syncing' : ''}`}
                title={syncTitle}
                disabled={loading}
                data-skip-wake-sync="true"
                onClick={onRefresh}
              >
                {backgroundSyncing && <span className="sync-dot" />}
                {syncLabel}
              </button>
            ) : (
              <span
                className={`sync-pill tabular ${isRetryingMode ? 'stale' : ''} ${backgroundSyncing ? 'syncing' : ''}`}
                title={syncTitle}
              >
                {backgroundSyncing && <span className="sync-dot" />}
                {syncLabel}
              </span>
            ))}

          {updateInfo?.restartRequired && updateInfo.appliedVersion ? (
            <button
              type="button"
              className="update-pill applied tabular"
              onClick={onOpenUpdateTab || onOpenSettings}
              title={
                isLoopbackConsole
                  ? pick(
                      `已下载并安装 v${updateInfo.appliedVersion}，重启当前宿主（Codex / DSH）MCP 会话并刷新此页面生效`,
                      `Installed v${updateInfo.appliedVersion} on disk. Restart your MCP host session (Codex / DSH) and refresh this page to activate.`
                    )
                  : pick(
                      `已下载并安装 v${updateInfo.appliedVersion}，请在 Plugins Manager 关闭再开启 agy-colab 生效`,
                      `Installed v${updateInfo.appliedVersion} on disk. Toggle agy-colab off/on in Plugins Manager to activate.`
                    )
              }
            >
              {isEn
                ? `✓ v${updateInfo.appliedVersion} · Reload`
                : `✓ v${updateInfo.appliedVersion} · 请重载`}
            </button>
          ) : updateInfo?.updateAvailable && updateInfo.latestVersion ? (
            <button
              type="button"
              className="update-pill available tabular"
              onClick={onOpenUpdateTab || onOpenSettings}
              title={pick(
                `发现新版本 v${updateInfo.latestVersion}（当前 v${updateInfo.currentVersion}），点击查看并一键更新`,
                `New version v${updateInfo.latestVersion} available (current v${updateInfo.currentVersion}). Click to review & update.`
              )}
            >
              {`⬆ v${updateInfo.latestVersion}`}
            </button>
          ) : (
            backendStale && (
              <span
                className="badge run"
                title={
                  isLoopbackConsole
                    ? pick(
                        '插件前端已更新，但后台 MCP 进程仍为旧版；请重启当前宿主（Codex / DSH）MCP 会话并刷新此页面以启用最新能力',
                        'UI bundle updated on disk while host MCP server process is older. Restart your MCP host session (Codex / DSH) and refresh this page to activate.'
                      )
                    : pick(
                        '插件前端已更新，但后台 MCP 进程仍为旧版；请在 Plugins Manager 关闭再开启 agy-colab（或重载窗口）以启用最新能力',
                        'UI bundle updated on disk while host MCP server process is older. Toggle agy-colab off/on in Plugins Manager to reload.'
                      )
                }
              >
                {pick('后端待重载', 'Reload Needed')}
              </span>
            )
          )}

          <button
            type="button"
            className="btn"
            onClick={onRefresh}
            disabled={loading}
            data-skip-wake-sync="true"
            title={pick('立即刷新（任何状态均可直接刷新）', 'Refresh accounts and GPU pool now')}
          >
            {loading ? pick('刷新中…', 'Syncing…') : pick('↻ 刷新', '↻ Refresh')}
          </button>

          <button
            type="button"
            className={`btn ${isRacing ? 'btn-primary' : racerOpen ? 'active' : 'btn-primary'}`}
            onClick={onToggleRacer}
          >
            {runningRaces.length > 1
              ? pick(`⚡ 抢卡中 (${runningRaces.length})`, `⚡ Racing (${runningRaces.length})`)
              : isRacing
                ? pick('⚡ 抢卡中', '⚡ Racing')
                : pick('⚡ 抢卡', '⚡ Race')}
          </button>

          <button
            type="button"
            className="btn"
            onClick={onOpenSettings}
            title={pick('登录 / 账号管理 / 代理池设置', 'OAuth / Account Manager / Proxy Pool Settings')}
          >
            {pick('⚙ 设置', '⚙ Settings')}
          </button>

          <button
            type="button"
            className="btn lang-btn"
            onClick={toggleLocale}
            title={isEn ? '切换界面为简体中文' : 'Switch UI to English'}
          >
            {isEn ? '中文' : 'EN'}
          </button>
        </div>
      </div>

      {/* Dedicated Page Tabs: Pools vs Tasks */}
      <nav className="page-nav" aria-label={pick('主页面切换', 'Primary Navigation')}>
        <div className="page-nav-inner">
          <button
            type="button"
            className={`page-tab ${activePage === 'pools' ? 'active' : ''}`}
            onClick={() => onChangePage('pools')}
          >
            <span>{pick('🖥️ 账号池 & 卡池', '🖥️ Accounts & GPUs')}</span>
            <span className={`badge ${poolsBadge.cls} tabular`}>{poolsBadge.text}</span>
          </button>

          <button
            type="button"
            className={`page-tab ${activePage === 'tasks' ? 'active' : ''}`}
            onClick={() => onChangePage('tasks')}
          >
            <span>{pick('📋 任务池', '📋 Task Pool')}</span>
            <span className={`badge ${tasksBadge.cls} tabular`}>{tasksBadge.text}</span>
          </button>

          <button
            type="button"
            className={`page-tab ${activePage === 'hub' ? 'active' : ''}`}
            onClick={() => onChangePage('hub')}
          >
            <span>{pick('🤗 模型凭据', '🤗 Model Hub')}</span>
            <span
              className={`badge ${
                !hubSummary || hubSummary.totalTokens === 0
                  ? ''
                  : hubSummary.verifiedCount > 0
                    ? 'ok'
                    : 'run'
              } tabular`}
            >
              {!hubSummary || hubSummary.totalTokens === 0
                ? pick('未配置', 'Empty')
                : hubSummary.verifiedCount > 0
                  ? isEn
                    ? `${hubSummary.totalTokens} Token${hubSummary.totalTokens > 1 ? 's' : ''}`
                    : `${hubSummary.totalTokens} 份`
                  : isEn
                    ? `${hubSummary.totalTokens} Unverified`
                    : `${hubSummary.totalTokens} 待校验`}
            </span>
          </button>
        </div>
      </nav>

      {alerts.map((alert) => (
        <div
          key={alert.id}
          className={`alert-banner ${alert.severity === 'warning' ? 'warning' : ''}`}
        >
          <div className="alert-inner">
            <div className="alert-text">
              <strong>{alert.severity === 'critical' ? '⚠ ' : 'ℹ '}{alert.title}</strong>
              <span>{alert.detail}</span>
            </div>
            {alert.endpoint && alert.accountId ? (
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => onEmergencyStopAlert(alert)}
              >
                {alert.code === 'GHOST_GPU'
                  ? pick('☠ 强杀幽灵卡', '☠ Kill Ghost')
                  : pick('■ 核查 / 关停', '■ Inspect / Stop')}
              </button>
            ) : (
              alert.code === 'ACCOUNT_ERROR' && (
                <button
                  type="button"
                  className="btn"
                  disabled={loading}
                  onClick={onRefresh}
                >
                  {pick('↻ 立即重试', '↻ Retry Now')}
                </button>
              )
            )}
          </div>
        </div>
      ))}
    </header>
  );
});
