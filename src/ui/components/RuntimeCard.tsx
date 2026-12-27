import React, { useEffect, useState } from 'react';
import { useI18n } from '../lib/i18n';
import { classifyRuntimeUsage, isRuntimeSnoozed } from '../lib/scheduler';
import type { RuntimeView } from '../types';

interface RuntimeCardProps {
  runtime: RuntimeView;
  idleAlertMinutes?: number;
  onRequestStop: (runtime: RuntimeView) => void;
  onUpdateLease: (endpoint: string, owner: string) => Promise<void> | void;
  onSetLeaseReady?: (runtime: RuntimeView) => Promise<void> | void;
  onToggleKeepConfirmed: (endpoint: string, keep: boolean, snoozeMinutes?: number) => void;
  onToggleKeepAlive?: (endpoint: string, nextValue: boolean) => void;
  onRefreshLog?: (endpoint: string) => void;
  onRestartKernel?: (runtime: RuntimeView) => void;
  onMountDrive?: (runtime: RuntimeView) => void;
  onOpenTunnelPorts?: (
    runtime: RuntimeView,
    ports: Array<{ remotePort: number; localPort?: number; label?: string }>,
    force?: boolean
  ) => Promise<void> | void;
  onCloseTunnelPorts?: (runtime: RuntimeView, ports?: number[]) => Promise<void> | void;
  onOpenTunnelUrl?: (url: string) => Promise<void> | void;
}

const TUNNEL_PRESETS = [
  { port: 8000, label: 'vLLM' },
  { port: 8188, label: 'ComfyUI' },
  { port: 6006, label: 'TensorBoard' },
  { port: 7860, label: 'Gradio' },
] as const;

const SNOOZE_CHOICES = [
  { minutes: 30, label: '30m' },
  { minutes: 60, label: '1h' },
  { minutes: 120, label: '2h' },
  { minutes: 240, label: '4h' },
] as const;

const STEP_LINE_RE = /step\s+\d+\/\d+/i;

