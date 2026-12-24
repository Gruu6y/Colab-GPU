import React, { useEffect } from 'react';
import { useI18n } from '../lib/i18n';
import type { PoolTask, RuntimeView } from '../types';

interface ConfirmDialogProps {
  runtime: RuntimeView | null;
  boundTasks?: PoolTask[];
  busy: boolean;
  onCancel: () => void;
  onConfirm: (runtime: RuntimeView) => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  runtime,
  boundTasks,
  busy,
  onCancel,
  onConfirm,
}) => {
  const { isEn, pick } = useI18n();

  useEffect(() => {
    if (!runtime) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [runtime, busy, onCancel]);

  if (!runtime) return null;

  const activeBoundTasks = boundTasks && boundTasks.length > 0 ? boundTasks : [];

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        style={{ maxWidth: 440 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-title" style={{ fontSize: 14.5, color: 'var(--st-crit)' }}>
          {runtime.isGhost
            ? pick('确认强杀无名幽灵卡？', 'Terminate Unregistered Ghost GPU?')
            : pick('确认急停并销毁该 Runtime？', 'Stop & Destroy This Runtime?')}
        </div>

        <div style={{ fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.55 }}>
          {isEn ? (
            <>
              Calling <span className="mono">Colab Runtime API (v1beta/runtimes)</span> to release this runtime and verify termination:
            </>
          ) : (
            <>
              即将直接调用 <span className="mono">Colab Runtime API (v1beta/runtimes)</span> 释放实例并二次核验归零：
            </>
          )}
          <div
            style={{
              marginTop: 8,
              padding: '8px 10px',
              borderRadius: 6,
              background: 'var(--bg-0)',
              border: '1px solid var(--border)',
            }}
          >
            <div><strong>{pick('会话：', 'Session: ')}</strong>{runtime.sessionName}</div>
            <div><strong>{pick('账号：', 'Account: ')}</strong>{runtime.accountLabel}</div>
            <div><strong>{pick('硬件：', 'Hardware: ')}</strong>{runtime.accelerator} ({runtime.machineShape}) · {runtime.region}</div>
            <div className="mono" style={{ fontSize: 11.5, marginTop: 2 }}>endpoint: {runtime.endpoint}</div>
          </div>

          {activeBoundTasks.length > 0 && (
            <div className="confirm-bound-warn" role="alert">
              <div className="confirm-bound-warn-title">
                {isEn
                  ? `⚠️ ${activeBoundTasks.length} running task(s) bound to this GPU — stopping will interrupt them!`
                  : `⚠️ 该卡正执行任务池中的进行中任务（${activeBoundTasks.length} 项），关停将直接中断任务！`}
              </div>
              <ul className="confirm-bound-warn-list">
                {activeBoundTasks.map((task) => {
                  const pct = Math.max(0, Math.min(100, Math.round(task.progress)));
                  return (
                    <li key={task.id}>
                      <strong>{task.title}</strong>
                      <span className="tabular">{isEn ? ` (${pct}%)` : `（进度 ${pct}%）`}</span>
                      {task.statusText ? <span> · {task.statusText}</span> : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <div style={{ marginTop: 8, color: 'var(--st-crit)' }}>
            {pick(
              '注意：停机后远程内存和未下载文件将立即销毁，且会停止该实例计费。',
              'Warning: remote memory and unsaved files will be destroyed immediately, and billing will stop.'
            )}
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn" disabled={busy} onClick={onCancel}>
            {pick('取消', 'Cancel')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => onConfirm(runtime)}
          >
            {busy
              ? pick('正在停机核验…', 'Stopping & verifying…')
              : activeBoundTasks.length > 0
                ? pick('仍要立即停机', 'Stop Anyway')
                : pick('确认立即停机', 'Confirm Stop')}
          </button>
        </div>
      </div>
    </div>
  );
};
