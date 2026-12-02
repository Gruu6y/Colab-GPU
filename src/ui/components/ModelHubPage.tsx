import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentLocale, useI18n } from '../lib/i18n';
import { mcpClient } from '../lib/mcp-client';
import type {
  HfTokenPublicView,
  HubInjectionSettings,
  HubPublicState,
  HubPublicSummary,
  HubRuntimeSyncStatus,
  RuntimeView,
} from '../types';

interface ModelHubPageProps {
  runtimes: RuntimeView[];
  hostConnected: boolean;
  onNavigatePools: () => void;
  onHubSummaryChange: (summary: HubPublicSummary) => void;
}

const DEFAULT_SETTINGS: HubInjectionSettings = {
  autoInjectOnExec: true,
  hfHomeDir: '/root/.cache/huggingface',
  enableHfTransfer: true,
  defaultMirrorEndpoint: '',
};

function formatShortTime(iso?: string | null): string {
  if (!iso) return '--';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '--';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export const ModelHubPage: React.FC<ModelHubPageProps> = ({
  runtimes,
  hostConnected,
  onNavigatePools,
  onHubSummaryChange,
}) => {
  const { isEn, pick } = useI18n();

  const [tokens, setTokens] = useState<HfTokenPublicView[]>([]);
  const [settings, setSettings] = useState<HubInjectionSettings>(DEFAULT_SETTINGS);
  const [runtimeSyncs, setRuntimeSyncs] = useState<HubRuntimeSyncStatus[]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Add/edit inline form state
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formLabel, setFormLabel] = useState('');
  const [formToken, setFormToken] = useState('');
  const [showSecretInput, setShowSecretInput] = useState(false);
  const [formNote, setFormNote] = useState('');
  const [formDefault, setFormDefault] = useState(false);
  const [formVerifyNow, setFormVerifyNow] = useState(true);
  const [savingToken, setSavingToken] = useState(false);

  // Action states
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Settings form state
  const [settingsDraft, setSettingsDraft] = useState<HubInjectionSettings>(DEFAULT_SETTINGS);
  const [savingSettings, setSavingSettings] = useState(false);

  // Sync state
  const [selectedSyncProfile, setSelectedSyncProfile] = useState<string>('');
  const [syncingEndpoint, setSyncingEndpoint] = useState<string | null>(null);

  // Route unstable props through refs so that neither the parent-provided
  // callback identity nor i18n pick() can invalidate loadHubState and
  // re-trigger the mount effect in a render loop (button flickers between
  // "Refreshing..." and "Refresh Vault" non-stop).
  const onHubSummaryChangeRef = useRef(onHubSummaryChange);
  useEffect(() => {
    onHubSummaryChangeRef.current = onHubSummaryChange;
  }, [onHubSummaryChange]);

  const hostConnectedRef = useRef(hostConnected);
  useEffect(() => {
    hostConnectedRef.current = hostConnected;
  }, [hostConnected]);

  const applyHubState = useCallback((hub: HubPublicState) => {
    setTokens(hub.tokens ?? []);
    const nextSettings = hub.settings ?? DEFAULT_SETTINGS;
    setSettings(nextSettings);
    setSettingsDraft(nextSettings);
    setRuntimeSyncs(hub.runtimeSyncs ?? []);
    if (hub.summary) {
      onHubSummaryChangeRef.current(hub.summary);
    }
  }, []);

  const loadingRef = useRef(false);
  const loadHubState = useCallback(async () => {
    if (!hostConnectedRef.current) return;
    if (loadingRef.current) return; // de-dupe overlapping refreshes
    loadingRef.current = true;
    setLoading(true);
    try {
      const hub = await mcpClient.getHubState();
      applyHubState(hub);
    } catch (err) {
      setNotice({
        kind: 'err',
        text:
          err instanceof Error
            ? err.message
            : getCurrentLocale() === 'en'
              ? 'Failed to load Model Hub state'
              : '加载模型凭据失败',
      });
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [applyHubState]);

  useEffect(() => {
    void loadHubState();
  }, [loadHubState, hostConnected]);

  const openCreateForm = () => {
    setEditingId(null);
    setFormLabel(tokens.length === 0 ? 'Primary HF' : '');
    setFormToken('');
    setShowSecretInput(false);
    setFormNote('');
    setFormDefault(tokens.length === 0);
    setFormVerifyNow(true);
    setFormOpen(true);
    setNotice(null);
  };

  const openEditForm = (t: HfTokenPublicView) => {
    setEditingId(t.id);
    setFormLabel(t.label);
    setFormToken('');
    setShowSecretInput(false);
    setFormNote(t.note ?? '');
    setFormDefault(t.isDefault);
    setFormVerifyNow(false);
    setFormOpen(true);
    setNotice(null);
  };

  const handleSaveToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hostConnected) return;
    const cleanLabel = formLabel.trim();
    const cleanToken = formToken.trim();
    if (!cleanLabel) {
      setNotice({ kind: 'err', text: pick('请填写凭据名称', 'Please enter a profile label') });
      return;
    }
    if (!editingId && !cleanToken) {
      setNotice({ kind: 'err', text: pick('请粘贴 HuggingFace Access Token', 'Please paste a HuggingFace Access Token') });
      return;
    }

    setSavingToken(true);
    setNotice(null);
    try {
      const res = await mcpClient.saveHubToken({
        ...(editingId ? { id: editingId } : {}),
        label: cleanLabel,
        ...(cleanToken ? { token: cleanToken } : {}),
        note: formNote.trim(),
        isDefault: formDefault,
        verify: formVerifyNow && (!editingId || Boolean(cleanToken)),
      });
      applyHubState(res.hub);
      setFormOpen(false);
      setFormToken('');
      if (res.verification) {
        setNotice({
          kind: res.verification.ok ? 'ok' : 'err',
          text: res.verification.ok
            ? pick(
                `已保存「${res.token.label}」并校验通过 (@${res.verification.username || 'unknown'})`,
                `Saved "${res.token.label}" and verified (@${res.verification.username || 'unknown'})`
              )
            : pick(
                `已保存「${res.token.label}」，但在线校验未通过: ${res.verification.error || '未知错误'}`,
                `Saved "${res.token.label}", but verification failed: ${res.verification.error || 'unknown'}`
              ),
        });
      } else {
        setNotice({
          kind: 'ok',
          text: pick(`已保存 HuggingFace 凭据「${res.token.label}」`, `Saved HF token "${res.token.label}"`),
        });
      }
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : pick('保存 Token 失败', 'Failed to save token'),
      });
    } finally {
      setSavingToken(false);
    }
  };

  const handleVerifyToken = async (t: HfTokenPublicView) => {
    if (!hostConnected) return;
    setVerifyingId(t.id);
    setNotice(null);
    try {
      const res = await mcpClient.verifyHubToken(t.id);
      applyHubState(res.hub);
      setNotice({
        kind: res.verification.ok ? 'ok' : 'err',
        text: res.verification.ok
          ? pick(
              `「${t.label}」校验成功：@${res.verification.username || 'unknown'} (${res.verification.tokenType || 'token'})`,
              `"${t.label}" verified: @${res.verification.username || 'unknown'} (${res.verification.tokenType || 'token'})`
            )
          : pick(
              `「${t.label}」校验失败：${res.verification.error || '请检查 Token 或代理配置'}`,
              `"${t.label}" verification failed: ${res.verification.error || 'check token or proxy'}`
            ),
      });
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : pick('校验失败', 'Verification failed'),
      });
    } finally {
      setVerifyingId(null);
    }
  };

  const handleSetDefault = async (t: HfTokenPublicView) => {
    if (!hostConnected || t.isDefault) return;
    setNotice(null);
    try {
      const res = await mcpClient.saveHubToken({
        id: t.id,
        label: t.label,
        isDefault: true,
        verify: false,
      });
      applyHubState(res.hub);
      setNotice({
        kind: 'ok',
        text: pick(`已将「${t.label}」设为默认注入凭据`, `Set "${t.label}" as default profile`),
      });
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : pick('设置默认凭据失败', 'Failed to set default'),
      });
    }
  };

  const handleDeleteToken = async (t: HfTokenPublicView) => {
    if (!hostConnected) return;
    if (confirmDeleteId !== t.id) {
      setConfirmDeleteId(t.id);
      return;
    }
    setDeletingId(t.id);
    setConfirmDeleteId(null);
    try {
      const res = await mcpClient.deleteHubToken(t.id);
      applyHubState(res.hub);
      setNotice({
        kind: 'ok',
        text: pick(`已删除凭据「${t.label}」`, `Deleted profile "${t.label}"`),
      });
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : pick('删除失败', 'Delete failed'),
      });
    } finally {
      setDeletingId(null);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hostConnected) return;
    setSavingSettings(true);
    setNotice(null);
    try {
      const res = await mcpClient.saveHubSettings(settingsDraft);
      applyHubState(res.hub);
      setNotice({
        kind: 'ok',
        text: pick('已保存 HuggingFace 拉取与注入策略', 'Saved HuggingFace pull & injection settings'),
      });
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : pick('保存设置失败', 'Failed to save settings'),
      });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSyncRuntime = async (endpoint?: string) => {
    if (!hostConnected) return;
    const key = endpoint || '__ALL__';
    setSyncingEndpoint(key);
    setNotice(null);
    try {
      const res = await mcpClient.syncHubToRuntime({
        ...(endpoint ? { endpoint } : {}),
        ...(selectedSyncProfile ? { hfProfile: selectedSyncProfile } : {}),
      });
      applyHubState(res.hub);
      const okCount = res.results.filter((r) => r.ok).length;
      if (res.results.length === 0) {
        setNotice({
          kind: 'err',
          text: pick('当前没有可同步的运行中 Colab GPU', 'No active Colab GPU runtime available to sync'),
        });
      } else {
        const firstErr = res.results.find((r) => !r.ok)?.error;
        setNotice({
          kind: okCount === res.results.length ? 'ok' : 'err',
          text:
            okCount === res.results.length
              ? pick(
                  `已将 HF 凭据静默注入到 ${okCount}/${res.results.length} 张运行中 GPU`,
                  `Silently synced HF token into ${okCount}/${res.results.length} active GPU(s)`
                )
              : pick(
                  `已同步 ${okCount}/${res.results.length} 张 GPU${firstErr ? `（错误: ${firstErr}）` : ''}`,
                  `Synced ${okCount}/${res.results.length} GPU(s)${firstErr ? ` (error: ${firstErr})` : ''}`
                ),
        });
      }
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : pick('同步到 GPU 失败', 'Runtime sync failed'),
      });
    } finally {
      setSyncingEndpoint(null);
    }
  };

  const verifiedCount = tokens.filter((t) => t.lastVerifyOk === true).length;
  const defaultToken = tokens.find((t) => t.isDefault) ?? tokens[0];
  const syncByEndpoint = new Map(runtimeSyncs.map((s) => [s.endpoint, s]));

  // Merge active runtimes from dashboard with runtimeSyncs so both OAuth and legacy cards show cleanly
  const displayRuntimes = runtimes.map((rt) => {
    const sync = syncByEndpoint.get(rt.endpoint);
    return {
      endpoint: rt.endpoint,
      sessionName: rt.sessionName || rt.endpoint,
      accelerator: rt.accelerator,
      leaseState: rt.leaseState,
      synced: Boolean(sync?.synced),
      hfInjectedAt: sync?.hfInjectedAt ?? null,
    };
  });

  return (
    <main className="hub-layout">
      {/* Top context bar matching Task Pool style */}
      <div className="pool-context-strip">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="badge tabular">
            {isEn
              ? `${tokens.length} Token${tokens.length === 1 ? '' : 's'} · ${verifiedCount} Verified`
              : `凭据库 ${tokens.length} 份 · ${verifiedCount} 份已校验`}
          </span>
          {defaultToken && (
            <span className="badge ok">
              {isEn ? `Default: ${defaultToken.label}` : `默认: ${defaultToken.label}`}
              {defaultToken.username ? ` (@${defaultToken.username})` : ''}
            </span>
          )}
          <span className={`badge ${settings.autoInjectOnExec ? 'ok' : ''}`}>
            {settings.autoInjectOnExec
              ? pick('自动注入: 开启', 'Auto-Inject: ON')
              : pick('自动注入: 手动', 'Auto-Inject: OFF')}
          </span>
          {settings.enableHfTransfer && (
            <span className="badge race">hf_transfer: ON</span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn"
            disabled={loading || !hostConnected}
            onClick={() => void loadHubState()}
          >
            {loading ? pick('刷新中…', 'Refreshing…') : pick('↻ 刷新凭据状态', '↻ Refresh Vault')}
          </button>
          <button type="button" className="btn" onClick={onNavigatePools}>
            {pick('查看账号池 & 卡池 →', 'View Accounts & GPUs →')}
          </button>
        </div>
      </div>

      {/* Security Boundary Note */}
      <div className="hub-security-note">
        <strong>{pick('🔒 零泄漏本地凭据保险库', '🔒 Zero-Leak Local Credential Vault')}</strong>
        <span>
          {pick(
            '所有 HuggingFace Access Token 仅保存在本机 hub-secrets.json（0600 权限），永不进入大模型上下文或日志；Agent 调用 colab_exec / colab-run.mjs 拉取 gated/private 模型权重时，插件会在后台直接注入到远端 Colab 容器并自动脱敏输出。',
            'HuggingFace tokens are stored strictly in local hub-secrets.json (mode 0600) and are never sent to the LLM context. During colab_exec or zero-token colab-run.mjs execution, the server injects them silently into the Colab runtime and scrubs any accidental stdout echoes.'
          )}
        </span>
      </div>

      {notice && (
        <div className={`hub-notice ${notice.kind === 'err' ? 'err' : 'ok'}`}>
          <span>{notice.text}</span>
          <button
            type="button"
            className="btn"
            style={{ height: 22, padding: '0 8px', fontSize: 11 }}
            onClick={() => setNotice(null)}
          >
            ✕
          </button>
        </div>
      )}

      {/* Multi-Token Vault Section */}
      <section className="panel hub-card">
        <div className="panel-head">
          <div className="panel-title">
            <span>{pick('🤗 HuggingFace Token 凭据库', '🤗 HuggingFace Token Vault')}</span>
            <span className="panel-sub">
              {pick('支持多账号/多项目 Token 独立管理与切换', 'Manage multiple named profiles & switch default')}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn"
              onClick={() => void mcpClient.openExternalUrl('https://huggingface.co/settings/tokens')}
            >
              {pick('前往 HF 创建 Token ↗', 'Create HF Token ↗')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!hostConnected}
              onClick={openCreateForm}
            >
              {pick('+ 新增 Token', '+ Add Token')}
            </button>
          </div>
        </div>

        {formOpen && (
          <form className="hub-form-panel" onSubmit={(e) => void handleSaveToken(e)}>
            <div className="hub-form-head">
              <strong>
                {editingId
                  ? pick('编辑 HuggingFace 凭据', 'Edit HuggingFace Profile')
                  : pick('添加新的 HuggingFace Token', 'Add New HuggingFace Token')}
              </strong>
            </div>

            <div className="hub-form-grid">
              <label className="hub-field">
                <span>{pick('凭据名称 (Label) *', 'Profile Label *')}</span>
                <input
                  type="text"
                  className="input"
                  value={formLabel}
                  onChange={(e) => setFormLabel(e.target.value)}
                  placeholder={pick('例如：主力只读 / Llama-3 组织号', 'e.g. Primary Read / Org Access')}
                  required
                />
              </label>

              <label className="hub-field">
                <span>
                  {editingId
                    ? pick('Access Token（留空保持原 Token 不变）', 'Access Token (leave blank to keep unchanged)')
                    : pick('Access Token (hf_...) *', 'Access Token (hf_...) *')}
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    type={showSecretInput ? 'text' : 'password'}
                    className="input"
                    style={{ flex: 1 }}
                    value={formToken}
                    onChange={(e) => setFormToken(e.target.value)}
                    placeholder={editingId ? pick('输入新 Token 以替换…', 'Paste new token to replace…') : 'hf_xxxxxxxx...'}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setShowSecretInput((v) => !v)}
                  >
                    {showSecretInput ? pick('隐藏', 'Hide') : pick('显示', 'Show')}
                  </button>
                </div>
              </label>

              <label className="hub-field">
                <span>{pick('用途备注（可选）', 'Note (Optional)')}</span>
                <input
                  type="text"
                  className="input"
                  value={formNote}
                  onChange={(e) => setFormNote(e.target.value)}
                  placeholder={pick('例如：仅用于下载 gated 模型权重', 'e.g. Gated model weight pulls')}
                />
              </label>
            </div>

            <div className="hub-form-checks">
              <label className="hub-check">
                <input
                  type="checkbox"
                  checked={formDefault}
                  onChange={(e) => setFormDefault(e.target.checked)}
                />
                <span>{pick('设为默认注入凭据', 'Set as default profile')}</span>
              </label>
              {(!editingId || formToken.trim().length > 0) && (
                <label className="hub-check">
                  <input
                    type="checkbox"
                    checked={formVerifyNow}
                    onChange={(e) => setFormVerifyNow(e.target.checked)}
                  />
                  <span>{pick('保存后立即联网校验 (whoami-v2)', 'Verify immediately via HF whoami-v2')}</span>
                </label>
              )}
            </div>

            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setFormOpen(false);
                  setFormToken('');
                }}
              >
                {pick('取消', 'Cancel')}
              </button>
              <button type="submit" className="btn btn-primary" disabled={savingToken}>
                {savingToken ? pick('保存中…', 'Saving…') : pick('保存凭据', 'Save Profile')}
              </button>
            </div>
          </form>
        )}

        {tokens.length === 0 ? (
          <div className="empty-state">
            <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>
              {pick('暂未保存任何 HuggingFace Token', 'No HuggingFace Tokens Saved Yet')}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-3)', marginBottom: 10 }}>
              {pick(
                '添加 Read 或 Fine-grained Token 后，Agent 可直接在 Colab GPU 上拉取 Llama、Flux、Mistral 等受限权重。',
                'Add a Read or Fine-grained HF token so agents can pull gated models (Llama, Flux, Mistral) seamlessly on Colab GPUs.'
              )}
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!hostConnected}
              onClick={openCreateForm}
            >
              {pick('+ 添加第一个 Token', '+ Add First Token')}
            </button>
          </div>
        ) : (
          <div className="hub-token-grid">
            {tokens.map((tok) => (
              <div
                key={tok.id}
                className={`hub-token-card ${tok.isDefault ? 'is-default' : ''}`}
              >
                <div className="hub-token-top">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13 }}>{tok.label}</strong>
                    {tok.isDefault && (
                      <span className="badge ok">{pick('⭐ 默认', '⭐ Default')}</span>
                    )}
                    {tok.lastVerifyOk === true ? (
                      <span className="badge ok">
                        ✓ @{tok.username || 'verified'}
                        {tok.tokenType ? ` · ${tok.tokenType}` : ''}
                      </span>
                    ) : tok.lastVerifyOk === false ? (
                      <span className="badge crit" title={tok.lastVerifyError || ''}>
                        {pick('✗ 校验失败', '✗ Verify Failed')}
                      </span>
                    ) : (
                      <span className="badge run">{pick('未校验', 'Unverified')}</span>
                    )}
                  </div>
                  <code className="hub-masked-code tabular">{tok.maskedToken}</code>
                </div>

                <div className="hub-token-meta">
                  <span>id: <code>{tok.id}</code></span>
                  {tok.fullname && <span>· {tok.fullname}</span>}
                  {tok.note && <span>· {tok.note}</span>}
                  {tok.lastVerifiedAt && (
                    <span>
                      · {pick('校验于', 'Checked')} {formatShortTime(tok.lastVerifiedAt)}
                    </span>
                  )}
                </div>

                {tok.lastVerifyOk === false && tok.lastVerifyError && (
                  <div className="hub-token-err">{tok.lastVerifyError}</div>
                )}

                <div className="hub-token-actions">
                  <button
                    type="button"
                    className="btn"
                    disabled={verifyingId === tok.id || !hostConnected}
                    onClick={() => void handleVerifyToken(tok)}
                  >
                    {verifyingId === tok.id ? pick('校验中…', 'Verifying…') : pick('🔍 校验', '🔍 Verify')}
                  </button>
                  {!tok.isDefault && (
                    <button
                      type="button"
                      className="btn"
                      disabled={!hostConnected}
                      onClick={() => void handleSetDefault(tok)}
                    >
                      {pick('⭐ 设为默认', '⭐ Set Default')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    disabled={!hostConnected}
                    onClick={() => openEditForm(tok)}
                  >
                    {pick('✎ 编辑', '✎ Edit')}
                  </button>
                  <button
                    type="button"
                    className={`btn ${confirmDeleteId === tok.id ? 'btn-danger' : 'btn-danger-outline'}`}
                    disabled={deletingId === tok.id || !hostConnected}
                    onClick={() => void handleDeleteToken(tok)}
                  >
                    {deletingId === tok.id
                      ? pick('删除中…', 'Deleting…')
                      : confirmDeleteId === tok.id
                        ? pick('确认删除?', 'Confirm?')
                        : pick('🗑 删除', '🗑 Delete')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Bottom 2-column grid: Injection Settings + Active GPU Sync */}
      <div className="hub-bottom-grid">
        <section className="panel hub-card">
          <div className="panel-head">
            <div className="panel-title">
              <span>{pick('⚙️ 拉取加速与自动注入策略', '⚙️ Pull & Auto-Injection Settings')}</span>
            </div>
          </div>

          <form className="hub-settings-form" onSubmit={(e) => void handleSaveSettings(e)}>
            <label className="hub-check">
              <input
                type="checkbox"
                checked={settingsDraft.autoInjectOnExec}
                onChange={(e) =>
                  setSettingsDraft((s) => ({ ...s, autoInjectOnExec: e.target.checked }))
                }
              />
              <div>
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                  {pick('执行前自动静默注入默认 HF Token', 'Auto-inject default HF token on exec')}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                  {pick(
                    '调用 colab_exec / colab-run.mjs 时自动写入远端 ~/.cache/huggingface/token (0600) 及 HF_TOKEN 环境变量',
                    'Automatically writes remote ~/.cache/huggingface/token (0600) and sets HF_TOKEN on execution'
                  )}
                </div>
              </div>
            </label>

            <label className="hub-check">
              <input
                type="checkbox"
                checked={settingsDraft.enableHfTransfer}
                onChange={(e) =>
                  setSettingsDraft((s) => ({ ...s, enableHfTransfer: e.target.checked }))
                }
              />
              <div>
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                  {pick('启用 HF_HUB_ENABLE_HF_TRANSFER=1', 'Enable HF_HUB_ENABLE_HF_TRANSFER=1')}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                  {pick(
                    '环境安装有 hf_transfer 时开启多线程满速拉取大权重',
                    'Enables fast parallel downloads when hf_transfer is installed in runtime'
                  )}
                </div>
              </div>
            </label>

            <label className="hub-field">
              <span>{pick('远端 HF_HOME 缓存目录', 'Remote HF_HOME Cache Directory')}</span>
              <input
                type="text"
                className="input"
                value={settingsDraft.hfHomeDir}
                onChange={(e) => setSettingsDraft((s) => ({ ...s, hfHomeDir: e.target.value }))}
                placeholder="/root/.cache/huggingface"
              />
            </label>

            <label className="hub-field">
              <span>{pick('自定义 HF_ENDPOINT 镜像（可选，留空走官方）', 'Custom HF_ENDPOINT Mirror (Optional)')}</span>
              <input
                type="text"
                className="input"
                value={settingsDraft.defaultMirrorEndpoint}
                onChange={(e) =>
                  setSettingsDraft((s) => ({ ...s, defaultMirrorEndpoint: e.target.value }))
                }
                placeholder={pick('留空使用 https://huggingface.co', 'Leave blank for https://huggingface.co')}
              />
            </label>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={savingSettings || !hostConnected}
              >
                {savingSettings ? pick('保存中…', 'Saving…') : pick('保存策略', 'Save Settings')}
              </button>
            </div>
          </form>
        </section>

        <section className="panel hub-card">
          <div className="panel-head">
            <div className="panel-title">
              <span>{pick('⚡ 运行中 GPU 凭据同步', '⚡ Active GPU Runtime Sync')}</span>
              <span className="badge tabular">{displayRuntimes.length}</span>
            </div>
          </div>

          <div className="hub-sync-bar">
            <select
              className="input"
              style={{ flex: 1, minWidth: 140 }}
              value={selectedSyncProfile}
              onChange={(e) => setSelectedSyncProfile(e.target.value)}
              disabled={tokens.length === 0}
            >
              <option value="">
                {defaultToken
                  ? pick(`使用默认 (${defaultToken.label})`, `Use Default (${defaultToken.label})`)
                  : pick('无可用 Token', 'No Tokens Available')}
              </option>
              {tokens.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label} ({t.maskedToken})
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-primary"
              disabled={tokens.length === 0 || displayRuntimes.length === 0 || syncingEndpoint !== null || !hostConnected}
              onClick={() => void handleSyncRuntime()}
            >
              {syncingEndpoint === '__ALL__'
                ? pick('同步中…', 'Syncing…')
                : pick('⚡ 同步到全部 GPU', '⚡ Sync All GPUs')}
            </button>
          </div>

          {displayRuntimes.length === 0 ? (
            <div className="empty-state" style={{ marginTop: 10 }}>
              <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
                {pick(
                  '当前没有活跃运行中的 GPU。认领显卡并首次执行 colab_exec 时，若开启自动注入将自动生效。',
                  'No active Colab GPUs right now. Claimed cards will receive credentials automatically on first colab_exec.'
                )}
              </div>
            </div>
          ) : (
            <div className="hub-runtime-list">
              {displayRuntimes.map((rt) => (
                <div key={rt.endpoint} className="hub-runtime-row">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 12.5 }}>{rt.sessionName}</strong>
                      <span className="badge">{rt.accelerator}</span>
                      {rt.synced ? (
                        <span className="badge ok">
                          {pick('✓ 已注入', '✓ Synced')}
                          {rt.hfInjectedAt ? ` (${formatShortTime(rt.hfInjectedAt)})` : ''}
                        </span>
                      ) : (
                        <span className="badge">{pick('待注入', 'Pending')}</span>
                      )}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 2 }}>
                      <code>{rt.endpoint}</code>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    disabled={tokens.length === 0 || syncingEndpoint !== null || !hostConnected}
                    onClick={() => void handleSyncRuntime(rt.endpoint)}
                  >
                    {syncingEndpoint === rt.endpoint
                      ? pick('注入中…', 'Syncing…')
                      : pick('⚡ 立即注入', '⚡ Sync')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </main>
  );
};
