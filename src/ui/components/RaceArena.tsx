import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../lib/i18n';
import type {
  AccountView,
  ActiveRaceState,
  GpuCandidateId,
  VramTierGb,
} from '../types';

export interface StartRaceInput {
  specs: GpuCandidateId[];
  minVramGb: VramTierGb;
  count: number;
  accountId: string | null;
}

interface RaceArenaProps {
  accounts: AccountView[];
  races: ActiveRaceState[];
  expanded: boolean;
  busy?: boolean;
  notifyDesktop?: boolean;
  notifySound?: boolean;
  notifyTesting?: boolean;
  onToggleNotifyDesktop?: (enabled: boolean) => void;
  onToggleNotifySound?: (enabled: boolean) => void;
  onTestNotify?: () => void;
  onClose: () => void;
  onStartRace: (input: StartRaceInput) => void;
  onStopRace: (raceId: string) => void;
  onDismissRace: (raceId: string) => void;
}

const GPU_OPTIONS: Array<{
  id: GpuCandidateId;
  accelerator: string;
  title: string;
  sub: string;
  vram: VramTierGb;
}> = [
  { id: 'T4', accelerator: 'T4', title: 'T4', sub: '16G', vram: 16 },
  { id: 'L4', accelerator: 'L4', title: 'L4', sub: '24G', vram: 24 },
  { id: 'A100_40', accelerator: 'A100', title: 'A100', sub: '40G', vram: 40 },
  { id: 'A100_80', accelerator: 'A100', title: 'A100', sub: '80G', vram: 80 },
  { id: 'H100', accelerator: 'H100', title: 'H100', sub: '80G', vram: 80 },
  { id: 'G4', accelerator: 'G4', title: 'G4', sub: '96G', vram: 96 },
];

const QUICK_PRESETS: Array<{ id: string; label: string; specs: GpuCandidateId[] }> = [
  { id: '24', label: '≥24G', specs: ['L4', 'A100_40', 'A100_80', 'H100', 'G4'] },
  { id: '40', label: '≥40G', specs: ['A100_40', 'A100_80', 'H100', 'G4'] },
  { id: '80', label: '≥80G', specs: ['A100_80', 'H100', 'G4'] },
];

const COUNT_OPTIONS = [1, 2, 3, 4] as const;