function formatDuration(sec?: number): string | null {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return null;
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function calcUsagePct(
  used: number | null | undefined,
  total: number | null | undefined
): number {
  if (
    typeof used !== 'number' ||
    typeof total !== 'number' ||
    !Number.isFinite(used) ||
    !Number.isFinite(total) ||
    total <= 0
  ) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}

function getCapacityTone(pct: number, hasData: boolean): 'secondary' | 'warn' | 'crit' {
  if (!hasData || pct < 85) return 'secondary';
  if (pct < 95) return 'warn';
  return 'crit';
}

function formatIdleVerdict(rt: RuntimeView, isEn: boolean): string {
  const mins = rt.idleMinutes ? ` ${rt.idleMinutes}m` : '';
  const util = rt.resources?.gpuUtilPct;
  const utilText =
    util !== null && util !== undefined
      ? `GPU ${util}%`
      : isEn
        ? 'No HW activity'
        : '无硬件波动';

  if (isEn) {
    switch (rt.idleReason) {
      case 'bare_idle':
        return `🟡 Suspected Bare Idle (near-zero VRAM · ${utilText}${mins}) — Keep?`;
      case 'vram_resident':
        return `🟡 VRAM Resident Idle (allocated VRAM, zero compute${mins}) — Job finished?`;
      case 'keepalive_idle':
        return `🟡 Suspected Keepalive Spin (kernel busy, near-empty VRAM${mins})`;
      case 'ready_timeout':
        return `🟡 Ready Card Timed Out${mins || ' idle'} (still billing) — Keep?`;
      default:
        return `🟡 Suspected Idle Burn (${utilText}${mins}) — Still needed?`;
    }
  }

  switch (rt.idleReason) {
    case 'bare_idle':
      return `🟡 疑似裸机空烧（显存近空 · ${utilText}${mins}）— 还要用吗？`;
    case 'vram_resident':
      return `🟡 模型驻留闲置（已占显存但无计算${mins}）— 任务已结束吗？`;
    case 'keepalive_idle':
      return `🟡 疑似保活脚本空跑（Kernel 占着但显存近空${mins}）`;
    case 'ready_timeout':
      return `🟡 待用卡已闲置${mins || '超时'}（仍在计费）— 还要保留吗？`;
    default:
      return `🟡 疑似空烧（${utilText}${mins}）— 这张卡还要用吗？`;
  }
}

function formatSnoozeRemaining(
  snoozeUntil: string | null | undefined,
  nowMs: number,
  isEn: boolean
): string | null {
  if (!snoozeUntil) return null;
  const ts = Date.parse(snoozeUntil);
  if (!Number.isFinite(ts) || ts <= nowMs) return null;
  const remMin = Math.max(1, Math.ceil((ts - nowMs) / 60_000));
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return isEn ? `~${remMin}m left · until ${hh}:${mm}` : `约剩 ${remMin} 分钟 · 至 ${hh}:${mm}`;
}

export const RuntimeCard = React.memo(function RuntimeCard({
  runtime,
  idleAlertMinutes = 15,
  onRequestStop,
  onUpdateLease,
  onSetLeaseReady,
  onToggleKeepConfirmed,
  onToggleKeepAlive,
  onRefreshLog,
  onRestartKernel,
  onMountDrive,
  onOpenTunnelPorts,
  onCloseTunnelPorts,
  onOpenTunnelUrl,
}: RuntimeCardProps) {
  const { isEn, pick } = useI18n();
  const [showLogs, setShowLogs] = useState<boolean>(
    Boolean(onRefreshLog && runtime.logLines && runtime.logLines.length > 0)
  );
  const [editingOwner, setEditingOwner] = useState<boolean>(false);
  const [ownerDraft, setOwnerDraft] = useState<string>(runtime.owner);
  const [leaseBusy, setLeaseBusy] = useState<boolean>(false);
  const [snoozeMinutes, setSnoozeMinutes] = useState<number>(60);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [showTunnelPanel, setShowTunnelPanel] = useState<boolean>(false);
  const [tunnelBusy, setTunnelBusy] = useState<boolean>(false);
  const [customRemotePort, setCustomRemotePort] = useState<string>('');
  const [customLocalPort, setCustomLocalPort] = useState<string>('');
  const [tunnelErr, setTunnelErr] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  const snoozeDeadlineMs = runtime.snoozeUntil ? Date.parse(runtime.snoozeUntil) : NaN;
  const isSnoozeCountdownActive = Number.isFinite(snoozeDeadlineMs) && snoozeDeadlineMs > nowMs;

  useEffect(() => {
    if (!Number.isFinite(snoozeDeadlineMs)) return;
    const current = Date.now();
    setNowMs(current);
    if (snoozeDeadlineMs <= current) return;

    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    const remaining = snoozeDeadlineMs - current;
    const exactTimer =
      remaining <= 35_000
        ? window.setTimeout(() => setNowMs(Date.now()), remaining + 150)
        : null;

    return () => {
      window.clearInterval(interval);
      if (exactTimer !== null) window.clearTimeout(exactTimer);
    };
  }, [snoozeDeadlineMs, isSnoozeCountdownActive]);

  const res = runtime.resources;
  const hasVram =
    res?.vramUsedGb != null &&
    res?.vramTotalGb != null &&
    Number.isFinite(res.vramUsedGb) &&
    Number.isFinite(res.vramTotalGb) &&
    res.vramTotalGb > 0;
  const vramPct = hasVram ? calcUsagePct(res!.vramUsedGb, res!.vramTotalGb) : 0;
  const hasRam =
    res?.ramUsedGb != null &&
    res?.ramTotalGb != null &&
    Number.isFinite(res.ramUsedGb) &&
    Number.isFinite(res.ramTotalGb) &&
    res.ramTotalGb > 0;
  const ramPct = hasRam ? calcUsagePct(res!.ramUsedGb, res!.ramTotalGb) : 0;
  const ramTone = getCapacityTone(ramPct, hasRam);
  const hasDisk =
    res?.diskUsedGb != null &&
    res?.diskTotalGb != null &&
    Number.isFinite(res.diskUsedGb) &&
    Number.isFinite(res.diskTotalGb) &&
    res.diskTotalGb > 0;
  const diskPct = hasDisk ? calcUsagePct(res!.diskUsedGb, res!.diskTotalGb) : 0;
  const diskTone = getCapacityTone(diskPct, hasDisk);

  const gpuUtil =
    res?.gpuUtilPct != null && Number.isFinite(res.gpuUtilPct) ? res.gpuUtilPct : null;
  const tokenTtlMin =
    typeof runtime.tokenExpiresInSeconds === 'number' && runtime.tokenExpiresInSeconds > 0
      ? Math.max(1, Math.round(runtime.tokenExpiresInSeconds / 60))
      : null;
  const uptimeText = formatDuration(runtime.uptimeSec);
  const keepAlive = runtime.keepAliveEnabled ?? false;
  const usage = classifyRuntimeUsage(runtime, idleAlertMinutes);
  const snoozed = isRuntimeSnoozed(runtime, nowMs);
  const isUnconfirmedIdle = usage === 'idle_burn' && !snoozed;
  const isConfirmedStandby = usage === 'idle_burn' && snoozed;
  const showLowUtilWarn = isUnconfirmedIdle;
  const snoozeText = isConfirmedStandby ? formatSnoozeRemaining(runtime.snoozeUntil, nowMs, isEn) : null;
  const selectedSnoozeLabel =
    SNOOZE_CHOICES.find((c) => c.minutes === snoozeMinutes)?.label || `${snoozeMinutes}m`;

  const saveOwner = async () => {
    if (leaseBusy) return;
    setEditingOwner(false);
    setLeaseBusy(true);
    try {
      await onUpdateLease(runtime.endpoint, ownerDraft);
    } finally {
      setLeaseBusy(false);
    }
  };

  const handleSetReady = async () => {
    if (leaseBusy || !onSetLeaseReady) return;
    setEditingOwner(false);
    setLeaseBusy(true);
    try {
      await onSetLeaseReady(runtime);
    } finally {
      setLeaseBusy(false);
    }
  };

  const hasSecondaryActions = Boolean(
    onMountDrive || onOpenTunnelPorts || onRefreshLog || onRestartKernel
  );

  const activeTunnel = runtime.tunnels && runtime.tunnels.ports.length > 0 ? runtime.tunnels : null;
  const tunnelHas429 = Boolean(
    (activeTunnel?.lastError && /429|already-active-session/i.test(activeTunnel.lastError)) ||
      (tunnelErr && /429|already-active-session/i.test(tunnelErr))
  );

  const handleOpenPorts = async (
    ports: Array<{ remotePort: number; localPort?: number; label?: string }>,
    force = false
  ) => {
    if (!onOpenTunnelPorts || tunnelBusy) return;
    setTunnelErr(null);
    setTunnelBusy(true);
    try {
      await onOpenTunnelPorts(runtime, ports, force);
    } catch (err) {
      setTunnelErr(err instanceof Error ? err.message : String(err));
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleClosePorts = async (ports?: number[]) => {
    if (!onCloseTunnelPorts || tunnelBusy) return;
    setTunnelErr(null);
    setTunnelBusy(true);
    try {
      await onCloseTunnelPorts(runtime, ports);
    } catch (err) {
      setTunnelErr(err instanceof Error ? err.message : String(err));
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleSubmitCustomPort = async () => {
    const rp = Number(customRemotePort.trim());
    if (!Number.isInteger(rp) || rp < 1 || rp > 65535) {
      setTunnelErr(pick('请输入有效的容器端口（1–65535）', 'Enter a valid remote port (1–65535)'));
      return;
    }
    const rawLocal = customLocalPort.trim();
    let lp: number | undefined;
    if (rawLocal) {
      const parsedLp = Number(rawLocal);
      if (!Number.isInteger(parsedLp) || parsedLp < 1 || parsedLp > 65535) {
        setTunnelErr(pick('请输入有效的本机端口（1–65535）', 'Enter a valid local port (1–65535)'));
        return;
      }
      lp = parsedLp;
    }
    await handleOpenPorts([{ remotePort: rp, ...(lp !== undefined ? { localPort: lp } : {}) }]);
    setCustomRemotePort('');
    setCustomLocalPort('');
  };

  const handleCopyTunnelUrl = async (url: string) => {
    try {
      await navigator.clipboard?.writeText(url);
      setCopiedUrl(url);
      window.setTimeout(() => {
        setCopiedUrl((prev) => (prev === url ? null : prev));
      }, 1500);
    } catch {
      // ignore clipboard restrictions
    }
  };

  return (
    <article className={`rt-card ${runtime.isGhost ? 'ghost' : isUnconfirmedIdle ? 'idle-burn' : ''}`}>
      {/* Usage Verdict Banner */}
      {usage === 'ghost' ? (
        <div className="usage-verdict ghost">
          <span>
            {pick(
              '🔴 无主幽灵卡 · 后台计费中且本地无登记',
              '🔴 Unregistered Ghost GPU · Billing in background'
            )}
          </span>
          <button
            type="button"
            className="btn btn-danger"
            style={{ height: 24, fontSize: 11.5 }}
            onClick={() => onRequestStop(runtime)}
          >
            {pick('☠ 立即强杀', '☠ Kill Ghost')}
          </button>
        </div>
      ) : usage === 'ready' ? (
        <div className="usage-verdict standby">
          <span>
            {pick('🟢 待用 · 已就绪，等待 Agent 认领', '🟢 Ready · Awaiting Agent Claim')}
          </span>
          <button
            type="button"
            className="btn"
            style={{ height: 24, fontSize: 11.5 }}
            onClick={() => onRequestStop(runtime)}
          >
            {pick('■ 关停', '■ Stop')}
          </button>
        </div>
      ) : isUnconfirmedIdle ? (
        <div className="usage-verdict idle-burn">
          <span>{formatIdleVerdict(runtime, isEn)}</span>
          <div className="snooze-controls">
            <div className="snooze-pills" role="group" aria-label={pick('选择静默保留时长', 'Select snooze duration')}>
              {SNOOZE_CHOICES.map((opt) => (
                <button
                  key={opt.minutes}
                  type="button"
                  className={`snooze-pill tabular ${snoozeMinutes === opt.minutes ? 'active' : ''}`}
                  aria-pressed={snoozeMinutes === opt.minutes}
                  onClick={() => setSnoozeMinutes(opt.minutes)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-primary"
              style={{ height: 24, fontSize: 11.5 }}
              onClick={() => onToggleKeepConfirmed(runtime.endpoint, true, snoozeMinutes)}
            >
              {isEn ? `✓ Keep ${selectedSnoozeLabel}` : `✓ 保留 ${selectedSnoozeLabel}`}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              style={{ height: 24, fontSize: 11.5 }}
              onClick={() => onRequestStop(runtime)}
            >
              {pick('■ 立即关停', '■ Stop Now')}
            </button>
          </div>
        </div>
      ) : isConfirmedStandby ? (
        <div className="usage-verdict standby">
          <span>
            {isEn ? (
              <>
                🟢 {runtime.leaseState === 'ready' ? 'Ready · ' : ''}Snoozed
                {snoozeText ? ` (${snoozeText})` : ''}
              </>
            ) : (
              <>
                🟢 {runtime.leaseState === 'ready' ? '待用 · ' : ''}已静默保留
                {snoozeText ? `（${snoozeText}）` : ''}
              </>
            )}
          </span>
          <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
            <button
              type="button"
              className="btn"
              style={{ height: 24, fontSize: 11.5 }}
              onClick={() => onToggleKeepConfirmed(runtime.endpoint, false)}
            >
              {pick('恢复提醒', 'Resume Alerts')}
            </button>
            {runtime.leaseState === 'ready' && (
              <button
                type="button"
                className="btn"
                style={{ height: 24, fontSize: 11.5 }}
                onClick={() => onRequestStop(runtime)}
              >
                {pick('■ 关停', '■ Stop')}
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="usage-verdict in-use">
          <span>
            {isEn ? `🟢 In Use · ${runtime.owner}` : `🟢 正在用 · ${runtime.owner}`}
          </span>
          <span className="tabular" style={{ fontWeight: 700 }}>
            GPU {gpuUtil ?? '--'}%
          </span>
        </div>
      )}

      {/* Header */}
      <div className="rt-head">
        <div style={{ minWidth: 0 }}>
          <div className="rt-title">
            <span>{runtime.sessionName}</span>
            {runtime.isGhost && <span className="badge crit">{pick('☠ 幽灵卡 [?]', '☠ Ghost [?]')}</span>}
            <span className="badge">{runtime.accountLabel}</span>
            <span className="badge">{runtime.region}</span>
            {runtime.driveMounted ? (
              <span
                className="badge ok"
                title={
                  isEn
                    ? `Google Drive mounted at ${runtime.driveMountPath || '/content/drive'}`
                    : `Google Drive 已挂载至 ${runtime.driveMountPath || '/content/drive'}`
                }
              >
                📁 Drive
              </span>
            ) : runtime.driveAutoMountStatus === 'mounting' ? (
              <span
                className="badge race"
                title={pick(
                  '正在后台静默自动挂载 Google Drive…',
                  'Silently auto-mounting Google Drive in background…'
                )}
              >
                {pick('📁 Drive 挂载中…', '📁 Mounting Drive…')}
              </span>
            ) : runtime.driveAutoMountStatus === 'auth_required' ? (
              <span
                className="badge run"
                title={
                  runtime.driveAutoMountNote ||
                  pick(
                    '该账号尚未完成 Google Drive 首次授权，自动挂载已跳过；点击下方「挂载 Drive」完成一次授权即可。',
                    'One-time Google Drive authorization required; click "Mount Drive" below to authorize.'
                  )
                }
              >
                {pick('📁 Drive 需授权', '📁 Drive Auth Needed')}
              </span>
            ) : null}
          </div>

          <div className="rt-meta" style={{ marginTop: 4 }}>
            <span>{res?.gpuName || runtime.accelerator}</span>
            <span>·</span>
            <span>{runtime.machineShape}</span>
            <span>·</span>
            <span className="mono">{runtime.endpoint}</span>
          </div>
        </div>

        <div style={{ textAlign: 'right', flexShrink: 0 }} className="tabular">
          <div style={{ fontWeight: 700, fontSize: 13 }}>
            {typeof runtime.hourlyRate === 'number' && runtime.hourlyRate > 0
              ? `${runtime.hourlyRate.toFixed(2)} CU/hr`
              : runtime.accelerator}
          </div>
          {uptimeText && (
            <div style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
              {isEn ? `Uptime ${uptimeText}` : `运行 ${uptimeText}`}
            </div>
          )}
        </div>
      </div>

      {/* Lease / Owner row */}
      <div className="rt-meta">
        {editingOwner ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, width: '100%' }}>
            <input
              className="input"
              style={{ height: 26, flex: 1 }}
              value={ownerDraft}
              autoFocus
              disabled={leaseBusy}
              onChange={(e) => setOwnerDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void saveOwner();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setEditingOwner(false);
                }
              }}
              placeholder={pick('输入任务归属标签，如 agent-trainer', 'Enter owner label, e.g. agent-trainer')}
            />
            <button
              type="button"
              className="btn btn-primary"
              style={{ height: 26 }}
              disabled={leaseBusy}
              onClick={() => void saveOwner()}
            >
              {pick('保存', 'Save')}
            </button>
            {runtime.leaseState !== 'ready' && onSetLeaseReady && (
              <button
                type="button"
                className="btn"
                style={{ height: 26 }}
                disabled={leaseBusy}
                title={pick(
                  '放入待用 (READY) 池，供 Agent 通过 discover/claim 直接接管',
                  'Move into READY pool for Agent discover/claim'
                )}
                onClick={() => void handleSetReady()}
              >
                {pick('转待用', 'Set Ready')}
              </button>
            )}
            <button
              type="button"
              className="btn"
              style={{ height: 26 }}
              disabled={leaseBusy}
              onClick={() => setEditingOwner(false)}
            >
              {pick('取消', 'Cancel')}
            </button>
          </div>
        ) : (
          <>
            <span className="badge">
              {isEn ? `Owner: ${runtime.owner}` : `归属: ${runtime.owner}`}
            </span>
            <button
              type="button"
              className="btn"
              style={{ height: 22, padding: '0 7px', fontSize: 11 }}
              disabled={leaseBusy}
              onClick={() => {
                setOwnerDraft(runtime.owner);
                setEditingOwner(true);
              }}
            >
              {pick('改归属', 'Edit')}
            </button>
            {runtime.leaseState !== 'ready' && onSetLeaseReady && (
              <button
                type="button"
                className="btn"
                style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                disabled={leaseBusy}
                title={pick(
                  '放入待用 (READY) 池，供 Agent 通过 discover/claim 直接接管',
                  'Move into READY pool for Agent discover/claim'
                )}
                onClick={() => void handleSetReady()}
              >
                {pick('转待用', 'Set Ready')}
              </button>
            )}
            {runtime.ownerNote && <span style={{ color: 'var(--text-3)' }}>{runtime.ownerNote}</span>}
          </>
        )}
      </div>

      {/* Telemetry Bars */}
      <div className="meter-group">
        <div className="meter-row">
          <div className="meter-label tabular">
            <span>
              {pick('VRAM 显存', 'VRAM')}
              {res?.stale ? pick(' (缓存)', ' (Cached)') : ''}
            </span>
            <strong>
              {hasVram
                ? `${res!.vramUsedGb!.toFixed(1)} / ${res!.vramTotalGb!.toFixed(1)} GB (${vramPct}%)`
                : pick('实时探针等待中', 'Waiting for probe')}
            </strong>
          </div>
          <div
            className="meter-track"
            role="progressbar"
            aria-label={pick('VRAM 显存', 'VRAM')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={hasVram ? vramPct : undefined}
          >
            <div
              className={`meter-fill ${vramPct > 90 ? 'warn' : ''}`}
              style={{ width: `${vramPct}%` }}
            />
          </div>
        </div>

        <div className="meter-row">
          <div className="meter-label tabular">
            <span>
              {pick('GPU 利用率', 'GPU Util')}
              {res?.stale ? pick(' (缓存)', ' (Cached)') : ''}
            </span>
            <strong style={{ color: showLowUtilWarn ? 'var(--st-crit)' : undefined }}>
              {gpuUtil !== null
                ? `${gpuUtil}%${showLowUtilWarn ? pick(' (空烧告警)', ' (Idle Alert)') : ''}`
                : showLowUtilWarn
                  ? pick('未上报 (空烧告警)', 'Unreported (Idle Alert)')
                  : '--'}
            </strong>
          </div>
          <div
            className="meter-track"
            role="progressbar"
            aria-label={pick('GPU 利用率', 'GPU Util')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={gpuUtil !== null ? Math.min(100, Math.max(0, gpuUtil)) : undefined}
          >
            <div
              className={`meter-fill ${showLowUtilWarn ? 'crit' : 'ok'}`}
              style={{ width: `${Math.min(100, Math.max(0, gpuUtil ?? 0))}%` }}
            />
          </div>
        </div>

        <div className="meter-subgrid">
          <div
            className="meter-row compact"
            title={
              res?.stale
                ? pick('RAM 内存 (缓存)', 'System RAM (Cached)')
                : pick('RAM 内存', 'System RAM')
            }
          >
            <div className="meter-label tabular">
              <span>RAM</span>
              <strong
                className={
                  ramTone === 'crit'
                    ? 'meter-val-crit'
                    : ramTone === 'warn'
                      ? 'meter-val-warn'
                      : undefined
                }
              >
                {hasRam
                  ? `${Math.max(0, res!.ramUsedGb!).toFixed(1)}/${res!.ramTotalGb!.toFixed(1)} GB (${ramPct}%)`
                  : '--'}
              </strong>
            </div>
            <div
              className="meter-track compact"
              role="progressbar"
              aria-label={pick('系统内存 (RAM)', 'System RAM')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={hasRam ? ramPct : undefined}
            >
              <div className={`meter-fill ${ramTone}`} style={{ width: `${ramPct}%` }} />
            </div>
          </div>

          <div
            className="meter-row compact"
            title={
              res?.stale
                ? pick('磁盘空间 (Disk) (缓存)', 'Disk Storage (Cached)')
                : pick('磁盘空间 (Disk)', 'Disk Storage')
            }
          >
            <div className="meter-label tabular">
              <span>Disk</span>
              <strong
                className={
                  diskTone === 'crit'
                    ? 'meter-val-crit'
                    : diskTone === 'warn'
                      ? 'meter-val-warn'
                      : undefined
                }
              >
                {hasDisk
                  ? `${Math.max(0, res!.diskUsedGb!).toFixed(1)}/${res!.diskTotalGb!.toFixed(1)} GB (${diskPct}%)`
                  : '--'}
              </strong>
            </div>
            <div
              className="meter-track compact"
              role="progressbar"
              aria-label={pick('磁盘空间 (Disk)', 'Disk Storage')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={hasDisk ? diskPct : undefined}
            >
              <div className={`meter-fill ${diskTone}`} style={{ width: `${diskPct}%` }} />
            </div>
          </div>
        </div>
      </div>

      {/* Process Management Bar */}
      <div className="proc-bar">
        {onToggleKeepAlive ? (
          <button
            type="button"
            role="switch"
            aria-checked={keepAlive}
            className="switch"
            title={
              keepAlive && runtime.keepAliveError
                ? isEn
                  ? `Keep-alive heartbeat error: ${runtime.keepAliveError}`
                  : `保活心跳异常：${runtime.keepAliveError}`
                : keepAlive
                  ? isEn
                    ? `60s backend TFE keep-alive ON${runtime.lastHeartbeatAt ? ` (last OK: ${new Date(runtime.lastHeartbeatAt).toLocaleTimeString()})` : ''}${runtime.daemonActive && runtime.daemonPid ? ` · detached worker PID ${runtime.daemonPid}` : ''}${runtime.lastKernelPingAt ? ` · kernel pulse ${new Date(runtime.lastKernelPingAt).toLocaleTimeString()}${runtime.kernelPausedIdle ? ' (idle-paused)' : ''}` : ''}; prevents ~90m Colab idle reclaim without disturbing the idle-burn watchdog.`
                    : `已开启 60s 后台 TFE 保活心跳${runtime.lastHeartbeatAt ? `（最近成功：${new Date(runtime.lastHeartbeatAt).toLocaleTimeString()}）` : ''}${runtime.daemonActive && runtime.daemonPid ? ` · 独立守护进程 PID ${runtime.daemonPid}` : ''}${runtime.lastKernelPingAt ? ` · 内核心跳 ${new Date(runtime.lastKernelPingAt).toLocaleTimeString()}${runtime.kernelPausedIdle ? '（空转已自动暂停）' : ''}` : ''}，可防止 ~90 分钟无交互回收，且不影响空烧检测。`
                  : runtime.isGhost
                    ? isEn
                      ? 'Ghost GPUs are not auto-enabled for keep-alive by default; click to enable manually.'
                      : '幽灵卡默认不自动开启保活；点击可手动开启。'
                    : isEn
                      ? 'Keep-alive OFF — Colab typically reclaims inactive runtimes after ~90 minutes; click to enable.'
                      : '保活已关闭 — Colab 长时间无交互约 90 分钟后可能由平台自动回收；点击可开启。'
            }
            onClick={() => onToggleKeepAlive(runtime.endpoint, !keepAlive)}
          >
            <span className={`switch-track ${keepAlive ? 'on' : ''}`}>
              <span className="switch-thumb" />
            </span>
            <span>
              {pick('♥ 60s 保活 ', '♥ 60s Keepalive ')}
              <strong>{keepAlive ? 'ON' : 'OFF'}</strong>
            </span>
            {keepAlive && runtime.keepAliveError ? (
              <span className="tabular" style={{ color: 'var(--st-crit)' }}>
                {pick('(心跳异常 ⚠)', '(Heartbeat err ⚠)')}
              </span>
            ) : keepAlive && runtime.lastHeartbeatSecAgo != null ? (
              <span className="tabular" style={{ color: 'var(--st-idle)' }}>
                {isEn ? `(${runtime.lastHeartbeatSecAgo}s ago ✓)` : `(${runtime.lastHeartbeatSecAgo}s前✓)`}
              </span>
            ) : keepAlive ? (
              <span className="tabular" style={{ color: 'var(--text-3)' }}>
                {pick('(心跳中…)', '(Pinging…)')}
              </span>
            ) : (
              <span className="tabular" style={{ color: 'var(--text-3)' }}>
                {pick('(~90m无交互回收)', '(~90m idle reclaim)')}
              </span>
            )}
          </button>
        ) : (
          <span
            className="keepalive-readonly-pill"
            title={pick(
              '当前版本未启用后台保活心跳；Colab 长时间无交互约 90 分钟后可能由平台自动回收',
              'Background keepalive disabled; Colab typically reclaims inactive runtimes after ~90 minutes'
            )}
          >
            {pick('未启用保活 · Colab ~90m 无交互回收', 'Keepalive OFF · Colab ~90m Idle Reclaim')}
          </span>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {runtime.kernelBusy && (
            <span className="badge ok">{pick('Kernel 活跃', 'Kernel Busy')}</span>
          )}
          {runtime.watchdogHours && (
            <span className="badge">
              {isEn ? `🛡 Watchdog ${runtime.watchdogHours}h` : `🛡 看门狗 ${runtime.watchdogHours}h`}
            </span>
          )}
          {runtime.pidAlive !== undefined && (
            <span className={`badge ${runtime.pidAlive ? 'ok' : 'crit'}`}>
              {runtime.pidAlive
                ? pick('PID 存活', 'PID Alive')
                : pick('无前台进程', 'No Foreground PID')}
            </span>
          )}
          <span
            className={`badge tabular ${tokenTtlMin !== null && tokenTtlMin <= 5 ? 'run' : 'muted'}`}
            title={pick('Runtime Proxy Token 剩余有效期', 'Remaining Runtime Proxy Token TTL')}
          >
            {pick('Token有效期:', 'Token TTL:')} {tokenTtlMin !== null ? `${tokenTtlMin}m` : '--'}
          </span>
        </div>
      </div>

      {/* Remote Log Tail Drawer (only when handler is provided) */}
      {onRefreshLog && showLogs && (
        <div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: 4,
              fontSize: 11.5,
              color: 'var(--text-3)',
            }}
          >
            <span className="mono">📄 {runtime.logPath || '/content/logs/job.log'}</span>
            <button
              type="button"
              className="btn"
              style={{ height: 22, padding: '0 7px', fontSize: 11 }}
              onClick={() => onRefreshLog(runtime.endpoint)}
            >
              {pick('拉取尾部', 'Tail Logs')}
            </button>
          </div>
          <div className="log-box">
            {runtime.logLines && runtime.logLines.length > 0 ? (
              runtime.logLines.map((line, i) => {
                const hasStep = STEP_LINE_RE.test(line);
                return (
                  <div key={i} className={hasStep ? 'log-line-step' : undefined}>
                    {line}
                  </div>
                );
              })
            ) : (
              <div style={{ color: '#9ca3af' }}>{pick('暂无日志输出。', 'No log output yet.')}</div>
            )}
          </div>
        </div>
      )}

      {/* Active Local Port-Forwarding Pills & Inline Controls */}
      {(activeTunnel || showTunnelPanel) && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '7px 9px',
            borderRadius: 8,
            background: 'var(--bg-subtle, rgba(127,127,127,0.06))',
            border: '1px solid var(--border-subtle, rgba(127,127,127,0.16))',
          }}
        >
          {activeTunnel && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span
                className={`badge ${
                  activeTunnel.status === 'active'
                    ? 'ok'
                    : activeTunnel.status === 'error'
                      ? 'crit'
                      : 'run'
                }`}
                title={
                  activeTunnel.lastError ||
                  pick(
                    '基于 Colab /colab/ssh WebSocket + OpenSSH 仅绑定 127.0.0.1',
                    'Bound strictly to 127.0.0.1 over /colab/ssh WebSocket + OpenSSH'
                  )
                }
              >
                {activeTunnel.status === 'active'
                  ? pick('⇄ 转发就绪', '⇄ Tunnel Active')
                  : activeTunnel.status === 'error'
                    ? pick('⇄ 转发异常', '⇄ Tunnel Error')
                    : pick('⇄ 重连中…', '⇄ Connecting…')}
              </span>
              {activeTunnel.ports.map((p) => (
                <span
                  key={`${p.localPort}-${p.remotePort}`}
                  className="badge mono tabular"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  title={
                    p.remoteListening === false
                      ? pick(
                          `${p.url} → 容器:${p.remotePort}（容器内服务尚未监听）`,
                          `${p.url} → container:${p.remotePort} (remote service not listening yet)`
                        )
                      : `${p.url} → :${p.remotePort}`
                  }
                >
                  <button
                    type="button"
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'inherit',
                      cursor: 'pointer',
                      font: 'inherit',
                    }}
                    onClick={() => void handleCopyTunnelUrl(p.url)}
                    title={pick('点击复制本机地址', 'Click to copy local URL')}
                  >
                    {copiedUrl === p.url
                      ? pick('已复制', 'Copied')
                      : `:${p.localPort}${p.localPort !== p.remotePort ? `→${p.remotePort}` : ''}${p.label ? ` ${p.label}` : ''}`}
                  </button>
                  {onOpenTunnelUrl && (
                    <button
                      type="button"
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: '0 2px',
                        color: 'inherit',
                        cursor: 'pointer',
                        fontSize: 11,
                      }}
                      onClick={() => void onOpenTunnelUrl(p.url)}
                      title={pick(`打开 ${p.url}`, `Open ${p.url}`)}
                    >
                      ↗
                    </button>
                  )}
                  {onCloseTunnelPorts && (
                    <button
                      type="button"
                      disabled={tunnelBusy}
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: '0 2px',
                        color: 'inherit',
                        cursor: 'pointer',
                        fontSize: 11,
                        opacity: 0.75,
                      }}
                      onClick={() => void handleClosePorts([p.localPort])}
                      title={pick('关闭此端口转发', 'Close this port forward')}
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
              {onCloseTunnelPorts && activeTunnel.ports.length > 1 && (
                <button
                  type="button"
                  className="btn"
                  style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                  disabled={tunnelBusy}
                  onClick={() => void handleClosePorts()}
                >
                  {pick('全部关闭', 'Close All')}
                </button>
              )}
            </div>
          )}

          {(activeTunnel?.lastError || tunnelErr) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--st-crit)' }}>
              <span>⚠ {tunnelErr || activeTunnel?.lastError}</span>
              {tunnelHas429 && onOpenTunnelPorts && activeTunnel && (
                <button
                  type="button"
                  className="btn"
                  style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                  disabled={tunnelBusy}
                  onClick={() =>
                    void handleOpenPorts(
                      activeTunnel.ports.map((p) => ({
                        remotePort: p.remotePort,
                        localPort: p.localPort,
                        label: p.label,
                      })),
                      true
                    )
                  }
                >
                  {pick('强制接管 (429)', 'Force Takeover (429)')}
                </button>
              )}
            </div>
          )}

          {showTunnelPanel && onOpenTunnelPorts && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                  {pick('快捷预设：', 'Presets:')}
                </span>
                {TUNNEL_PRESETS.map((preset) => {
                  const alreadyOpen = Boolean(
                    activeTunnel?.ports.some((p) => p.remotePort === preset.port)
                  );
                  return (
                    <button
                      key={preset.port}
                      type="button"
                      className="btn"
                      style={{ height: 23, padding: '0 7px', fontSize: 11 }}
                      disabled={tunnelBusy || alreadyOpen}
                      onClick={() =>
                        void handleOpenPorts([{ remotePort: preset.port, label: preset.label }])
                      }
                    >
                      +{preset.port} {preset.label}
                    </button>
                  );
                })}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={customRemotePort}
                  onChange={(e) => setCustomRemotePort(e.target.value)}
                  placeholder={pick('容器端口 (如 8000)', 'Remote port (8000)')}
                  style={{ width: 126, height: 25, fontSize: 11.5, padding: '0 6px' }}
                  disabled={tunnelBusy}
                />
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={customLocalPort}
                  onChange={(e) => setCustomLocalPort(e.target.value)}
                  placeholder={pick('本机端口 (可选)', 'Local port (opt)')}
                  style={{ width: 118, height: 25, fontSize: 11.5, padding: '0 6px' }}
                  disabled={tunnelBusy}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ height: 25, padding: '0 9px', fontSize: 11.5 }}
                  disabled={tunnelBusy || !customRemotePort.trim()}
                  onClick={() => void handleSubmitCustomPort()}
                >
                  {tunnelBusy ? pick('连接中…', 'Opening…') : pick('开启转发', 'Forward')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Action Footer */}
      <div className="rt-actions" style={hasSecondaryActions ? undefined : { justifyContent: 'flex-end' }}>
        {hasSecondaryActions && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {onMountDrive && (
              <button
                type="button"
                className="btn"
                title={
                  runtime.driveMounted
                    ? isEn
                      ? `Google Drive mounted at ${runtime.driveMountPath || '/content/drive'} — click to inspect or remount`
                      : `Google Drive 已挂载至 ${runtime.driveMountPath || '/content/drive'}，点击查看或重新挂载`
                    : runtime.driveAutoMountStatus === 'auth_required' && runtime.driveAutoMountNote
                      ? runtime.driveAutoMountNote
                      : isEn
                        ? 'Mount owning account Google Drive onto this runtime (/content/drive)'
                        : '挂载该实例所属 Google 账号的原生 Google Drive（默认 /content/drive）'
                }
                onClick={() => onMountDrive(runtime)}
              >
                {runtime.driveMounted
                  ? pick('📁 Drive 已挂', '📁 Drive Ready')
                  : pick('📁 挂载 Drive', '📁 Mount Drive')}
              </button>
            )}
            {onOpenTunnelPorts && (
              <button
                type="button"
                className="btn"
                title={pick(
                  '将容器内 vLLM / ComfyUI / TensorBoard / Gradio 等端口映射回本机 127.0.0.1',
                  'Forward container ports (vLLM / ComfyUI / TensorBoard / Gradio) to local 127.0.0.1'
                )}
                onClick={() => {
                  setTunnelErr(null);
                  setShowTunnelPanel((v) => !v);
                }}
              >
                {activeTunnel
                  ? isEn
                    ? `⇄ Ports (${activeTunnel.ports.length})`
                    : `⇄ 端口 (${activeTunnel.ports.length})`
                  : pick('⇄ +端口', '⇄ +Port')}
              </button>
            )}
            {onRefreshLog && (
              <button type="button" className="btn" onClick={() => setShowLogs((v) => !v)}>
                {showLogs ? pick('收起日志', 'Hide Logs') : pick('查看日志', 'View Logs')}
              </button>
            )}
            {onRestartKernel && (
              <button type="button" className="btn" onClick={() => onRestartKernel(runtime)}>
                {pick('重启内核', 'Restart Kernel')}
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          className={`btn ${runtime.isGhost ? 'btn-danger' : 'btn-danger-outline'}`}
          onClick={() => onRequestStop(runtime)}
        >
          {runtime.isGhost ? pick('☠ 强杀幽灵卡', '☠ Kill Ghost') : pick('■ 急停停机', '■ Stop Runtime')}
        </button>
      </div>
    </article>
  );
});
