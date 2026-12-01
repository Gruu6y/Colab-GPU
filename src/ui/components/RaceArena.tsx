import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  race: ActiveRaceState | null;
  expanded: boolean;
  busy?: boolean;
  onClose: () => void;
  onStartRace: (input: StartRaceInput) => void;
  onStopRace: () => void;
  onDismissRace: () => void;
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
  selectedSpecs: GpuCandidateId[]
): AccountQualification {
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
      reason: '同步异常',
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
  if (!funded) reason = '余额 0 CU';
  else if (!specEligible && selectedSpecs.length > 0) reason = '不支持所选卡型';

  return { hasInfo, specEligible, funded, qualifies, reason };
}

export const RaceArena: React.FC<RaceArenaProps> = ({
  accounts,
  race,
  expanded,
  busy = false,
  onClose,
  onStartRace,
  onStopRace,
  onDismissRace,
}) => {
  const [selectedSpecs, setSelectedSpecs] = useState<GpuCandidateId[]>(['A100_80', 'H100', 'G4']);
  const [count, setCount] = useState<number>(1);
  const [accountId, setAccountId] = useState<string>('__auto__');
  const [lastTargetAccountId, setLastTargetAccountId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(Date.now());
  const dismissedRaceIdRef = useRef<string | null>(null);

  const isRunning = Boolean(race && (race.status === 'running' || race.status === 'cleaning'));

  // Reset stale accountId when it no longer exists in accounts
  useEffect(() => {
    if (accountId !== '__auto__' && !accounts.some((a) => a.id === accountId)) {
      setAccountId('__auto__');
    }
    if (lastTargetAccountId !== null && !accounts.some((a) => a.id === lastTargetAccountId)) {
      setLastTargetAccountId(null);
    }
  }, [accountId, lastTargetAccountId, accounts]);

  // Dismiss finished race banner when user opens the manual race form
  useEffect(() => {
    if (!race || isRunning) {
      dismissedRaceIdRef.current = null;
      return;
    }
    if (expanded && dismissedRaceIdRef.current !== race.id) {
      dismissedRaceIdRef.current = race.id;
      onDismissRace();
    }
  }, [expanded, race, isRunning, onDismissRace]);

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [isRunning, race?.startedAt]);

  const accountEvalMap = useMemo(() => {
    const map = new Map<string, AccountQualification>();
    for (const acct of accounts) {
      map.set(acct.id, evaluateAccountForSpecs(acct, selectedSpecs));
    }
    return map;
  }, [accounts, selectedSpecs]);

  const hasAnyEligibilityInfo = useMemo(
    () => accounts.some((a) => accountEvalMap.get(a.id)?.hasInfo),
    [accounts, accountEvalMap]
  );

  const qualifiedAccounts = useMemo(
    () => accounts.filter((a) => accountEvalMap.get(a.id)?.qualifies),
    [accounts, accountEvalMap]
  );

  const autoEligibleCount = hasAnyEligibilityInfo ? qualifiedAccounts.length : accounts.length;

  const showForm = expanded && !isRunning;

  if (!showForm && !race) {
    return null;
  }

  if (race && !showForm) {
    const startMs = Date.parse(race.startedAt) || nowMs;
    const elapsedSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
    const elapsedStr = `${String(Math.floor(elapsedSec / 60)).padStart(2, '0')}:${String(elapsedSec % 60).padStart(2, '0')}`;

    const stateIcon =
      race.status === 'completed'
        ? '✓'
        : race.status === 'stopped'
          ? '■'
          : race.status === 'failed'
            ? '!'
            : null;

    const badgeCls =
      race.status === 'completed'
        ? 'ok'
        : race.status === 'failed'
          ? 'crit'
          : race.status === 'stopped'
            ? ''
            : 'race';

    const retrySpecs =
      race.selectedSpecs && race.selectedSpecs.length > 0 ? race.selectedSpecs : selectedSpecs;

    const retryAccountId =
      lastTargetAccountId && accounts.some((a) => a.id === lastTargetAccountId)
        ? lastTargetAccountId
        : accountId !== '__auto__' && accounts.some((a) => a.id === accountId)
          ? accountId
          : null;

    const cleanupWarnings = Array.isArray(race.cleanupWarnings)
      ? race.cleanupWarnings.filter((w) => typeof w === 'string' && w.trim().length > 0)
      : [];

    return (
      <div className="quick-race-wrap">
        <section className={`panel quick-race-card ${isRunning ? 'active' : ''}`}>
          <div className="race-live-strip">
            <div className="race-live-left">
              {isRunning ? (
                <span className="status-dot race" />
              ) : (
                <span className={`badge ${badgeCls}`}>{stateIcon}</span>
              )}
              <strong style={{ fontSize: 13 }}>
                {isRunning
                  ? `并发抢卡中 · ${race.tierLabel}`
                  : `抢卡结束 · ${race.tierLabel}`}
              </strong>
              <span className={`badge ${badgeCls} tabular`}>
                已留 {race.wonCount}/{race.targetCount}
              </span>
              {race.activeAccountCount > 0 && (
                <span className="badge tabular">{race.activeAccountCount} 账号并发</span>
              )}
              {race.totalAttempts > 0 && (
                <span className="badge tabular">已试 {race.totalAttempts} 次</span>
              )}
              {isRunning && <span className="badge tabular">{elapsedStr}</span>}
              <span className="race-live-msg">{race.statusMessage}</span>
            </div>

            <div className="race-live-actions">
              {isRunning ? (
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={race.status === 'cleaning'}
                  onClick={onStopRace}
                >
                  {race.status === 'cleaning' ? '清尾中…' : '■ 停抢'}
                </button>
              ) : (
                <>
                  {(race.status === 'stopped' || race.status === 'failed') && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy || retrySpecs.length === 0}
                      onClick={() => {
                        setLastTargetAccountId(retryAccountId);
                        onStartRace({
                          specs: retrySpecs,
                          minVramGb: race.minVramGb,
                          count: race.targetCount,
                          accountId: retryAccountId,
                        });
                      }}
                    >
                      ↻ 重新抢
                    </button>
                  )}
                  <button type="button" className="btn" onClick={onDismissRace}>
                    关闭
                  </button>
                </>
              )}
            </div>
          </div>

          {race.wonCards.length > 0 && (
            <div className="won-card-chips">
              {race.wonCards.map((card) => (
                <span key={card.endpoint} className="badge ok tabular" title={card.endpoint}>
                  ✓ {card.accelerator}
                  {card.vramGb ? ` ${card.vramGb}G` : ''} · {card.accountLabel} · 待用 ({card.sessionName})
                </span>
              ))}
            </div>
          )}

          {cleanupWarnings.length > 0 && (
            <div className="race-cleanup-warnings" role="alert">
              <div className="race-cleanup-warnings-title">
                ⚠️ 尾卡清理 / 预检告警（请核查卡池中是否有额外 GPU 仍在计费）
              </div>
              <ul className="race-cleanup-warnings-list">
                {cleanupWarnings.map((warn, idx) => (
                  <li key={idx}>{warn}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>
    );
  }

  const toggleSpec = (id: GpuCandidateId) => {
    setSelectedSpecs((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const canStart = !busy && selectedSpecs.length > 0 && accounts.length > 0;

  const selectedAccount =
    accountId !== '__auto__' ? accounts.find((a) => a.id === accountId) ?? null : null;
  const selectedAccountEval = selectedAccount ? accountEvalMap.get(selectedAccount.id) : null;

  const showZeroQualifiedWarn =
    accounts.length > 0 &&
    selectedSpecs.length > 0 &&
    accountId === '__auto__' &&
    hasAnyEligibilityInfo &&
    qualifiedAccounts.length === 0;

  const showSelectedAccountWarn =
    Boolean(selectedAccount && selectedAccountEval && selectedAccountEval.hasInfo && !selectedAccountEval.qualifies);

  return (
    <div className="quick-race-wrap">
      <section className="panel quick-race-card">
        <div className="panel-head" style={{ marginBottom: 8 }}>
          <div className="panel-title">
            <span>⚡ 手动并发抢卡</span>
            <span className="quick-race-label">可多选，抢齐即按保留张数自动清退多余卡</span>
          </div>
          <div className="quick-preset-row">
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
            <button type="button" className="btn" onClick={onClose} title="收起">
              ✕
            </button>
          </div>
        </div>

        <div className="vram-tier-grid" role="group" aria-label="多选目标卡型">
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
            <span className="quick-race-label">保留</span>
            <div className="count-group" role="group" aria-label="选择保留张数">
              {COUNT_OPTIONS.map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`count-btn tabular ${count === n ? 'selected' : ''}`}
                  onClick={() => setCount(n)}
                >
                  {n} 张
                </button>
              ))}
            </div>
          </div>

          <div className="quick-race-group">
            <span className="quick-race-label">账号</span>
            <select
              className="select quick-race-account"
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
            >
              <option value="__auto__">全部可用账号并发 ({autoEligibleCount})</option>
              {accounts.map((a) => {
                const evalInfo = accountEvalMap.get(a.id);
                const balLabel =
                  a.ccu !== null ? `${Number(a.ccu.currentBalance ?? 0).toFixed(0)} CU` : '余额待同步';
                const suffix = evalInfo?.reason ? ` · ${evalInfo.reason}` : '';
                return (
                  <option key={a.id} value={a.id}>
                    {a.label} · {balLabel}{suffix}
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
            {busy ? '启动中…' : '⚡ 并发抢卡'}
          </button>
        </div>

        {showZeroQualifiedWarn && (
          <div className="race-qualify-warn" role="alert">
            ⚠️ 当前所选卡型暂无符合权限且有余额的可用账号（0/{accounts.length}），请放宽卡型选择或检查账号余额与可用卡型。
          </div>
        )}

        {showSelectedAccountWarn && selectedAccount && (
          <div className="race-qualify-warn" role="alert">
            ⚠️ 所选账号「{selectedAccount.label}」{selectedAccountEval?.reason || '暂不符合所选卡型要求'}，建议切换账号或调整目标卡型。
          </div>
        )}
      </section>
    </div>
  );
};