function sameSpecSet(a: GpuCandidateId[], b: GpuCandidateId[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((item) => setA.has(item));
}

function minVramOf(specs: GpuCandidateId[]): VramTierGb {
  const vrams = specs.map((id) => GPU_OPTIONS.find((g) => g.id === id)?.vram ?? 80);
  const m = Math.min(...(vrams.length > 0 ? vrams : [80]));
  if (m >= 96) return 96;
  if (m >= 80) return 80;
  if (m >= 40) return 40;
  if (m >= 24) return 24;
  return 16;
}

function specToAccelerator(id: GpuCandidateId): string {
  return GPU_OPTIONS.find((g) => g.id === id)?.accelerator || id;
}

interface AccountQualification {
  hasInfo: boolean;
  specEligible: boolean;
  funded: boolean;
  qualifies: boolean;
  reason?: string;
}

function evaluateAccountForSpecs(
  acct: AccountView,
  selectedSpecs: GpuCandidateId[],
  isEn: boolean
): AccountQualification {
  if (acct.frozen || acct.syncState === 'frozen') {
    return {
      hasInfo: true,
      specEligible: false,
      funded: false,
      qualifies: false,
      reason: isEn ? 'Frozen' : '已冻结',
    };
  }

  const eligibleList =
    acct.eligibleGpus && acct.eligibleGpus.length > 0
      ? acct.eligibleGpus
      : acct.ccu?.eligibleGpus && acct.ccu.eligibleGpus.length > 0
        ? acct.ccu.eligibleGpus
        : null;
  const hasBalance =
    acct.ccu !== null &&
    typeof acct.ccu.currentBalance === 'number' &&
    Number.isFinite(acct.ccu.currentBalance);
  const hasInfo = Boolean(eligibleList || hasBalance || acct.status === 'error');

  if (acct.status === 'error' && !hasBalance) {
    return {
      hasInfo: true,
      specEligible: false,
      funded: false,
      qualifies: false,
      reason: isEn ? 'Sync error' : '同步异常',
    };
  }

  const funded = hasBalance ? Number(acct.ccu!.currentBalance) > 0 : true;
  const specEligible =
    selectedSpecs.length > 0 &&
    (!eligibleList ||
      selectedSpecs.some((specId) => {
        const acc = specToAccelerator(specId).toUpperCase();
        return eligibleList.some((g) => g.toUpperCase() === acc);
      }));

  const qualifies = specEligible && funded;
  let reason: string | undefined;
  if (!funded) reason = isEn ? '0 CU balance' : '余额 0 CU';
  else if (!specEligible && selectedSpecs.length > 0) reason = isEn ? 'Spec not entitled' : '不支持所选卡型';

  return { hasInfo, specEligible, funded, qualifies, reason };
}

export const RaceArena = React.memo(function RaceArena({
  accounts,
  races,
  expanded,
  busy = false,
  notifyDesktop = true,
  notifySound = true,
  notifyTesting = false,
  onToggleNotifyDesktop,
  onToggleNotifySound,
  onTestNotify,
  onClose,
  onStartRace,
  onStopRace,
  onDismissRace,
}: RaceArenaProps) {
  const { isEn, pick } = useI18n();
  const [selectedSpecs, setSelectedSpecs] = useState<GpuCandidateId[]>(['A100_80', 'H100', 'G4']);
  const [count, setCount] = useState<number>(1);
  const [accountId, setAccountId] = useState<string>('__auto__');
  const [lastTargetAccountId, setLastTargetAccountId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const prevAccountIdsRef = useRef<Set<string>>(new Set(accounts.map((a) => a.id)));

  useEffect(() => {
    const prevIds = prevAccountIdsRef.current;
    const currentIds = new Set(accounts.map((a) => a.id));
    prevAccountIdsRef.current = currentIds;

    if (accountId !== '__auto__') {
      const target = accounts.find((a) => a.id === accountId);
      if (!target || target.frozen || target.syncState === 'frozen') {
        setAccountId('__auto__');
      }
    }
    if (lastTargetAccountId && !currentIds.has(lastTargetAccountId)) {
      setLastTargetAccountId(null);
    }

    if (prevIds.size === 0 && currentIds.size > 0 && accountId !== '__auto__') {
      setAccountId('__auto__');
    }
  }, [accounts, accountId, lastTargetAccountId]);

  const unfrozenAccounts = useMemo(
    () => accounts.filter((a) => !a.frozen && a.syncState !== 'frozen'),
    [accounts]
  );

  const accountEvalMap = useMemo(() => {
    const map = new Map<string, AccountQualification>();
    for (const a of accounts) {
      map.set(a.id, evaluateAccountForSpecs(a, selectedSpecs, isEn));
    }
    return map;
  }, [accounts, selectedSpecs, isEn]);

  const qualifiedAccounts = useMemo(
    () => unfrozenAccounts.filter((a) => accountEvalMap.get(a.id)?.qualifies !== false),
    [unfrozenAccounts, accountEvalMap]
  );

  const hasAnyEligibilityInfo = useMemo(
    () => unfrozenAccounts.some((a) => accountEvalMap.get(a.id)?.hasInfo),
    [unfrozenAccounts, accountEvalMap]
  );

  const runningRaces = useMemo(
    () => races.filter((r) => r.status === 'running' || r.status === 'cleaning'),
    [races]
  );
  const runningRaceKey = useMemo(
    () => runningRaces.map((r) => `${r.id}:${r.status}`).join('|'),
    [runningRaces]
  );

  const busyAccountIds = useMemo(() => {
    const ids = new Set<string>();
    for (const r of runningRaces) {
      for (const accId of r.accountIds ?? []) {
        if (accId) ids.add(accId);
      }
    }
    return ids;
  }, [runningRaces]);

  const freeAccounts = useMemo(
    () => unfrozenAccounts.filter((a) => !busyAccountIds.has(a.id)),
    [unfrozenAccounts, busyAccountIds]
  );

  const freeQualifiedAccounts = useMemo(
    () => qualifiedAccounts.filter((a) => !busyAccountIds.has(a.id)),
    [qualifiedAccounts, busyAccountIds]
  );

  const autoEligibleCount = hasAnyEligibilityInfo
    ? freeQualifiedAccounts.length
    : freeAccounts.length;

  useEffect(() => {
    if (runningRaces.length === 0) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [runningRaceKey, runningRaces.length]);

  if (races.length === 0 && !expanded) return null;

  const toggleSpec = (id: GpuCandidateId) => {
    setSelectedSpecs((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const selectedAccount =
    accountId !== '__auto__' ? accounts.find((a) => a.id === accountId) ?? null : null;
  const selectedAccountFrozen = Boolean(
    selectedAccount && (selectedAccount.frozen || selectedAccount.syncState === 'frozen')
  );
  const selectedAccountEval = selectedAccount ? accountEvalMap.get(selectedAccount.id) : null;
  const selectedAccountBusy = Boolean(selectedAccount && busyAccountIds.has(selectedAccount.id));

  const canStart =
    !busy &&
    selectedSpecs.length > 0 &&
    unfrozenAccounts.length > 0 &&
    !selectedAccountFrozen &&
    !selectedAccountBusy &&
    (accountId !== '__auto__' || freeAccounts.length > 0);

  const allAccountsFrozen = accounts.length > 0 && unfrozenAccounts.length === 0;
  const showZeroQualifiedWarn =
    unfrozenAccounts.length > 0 &&
    selectedSpecs.length > 0 &&
    accountId === '__auto__' &&
    freeAccounts.length > 0 &&
    hasAnyEligibilityInfo &&
    freeQualifiedAccounts.length === 0;

  const showSelectedAccountWarn = Boolean(
    selectedAccount &&
      !selectedAccountFrozen &&
      !selectedAccountBusy &&
      selectedAccountEval &&
      selectedAccountEval.hasInfo &&
      !selectedAccountEval.qualifies
  );

  return (
    <div className="quick-race-wrap">
      {races.map((raceItem) => {
        const isItemRunning = raceItem.status === 'running' || raceItem.status === 'cleaning';
        const elapsedSec = Math.max(
          0,
          Math.floor((nowMs - Date.parse(raceItem.startedAt)) / 1000)
        );
        const elapsedStr = `${Math.floor(elapsedSec / 60)}:${String(elapsedSec % 60).padStart(2, '0')}`;
        const stateIcon =
          raceItem.status === 'completed'
            ? '✓'
            : raceItem.status === 'failed'
              ? '!'
              : raceItem.status === 'stopped'
                ? '■'
                : '⚡';
        const badgeCls =
          raceItem.status === 'completed'
            ? 'ok'
            : raceItem.status === 'failed'
              ? 'crit'
              : raceItem.status === 'stopped'
                ? ''
                : 'race';

        const retrySpecs =
          raceItem.selectedSpecs && raceItem.selectedSpecs.length > 0
            ? raceItem.selectedSpecs
            : selectedSpecs;

        const itemSingleAccountId =
          raceItem.accountIds && raceItem.accountIds.length === 1 ? raceItem.accountIds[0] : null;
        const itemSingleFrozen = Boolean(
          itemSingleAccountId && !unfrozenAccounts.some((a) => a.id === itemSingleAccountId)
        );
        const retryAccountId =
          itemSingleAccountId && unfrozenAccounts.some((a) => a.id === itemSingleAccountId)
            ? itemSingleAccountId
            : lastTargetAccountId && unfrozenAccounts.some((a) => a.id === lastTargetAccountId)
              ? lastTargetAccountId
              : accountId !== '__auto__' && unfrozenAccounts.some((a) => a.id === accountId)
                ? accountId
                : null;
        const retryAccountBusy = Boolean(
          itemSingleFrozen ||
            unfrozenAccounts.length === 0 ||
            (retryAccountId ? busyAccountIds.has(retryAccountId) : freeAccounts.length === 0)
        );

        const cleanupWarnings = Array.isArray(raceItem.cleanupWarnings)
          ? raceItem.cleanupWarnings.filter((w) => typeof w === 'string' && w.trim().length > 0)
          : [];

        const accountSummary =
          raceItem.accountLabels && raceItem.accountLabels.length > 0
            ? raceItem.accountLabels.join(', ')
            : raceItem.activeAccountCount > 0
              ? isEn
                ? `${raceItem.activeAccountCount} Accounts Parallel`
                : `${raceItem.activeAccountCount} 账号并发`
              : null;

        return (
          <section
            key={raceItem.id}
            className={`panel quick-race-card ${isItemRunning ? 'active' : ''}`}
          >
            <div className="race-live-strip">
              <div className="race-live-left">
                {isItemRunning ? (
                  <span className="status-dot race" />
                ) : (
                  <span className={`badge ${badgeCls}`}>{stateIcon}</span>
                )}
                <strong style={{ fontSize: 13 }}>
                  {isItemRunning
                    ? isEn
                      ? `Racing · ${raceItem.tierLabel}`
                      : `并发抢卡中 · ${raceItem.tierLabel}`
                    : isEn
                      ? `Race Finished · ${raceItem.tierLabel}`
                      : `抢卡结束 · ${raceItem.tierLabel}`}
                </strong>
                <span className={`badge ${badgeCls} tabular`}>
                  {isEn
                    ? `Kept ${raceItem.wonCount}/${raceItem.targetCount}`
                    : `已留 ${raceItem.wonCount}/${raceItem.targetCount}`}
                </span>
                {raceItem.owner && (
                  <span className="badge tabular" title={`Race ID: ${raceItem.id}`}>
                    {raceItem.owner === 'ui-panel' ? pick('面板', 'UI') : raceItem.owner}
                  </span>
                )}
                {raceItem.remote && (
                  <span className="badge" title={pick('由其他 MCP 会话或进程发起', 'Started by another session or process')}>
                    {pick('跨会话', 'Cross-session')}
                  </span>
                )}
                {accountSummary && (
                  <span className="badge tabular">{accountSummary}</span>
                )}
                {raceItem.totalAttempts > 0 && (
                  <span className="badge tabular">
                    {isEn ? `${raceItem.totalAttempts} Attempts` : `已试 ${raceItem.totalAttempts} 次`}
                  </span>
                )}
                {isItemRunning && <span className="badge tabular">{elapsedStr}</span>}
                <span className="race-live-msg">{raceItem.statusMessage}</span>
              </div>

              <div className="race-live-actions">
                {isItemRunning ? (
                  <>
                    {onToggleNotifySound && (
                      <button
                        type="button"
                        className={`race-notify-pill compact ${notifySound ? 'active' : 'muted'}`}
                        aria-pressed={notifySound}
                        title={
                          notifySound
                            ? pick('提示音已开启（点击静音）', 'Sound alert ON (click to mute)')
                            : pick('提示音已静音（点击开启）', 'Sound alert muted (click to unmute)')
                        }
                        onClick={() => onToggleNotifySound(!notifySound)}
                      >
                        {notifySound ? '🔊' : '🔇'}
                      </button>
                    )}
                    {onToggleNotifyDesktop && (
                      <button
                        type="button"
                        className={`race-notify-pill compact ${notifyDesktop ? 'active' : 'muted'}`}
                        aria-pressed={notifyDesktop}
                        title={
                          notifyDesktop
                            ? pick('桌面弹窗已开启（点击免打扰）', 'Desktop popup ON (click to silence)')
                            : pick('桌面弹窗已免打扰（点击开启）', 'Desktop popup silenced (click to enable)')
                        }
                        onClick={() => onToggleNotifyDesktop(!notifyDesktop)}
                      >
                        {notifyDesktop ? '🔔' : '🔕'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={raceItem.status === 'cleaning'}
                      onClick={() => onStopRace(raceItem.id)}
                    >
                      {raceItem.status === 'cleaning'
                        ? pick('清尾中…', 'Cleaning…')
                        : pick('■ 停抢', '■ Stop')}
                    </button>
                  </>
                ) : (
                  <>
                    {(raceItem.status === 'stopped' || raceItem.status === 'failed') && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy || retrySpecs.length === 0 || retryAccountBusy}
                        onClick={() => {
                          setLastTargetAccountId(retryAccountId);
                          onStartRace({
                            specs: retrySpecs,
                            minVramGb: raceItem.minVramGb,
                            count: raceItem.targetCount,
                            accountId: retryAccountId,
                          });
                        }}
                      >
                        {pick('↻ 重新抢', '↻ Retry')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn"
                      onClick={() => onDismissRace(raceItem.id)}
                    >
                      {pick('关闭', 'Close')}
                    </button>
                  </>
                )}
              </div>
            </div>

            {raceItem.wonCards.length > 0 && (
              <div className="won-card-chips">
                {raceItem.wonCards.map((card) => (
                  <span key={card.endpoint} className="badge ok tabular" title={card.endpoint}>
                    ✓ {card.accelerator}
                    {card.vramGb ? ` ${card.vramGb}G` : ''} · {card.accountLabel} ·{' '}
                    {pick('待用', 'Ready')} ({card.sessionName})
                    {card.reservedFor ? ` · ${pick('预留给', 'Reserved:')} ${card.reservedFor}` : ''}
                  </span>
                ))}
              </div>
            )}

            {cleanupWarnings.length > 0 && (
              <div className="race-cleanup-warnings" role="alert">
                <div className="race-cleanup-warnings-title">
                  {pick(
                    '⚠️ 尾卡清理 / 预检告警（请核查卡池中是否有额外 GPU 仍在计费）',
                    '⚠️ Tail Cleanup / Preflight Warning (verify no extra GPUs remain billing)'
                  )}
                </div>
                <ul className="race-cleanup-warnings-list">
                  {cleanupWarnings.map((warn, idx) => (
                    <li key={idx}>{warn}</li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        );
      })}

      {expanded && (
        <section className="panel quick-race-card">
        <div className="panel-head" style={{ marginBottom: 8 }}>
          <div className="panel-title">
            <span>{pick('⚡ 手动并发抢卡', '⚡ Concurrent GPU Racer')}</span>
            <span className="quick-race-label">
              {pick(
                '可多选，抢齐即按保留张数自动清退多余卡',
                'Multi-spec parallel fan-out; auto-cleans excess grabs once target count is met'
              )}
            </span>
          </div>
          <div className="quick-preset-row">
            {onToggleNotifySound && (
              <button
                type="button"
                className={`race-notify-pill ${notifySound ? 'active' : 'muted'}`}
                aria-pressed={notifySound}
                title={
                  notifySound
                    ? pick('抢到卡时播放提示音（点击静音）', 'Play sound chime when a GPU is won (click to mute)')
                    : pick('抢卡提示音已静音（点击开启）', 'Sound chime muted (click to unmute)')
                }
                onClick={() => onToggleNotifySound(!notifySound)}
              >
                {notifySound ? pick('🔊 提示音', '🔊 Sound') : pick('🔇 静音', '🔇 Muted')}
              </button>
            )}
            {onToggleNotifyDesktop && (
              <button
                type="button"
                className={`race-notify-pill ${notifyDesktop ? 'active' : 'muted'}`}
                aria-pressed={notifyDesktop}
                title={
                  notifyDesktop
                    ? pick('抢到卡时弹出系统桌面通知（点击免打扰）', 'Show desktop notification when a GPU is won (click to silence)')
                    : pick('抢卡桌面弹窗已关闭（点击开启）', 'Desktop notification silenced (click to enable)')
                }
                onClick={() => onToggleNotifyDesktop(!notifyDesktop)}
              >
                {notifyDesktop ? pick('🔔 弹窗', '🔔 Popup') : pick('🔕 免打扰', '🔕 Silent')}
              </button>
            )}
            {onTestNotify && (
              <button
                type="button"
                className="race-notify-btn"
                disabled={notifyTesting}
                title={pick('试听提示音与系统桌面弹窗', 'Test win sound and desktop popup')}
                onClick={onTestNotify}
              >
                {notifyTesting ? pick('测试中…', 'Testing…') : pick('试听', 'Test')}
              </button>
            )}
            {QUICK_PRESETS.map((preset) => {
              const matched = sameSpecSet(selectedSpecs, preset.specs);
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`quick-preset-btn ${matched ? 'selected' : ''}`}
                  onClick={() => setSelectedSpecs([...preset.specs])}
                >
                  {preset.label}
                </button>
              );
            })}
            <button type="button" className="btn" onClick={onClose} title={pick('收起', 'Collapse')}>
              ✕
            </button>
          </div>
        </div>

        <div className="vram-tier-grid" role="group" aria-label={pick('多选目标卡型', 'Select target GPU specs')}>
          {GPU_OPTIONS.map((gpu) => {
            const active = selectedSpecs.includes(gpu.id);
            return (
              <button
                key={gpu.id}
                type="button"
                aria-pressed={active}
                className={`vram-tier-btn ${active ? 'selected' : ''}`}
                onClick={() => toggleSpec(gpu.id)}
              >
                {active && <span className="gpu-pick-check">✓</span>}
                <span className="vram-tier-title tabular">{gpu.title}</span>
                <span className="vram-tier-sub tabular">{gpu.sub}</span>
              </button>
            );
          })}
        </div>

        <div className="quick-race-controls">
          <div className="quick-race-group">
            <span className="quick-race-label">{pick('保留', 'Keep')}</span>
            <div className="count-group" role="group" aria-label={pick('选择保留张数', 'Target GPU count')}>
              {COUNT_OPTIONS.map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`count-btn tabular ${count === n ? 'selected' : ''}`}
                  onClick={() => setCount(n)}
                >
                  {isEn ? `${n}` : `${n} 张`}
                </button>
              ))}
            </div>
          </div>

          <div className="quick-race-group">
            <span className="quick-race-label">{pick('账号', 'Account')}</span>
            <select
              className="select quick-race-account"
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
            >
              <option value="__auto__">
                {isEn
                  ? `All Idle Eligible Accounts (${autoEligibleCount})`
                  : `全部空闲可用账号并发 (${autoEligibleCount})`}
              </option>
              {accounts.map((a) => {
                const isFrozen = Boolean(a.frozen || a.syncState === 'frozen');
                if (isFrozen) {
                  return (
                    <option key={a.id} value={a.id} disabled>
                      {a.label} · {pick('❄ 已冻结', '❄ Frozen')}
                    </option>
                  );
                }
                const evalInfo = accountEvalMap.get(a.id);
                const isBusyAcct = busyAccountIds.has(a.id);
                const balLabel =
                  a.ccu !== null
                    ? `${Number(a.ccu.currentBalance ?? 0).toFixed(0)} CU`
                    : pick('余额待同步', 'Balance pending');
                const busySuffix = isBusyAcct ? ` · ${pick('正在抢卡中', 'Racing')}` : '';
                const suffix = evalInfo?.reason ? ` · ${evalInfo.reason}` : '';
                return (
                  <option key={a.id} value={a.id} disabled={isBusyAcct}>
                    {a.label} · {balLabel}{busySuffix}{suffix}
                  </option>
                );
              })}
            </select>
          </div>

          <button
            type="button"
            className="btn btn-primary"
            disabled={!canStart}
            onClick={() => {
              const targetAcct = accountId === '__auto__' ? null : accountId;
              setLastTargetAccountId(targetAcct);
              onStartRace({
                specs: selectedSpecs,
                minVramGb: minVramOf(selectedSpecs),
                count,
                accountId: targetAcct,
              });
            }}
          >
            {busy ? pick('启动中…', 'Starting…') : pick('⚡ 并发抢卡', '⚡ Start Race')}
          </button>
        </div>

        {allAccountsFrozen && (
          <div className="race-qualify-warn" role="alert">
            {isEn
              ? '❄️ All account credentials in the pool are currently frozen. Unfreeze at least one account before racing.'
              : '❄️ 当前账号池中所有凭据均已冻结，请先在账号池或管理面板中解冻至少一个账号后再抢卡。'}
          </div>
        )}

        {!allAccountsFrozen && busyAccountIds.size > 0 && accountId === '__auto__' && freeAccounts.length === 0 && (
          <div className="race-qualify-warn" role="alert">
            {isEn
              ? '⚠️ All active (unfrozen) accounts are currently racing in another job. Wait or stop an active race first.'
              : '⚠️ 当前所有未冻结账号都在其他抢卡任务中占用，暂无空闲账号可发起新任务。'}
          </div>
        )}

        {!allAccountsFrozen && busyAccountIds.size > 0 && accountId === '__auto__' && freeAccounts.length > 0 && (
          <div className="race-qualify-warn" role="status">
            {isEn
              ? `ℹ️ ${busyAccountIds.size} account(s) are busy in active races and will be skipped automatically; this race will use the remaining ${freeAccounts.length} idle account(s).`
              : `ℹ️ 已有 ${busyAccountIds.size} 个账号正在并发抢卡，本次将自动避开并仅使用剩余 ${freeAccounts.length} 个空闲账号。`}
          </div>
        )}

        {selectedAccountBusy && selectedAccount && (
          <div className="race-qualify-warn" role="alert">
            {isEn
              ? `⚠️ Account "${selectedAccount.label}" is already racing in another job. Switch to another idle account.`
              : `⚠️ 所选账号「${selectedAccount.label}」正在另一组抢卡任务中运行，请改选其他空闲账号。`}
          </div>
        )}

        {showZeroQualifiedWarn && (
          <div className="race-qualify-warn" role="alert">
            {isEn
              ? `⚠️ 0/${freeAccounts.length} idle unfrozen accounts qualify (balance & GPU eligibility). Broaden GPU selection or check account balances.`
              : `⚠️ 当前空闲未冻结账号中暂无符合权限且有余额的可用账号（0/${freeAccounts.length}），请放宽卡型选择或检查账号余额与可用卡型。`}
          </div>
        )}

        {showSelectedAccountWarn && selectedAccount && (
          <div className="race-qualify-warn" role="alert">
            {isEn
              ? `⚠️ Account "${selectedAccount.label}": ${selectedAccountEval?.reason || 'not eligible for selected specs'}. Consider switching accounts or specs.`
              : `⚠️ 所选账号「${selectedAccount.label}」${selectedAccountEval?.reason || '暂不符合所选卡型要求'}，建议切换账号或调整目标卡型。`}
          </div>
        )}
      </section>
      )}
    </div>
  );
});
