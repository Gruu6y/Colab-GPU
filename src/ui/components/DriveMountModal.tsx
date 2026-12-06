import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../lib/i18n';
import { mcpClient } from '../lib/mcp-client';
import type { DriveMountResult, RuntimeView } from '../types';

interface DriveMountModalProps {
  runtime: RuntimeView | null;
  onClose: () => void;
  onMounted: (result: DriveMountResult) => void;
}

type ModalPhase = 'idle' | 'starting' | 'auth_required' | 'confirming' | 'mounted' | 'error';

export const DriveMountModal: React.FC<DriveMountModalProps> = ({
  runtime,
  onClose,
  onMounted,
}) => {
  const { isEn, pick } = useI18n();
  const [mountPath, setMountPath] = useState<string>('/content/drive');
  const [forceRemount, setForceRemount] = useState<boolean>(false);
  const [phase, setPhase] = useState<ModalPhase>('idle');
  const [result, setResult] = useState<DriveMountResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [retryNotice, setRetryNotice] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<boolean>(false);
  const [browserOpenHint, setBrowserOpenHint] = useState<string | null>(null);

  const activeAuthSessionRef = useRef<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
      }
      const pendingId = activeAuthSessionRef.current;
      activeAuthSessionRef.current = null;
      if (pendingId) {
        void mcpClient.cancelDriveMount(pendingId).catch(() => undefined);
      }
    };
  }, []);

  useEffect(() => {
    const prevPendingId = activeAuthSessionRef.current;
    activeAuthSessionRef.current = null;
    if (prevPendingId) {
      void mcpClient.cancelDriveMount(prevPendingId).catch(() => undefined);
    }
    if (!runtime) return;
    setMountPath(runtime.driveMountPath || '/content/drive');
    setForceRemount(false);
    setPhase('idle');
    setResult(null);
    setErrorText(null);
    setRetryNotice(null);
    setCopiedUrl(false);
    setBrowserOpenHint(null);
  }, [runtime?.endpoint]);

  const busy = phase === 'starting' || phase === 'confirming';

  const handleClose = useCallback(() => {
    if (busy) return;
    const pendingId = activeAuthSessionRef.current;
    activeAuthSessionRef.current = null;
    if (pendingId) {
      void mcpClient.cancelDriveMount(pendingId).catch(() => undefined);
    }
    onClose();
  }, [busy, onClose]);

  useEffect(() => {
    if (!runtime) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [runtime, busy, handleClose]);

  if (!runtime) return null;

  const targetEmail = result?.accountEmail || runtime.accountEmail || '';

  const handleStartMount = async () => {
    if (busy) return;
    const trimmedPath = mountPath.trim() || '/content/drive';
    setPhase('starting');
    setErrorText(null);
    setRetryNotice(null);
    setBrowserOpenHint(null);

    try {
      const res = await mcpClient.startDriveMount({
        endpoint: runtime.endpoint,
        mountPath: trimmedPath,
        forceRemount,
      });
      if (!mountedRef.current) return;
      setResult(res);

      if (res.status === 'mounted') {
        activeAuthSessionRef.current = null;
        setPhase('mounted');
        onMounted(res);
      } else if (res.status === 'auth_required' && res.authSessionId && res.authUrl) {
        activeAuthSessionRef.current = res.authSessionId;
        setPhase('auth_required');
      } else if (res.status === 'cancelled') {
        activeAuthSessionRef.current = null;
        setPhase('idle');
      } else {
        activeAuthSessionRef.current = null;
        setErrorText(res.error || res.message || pick('Google Drive 挂载失败', 'Google Drive mount failed'));
        setPhase('error');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      activeAuthSessionRef.current = null;
      setErrorText(err instanceof Error ? err.message : String(err));
      setPhase('error');
    }
  };

  const handleConfirmAuth = async () => {
    const authSessionId = result?.authSessionId || activeAuthSessionRef.current;
    if (busy || !authSessionId) return;
    setPhase('confirming');
    setRetryNotice(null);
    setErrorText(null);

    try {
      const res = await mcpClient.confirmDriveMount({ authSessionId });
      if (!mountedRef.current) return;
      setResult(res);

      if (res.status === 'mounted') {
        activeAuthSessionRef.current = null;
        setPhase('mounted');
        onMounted(res);
      } else if (res.status === 'auth_required' && res.retryable) {
        activeAuthSessionRef.current = res.authSessionId || authSessionId;
        setRetryNotice(
          res.error ||
            res.message ||
            pick(
              'Google Drive 授权校验未通过，请确认在浏览器中使用正确账号点击允许后重试。',
              'Authorization check did not pass yet. Confirm you approved with the owning Google account and try again.'
            )
        );
        setPhase('auth_required');
      } else if (res.status === 'cancelled') {
        activeAuthSessionRef.current = null;
        setPhase('idle');
      } else {
        activeAuthSessionRef.current = null;
        setErrorText(res.error || res.message || pick('Google Drive 挂载失败', 'Google Drive mount failed'));
        setPhase('error');
      }
    } catch (err) {
      if (!mountedRef.current) return;
      activeAuthSessionRef.current = null;
      setErrorText(err instanceof Error ? err.message : String(err));
      setPhase('error');
    }
  };

  const handleOpenAuthUrl = async () => {
    const url = result?.authUrl;
    if (!url) return;
    const opened = await mcpClient.openExternalUrl(url);
    if (!mountedRef.current) return;
    if (opened) {
      setBrowserOpenHint(
        pick(
          '已请求宿主打开浏览器；若未弹出，请点击右侧复制链接手动打开。',
          'Requested host to open browser; if nothing popped up, copy the URL below manually.'
        )
      );
    } else {
      setBrowserOpenHint(
        pick(
          '当前环境无法自动拉起浏览器，请复制下方链接在浏览器中打开。',
          'Auto-opening browser is unavailable here — copy the URL below and open it in your browser.'
        )
      );
    }
  };

  const handleCopyAuthUrl = async () => {
    const url = result?.authUrl;
    if (!url) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(url);
      } else {
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedUrl(true);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopiedUrl(false);
      }, 2000);
    } catch {
      setBrowserOpenHint(
        pick('复制失败，请手动选中下方输入框内容复制。', 'Copy failed — please select and copy the URL manually.')
      );
    }
  };

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!busy) handleClose();
      }}
    >
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        style={{ maxWidth: 500 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div className="panel-title" style={{ fontSize: 14.5 }}>
            {pick('📁 挂载原生 Google Drive', '📁 Mount Native Google Drive')}
          </div>
          {runtime.driveMounted && (
            <span className="badge ok">
              {pick('当前已挂载', 'Mounted')} · {runtime.driveMountPath || '/content/drive'}
            </span>
          )}
        </div>

        {/* Runtime & Account Context */}
        <div
          style={{
            fontSize: 12.2,
            color: 'var(--text-2)',
            lineHeight: 1.55,
            padding: '8px 10px',
            borderRadius: 6,
            background: 'var(--bg-0)',
            border: '1px solid var(--border)',
          }}
        >
          <div>
            <strong>{pick('实例：', 'Runtime: ')}</strong>
            {runtime.sessionName} · {runtime.accelerator} ({runtime.machineShape})
          </div>
          <div>
            <strong>{pick('所属账号：', 'Owning Account: ')}</strong>
            {runtime.accountLabel}
            {targetEmail ? (
              <span className="mono" style={{ marginLeft: 6, color: 'var(--text-1)' }}>
                {targetEmail}
              </span>
            ) : null}
          </div>
          <div className="mono" style={{ fontSize: 11.2, color: 'var(--text-3)', marginTop: 2 }}>
            endpoint: {runtime.endpoint}
          </div>
        </div>

        {/* Phase: Idle or Starting */}
        {(phase === 'idle' || phase === 'starting') && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.2 }}>
              <span style={{ color: 'var(--text-2)', fontWeight: 600 }}>
                {pick('远端挂载路径', 'Remote Mount Path')}
              </span>
              <input
                type="text"
                className="input mono"
                value={mountPath}
                disabled={busy}
                onChange={(e) => setMountPath(e.target.value)}
                placeholder="/content/drive"
              />
            </label>

            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12.2,
                color: 'var(--text-2)',
                cursor: busy ? 'not-allowed' : 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={forceRemount}
                disabled={busy}
                onChange={(e) => setForceRemount(e.target.checked)}
              />
              <span>
                {pick(
                  '强制重新挂载（force_remount=True）',
                  'Force remount (force_remount=True)'
                )}
              </span>
            </label>

            <div
              style={{
                fontSize: 11.8,
                color: 'var(--text-3)',
                lineHeight: 1.5,
                padding: '7px 9px',
                borderRadius: 6,
                background: 'var(--bg-0)',
                border: '1px dashed var(--border)',
              }}
            >
              {isEn ? (
                <>
                  Uses Colab native FUSE (<span className="mono">google.colab.drive.mount</span>) for
                  this runtime&apos;s owning Google account. If that account has already authorized
                  Colab Drive access once, mounting completes silently with zero popups.
                </>
              ) : (
                <>
                  通过 Colab 原生 FUSE（<span className="mono">google.colab.drive.mount</span>）挂载该实例所属
                  Google 账号的 Drive。同一账号首次授权通过后，后续新开卡会自动静默复用、无需再弹窗。
                </>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 }}>
              <button type="button" className="btn" disabled={busy} onClick={handleClose}>
                {pick('取消', 'Cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void handleStartMount()}
              >
                {phase === 'starting'
                  ? pick('⏳ 正在连接内核并检测授权…', '⏳ Connecting & checking auth…')
                  : runtime.driveMounted
                    ? pick('📁 重新检查 / 挂载 Drive', '📁 Check / Remount Drive')
                    : pick('📁 开始挂载 Drive', '📁 Start Mount Drive')}
              </button>
            </div>
          </div>
        )}

        {/* Phase: Auth Required or Confirming */}
        {(phase === 'auth_required' || phase === 'confirming') && result && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              role="note"
              style={{
                fontSize: 12.2,
                lineHeight: 1.55,
                padding: '8px 10px',
                borderRadius: 6,
                background: 'color-mix(in srgb, var(--st-run) 12%, transparent)',
                border: '1px solid color-mix(in srgb, var(--st-run) 40%, var(--border))',
                color: 'var(--text-1)',
              }}
            >
              <div style={{ fontWeight: 700, marginBottom: 3 }}>
                {pick('⚠️ 多账号防串号核对', '⚠️ Multi-Account Verification')}
              </div>
              {targetEmail ? (
                isEn ? (
                  <>
                    Approve in your browser using the owning account{' '}
                    <strong className="mono">{targetEmail}</strong>. Switching to a different Google
                    account will cause validation to fail.
                  </>
                ) : (
                  <>
                    请在浏览器中务必使用该实例所属账号{' '}
                    <strong className="mono">{targetEmail}</strong> 打开链接并点击「允许」。若误用其他
                    Google 账号将会校验失败。
                  </>
                )
              ) : (
                pick(
                  '请在浏览器中使用该 Colab 实例所属的 Google 账号打开链接并点击「允许」。',
                  'Approve the link in your browser using the Google account that owns this Colab runtime.'
                )
              )}
            </div>

            {retryNotice && (
              <div
                role="alert"
                style={{
                  fontSize: 12,
                  lineHeight: 1.5,
                  padding: '7px 10px',
                  borderRadius: 6,
                  background: 'color-mix(in srgb, var(--st-crit) 10%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--st-crit) 40%, var(--border))',
                  color: 'var(--st-crit)',
                }}
              >
                {retryNotice}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-2)' }}>
                {pick('第 1 步：打开授权链接并在浏览器点击「允许」', 'Step 1: Open the link & click Allow')}
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void handleOpenAuthUrl()}
                >
                  {pick('🌐 打开授权页', '🌐 Open Auth Page')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void handleCopyAuthUrl()}
                >
                  {copiedUrl ? pick('✓ 已复制', '✓ Copied') : pick('复制链接', 'Copy URL')}
                </button>
              </div>
              {result.authUrl && (
                <input
                  type="text"
                  className="input mono"
                  readOnly
                  value={result.authUrl}
                  style={{ fontSize: 11, color: 'var(--text-2)' }}
                  onFocus={(e) => e.currentTarget.select()}
                />
              )}
              {browserOpenHint && (
                <div style={{ fontSize: 11.5, color: 'var(--text-3)' }}>{browserOpenHint}</div>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-2)' }}>
                {pick(
                  '第 2 步：浏览器同意后，点击下方按钮注入凭据并完成挂载',
                  'Step 2: After approving in browser, click below to propagate & finish mount'
                )}
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn" disabled={busy} onClick={handleClose}>
                  {pick('取消挂载', 'Cancel Mount')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void handleConfirmAuth()}
                >
                  {phase === 'confirming'
                    ? pick('⏳ 正在传播凭据并挂载…', '⏳ Propagating & mounting…')
                    : pick('✓ 我已完成授权，继续挂载', "✓ I've Approved — Continue")}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Phase: Mounted */}
        {phase === 'mounted' && result && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              style={{
                fontSize: 12.5,
                lineHeight: 1.55,
                padding: '9px 11px',
                borderRadius: 6,
                background: 'color-mix(in srgb, var(--st-ok) 12%, transparent)',
                border: '1px solid color-mix(in srgb, var(--st-ok) 40%, var(--border))',
                color: 'var(--text-1)',
              }}
            >
              <div style={{ fontWeight: 700, color: 'var(--st-ok)', marginBottom: 4 }}>
                {result.alreadyMounted
                  ? pick('✓ Google Drive 已就绪（复用现有挂载）', '✓ Google Drive Ready (Already Mounted)')
                  : pick('✓ Google Drive 挂载成功', '✓ Google Drive Mounted')}
              </div>
              <div>
                {pick('挂载路径：', 'Mount Path: ')}
                <span className="mono">{result.mountPath}</span>
              </div>
              {result.myDriveExists && (
                <div style={{ fontSize: 11.8, color: 'var(--text-2)', marginTop: 2 }}>
                  {pick('MyDrive 根目录：', 'MyDrive Root: ')}
                  <span className="mono">{`${result.mountPath.replace(/\/+$/, '')}/MyDrive`}</span>
                </div>
              )}
            </div>

            {result.sampleEntries && result.sampleEntries.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <div style={{ fontSize: 11.8, color: 'var(--text-3)' }}>
                  {pick('MyDrive 顶层目录预览：', 'MyDrive Top-Level Preview:')}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                  {result.sampleEntries.map((entry, idx) => (
                    <span key={`${entry}-${idx}`} className="badge mono" style={{ fontSize: 11 }}>
                      {entry}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn btn-primary" onClick={handleClose}>
                {pick('完成', 'Done')}
              </button>
            </div>
          </div>
        )}

        {/* Phase: Error */}
        {phase === 'error' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              role="alert"
              style={{
                fontSize: 12.2,
                lineHeight: 1.55,
                padding: '9px 11px',
                borderRadius: 6,
                background: 'color-mix(in srgb, var(--st-crit) 10%, transparent)',
                border: '1px solid color-mix(in srgb, var(--st-crit) 40%, var(--border))',
                color: 'var(--st-crit)',
                wordBreak: 'break-word',
              }}
            >
              {errorText || pick('Google Drive 挂载失败', 'Google Drive mount failed')}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn" onClick={handleClose}>
                {pick('关闭', 'Close')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setErrorText(null);
                  setRetryNotice(null);
                  setPhase('idle');
                }}
              >
                {pick('重试', 'Retry')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
