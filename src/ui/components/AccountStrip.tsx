import React, { useState } from 'react';
import { useI18n } from '../lib/i18n';
import { isClientAuthError } from '../lib/scheduler';
import type { AccountView } from '../types';

interface AccountStripProps {
  accounts: AccountView[];
  selectedAccountId: string | null;
  totalBalance: number;
  backendStale?: boolean;
  busyAccountId?: string | null;
  onSelectAccount: (accountId: string | null) => void;
  onOpenAuthModal: () => void;
  onOpenAccountManageModal: () => void;
  onUpdateAccountNote: (accountId: string, note: string) => Promise<void> | void;
  onToggleFreezeAccount: (accountId: string, frozen: boolean) => Promise<void> | void;
  onRequestDeleteAccount: (accountId: string) => void;
  onRefresh?: () => void;
}

const GPU_VRAM_HINTS: Record<string, string> = {
  G4: '96G',
  H100: '80G',
  A100: '40/80G',
  L4: '24G',
  T4: '16G',
  V100: '16G',
};

function formatGpuHint(code: string): string | null {
  return GPU_VRAM_HINTS[code.toUpperCase()] || null;
}

function formatDateShort(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatTimeHms(iso: string | undefined, fallback: string): string {
  if (!iso) return fallback;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export const AccountStrip = React.memo(function AccountStrip({
  accounts,
  selectedAccountId,
  totalBalance,
  backendStale = false,
  busyAccountId = null,
  onSelectAccount,
  onOpenAuthModal,
  onOpenAccountManageModal,
  onUpdateAccountNote,
  onToggleFreezeAccount,
  onRequestDeleteAccount,
  onRefresh,
}: AccountStripProps) {
  const { isEn, pick } = useI18n();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState<string>('');
  const [savingId, setSavingId] = useState<string | null>(null);
  const [expandedSpecsId, setExpandedSpecsId] = useState<string | null>(null);

  const startEdit = (acct: AccountView, e: React.SyntheticEvent) => {
    e.stopPropagation();
    setEditingId(acct.id);
    setDraftNote(acct.note || '');
  };

  const cancelEdit = (e: React.SyntheticEvent) => {
    e.stopPropagation();
    setEditingId(null);
    setDraftNote('');
  };

  const commitEdit = async (acctId: string, e?: React.SyntheticEvent) => {
    if (e) e.stopPropagation();
    setSavingId(acctId);
    try {
      await onUpdateAccountNote(acctId, draftNote.trim());
      setEditingId(null);
      setDraftNote('');
    } finally {
      setSavingId(null);
    }
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <div className="panel-title">
          <span>{pick('账号池', 'Account Pool')}</span>
          <span className="badge tabular">
            {isEn
              ? `Total ${Number(totalBalance || 0).toFixed(2)} CU`
              : `总余额 ${Number(totalBalance || 0).toFixed(2)} CU`}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 5 }}>
          <button
            type="button"
            className="btn"
            onClick={onOpenAccountManageModal}
            title={pick('管理账号备注、冻结或删除凭据', 'Manage account notes, freeze, or remove credentials')}
          >
            {pick('管理', 'Manage')}
          </button>
          <button type="button" className="btn" onClick={onOpenAuthModal}>
            {pick('+ 登录', '+ Sign In')}
          </button>
        </div>
      </div>

      {accounts.length === 0 ? (
        <div className="empty-state" style={{ padding: '14px 10px' }}>
          <div style={{ marginBottom: 8 }}>{pick('暂无账号', 'No Accounts Yet')}</div>
          <button type="button" className="btn btn-primary" onClick={onOpenAuthModal}>
            {pick('登录 / 导入', 'Sign In / Import')}
          </button>
        </div>
      ) : (
        <div className="account-list">
          {accounts.map((acct) => {
            const isSelected = selectedAccountId === acct.id;
            const isFrozen = Boolean(acct.frozen || acct.syncState === 'frozen');
            const isActionBusy = busyAccountId === acct.id;
            const rate = Number(acct.ccu?.consumptionRateHourly ?? 0);
            const balance = Number(acct.ccu?.currentBalance ?? 0);
            const activeCount = acct.activeGpuCount ?? acct.ccu?.assignmentsCount ?? 0;
            const gpus = acct.eligibleGpus || acct.ccu?.eligibleGpus || [];
            const tpus = acct.eligibleTpus || acct.ccu?.eligibleTpus || [];
            const totalSpecsCount = gpus.length + tpus.length;
            const isExpanded = !isFrozen && expandedSpecsId === acct.id;
            const isEditing = editingId === acct.id;
            const exp = acct.expiringBatch;
            const unknownTxt = pick('未知', 'Unknown');
            const displayTier = acct.tierTag || acct.detectedTier;
            const isAutoDetectedTier = !acct.tierTag && Boolean(acct.detectedTier);

            return (
              <div
                key={acct.id}
                role="button"
                tabIndex={0}
                className={`acct-card ${isSelected ? 'selected' : ''} ${isFrozen ? 'frozen' : ''}`}
                onClick={() => onSelectAccount(isSelected ? null : acct.id)}
                onKeyDown={(e) => {
                  if (isEditing) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectAccount(isSelected ? null : acct.id);
                  }
                }}
              >
                <div className="acct-card-top">
                  <div className="acct-main">
                    <div className="acct-name-row">
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {acct.label}
                      </span>
                      {displayTier && (
                        <span
                          className={displayTier === 'Free' ? 'badge' : 'badge race'}
                          style={{ flexShrink: 0 }}
                          title={
                            isAutoDetectedTier
                              ? pick(
                                  '由 Colab Public API 自动检测的订阅等级',
                                  'Subscription tier auto-detected via Colab Public API'
                                )
                              : undefined
                          }
                        >
                          {displayTier}
                        </span>
                      )}
                      {isFrozen ? (
                        <span
                          className="badge frozen"
                          title={
                            acct.frozenAt
                              ? `${pick('已冻结于', 'Frozen at')} ${formatDateShort(acct.frozenAt)}`
                              : pick('该凭据已冻结，暂停同步与抢卡', 'Credentials frozen; sync and racing paused')
                          }
                        >
                          {pick('❄ 已冻结', '❄ Frozen')}
                        </span>
                      ) : acct.syncState === 'stale' ? (
                        <span
                          className="badge muted"
                          title={
                            isEn
                              ? `Last synced ${formatTimeHms(acct.lastSyncedAt, unknownTxt)}; retrying: ${acct.lastSyncError || ''}`
                              : `上次同步 ${formatTimeHms(acct.lastSyncedAt, unknownTxt)}，连接波动重试中：${acct.lastSyncError || ''}`
                          }
                        >
                          {pick('缓存', 'Cached')}
                        </span>
                      ) : (
                        (acct.syncState === 'error' || acct.status === 'error') && (
                          <span
                            className="badge crit"
                            title={acct.error || acct.lastSyncError || pick('同步受阻', 'Sync blocked')}
                          >
                            {isClientAuthError(acct.error || acct.lastSyncError)
                              ? pick('需重登', 'Re-auth')
                              : pick('同步受阻', 'Sync Error')}
                          </span>
                        )
                      )}
                      {!isEditing && (
                        <div className="acct-inline-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="acct-note-btn"
                            title={acct.note ? pick('编辑备注', 'Edit note') : pick('添加备注', 'Add note')}
                            onClick={(e) => startEdit(acct, e)}
                          >
                            ✎{acct.note ? '' : pick(' 备注', ' Note')}
                          </button>
                          <button
                            type="button"
                            className="acct-icon-btn"
                            disabled={isActionBusy || (!isFrozen && acct.lockedByActiveGpu)}
                            title={
                              isFrozen
                                ? pick(`解冻凭据 ${acct.label}`, `Unfreeze ${acct.label}`)
                                : acct.lockedByActiveGpu
                                  ? pick('有活跃 GPU 运行中，请先停机再冻结', 'Stop active GPUs before freezing')
                                  : pick(`冻结凭据 ${acct.label}`, `Freeze ${acct.label}`)
                            }
                            aria-label={
                              isFrozen
                                ? pick(`解冻凭据 ${acct.label}`, `Unfreeze ${acct.label}`)
                                : pick(`冻结凭据 ${acct.label}`, `Freeze ${acct.label}`)
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              void onToggleFreezeAccount(acct.id, !isFrozen);
                            }}
                          >
                            {isFrozen ? '☀' : '❄'}
                          </button>
                          <button
                            type="button"
                            className="acct-icon-btn danger"
                            disabled={isActionBusy || (!isFrozen && acct.lockedByActiveGpu)}
                            title={
                              !isFrozen && acct.lockedByActiveGpu
                                ? pick('有活跃 GPU 运行中，请先停机再删除', 'Stop active GPUs before removing')
                                : pick(`删除凭据 ${acct.label}`, `Remove ${acct.label}`)
                            }
                            aria-label={pick(`删除凭据 ${acct.label}`, `Remove ${acct.label}`)}
                            onClick={(e) => {
                              e.stopPropagation();
                              onRequestDeleteAccount(acct.id);
                            }}
                          >
                            ✕
                          </button>
                        </div>
                      )}
                    </div>

                    {isEditing ? (
                      <div
                        className="acct-note-edit"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          className="input"
                          style={{ height: 24, fontSize: 11.5, padding: '0 6px' }}
                          value={draftNote}
                          autoFocus
                          placeholder={pick('输入备注，留空清除…', 'Enter note, blank to clear…')}
                          onChange={(e) => setDraftNote(e.target.value)}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void commitEdit(acct.id);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              cancelEdit(e);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn btn-primary"
                          style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                          disabled={savingId === acct.id}
                          onClick={(e) => void commitEdit(acct.id, e)}
                        >
                          {pick('保存', 'Save')}
                        </button>
                        <button
                          type="button"
                          className="btn"
                          style={{ height: 24, padding: '0 7px', fontSize: 11 }}
                          onClick={cancelEdit}
                        >
                          {pick('取消', 'Cancel')}
                        </button>
                      </div>
                    ) : (
                      acct.note && (
                        <div
                          className="acct-note-row"
                          title={pick('点击修改备注', 'Click to edit note')}
                          onClick={(e) => startEdit(acct, e)}
                        >
                          {acct.note}
                        </div>
                      )
                    )}

                    <div className="acct-meta-row">
                      {isFrozen ? (
                        <span className="slot-pill frozen">
                          {pick('暂停同步与抢卡', 'Sync & race paused')}
                        </span>
                      ) : (
                        <>
                          {acct.rateLimited412 ? (
                            <span className="slot-pill full">{pick('412 暂满', '412 Quota Full')}</span>
                          ) : activeCount > 0 ? (
                            <span className="slot-pill busy">
                              {isEn ? `${activeCount} Active` : `在烧 ${activeCount} 卡`}
                            </span>
                          ) : (
                            <span className="slot-pill">{pick('空闲', 'Idle')}</span>
                          )}

                          <button
                            type="button"
                            className={`acct-specs-btn ${isExpanded ? 'open' : ''}`}
                            aria-expanded={isExpanded}
                            onClick={(e) => {
                              e.stopPropagation();
                              setExpandedSpecsId(isExpanded ? null : acct.id);
                            }}
                          >
                            {pick('可用卡型', 'Eligible GPUs')}
                            {totalSpecsCount > 0 ? ` (${totalSpecsCount})` : ''} {isExpanded ? '▴' : '▾'}
                          </button>

                          {acct.autoMountDrive && (
                            <span
                              className="badge ok"
                              title={pick(
                                '已开启开卡后自动静默挂载 Google Drive（仅对已完成首次授权的账号生效）',
                                'Silent Google Drive auto-mount on GPU startup is enabled (previously authorized accounts only)'
                              )}
                            >
                              {pick('📁 自动挂Drive', '📁 Auto-Drive')}
                            </span>
                          )}
                        </>
                      )}

                      {exp && (
                        <span
                          className={`badge ${exp.daysLeft <= 14 ? 'run' : ''} tabular`}
                          title={
                            isEn
                              ? `Granted ${formatDateShort(exp.grantedAt)} · Est. expires ${formatDateShort(exp.expiresAt)}`
                              : `最早入账 ${formatDateShort(exp.grantedAt)} · 预计 ${formatDateShort(exp.expiresAt)} 到期`
                          }
                        >
                          {isEn
                            ? `⏱ ${exp.remainingCu.toFixed(0)} CU · ${exp.daysLeft}d left`
                            : `⏱ ${exp.remainingCu.toFixed(0)} CU · 剩${exp.daysLeft}天`}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="acct-right tabular">
                    <div
                      className={`acct-cu ${isFrozen || acct.syncState === 'stale' || acct.status === 'error' ? 'stale' : ''}`}
                      title={
                        isFrozen
                          ? pick('凭据已冻结，余额暂不拉取', 'Credentials frozen; balance sync paused')
                          : acct.syncState === 'stale' || acct.status === 'error'
                            ? `${pick('上次同步', 'Last synced')} ${formatTimeHms(acct.lastSyncedAt, unknownTxt)}`
                            : undefined
                      }
                    >
                      {!isFrozen && acct.ccu ? `${balance.toFixed(1)} CU` : '--'}
                    </div>
                    <div className="acct-rate">
                      {isFrozen ? pick('已冻结', 'Frozen') : activeCount > 0 ? `${rate.toFixed(2)}/hr` : '0.00/hr'}
                    </div>
                  </div>
                </div>

                {isExpanded && (
                  <div className="acct-specs-drawer" onClick={(e) => e.stopPropagation()}>
                    {gpus.length === 0 && tpus.length === 0 ? (
                      <div className="acct-specs-empty">
                        <span>
                          {backendStale
                            ? pick('插件后端仍为旧进程，重载 agy-colab 后显示', 'Backend process is older; reload agy-colab to display')
                            : pick('暂未获取到卡型', 'No eligible specs reported yet')}
                        </span>
                        {onRefresh && (
                          <button
                            type="button"
                            className="btn"
                            style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                            onClick={() => onRefresh()}
                          >
                            {pick('↻ 刷新', '↻ Refresh')}
                          </button>
                        )}
                      </div>
                    ) : (
                      <>
                        {gpus.length > 0 && (
                          <div className="acct-specs-group">
                            <span className="acct-specs-label">GPU</span>
                            <div className="acct-specs-chips">
                              {gpus.map((code) => {
                                const hint = formatGpuHint(code);
                                return (
                                  <span key={code} className="acct-spec-chip">
                                    <span>{code}</span>
                                    {hint && <span className="acct-spec-vram">{hint}</span>}
                                  </span>
                                );
                              })}
                            </div>
                          </div>
                        )}
                        {tpus.length > 0 && (
                          <div className="acct-specs-group">
                            <span className="acct-specs-label">TPU</span>
                            <div className="acct-specs-chips">
                              {tpus.map((code) => (
                                <span key={code} className="acct-spec-chip">
                                  <span>{code}</span>
                                </span>
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
