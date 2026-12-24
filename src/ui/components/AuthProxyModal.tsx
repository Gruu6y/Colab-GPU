import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getCurrentLocale, useI18n } from '../lib/i18n';
import { mcpClient } from '../lib/mcp-client';
import { isLiveCheckForceableError } from '../lib/scheduler';
import type {
  AccountView,
  DiscoveredLegacyAccount,
  PluginConfig,
  PluginInstallMode,
  ProxyNodeConfig,
  ProxyNodeHealth,
  ProxyPoolSnapshot,
  ProxyPoolStrategy,
  UpdateCheckResult,
} from '../types';

export type SettingsModalTab = 'oauth' | 'import' | 'accounts' | 'proxy' | 'update';

export interface AccountModalFocus {
  accountId: string;
  mode: 'delete' | 'force-freeze';
  reason?: string;
}

interface AuthProxyModalProps {
  open: boolean;
  initialTab: SettingsModalTab;
  initialFocusAccount?: AccountModalFocus | null;
  config: PluginConfig;
  accounts: AccountView[];
  proxyPoolStatus?: ProxyPoolSnapshot | null;
  pluginVersion?: string;
  updateInfo?: UpdateCheckResult | null;
  updateChecking?: boolean;
  updateApplying?: boolean;
  updateReloading?: boolean;
  hotReloadSucceededVersion?: string | null;
  isRaceRunning?: boolean;
  onCheckUpdate?: (force?: boolean) => Promise<void> | void;
  onApplyUpdate?: (opts?: { force?: boolean }) => Promise<void> | void;
  onReloadServer?: (opts?: { force?: boolean }) => Promise<void> | void;
  onClose: () => void;
  onConfigUpdated: (next: PluginConfig) => void;
  onUpdateAccountNote: (accountId: string, note: string) => Promise<void> | void;
  onRenameAccount: (accountId: string, label: string) => Promise<void> | void;
  onToggleAutoMountDrive?: (accountId: string, enabled: boolean) => Promise<void> | void;
  onToggleFreezeAccount: (accountId: string, frozen: boolean, force?: boolean) => Promise<void> | void;
  onRemoveAccount: (accountId: string, force?: boolean) => Promise<void> | void;
  onAccountAdded: (msg: string) => void;
}

const STRATEGY_OPTIONS_ZH: Array<{ value: ProxyPoolStrategy; label: string }> = [
  { value: 'per_account', label: '按账号亲和（防关联推荐）' },
  { value: 'fastest', label: '最低延迟优先' },
  { value: 'round_robin', label: '轮询均衡' },
];

const STRATEGY_OPTIONS_EN: Array<{ value: ProxyPoolStrategy; label: string }> = [
  { value: 'per_account', label: 'Per-Account Affinity (Recommended)' },
  { value: 'fastest', label: 'Fastest Latency First' },
  { value: 'round_robin', label: 'Round Robin' },
];

const CONTROL_CHAR_RE = /[\s\u0000-\u001F\u007F]/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const PROXY_AUTH_MASK_RE = /(\/\/|^)([^/\s?#]+)@/g;
const NON_DIGIT_RE = /[^\d]/g;

function validateProxyUrlClient(
  raw: string
): { ok: true; normalized: string } | { ok: false; error: string } {
  const isEn = getCurrentLocale() === 'en';
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: isEn
        ? 'Proxy URL cannot be empty; use http:// or https:// (e.g. http://127.0.0.1:7897)'
        : '代理地址不能为空，请以 http:// 或 https:// 开头（例如 http://127.0.0.1:7897）',
    };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      error: isEn
        ? 'Proxy URL contains invalid whitespace or control characters'
        : '代理地址包含非法空白或控制字符，请检查输入',
    };
  }
  if (!URL_SCHEME_RE.test(trimmed)) {
    return {
      ok: false,
      error: isEn
        ? 'Missing URL scheme; only http:// or https:// is supported (cannot omit scheme)'
        : '代理地址缺少协议前缀，仅支持 http:// 或 https://（不能仅写 host:port）',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: isEn
        ? 'Invalid proxy URL; check hostname, port, or credentials (e.g. http://127.0.0.1:7897)'
        : '代理地址格式无效，请检查主机名、端口或认证信息（例如 http://127.0.0.1:7897）',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const scheme = parsed.protocol.replace(/:$/, '') || 'unknown';
    return {
      ok: false,
      error: isEn
        ? `Unsupported proxy protocol "${scheme}://"; only http:// or https:// is supported`
        : `不支持的代理协议 "${scheme}://"，仅支持 http:// 或 https://`,
    };
  }
  if (!parsed.hostname) {
    return {
      ok: false,
      error: isEn
        ? 'Proxy URL is missing a valid hostname (e.g. http://127.0.0.1:7897)'
        : '代理地址缺少有效主机名（例如 http://127.0.0.1:7897）',
    };
  }
  if (parsed.port === '0') {
    return {
      ok: false,
      error: isEn
        ? 'Invalid proxy port; port must be between 1 and 65535'
        : '代理端口号无效，端口必须在 1–65535 之间',
    };
  }
  const normalized =
    parsed.pathname === '/' && !parsed.search && !parsed.hash
      ? parsed.href.endsWith('/')
        ? parsed.href.slice(0, -1)
        : parsed.href
      : parsed.href;
  return { ok: true, normalized };
}

function maskProxyUrlClient(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (URL_SCHEME_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const hasAuth = Boolean(parsed.username || parsed.password);
      const suffix =
        parsed.pathname === '/' && !parsed.search && !parsed.hash
          ? ''
          : `${parsed.pathname}${parsed.search}${parsed.hash}`;
      if (!hasAuth) {
        return `${parsed.protocol}//${parsed.host}${suffix}`;
      }
      const auth = parsed.password ? '***:***' : '***';
      return `${parsed.protocol}//${auth}@${parsed.host}${suffix}`;
    } catch {
      // fall through
    }
  }
  return trimmed.replace(PROXY_AUTH_MASK_RE, '$1***@');
}

function defaultNodeNameFromUrl(url: string, fallbackIndex: number): string {
  const isEn = getCurrentLocale() === 'en';
  try {
    const parsed = new URL(url);
    return parsed.host || (isEn ? `Node ${fallbackIndex}` : `节点 ${fallbackIndex}`);
  } catch {
    return isEn ? `Node ${fallbackIndex}` : `节点 ${fallbackIndex}`;
  }
}

function makeNodeId(): string {
  return `proxy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function normalizePollChoice(sec: number | undefined): number {
  if (sec === 0) return 0;
  if (sec === undefined || sec === 10) return 30;
  return [15, 30, 60, 120].includes(sec) ? sec : Math.min(120, Math.max(15, Math.round(sec)));
}

function resolveNodeHealthBadge(
  node: Pick<ProxyNodeConfig, 'enabled'>,
  health: ProxyNodeHealth | undefined,
  isEn: boolean
): { cls: string; text: string; title?: string } {
  if (!node.enabled) {
    return { cls: 'muted', text: isEn ? 'Disabled' : '已停用' };
  }
  if (!health) {
    return { cls: 'muted', text: isEn ? 'Untested' : '未测速' };
  }
  const nowMs = Date.now();
  const cooldownMs = health.cooldownUntil ? Date.parse(health.cooldownUntil) : NaN;
  if (Number.isFinite(cooldownMs) && cooldownMs > nowMs) {
    const remSec = Math.max(1, Math.ceil((cooldownMs - nowMs) / 1000));
    return {
      cls: 'run',
      text: isEn ? 'Cooldown' : '熔断冷却中',
      title: isEn
        ? `Cooldown remaining ~${remSec}s${health.lastError ? ` · ${health.lastError}` : ''}`
        : `剩余冷却约 ${remSec}s${health.lastError ? ` · ${health.lastError}` : ''}`,
    };
  }
  if (!health.healthy && (health.lastCheckedAt || health.failureCount > 0 || health.lastError)) {
    return {
      cls: 'crit',
      text: isEn ? 'Failed' : '失败',
      title: health.lastError || (isEn ? 'Probe failed' : '探针连接失败'),
    };
  }
  if (health.healthy && typeof health.latencyMs === 'number' && Number.isFinite(health.latencyMs)) {
    return {
      cls: 'ok',
      text: isEn ? `Healthy ${Math.round(health.latencyMs)}ms` : `健康 ${Math.round(health.latencyMs)}ms`,
      title: health.lastCheckedAt
        ? `${isEn ? 'Last checked' : '最近测速'}: ${new Date(health.lastCheckedAt).toLocaleTimeString()}`
        : undefined,
    };
  }
  if (health.healthy && health.lastCheckedAt) {
    return { cls: 'ok', text: isEn ? 'Healthy' : '健康' };
  }
  return { cls: 'muted', text: isEn ? 'Untested' : '未测速' };
}

function formatInstallModeLabel(mode: PluginInstallMode | undefined, isEn: boolean): string {
  switch (mode) {
    case 'portable':
      return isEn ? 'Portable Bundle' : '便携版安装';
    case 'dev-link':
      return isEn ? 'Linked Dev Install' : '链接安装（可升级为便携版）';
    case 'source-checkout':
      return isEn ? 'Source Checkout' : '源码仓库模式';
    default:
      return isEn ? 'Unknown' : '未知模式';
  }
}

function formatByteSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '--';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export const AuthProxyModal: React.FC<AuthProxyModalProps> = ({
  open,
  initialTab,
  initialFocusAccount = null,
  config,
  accounts,
  proxyPoolStatus,
  pluginVersion,
  updateInfo = null,
  updateChecking = false,
  updateApplying = false,
  updateReloading = false,
  hotReloadSucceededVersion = null,
  isRaceRunning = false,
  onCheckUpdate,
  onApplyUpdate,
  onReloadServer,
  onClose,
  onConfigUpdated,
  onUpdateAccountNote,
  onRenameAccount,
  onToggleAutoMountDrive,
  onToggleFreezeAccount,
  onRemoveAccount,
  onAccountAdded,
}) => {
  const { isEn, pick } = useI18n();
  const isLoopbackConsole = mcpClient.isLoopbackConsole();
  const [tab, setTab] = useState<SettingsModalTab>(initialTab);
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  // OAuth tab state
  const [loginId, setLoginId] = useState('');
  const [authUrl, setAuthUrl] = useState('');
  const [authCode, setAuthCode] = useState('');
  const [acctLabel, setAcctLabel] = useState('');
  const [acctNote, setAcctNote] = useState('');

  // Account management tab state
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [labelDraft, setLabelDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [forceDeletePrompt, setForceDeletePrompt] = useState<{ accountId: string; reason: string } | null>(null);
  const [forceFreezePrompt, setForceFreezePrompt] = useState<{ accountId: string; reason: string } | null>(null);

  // Legacy import tab state
  const [legacyList, setLegacyList] = useState<DiscoveredLegacyAccount[]>([]);

  // Proxy pool & guardrail tab state
  const [proxyEnabled, setProxyEnabled] = useState(config.proxyEnabled);
  const [proxyStrategy, setProxyStrategy] = useState<ProxyPoolStrategy>(
    config.proxyPoolStrategy || 'per_account'
  );
  const [proxyNodes, setProxyNodes] = useState<ProxyNodeConfig[]>(() =>
    Array.isArray(config.proxyPool) ? config.proxyPool.map((n) => ({ ...n })) : []
  );
  const [proxyUrl, setProxyUrl] = useState(config.proxyUrl);
  const [newNodeName, setNewNodeName] = useState('');
  const [newNodeUrl, setNewNodeUrl] = useState('');
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState('');
  const [proxyInlineMsg, setProxyInlineMsg] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);
  const [probingPool, setProbingPool] = useState(false);
  const [probedPool, setProbedPool] = useState<ProxyPoolSnapshot | null>(null);
  const [idleMinsDraft, setIdleMinsDraft] = useState(() => String(config.idleAlertMinutes ?? 15));
  const [pollSec, setPollSec] = useState(() => normalizePollChoice(config.pollIntervalSec));
  const [defaultKeepAlive, setDefaultKeepAlive] = useState<boolean>(config.defaultKeepAlive ?? true);
  const [persistentKeepAlive, setPersistentKeepAlive] = useState<boolean>(
    config.persistentKeepAlive ?? true
  );
  const [kernelKeepAlive, setKernelKeepAlive] = useState<boolean>(config.kernelKeepAlive ?? true);
  const [raceNotifyDesktop, setRaceNotifyDesktop] = useState<boolean>(
    config.raceNotifyDesktop ?? true
  );
  const [raceNotifySound, setRaceNotifySound] = useState<boolean>(
    config.raceNotifySound ?? true
  );
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      setTab(initialTab);
      setErrMsg(null);
      setProxyInlineMsg(null);
      setProbedPool(null);
      setRenamingId(null);
      setForceDeletePrompt(null);
      if (initialFocusAccount?.mode === 'delete') {
        setConfirmDeleteId(initialFocusAccount.accountId);
        setForceFreezePrompt(null);
      } else if (initialFocusAccount?.mode === 'force-freeze') {
        setConfirmDeleteId(null);
        setForceFreezePrompt({
          accountId: initialFocusAccount.accountId,
          reason: initialFocusAccount.reason || '',
        });
      } else {
        setConfirmDeleteId(null);
        setForceFreezePrompt(null);
      }
      setBulkOpen(false);
      setBulkText('');
      setNewNodeName('');
      setNewNodeUrl('');
      setProxyEnabled(config.proxyEnabled);
      setProxyStrategy(config.proxyPoolStrategy || 'per_account');
      setProxyNodes(Array.isArray(config.proxyPool) ? config.proxyPool.map((n) => ({ ...n })) : []);
      setProxyUrl(config.proxyUrl);
      setIdleMinsDraft(String(config.idleAlertMinutes ?? 15));
      setPollSec(normalizePollChoice(config.pollIntervalSec));
      setDefaultKeepAlive(config.defaultKeepAlive ?? true);
      setPersistentKeepAlive(config.persistentKeepAlive ?? true);
      setKernelKeepAlive(config.kernelKeepAlive ?? true);
      setRaceNotifyDesktop(config.raceNotifyDesktop ?? true);
      setRaceNotifySound(config.raceNotifySound ?? true);
      const nextDrafts: Record<string, string> = {};
      for (const a of accounts) {
        nextDrafts[a.id] = a.note || '';
      }
      setNoteDrafts(nextDrafts);
      return;
    }
    // Preserve in-progress edits while the modal stays open across background polls;
    // only initialize drafts for any newly appeared account.
    setNoteDrafts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const a of accounts) {
        if (!(a.id in next)) {
          next[a.id] = a.note || '';
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [open, initialTab, config, accounts]);

  useEffect(() => {
    if (!open || tab !== 'import') return;
    void scanLegacy();
  }, [open, tab]);

  useEffect(() => {
    if (!open || tab !== 'update') return;
    if (!updateInfo && !updateChecking && onCheckUpdate && mcpClient.isHostConnected()) {
      void onCheckUpdate(false);
    }
  }, [open, tab, updateInfo, updateChecking, onCheckUpdate]);

  // Escape key closes modal (cancelling inline rename/delete confirmation first)
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (busy || probingPool || updateApplying || updateReloading) return;
      if (renamingId) {
        e.preventDefault();
        setRenamingId(null);
        return;
      }
      if (forceFreezePrompt) {
        e.preventDefault();
        setForceFreezePrompt(null);
        return;
      }
      if (forceDeletePrompt) {
        e.preventDefault();
        setForceDeletePrompt(null);
        return;
      }
      if (confirmDeleteId) {
        e.preventDefault();
        setConfirmDeleteId(null);
        return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, busy, probingPool, updateApplying, updateReloading, renamingId, confirmDeleteId, forceDeletePrompt, forceFreezePrompt, onClose]);

  const effectivePoolSnapshot = probedPool || proxyPoolStatus || null;

  const healthIndex = useMemo(() => {
    const byId = new Map<string, ProxyNodeHealth>();
    const byMaskedUrl = new Map<string, ProxyNodeHealth>();
    for (const h of effectivePoolSnapshot?.nodes || []) {
      byId.set(h.id, h);
      byMaskedUrl.set(h.url, h);
    }
    return { byId, byMaskedUrl };
  }, [effectivePoolSnapshot]);

  const findHealthForNode = (node: ProxyNodeConfig): ProxyNodeHealth | undefined => {
    return (
      healthIndex.byId.get(node.id) ||
      healthIndex.byMaskedUrl.get(maskProxyUrlClient(node.url))
    );
  };

  if (!open) return null;

  const handleStartOAuth = async () => {
    setErrMsg(null);
    if (!mcpClient.isHostConnected()) {
      setErrMsg(
        isLoopbackConsole
          ? pick(
              '本地控制台会话未连接，请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开',
              'Local console session disconnected; re-open via colab_open_panel or run colab-run.mjs ui'
            )
          : pick(
              '尚未连接到 Antigravity 宿主，请在 Antigravity 全局面板打开后重连宿主',
              'Not connected to Antigravity host; open the Colab GPU panel inside Antigravity and reconnect'
            )
      );
      return;
    }
    setBusy(true);
    try {
      const res = await mcpClient.callTool<{ loginId: string; authUrl: string }>('app_oauth_start', {});
      setLoginId(res.loginId);
      setAuthUrl(res.authUrl);
      await mcpClient.openExternalUrl(res.authUrl);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteOAuth = async () => {
    setErrMsg(null);
    if (!mcpClient.isHostConnected()) {
      setErrMsg(
        isLoopbackConsole
          ? pick(
              '本地控制台会话未连接，请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开',
              'Local console session disconnected; re-open via colab_open_panel or run colab-run.mjs ui'
            )
          : pick(
              '尚未连接到 Antigravity 宿主，请在 Antigravity 全局面板打开后重连宿主',
              'Not connected to Antigravity host; open the Colab GPU panel inside Antigravity and reconnect'
            )
      );
      return;
    }
    if (!authCode.trim()) {
      setErrMsg(pick('请先粘贴 Google 页面显示的授权码', 'Paste the authorization code shown on Google first'));
      return;
    }
    setBusy(true);
    try {
      const res = await mcpClient.callTool<{ account: { label: string; email: string } }>(
        'app_oauth_complete',
        {
          loginId,
          code: authCode.trim(),
          label: acctLabel.trim() || undefined,
          note: acctNote.trim() || undefined,
        }
      );
      onAccountAdded(
        pick(
          `已登录 ${res.account.label} (${res.account.email})`,
          `Signed in ${res.account.label} (${res.account.email})`
        )
      );
      setAuthCode('');
      setAuthUrl('');
      setAcctNote('');
      onClose();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const scanLegacy = async () => {
    setErrMsg(null);
    if (!mcpClient.isHostConnected()) {
      setLegacyList([]);
      setErrMsg(
        isLoopbackConsole
          ? pick(
              '本地控制台会话未连接，请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开后再扫描本机 ~/.colab-accounts',
              'Local console session disconnected; re-open via colab_open_panel or run colab-run.mjs ui before scanning local ~/.colab-accounts'
            )
          : pick(
              '尚未连接到 Antigravity 宿主，连接后可自动扫描本机 ~/.colab-accounts',
              'Not connected to Antigravity host; connect first to scan local ~/.colab-accounts'
            )
      );
      return;
    }
    setBusy(true);
    try {
      const res = await mcpClient.callTool<{ discovered: DiscoveredLegacyAccount[] }>('app_legacy_scan', {});
      setLegacyList(res.discovered || []);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImportLegacy = async (item: DiscoveredLegacyAccount) => {
    setErrMsg(null);
    if (!mcpClient.isHostConnected()) {
      setErrMsg(
        isLoopbackConsole
          ? pick(
              '本地控制台会话未连接，请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开后再导入账号',
              'Local console session disconnected; re-open via colab_open_panel or run colab-run.mjs ui before importing'
            )
          : pick(
              '尚未连接到 Antigravity 宿主，请先重连宿主后再导入账号',
              'Not connected to Antigravity host; reconnect before importing'
            )
      );
      return;
    }
    setBusy(true);
    try {
      const res = await mcpClient.callTool<{ account: { label: string; email: string } }>(
        'app_legacy_import',
        { dirPath: item.dirPath }
      );
      onAccountAdded(
        pick(
          `已导入 ${res.account.label} (${res.account.email})`,
          `Imported ${res.account.label} (${res.account.email})`
        )
      );
      await scanLegacy();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveNote = async (accountId: string) => {
    setErrMsg(null);
    setBusy(true);
    const trimmed = (noteDrafts[accountId] ?? '').trim();
    try {
      await onUpdateAccountNote(accountId, trimmed);
      setNoteDrafts((prev) => ({ ...prev, [accountId]: trimmed }));
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCommitRename = async (accountId: string) => {
    const trimmed = labelDraft.trim();
    if (!trimmed) {
      setErrMsg(pick('账号别名不能为空', 'Account label cannot be empty'));
      return;
    }
    setErrMsg(null);
    setBusy(true);
    try {
      await onRenameAccount(accountId, trimmed);
      setRenamingId(null);
      setLabelDraft('');
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAutoMountDrive = async (accountId: string, nextValue: boolean) => {
    if (!onToggleAutoMountDrive) return;
    setErrMsg(null);
    setBusy(true);
    try {
      await onToggleAutoMountDrive(accountId, nextValue);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleFreeze = async (accountId: string, nextFrozen: boolean, force = false) => {
    setErrMsg(null);
    setConfirmDeleteId(null);
    setForceDeletePrompt(null);
    setBusy(true);
    try {
      await onToggleFreezeAccount(accountId, nextFrozen, force);
      setForceFreezePrompt(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (nextFrozen && !force && isLiveCheckForceableError(msg)) {
        setForceFreezePrompt({ accountId, reason: msg });
      } else {
        setErrMsg(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDeleteAccount = async (accountId: string, force = false) => {
    setErrMsg(null);
    setForceFreezePrompt(null);
    setBusy(true);
    try {
      await onRemoveAccount(accountId, force);
      setConfirmDeleteId(null);
      setForceDeletePrompt(null);
      if (renamingId === accountId) {
        setRenamingId(null);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!force && isLiveCheckForceableError(msg)) {
        setConfirmDeleteId(accountId);
        setForceDeletePrompt({ accountId, reason: msg });
      } else {
        setErrMsg(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleAddSingleNode = () => {
    setProxyInlineMsg(null);
    const check = validateProxyUrlClient(newNodeUrl);
    if (!check.ok) {
      setProxyInlineMsg({ kind: 'error', text: check.error });
      return;
    }
    if (proxyNodes.some((n) => {
      const existing = validateProxyUrlClient(n.url);
      return existing.ok ? existing.normalized === check.normalized : n.url.trim() === check.normalized;
    })) {
      setProxyInlineMsg({
        kind: 'error',
        text: pick(
          `代理池中已存在相同地址：${maskProxyUrlClient(check.normalized)}`,
          `Proxy pool already contains: ${maskProxyUrlClient(check.normalized)}`
        ),
      });
      return;
    }
    const name = newNodeName.trim() || defaultNodeNameFromUrl(check.normalized, proxyNodes.length + 1);
    const nextNode: ProxyNodeConfig = {
      id: makeNodeId(),
      name,
      url: check.normalized,
      enabled: true,
    };
    const nextList = [...proxyNodes, nextNode];
    setProxyNodes(nextList);
    if (!proxyUrl.trim() || proxyNodes.every((n) => !n.enabled)) {
      setProxyUrl(check.normalized);
    }
    setNewNodeName('');
    setNewNodeUrl('');
    setProxyInlineMsg({
      kind: 'info',
      text: pick(
        `已添加节点「${name}」，记得点击底部「保存配置」生效`,
        `Added node "${name}". Click "Save Settings" below to apply.`
      ),
    });
  };

  const handleBulkImport = () => {
    setProxyInlineMsg(null);
    const lines = bulkText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));

    if (lines.length === 0) {
      setProxyInlineMsg({
        kind: 'error',
        text: pick(
          '请先输入至少一行代理地址（每行一个 URL 或「名称|URL」）',
          'Enter at least one proxy line (URL or "Name|URL")'
        ),
      });
      return;
    }

    const existingNormalized = new Set(
      proxyNodes.map((n) => {
        const res = validateProxyUrlClient(n.url);
        return res.ok ? res.normalized : n.url.trim();
      })
    );

    const added: ProxyNodeConfig[] = [];
    const errors: string[] = [];
    let dupCount = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const pipeIdx = line.indexOf('|');
      let rawName = '';
      let rawUrl = line;
      if (pipeIdx > 0) {
        rawName = line.slice(0, pipeIdx).trim();
        rawUrl = line.slice(pipeIdx + 1).trim();
      }
      const check = validateProxyUrlClient(rawUrl);
      if (!check.ok) {
        errors.push(isEn ? `Line ${i + 1}: ${check.error}` : `第 ${i + 1} 行：${check.error}`);
        continue;
      }
      if (existingNormalized.has(check.normalized)) {
        dupCount += 1;
        continue;
      }
      existingNormalized.add(check.normalized);
      added.push({
        id: makeNodeId(),
        name: rawName || defaultNodeNameFromUrl(check.normalized, proxyNodes.length + added.length + 1),
        url: check.normalized,
        enabled: true,
      });
    }

    if (errors.length > 0) {
      setProxyInlineMsg({
        kind: 'error',
        text: isEn
          ? `Bulk import errors: ${errors.slice(0, 2).join('; ')}${errors.length > 2 ? ` (${errors.length} lines invalid)` : ''}`
          : `批量导入发现格式错误：${errors.slice(0, 2).join('；')}${errors.length > 2 ? `（共 ${errors.length} 行错误）` : ''}`,
      });
      return;
    }

    if (added.length === 0) {
      setProxyInlineMsg({
        kind: 'info',
        text:
          dupCount > 0
            ? pick(`全部 ${dupCount} 个地址已在代理池中，未重复添加`, `All ${dupCount} URL(s) already in pool`)
            : pick('未导入任何节点', 'No nodes imported'),
      });
      return;
    }

    const nextList = [...proxyNodes, ...added];
    setProxyNodes(nextList);
    const firstEnabled = nextList.find((n) => n.enabled);
    if (firstEnabled) {
      setProxyUrl(firstEnabled.url);
    }
    setBulkText('');
    setBulkOpen(false);
    setProxyInlineMsg({
      kind: 'info',
      text: isEn
        ? `Imported ${added.length} node(s)${dupCount > 0 ? ` (${dupCount} duplicate(s) skipped)` : ''}. Click "Save Settings" to apply.`
        : `已批量导入 ${added.length} 个节点${dupCount > 0 ? `（跳过 ${dupCount} 个重复）` : ''}，请点击「保存配置」生效`,
    });
  };

  const handleToggleNodeEnabled = (nodeId: string) => {
    setProxyInlineMsg(null);
    setProxyNodes((prev) => {
      const next = prev.map((n) => (n.id === nodeId ? { ...n, enabled: !n.enabled } : n));
      const firstEnabled = next.find((n) => n.enabled);
      if (firstEnabled) {
        setProxyUrl(firstEnabled.url);
      }
      return next;
    });
  };

  const handleDeleteNode = (nodeId: string) => {
    setProxyInlineMsg(null);
    setProxyNodes((prev) => {
      const next = prev.filter((n) => n.id !== nodeId);
      const firstEnabled = next.find((n) => n.enabled);
      if (firstEnabled) {
        setProxyUrl(firstEnabled.url);
      }
      return next;
    });
  };

  const handleTestProxyPool = async () => {
    setErrMsg(null);
    setProxyInlineMsg(null);

    const validatedNodes: ProxyNodeConfig[] = [];
    for (let i = 0; i < proxyNodes.length; i += 1) {
      const n = proxyNodes[i];
      const check = validateProxyUrlClient(n.url);
      if (!check.ok) {
        setProxyInlineMsg({
          kind: 'error',
          text: pick(
            `节点「${n.name || `#${i + 1}`}」地址无效：${check.error}`,
            `Node "${n.name || `#${i + 1}`}" invalid: ${check.error}`
          ),
        });
        return;
      }
      validatedNodes.push({ ...n, url: check.normalized });
    }

    const enabledPoolNodes = validatedNodes.filter((n) => n.enabled);
    let fallbackNormalized = '';
    if (enabledPoolNodes.length === 0) {
      if (validatedNodes.length > 0 && !proxyUrl.trim()) {
        setProxyInlineMsg({
          kind: 'error',
          text: pick(
            '代理池中暂无已启用节点，请先启用至少一个节点或填写备用代理地址',
            'No proxy nodes enabled; enable at least one node or set a fallback proxy URL'
          ),
        });
        return;
      }
      const fallbackCheck = validateProxyUrlClient(proxyUrl);
      if (!fallbackCheck.ok) {
        setProxyInlineMsg({ kind: 'error', text: fallbackCheck.error });
        return;
      }
      fallbackNormalized = fallbackCheck.normalized;
    } else {
      fallbackNormalized = enabledPoolNodes[0].url;
    }

    if (!mcpClient.isHostConnected()) {
      setProxyInlineMsg({
        kind: 'error',
        text: isLoopbackConsole
          ? pick(
              '本地控制台会话未连接，无法发起真实代理测速，请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开',
              'Local console session disconnected; re-open via colab_open_panel or run colab-run.mjs ui before probing proxies'
            )
          : pick(
              '尚未连接到 Antigravity 宿主，无法发起真实代理测速，请先重连宿主',
              'Not connected to Antigravity host; reconnect before probing proxies'
            ),
      });
      return;
    }

    setProbingPool(true);
    try {
      const result = await mcpClient.testProxyPool({
        proxyEnabled: true,
        proxyUrl: fallbackNormalized,
        proxyPool: enabledPoolNodes.length > 0 ? validatedNodes : [],
        proxyPoolStrategy: proxyStrategy,
      });
      setProbedPool(result);
      setProxyInlineMsg({
        kind: result.healthyCount > 0 ? 'info' : 'error',
        text:
          result.enabledCount === 0
            ? pick('未检测到可测速的启用节点', 'No enabled nodes detected to probe')
            : pick(
                `全池测速完成：${result.healthyCount}/${result.enabledCount} 个启用节点健康`,
                `Pool probe finished: ${result.healthyCount}/${result.enabledCount} enabled node(s) healthy`
              ),
      });
    } catch (err) {
      setProxyInlineMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProbingPool(false);
    }
  };

  const handleSaveConfig = async () => {
    setErrMsg(null);
    setProxyInlineMsg(null);

    // 1. Validate idle alert minutes draft cleanly
    const cleanIdleStr = idleMinsDraft.trim();
    const parsedIdle = Number(cleanIdleStr);
    if (!cleanIdleStr || !Number.isInteger(parsedIdle) || parsedIdle < 1 || parsedIdle > 180) {
      setErrMsg(
        pick(
          '低利用率空烧告警阈值请输入 1–180 之间的整数（分钟）',
          'Idle alert threshold must be an integer between 1 and 180 minutes'
        )
      );
      return;
    }

    // 2. Validate every node in proxyPool
    const validatedNodes: ProxyNodeConfig[] = [];
    const seenUrls = new Set<string>();
    for (let i = 0; i < proxyNodes.length; i += 1) {
      const node = proxyNodes[i];
      const check = validateProxyUrlClient(node.url);
      if (!check.ok) {
        setProxyInlineMsg({
          kind: 'error',
          text: pick(
            `节点「${node.name || `#${i + 1}`}」配置无效：${check.error}`,
            `Node "${node.name || `#${i + 1}`}" invalid: ${check.error}`
          ),
        });
        return;
      }
      if (seenUrls.has(check.normalized)) continue;
      seenUrls.add(check.normalized);
      validatedNodes.push({
        id: node.id || makeNodeId(),
        name: node.name.trim() || defaultNodeNameFromUrl(check.normalized, validatedNodes.length + 1),
        url: check.normalized,
        enabled: Boolean(node.enabled),
      });
    }

    // 3. Sync backward-compatible proxyUrl
    const firstEnabledNode = validatedNodes.find((n) => n.enabled);
    let syncedProxyUrl = '';
    if (firstEnabledNode) {
      syncedProxyUrl = firstEnabledNode.url;
    } else {
      const trimmedFallback = proxyUrl.trim();
      if (trimmedFallback) {
        const check = validateProxyUrlClient(trimmedFallback);
        if (!check.ok) {
          setProxyInlineMsg({ kind: 'error', text: check.error });
          return;
        }
        syncedProxyUrl = check.normalized;
      } else if (proxyEnabled) {
        setProxyInlineMsg({
          kind: 'error',
          text: pick(
            '已开启代理穿透，请至少启用一个代理池节点或填写有效的 HTTP/HTTPS 备用地址',
            'Proxy is enabled: enable at least one pool node or provide a valid HTTP/HTTPS fallback URL'
          ),
        });
        return;
      }
    }

    const next: PluginConfig = {
      ...config,
      proxyEnabled,
      proxyUrl: syncedProxyUrl,
      proxyPool: validatedNodes,
      proxyPoolStrategy: proxyStrategy,
      idleAlertMinutes: parsedIdle,
      pollIntervalSec: pollSec,
      defaultKeepAlive,
      persistentKeepAlive,
      kernelKeepAlive,
      raceNotifyDesktop,
      raceNotifySound,
    };

    if (!mcpClient.isHostConnected()) {
      setErrMsg(
        isLoopbackConsole
          ? pick(
              '本地控制台会话未连接，无法保存配置；请通过 colab_open_panel 或终端运行 colab-run.mjs ui 重新打开后再试',
              'Local console session disconnected; re-open via colab_open_panel or run colab-run.mjs ui before saving settings'
            )
          : pick(
              '尚未连接到 Antigravity 宿主，无法保存配置；请在 Antigravity 全局面板重连宿主后再试',
              'Not connected to Antigravity host; reconnect before saving settings'
            )
      );
      return;
    }

    setBusy(true);
    try {
      const res = await mcpClient.callTool<{ config: PluginConfig }>('app_set_config', {
        proxyEnabled: next.proxyEnabled,
        proxyUrl: next.proxyUrl,
        proxyPool: next.proxyPool,
        proxyPoolStrategy: next.proxyPoolStrategy,
        idleAlertMinutes: next.idleAlertMinutes,
        pollIntervalSec: next.pollIntervalSec,
        defaultKeepAlive: next.defaultKeepAlive,
        persistentKeepAlive: next.persistentKeepAlive,
        kernelKeepAlive: next.kernelKeepAlive,
        raceNotifyDesktop: next.raceNotifyDesktop,
        raceNotifySound: next.raceNotifySound,
      });
      onConfigUpdated(res.config);
      onAccountAdded(pick('配置已保存并立即生效', 'Settings saved and applied'));
      onClose();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const enabledPoolNodesCount = proxyNodes.filter((n) => n.enabled).length;
  const fallbackLegacyHealth =
    enabledPoolNodesCount === 0
      ? healthIndex.byId.get('legacy-default') ||
        (proxyUrl.trim() ? healthIndex.byMaskedUrl.get(maskProxyUrlClient(proxyUrl)) : undefined)
      : undefined;
  const strategyOptions = isEn ? STRATEGY_OPTIONS_EN : STRATEGY_OPTIONS_ZH;

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!busy && !probingPool && !updateApplying && !updateReloading) onClose();
      }}
    >
      <div
        className="modal-card modal-card-wide"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-head" style={{ marginBottom: 0 }}>
          <div className="panel-title" style={{ fontSize: 14 }}>
            {pick('账号登录 · 账号管理 · 代理池 · 插件更新', 'Google OAuth · Accounts · Proxy Pool · Updates')}
          </div>
          <button
            type="button"
            className="btn"
            disabled={busy || probingPool || updateApplying || updateReloading}
            onClick={onClose}
          >
            {pick('✕ 关闭', '✕ Close')}
          </button>
        </div>

        <div className="tabs" style={{ flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`tab-btn ${tab === 'oauth' ? 'active' : ''}`}
            onClick={() => setTab('oauth')}
          >
            {pick('一键登录', 'Google OAuth')}
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'import' ? 'active' : ''}`}
            onClick={() => setTab('import')}
          >
            {pick('导入本机', 'Import Local')}
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'accounts' ? 'active' : ''}`}
            onClick={() => setTab('accounts')}
          >
            {pick('账号管理', 'Accounts')}
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'proxy' ? 'active' : ''}`}
            onClick={() => setTab('proxy')}
          >
            {pick('代理池与护栏', 'Proxy Pool & Guardrails')}
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'update' ? 'active' : ''}`}
            onClick={() => setTab('update')}
          >
            <span>{pick('⬆ 插件更新', '⬆ Updates')}</span>
            {(updateInfo?.updateAvailable || updateInfo?.restartRequired) && (
              <span className={`tab-dot ${updateInfo?.restartRequired ? 'ok' : ''}`} />
            )}
          </button>
        </div>

        {errMsg && (
          <div className="badge crit" style={{ padding: '6px 10px', borderRadius: 6, whiteSpace: 'normal' }} role="alert">
            {errMsg}
          </div>
        )}

        {tab === 'oauth' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={handleStartOAuth}>
                {pick('1. 生成并打开 Google 授权页', '1. Generate & Open Google Auth Page')}
              </button>
              {authUrl && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => void mcpClient.openExternalUrl(authUrl)}
                >
                  {pick('再次打开链接', 'Open Link Again')}
                </button>
              )}
            </div>

            {authUrl && (
              <div className="field">
                <label>{pick('授权链接（若浏览器未自动弹出可手动复制）', 'Authorization URL (copy manually if browser did not open)')}</label>
                <input
                  className="input mono"
                  readOnly
                  value={authUrl}
                  onFocus={(e) => e.currentTarget.select()}
                />
              </div>
            )}

            <div className="field">
              <label>{pick('2. 粘贴浏览器页面显示的授权码', '2. Paste the authorization code from Google')}</label>
              <input
                className="input mono"
                value={authCode}
                onChange={(e) => setAuthCode(e.target.value)}
                placeholder="4/0A..."
              />
            </div>

            <div className="form-grid" style={{ marginTop: 0 }}>
              <div className="field">
                <label>{pick('账号别名（选填）', 'Account Label (optional)')}</label>
                <input
                  className="input"
                  value={acctLabel}
                  onChange={(e) => setAcctLabel(e.target.value)}
                  placeholder={pick('默认取邮箱前缀', 'Defaults to email prefix')}
                />
              </div>
              <div className="field">
                <label>{pick('备注（选填）', 'Note (optional)')}</label>
                <input
                  className="input"
                  value={acctNote}
                  onChange={(e) => setAcctNote(e.target.value)}
                  placeholder={pick('例如：主力号 / 仅跑大模型', 'e.g. Primary pool / High-VRAM only')}
                />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={handleCompleteOAuth}>
                {pick('完成登录并验证余额', 'Complete Sign-In & Verify Balance')}
              </button>
            </div>
          </div>
        )}

        {tab === 'import' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                {pick('扫描 ', 'Scanning ')}
                <span className="mono">~/.colab-accounts</span> / <span className="mono">~/.colab-cinema</span>
              </span>
              <button type="button" className="btn" onClick={() => void scanLegacy()} disabled={busy}>
                {pick('重新扫描', 'Rescan')}
              </button>
            </div>

            {legacyList.length === 0 ? (
              <div className="empty-state" style={{ padding: 14 }}>
                {pick('未扫描到本机 ADC 账号目录', 'No local ADC account directories found')}
              </div>
            ) : (
              <div className="account-list">
                {legacyList.map((item) => (
                  <div
                    key={item.dirPath}
                    className="acct-card"
                    style={{ cursor: 'default', flexDirection: 'row', alignItems: 'center' }}
                  >
                    <div className="acct-main">
                      <div className="acct-name-row">
                        <span>{item.idHint}</span>
                        {item.isReserved && <span className="badge run">{pick('备用目录', 'Reserved')}</span>}
                        {item.activeSessionNames.length > 0 && (
                          <span className="badge race">sessions: {item.activeSessionNames.join(', ')}</span>
                        )}
                      </div>
                      <div className="acct-email mono">{item.dirPath}</div>
                    </div>
                    <button
                      type="button"
                      className={`btn ${item.alreadyImported ? '' : 'btn-primary'}`}
                      disabled={busy}
                      onClick={() => void handleImportLegacy(item)}
                    >
                      {item.alreadyImported ? pick('同步重导', 'Re-sync') : pick('一键导入', 'Import')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'accounts' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            {accounts.length === 0 ? (
              <div className="empty-state" style={{ padding: 14 }}>
                {pick('暂无已连接账号，请先登录或导入', 'No connected accounts yet — sign in or import first')}
              </div>
            ) : (
              <div className="account-list">
                {accounts.map((acct) => {
                  const gpus = acct.eligibleGpus || acct.ccu?.eligibleGpus || [];
                  const isFrozen = Boolean(acct.frozen || acct.syncState === 'frozen');
                  const noteDraft = noteDrafts[acct.id] ?? acct.note ?? '';
                  const isRenaming = renamingId === acct.id;
                  const isConfirmingDelete = confirmDeleteId === acct.id;
                  const isForceDelete = forceDeletePrompt?.accountId === acct.id;
                  const isForceFreeze = forceFreezePrompt?.accountId === acct.id;
                  const displayTier = acct.tierTag || acct.detectedTier;
                  const isAutoDetectedTier = !acct.tierTag && Boolean(acct.detectedTier);

                  return (
                    <div key={acct.id} className={`acct-card acct-manage-card ${isFrozen ? 'frozen' : ''}`}>
                      <div className="acct-manage-head">
                        <div className="acct-main" style={{ flex: 1 }}>
                          <div className="acct-name-row" style={{ flexWrap: 'wrap' }}>
                            <strong>{acct.label}</strong>
                            {displayTier && (
                              <span
                                className={displayTier === 'Free' ? 'badge' : 'badge race'}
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
                                    ? `${pick('已冻结于', 'Frozen at')} ${acct.frozenAt.slice(0, 10)}`
                                    : pick('凭据已冻结，暂停同步与抢卡', 'Credentials frozen; sync & racing paused')
                                }
                              >
                                {pick('❄ 已冻结', '❄ Frozen')}
                              </span>
                            ) : (
                              <span className="badge tabular">
                                {acct.ccu ? `${Number(acct.ccu.currentBalance || 0).toFixed(1)} CU` : '--'}
                              </span>
                            )}
                            <span className="badge">
                              {acct.source === 'oauth' ? 'OAuth' : pick('本地导入', 'Imported')}
                            </span>
                            {!isFrozen && acct.lockedByActiveGpu && (
                              <span
                                className="badge run"
                                title={pick(
                                  '该账号有活跃 GPU 运行中，已锁定禁止冻结或删除，请先停机',
                                  'Account has active running GPUs; stop all runtimes before freezing or removing'
                                )}
                              >
                                {pick('🔒 活跃卡锁定', '🔒 Active GPU Lock')}
                              </span>
                            )}
                          </div>
                          <div className="acct-email">
                            {acct.email}
                            {!isFrozen && gpus.length > 0 ? ` · ${gpus.join('/')}` : ''}
                            {isFrozen ? ` · ${pick('已暂停自动同步、抢卡与 Agent 调用', 'Sync, racing & Agent use paused')}` : ''}
                          </div>
                        </div>

                        <div className="acct-manage-actions">
                          <button
                            type="button"
                            className="btn"
                            style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                            disabled={busy}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              setForceDeletePrompt(null);
                              setForceFreezePrompt(null);
                              if (isRenaming) {
                                setRenamingId(null);
                              } else {
                                setRenamingId(acct.id);
                                setLabelDraft(acct.label);
                              }
                            }}
                          >
                            {isRenaming ? pick('取消改名', 'Cancel') : pick('改名', 'Rename')}
                          </button>
                          <button
                            type="button"
                            className="btn"
                            style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                            disabled={busy || (!isFrozen && acct.lockedByActiveGpu)}
                            title={
                              isFrozen
                                ? pick(`解冻凭据 ${acct.label}（恢复同步与抢卡）`, `Unfreeze ${acct.label}`)
                                : acct.lockedByActiveGpu
                                  ? pick('该账号仍有活跃 GPU 运行中，请先停机再冻结', 'Stop active GPUs before freezing')
                                  : pick(`冻结凭据 ${acct.label}（保留凭据并暂停使用）`, `Freeze ${acct.label} (keep credentials, pause usage)`)
                            }
                            onClick={() => void handleToggleFreeze(acct.id, !isFrozen)}
                          >
                            {isFrozen ? pick('☀ 解冻', '☀ Unfreeze') : pick('❄ 冻结', '❄ Freeze')}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger-outline"
                            style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                            disabled={busy || (!isFrozen && acct.lockedByActiveGpu)}
                            title={
                              !isFrozen && acct.lockedByActiveGpu
                                ? pick('该账号仍有活跃 GPU 运行中，请先停机再删除', 'Stop active GPUs before removing this account')
                                : pick(`删除账号 ${acct.label}`, `Remove account ${acct.label}`)
                            }
                            onClick={() => {
                              setRenamingId(null);
                              setForceFreezePrompt(null);
                              setForceDeletePrompt(null);
                              setConfirmDeleteId(isConfirmingDelete ? null : acct.id);
                            }}
                          >
                            {pick('删除', 'Remove')}
                          </button>
                        </div>
                      </div>

                      {isRenaming && (
                        <div className="acct-inline-row">
                          <input
                            className="input"
                            style={{ height: 28, fontSize: 12, flex: 1 }}
                            value={labelDraft}
                            autoFocus
                            placeholder={pick('输入新的账号别名', 'Enter new account label')}
                            onChange={(e) => setLabelDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleCommitRename(acct.id);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-primary"
                            style={{ height: 28 }}
                            disabled={busy || !labelDraft.trim()}
                            onClick={() => void handleCommitRename(acct.id)}
                          >
                            {pick('保存名称', 'Save Name')}
                          </button>
                          <button
                            type="button"
                            className="btn"
                            style={{ height: 28 }}
                            disabled={busy}
                            onClick={() => setRenamingId(null)}
                          >
                            {pick('取消', 'Cancel')}
                          </button>
                        </div>
                      )}

                      {isForceFreeze && !isFrozen && !acct.lockedByActiveGpu && (
                        <div className="acct-warn-confirm" role="alert">
                          <span>
                            {isEn ? (
                              <>
                                Could not verify active GPUs for <strong>{acct.label}</strong> ({forceFreezePrompt.reason}). Force-freeze this credential anyway?
                              </>
                            ) : (
                              <>
                                无法联机核验 <strong>{acct.label}</strong> 是否有在跑 GPU（{forceFreezePrompt.reason}）。若确认已无活跃卡，可强制冻结：
                              </>
                            )}
                          </span>
                          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                            <button
                              type="button"
                              className="btn btn-primary"
                              style={{ height: 24, fontSize: 11.5 }}
                              disabled={busy}
                              onClick={() => void handleToggleFreeze(acct.id, true, true)}
                            >
                              {pick('确认强制冻结', 'Force Freeze')}
                            </button>
                            <button
                              type="button"
                              className="btn"
                              style={{ height: 24, fontSize: 11.5 }}
                              disabled={busy}
                              onClick={() => setForceFreezePrompt(null)}
                            >
                              {pick('取消', 'Cancel')}
                            </button>
                          </div>
                        </div>
                      )}

                      {isConfirmingDelete && (isFrozen || !acct.lockedByActiveGpu) && (
                        <div className="acct-delete-confirm" role="alert">
                          {isForceDelete ? (
                            <>
                              <span>
                                {isEn ? (
                                  <>
                                    Live GPU check failed for <strong>{acct.label}</strong> ({forceDeletePrompt.reason}). If tokens are expired/revoked and no GPUs are running, force-remove local credentials?
                                  </>
                                ) : (
                                  <>
                                    无法联机核验 <strong>{acct.label}</strong> 活跃卡（{forceDeletePrompt.reason}）。若凭据已失效且确认无在跑 GPU，可执行强制删除：
                                  </>
                                )}
                              </span>
                              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                                <button
                                  type="button"
                                  className="btn btn-danger"
                                  style={{ height: 24, fontSize: 11.5 }}
                                  disabled={busy}
                                  onClick={() => void handleConfirmDeleteAccount(acct.id, true)}
                                >
                                  {pick('强制删除凭据', 'Force Remove')}
                                </button>
                                <button
                                  type="button"
                                  className="btn"
                                  style={{ height: 24, fontSize: 11.5 }}
                                  disabled={busy}
                                  onClick={() => {
                                    setForceDeletePrompt(null);
                                    setConfirmDeleteId(null);
                                  }}
                                >
                                  {pick('取消', 'Cancel')}
                                </button>
                              </div>
                            </>
                          ) : (
                            <>
                              <span>
                                {isEn ? (
                                  <>
                                    Remove credentials for <strong>{acct.label}</strong>? Only local plugin credentials are removed; your Google account{acct.hasLegacyLink ? ' and ~/.colab-accounts' : ''} are unaffected.
                                  </>
                                ) : (
                                  <>
                                    确认删除 <strong>{acct.label}</strong> 的本地凭据？仅移除本插件存储的凭据{acct.hasLegacyLink ? '（不删除 ~/.colab-accounts 原目录）' : ''}，不会影响 Google 云端账户。
                                  </>
                                )}
                              </span>
                              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                                <button
                                  type="button"
                                  className="btn btn-danger"
                                  style={{ height: 24, fontSize: 11.5 }}
                                  disabled={busy}
                                  onClick={() => void handleConfirmDeleteAccount(acct.id, false)}
                                >
                                  {pick('确认删除', 'Confirm Remove')}
                                </button>
                                <button
                                  type="button"
                                  className="btn"
                                  style={{ height: 24, fontSize: 11.5 }}
                                  disabled={busy}
                                  onClick={() => {
                                    setForceDeletePrompt(null);
                                    setConfirmDeleteId(null);
                                  }}
                                >
                                  {pick('取消', 'Cancel')}
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      )}

                      {onToggleAutoMountDrive && (
                        <div className="acct-drive-pref-row">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={Boolean(acct.autoMountDrive)}
                            className="switch"
                            disabled={busy || isFrozen}
                            title={
                              isFrozen
                                ? pick(
                                    '账号已冻结，解冻后可调整自动挂载设置',
                                    'Account is frozen; unfreeze to change auto-mount'
                                  )
                                : pick(
                                    '开启后，该账号每次新抢到 GPU 时将在后台静默挂载其原生 Google Drive（/content/drive）。仅对已完成首次授权的账号生效，未授权账号会安全跳过且不阻塞内核。',
                                    'When enabled, newly acquired GPUs on this account silently mount its Google Drive (/content/drive) in the background. Applies to previously authorized accounts only; unauthorized accounts skip cleanly without blocking the kernel.'
                                  )
                            }
                            onClick={() =>
                              void handleToggleAutoMountDrive(acct.id, !acct.autoMountDrive)
                            }
                          >
                            <span className={`switch-track ${acct.autoMountDrive ? 'on' : ''}`}>
                              <span className="switch-thumb" />
                            </span>
                            <span>
                              {pick('📁 开卡自动静默挂载 Drive ', '📁 Auto-Mount Drive on Startup ')}
                              <strong>{acct.autoMountDrive ? 'ON' : 'OFF'}</strong>
                            </span>
                          </button>
                          <span className="acct-drive-pref-hint">
                            {pick('仅对已完成首次授权的账号生效', 'Authorized accounts only')}
                          </span>
                        </div>
                      )}

                      <div className="acct-inline-row">
                        <input
                          className="input"
                          style={{ height: 28, fontSize: 12, flex: 1 }}
                          value={noteDraft}
                          placeholder={pick('输入个人备注（留空清除）', 'Enter account note (blank to clear)')}
                          onChange={(e) =>
                            setNoteDrafts((prev) => ({ ...prev, [acct.id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleSaveNote(acct.id);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn btn-primary"
                          style={{ height: 28 }}
                          disabled={busy}
                          onClick={() => void handleSaveNote(acct.id)}
                        >
                          {pick('保存备注', 'Save Note')}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'proxy' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="proxy-master-row">
              <button
                type="button"
                role="switch"
                aria-checked={proxyEnabled}
                className="switch"
                onClick={() => setProxyEnabled((v) => !v)}
              >
                <span className={`switch-track ${proxyEnabled ? 'on' : ''}`}>
                  <span className="switch-thumb" />
                </span>
                <span>
                  {pick(
                    '启用代理穿透与多节点代理池（防 Windows 超时 & 多号防关联）',
                    'Enable Multi-Exit Proxy Pool Routing (isolate per-account egress IPs)'
                  )}
                </span>
              </button>
            </div>

            <div className="proxy-toolbar">
              <div className="field" style={{ flex: '1 1 200px' }}>
                <label>{pick('调度策略', 'Routing Strategy')}</label>
                <select
                  className="select"
                  value={proxyStrategy}
                  onChange={(e) => setProxyStrategy(e.target.value as ProxyPoolStrategy)}
                >
                  {strategyOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || probingPool}
                  onClick={() => setBulkOpen((v) => !v)}
                >
                  {bulkOpen ? pick('收起批量导入', 'Hide Bulk Import') : pick('+ 批量导入', '+ Bulk Import')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || probingPool}
                  onClick={() => void handleTestProxyPool()}
                >
                  {probingPool ? pick('全池测速中…', 'Probing Pool…') : pick('⚡ 一键全池测速', '⚡ Probe All Nodes')}
                </button>
              </div>
            </div>

            {proxyInlineMsg && (
              <div
                className={`badge ${proxyInlineMsg.kind === 'error' ? 'crit' : 'ok'}`}
                style={{ padding: '6px 10px', borderRadius: 6, whiteSpace: 'normal' }}
                role={proxyInlineMsg.kind === 'error' ? 'alert' : 'status'}
              >
                {proxyInlineMsg.text}
              </div>
            )}

            {/* Proxy Node List */}
            <div className="field">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <label>
                  {isEn
                    ? `Proxy Pool Nodes (${enabledPoolNodesCount}/${proxyNodes.length} enabled)`
                    : `代理池节点列表（${enabledPoolNodesCount}/${proxyNodes.length} 已启用）`}
                </label>
                {effectivePoolSnapshot && proxyNodes.length > 0 && (
                  <span className="field-hint tabular">
                    {isEn
                      ? `Latest: ${effectivePoolSnapshot.healthyCount}/${effectivePoolSnapshot.enabledCount} healthy`
                      : `最近状态：${effectivePoolSnapshot.healthyCount}/${effectivePoolSnapshot.enabledCount} 健康`}
                  </span>
                )}
              </div>

              {proxyNodes.length === 0 ? (
                <div className="proxy-empty-hint">
                  {pick(
                    '暂未添加多节点代理池；可在下方添加单个/批量节点，或直接使用下方的单代理兼容地址。',
                    'No pool nodes added yet. Add nodes below or configure the fallback single proxy URL.'
                  )}
                </div>
              ) : (
                <div className="proxy-pool-list">
                  {proxyNodes.map((node) => {
                    const health = findHealthForNode(node);
                    const badge = resolveNodeHealthBadge(node, health, isEn);
                    const maskedUrl = maskProxyUrlClient(node.url);
                    return (
                      <div key={node.id} className={`proxy-node-row ${node.enabled ? '' : 'disabled'}`}>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={node.enabled}
                          aria-label={pick(`切换代理节点 ${node.name}`, `Toggle proxy node ${node.name}`)}
                          className="switch switch-compact"
                          onClick={() => handleToggleNodeEnabled(node.id)}
                        >
                          <span className={`switch-track ${node.enabled ? 'on' : ''}`}>
                            <span className="switch-thumb" />
                          </span>
                        </button>

                        <div className="proxy-node-main">
                          <div className="proxy-node-head">
                            <span className="proxy-node-name" title={node.name}>
                              {node.name}
                            </span>
                            <span className="proxy-node-url mono" title={maskedUrl}>
                              {maskedUrl}
                            </span>
                          </div>
                          {health?.lastError && !health.healthy && node.enabled && (
                            <div className="proxy-node-error" title={health.lastError}>
                              {health.lastError}
                            </div>
                          )}
                        </div>

                        <div className="proxy-node-meta">
                          <span className={`badge ${badge.cls} tabular`} title={badge.title}>
                            {badge.text}
                          </span>
                          {health && health.rateLimit429Count > 0 && (
                            <span
                              className="badge run tabular"
                              title={
                                isEn
                                  ? `429 rate-limited ${health.rateLimit429Count} time(s)`
                                  : `该节点累计触发 ${health.rateLimit429Count} 次 429 限流`
                              }
                            >
                              429 ×{health.rateLimit429Count}
                            </span>
                          )}
                          <button
                            type="button"
                            className="btn btn-danger-outline"
                            style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                            disabled={busy || probingPool}
                            title={pick(`删除节点 ${node.name}`, `Delete node ${node.name}`)}
                            onClick={() => handleDeleteNode(node.id)}
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Add single node */}
              <div className="proxy-add-row">
                <input
                  className="input"
                  value={newNodeName}
                  onChange={(e) => setNewNodeName(e.target.value)}
                  placeholder={pick('节点名称（选填）', 'Node label (optional)')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddSingleNode();
                    }
                  }}
                />
                <input
                  className="input mono"
                  value={newNodeUrl}
                  onChange={(e) => setNewNodeUrl(e.target.value)}
                  placeholder={pick(
                    'http://127.0.0.1:7897 或 http://user:pass@host:port',
                    'http://127.0.0.1:7897 or http://user:pass@host:port'
                  )}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddSingleNode();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={busy || probingPool}
                  onClick={handleAddSingleNode}
                >
                  {pick('+ 添加节点', '+ Add Node')}
                </button>
              </div>

              {/* Bulk import box */}
              {bulkOpen && (
                <div className="proxy-bulk-box">
                  <label className="field-hint" style={{ marginBottom: 4, display: 'block' }}>
                    {pick(
                      '每行一个代理（支持纯 URL 或「名称|URL」，自动去重并校验 http:// / https://）：',
                      'One proxy per line (URL or "Name|URL"; deduplicated and validated as http:// or https://):'
                    )}
                  </label>
                  <textarea
                    className="proxy-textarea mono"
                    rows={4}
                    value={bulkText}
                    onChange={(e) => setBulkText(e.target.value)}
                    placeholder={
                      isEn
                        ? 'US-West-01|http://127.0.0.1:7897\nSG-Edge-02|http://127.0.0.1:7898\nhttp://user:pass@proxy.example.net:8080'
                        : '美西主节点|http://127.0.0.1:7897\n新加坡备用|http://127.0.0.1:7898\nhttp://user:pass@proxy.example.net:8080'
                    }
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 6 }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setBulkText('');
                        setBulkOpen(false);
                      }}
                    >
                      {pick('取消', 'Cancel')}
                    </button>
                    <button type="button" className="btn btn-primary" onClick={handleBulkImport}>
                      {pick('校验并导入节点', 'Validate & Import')}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Backward-compatible single proxyUrl fallback */}
            {enabledPoolNodesCount === 0 ? (
              <div className="field">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <label>
                    {pick(
                      '备用单代理地址（兼容旧配置，仅当代理池无启用节点时使用）',
                      'Fallback Single Proxy URL (used only when no pool nodes are enabled)'
                    )}
                  </label>
                  {fallbackLegacyHealth && (
                    <span
                      className={`badge ${resolveNodeHealthBadge({ enabled: true }, fallbackLegacyHealth, isEn).cls} tabular`}
                      title={resolveNodeHealthBadge({ enabled: true }, fallbackLegacyHealth, isEn).title}
                    >
                      {resolveNodeHealthBadge({ enabled: true }, fallbackLegacyHealth, isEn).text}
                    </span>
                  )}
                </div>
                <input
                  className="input mono"
                  value={proxyUrl}
                  onChange={(e) => setProxyUrl(e.target.value)}
                  placeholder="http://127.0.0.1:7897"
                />
              </div>
            ) : (
              <div className="field-hint">
                {pick('兼容回退地址已自动同步至首个启用节点：', 'Fallback URL synced to first enabled node: ')}
                <span className="mono">
                  {maskProxyUrlClient(proxyNodes.find((n) => n.enabled)?.url || '')}
                </span>
              </div>
            )}

            <div className="form-grid" style={{ marginTop: 0 }}>
              <div className="field">
                <label>{pick('自动刷新频率', 'Auto-Sync Interval')}</label>
                <select
                  className="select"
                  value={pollSec}
                  onChange={(e) => setPollSec(Number(e.target.value))}
                >
                  <option value={0}>{pick('仅手动刷新（推荐最省心）', 'Manual only (lowest noise)')}</option>
                  <option value={15}>{pick('每 15 秒', 'Every 15s')}</option>
                  <option value={30}>{pick('每 30 秒（推荐）', 'Every 30s (Recommended)')}</option>
                  <option value={60}>{pick('每 60 秒', 'Every 60s')}</option>
                  <option value={120}>{pick('每 120 秒', 'Every 120s')}</option>
                </select>
              </div>

              <div className="field">
                <label>{pick('低利用率空烧告警阈值 (分钟)', 'Idle-Burn Alert Threshold (minutes)')}</label>
                <input
                  type="text"
                  inputMode="numeric"
                  className="input tabular"
                  value={idleMinsDraft}
                  placeholder="15"
                  onChange={(e) => setIdleMinsDraft(e.target.value.replace(NON_DIGIT_RE, ''))}
                />
                <span className="field-hint">
                  {pick(
                    '有效范围 1–180 分钟（裸机空卡上限 10m；待用/保活下限 20–30m）',
                    'Valid range: 1–180 min (bare idle capped at 10m; ready/keepalive floor 20–30m)'
                  )}
                </span>
              </div>
            </div>

            <div className="field" style={{ gap: 6 }}>
              <button
                type="button"
                role="switch"
                aria-checked={defaultKeepAlive}
                className="switch"
                style={{ justifyContent: 'flex-start' }}
                onClick={() => setDefaultKeepAlive((v) => !v)}
              >
                <span className={`switch-track ${defaultKeepAlive ? 'on' : ''}`}>
                  <span className="switch-thumb" />
                </span>
                <span>
                  {pick(
                    '新卡 / 已知 GPU 默认开启 60s 后台保活',
                    'Auto-enable 60s background keep-alive for non-ghost GPUs'
                  )}
                </span>
              </button>
              <span className="field-hint">
                {pick(
                  '关闭面板后仍由 MCP 服务端持续发送 Colab TFE 保活心跳，防止约 90 分钟无交互回收；幽灵卡 [?] 默认不自动开启。',
                  'Sends Colab TFE keep-alive pings from the MCP server even when the panel is closed; ghost GPUs [?] stay OFF unless toggled manually.'
                )}
              </span>
            </div>

            <div className="field" style={{ gap: 6 }}>
              <button
                type="button"
                role="switch"
                aria-checked={persistentKeepAlive}
                className="switch"
                style={{ justifyContent: 'flex-start' }}
                onClick={() => setPersistentKeepAlive((v) => !v)}
              >
                <span className={`switch-track ${persistentKeepAlive ? 'on' : ''}`}>
                  <span className="switch-thumb" />
                </span>
                <span>
                  {pick(
                    '启用独立后台守护进程（重启 IDE / MCP 对话不断连）',
                    'Detached background keep-alive worker (survives MCP/IDE restarts)'
                  )}
                </span>
              </button>
              <span className="field-hint">
                {pick(
                  '在存在活跃保活 GPU 时自动以独立后台进程运行心跳并在全卡释放后自动退出，避免宿主重启导致掉卡。',
                  'Runs keep-alive in a singleton detached worker while active GPUs remain enabled and auto-exits when all cards are released.'
                )}
              </span>
            </div>

            <div className="field" style={{ gap: 6 }}>
              <button
                type="button"
                role="switch"
                aria-checked={kernelKeepAlive}
                className="switch"
                style={{ justifyContent: 'flex-start' }}
                onClick={() => setKernelKeepAlive((v) => !v)}
              >
                <span className={`switch-track ${kernelKeepAlive ? 'on' : ''}`}>
                  <span className="switch-thumb" />
                </span>
                <span>
                  {pick(
                    '为在跑长任务的「使用中」卡启用伴生内核防回收心跳（闲时自动暂停）',
                    'Guarded companion kernel heartbeat for in-use background jobs (auto-pauses when idle)'
                  )}
                </span>
              </button>
              <span className="field-hint">
                {pick(
                  '仅对正在跑后台任务的 in_use 卡每 3 分钟刷新一次伴生 shell 内核活跃度；连续 3 次检测到真正空转后自动停跳以防空烧。',
                  'Refreshes companion shell-kernel activity every 3m for active in_use workloads; pauses automatically after 3 consecutive idle probes so idle VMs still trigger watchdog/reclaim.'
                )}
              </span>
            </div>

            <div className="field" style={{ gap: 6 }}>
              <button
                type="button"
                role="switch"
                aria-checked={raceNotifyDesktop}
                className="switch"
                style={{ justifyContent: 'flex-start' }}
                onClick={() => setRaceNotifyDesktop((v) => !v)}
              >
                <span className={`switch-track ${raceNotifyDesktop ? 'on' : ''}`}>
                  <span className="switch-thumb" />
                </span>
                <span>
                  {pick(
                    '并发抢卡成功时发送系统桌面通知弹窗',
                    'Show system desktop popup when a GPU race wins'
                  )}
                </span>
              </button>
              <span className="field-hint">
                {pick(
                  '在抢到目标显卡并完成锁定后，通过系统原生通知气泡提醒（面板后台运行或折叠时也能收到）。',
                  'Dispatches a native OS notification toast as soon as a GPU is won and locked, even when the panel is minimized or in the background.'
                )}
              </span>
            </div>

            <div className="field" style={{ gap: 6 }}>
              <button
                type="button"
                role="switch"
                aria-checked={raceNotifySound}
                className="switch"
                style={{ justifyContent: 'flex-start' }}
                onClick={() => setRaceNotifySound((v) => !v)}
              >
                <span className={`switch-track ${raceNotifySound ? 'on' : ''}`}>
                  <span className="switch-thumb" />
                </span>
                <span>
                  {pick(
                    '并发抢卡成功时播放提示音',
                    'Play audio chime when a GPU race wins'
                  )}
                </span>
              </button>
              <span className="field-hint">
                {pick(
                  '优先由本地系统音频播放提醒音效；若系统音频不可用，则由面板 Web Audio 合成清脆双音和弦作为兜底。',
                  'Plays a native system sound alert first and falls back to a crisp Web Audio two-tone chime inside the panel when needed.'
                )}
              </span>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn"
                disabled={busy || probingPool}
                onClick={onClose}
              >
                {pick('取消', 'Cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || probingPool}
                onClick={() => void handleSaveConfig()}
              >
                {busy ? pick('保存中…', 'Saving…') : pick('保存配置', 'Save Settings')}
              </button>
            </div>
          </div>
        )}

        {tab === 'update' && (() => {
          const pendingDiskVersion =
            updateInfo?.appliedVersion || updateInfo?.diskVersion || updateInfo?.currentVersion || pluginVersion || '--';
          const canHotReloadNow =
            Boolean(updateInfo?.restartRequired) && updateInfo?.hotReloadSupported !== false;
          const isWorkspaceInstall = /[\\/]\.agents[\\/]plugins[\\/]/i.test(
            updateInfo?.installDir || ''
          );
          const showHotReloadConfirm =
            !updateReloading && Boolean(hotReloadSucceededVersion) && !updateInfo?.restartRequired;

          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="update-summary-card">
                <div className="update-summary-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13.5 }}>
                      {pick('Colab GPU (agy-colab)', 'Colab GPU (agy-colab)')}
                    </strong>
                    <span className="badge tabular">
                      {isEn
                        ? `Running v${updateInfo?.currentVersion || pluginVersion || '--'}`
                        : `当前运行 v${updateInfo?.currentVersion || pluginVersion || '--'}`}
                    </span>
                    {updateReloading ? (
                      <span className="badge race tabular">
                        {pick('⚡ 正在无感热切换 MCP 服务端…', '⚡ Hot-swapping MCP server…')}
                      </span>
                    ) : updateInfo?.restartRequired ? (
                      <span className="badge ok tabular">
                        {isEn
                          ? `✓ Disk v${pendingDiskVersion} · ${canHotReloadNow ? 'Ready to Hot-Reload' : 'Reload Required'}`
                          : `✓ 磁盘 v${pendingDiskVersion} · ${canHotReloadNow ? '可无感热重载' : '待重载'}`}
                      </span>
                    ) : showHotReloadConfirm ? (
                      <span className="badge ok tabular">
                        {isEn
                          ? `✓ Hot-Reloaded v${hotReloadSucceededVersion}`
                          : `✓ 已无感热切换 v${hotReloadSucceededVersion}`}
                      </span>
                    ) : updateInfo?.updateAvailable && updateInfo.latestVersion ? (
                      <span className="badge race tabular">
                        {isEn
                          ? `⬆ Update Ready: v${updateInfo.latestVersion}`
                          : `⬆ 发现新版 v${updateInfo.latestVersion}`}
                      </span>
                    ) : updateInfo && !updateInfo.error && updateInfo.latestVersion ? (
                      <span className="badge ok">
                        {pick('✓ 已是最新版本', '✓ Up to date')}
                      </span>
                    ) : null}
                  </div>

                  {updateInfo?.installMode && (
                    <span className="badge">
                      {formatInstallModeLabel(updateInfo.installMode, isEn)}
                    </span>
                  )}
                </div>

                <div className="update-meta-grid tabular">
                  <div>
                    <span className="update-meta-label">{pick('最新发行版', 'Latest Release')}</span>
                    <span className="update-meta-value">
                      {updateInfo?.latestVersion
                        ? `v${updateInfo.latestVersion}${updateInfo.publishedAt ? ` (${updateInfo.publishedAt.slice(0, 10)})` : ''}`
                        : updateChecking
                          ? pick('检查中…', 'Checking…')
                          : '--'}
                    </span>
                  </div>
                  <div>
                    <span className="update-meta-label">{pick('发行包 & 校验', 'Asset & Integrity')}</span>
                    <span className="update-meta-value mono">
                      {updateInfo?.assetName
                        ? `${updateInfo.assetName} (${formatByteSize(updateInfo.assetSizeBytes)})${updateInfo.hasChecksum ? ' · SHA-256 ✓' : ''}`
                        : '--'}
                    </span>
                  </div>
                  {updateInfo?.installDir && (
                    <div style={{ gridColumn: '1 / -1' }}>
                      <span className="update-meta-label">{pick('安装目录', 'Install Directory')}</span>
                      <span className="update-meta-value mono" title={updateInfo.installDir}>
                        {updateInfo.installDir}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {updateReloading && (
                <div
                  className="badge race"
                  style={{ padding: '8px 10px', borderRadius: 6, whiteSpace: 'normal', lineHeight: 1.5 }}
                  role="status"
                >
                  {pick(
                    '⚡ 正在无感热切换 MCP 服务端… 请稍候片刻（无需重启 Antigravity，plugin_data 账号与在用 GPU 保活完全保留）。',
                    '⚡ Hot-swapping MCP server… Please wait a moment (zero Antigravity restart; all plugin_data accounts & active GPU keep-alive stay intact).'
                  )}
                </div>
              )}

              {showHotReloadConfirm && (
                <div
                  className="badge ok"
                  style={{ padding: '8px 10px', borderRadius: 6, whiteSpace: 'normal', lineHeight: 1.5 }}
                  role="status"
                >
                  {isEn
                    ? `✓ MCP server hot-reloaded to v${hotReloadSucceededVersion} with zero Antigravity restart (all plugin_data accounts & active GPU keep-alive preserved; close and reopen this sidecar panel anytime to refresh frontend UI assets).`
                    : `✓ MCP 服务端已无感热切换至 v${hotReloadSucceededVersion}（无需重启 Antigravity，plugin_data 账号与在用 GPU 保活完全保留；如需同步刷新右侧面板前端样式，关闭并重新打开面板即可）。`}
                </div>
              )}

              {!updateReloading && updateInfo?.restartRequired && (
                <div
                  className="badge ok"
                  style={{ padding: '8px 10px', borderRadius: 6, whiteSpace: 'normal', lineHeight: 1.5 }}
                  role="status"
                >
                  {canHotReloadNow
                    ? updateInfo.appliedVersion
                      ? isEn
                        ? `v${updateInfo.appliedVersion} has been verified (SHA-256) and installed to disk. Click "⚡ Hot-Reload Now" below to swap the MCP server live without restarting Antigravity (all plugin_data accounts & active GPU keep-alive preserved).`
                        : `v${updateInfo.appliedVersion} 已通过 SHA-256 校验并写入插件目录。点击下方「⚡ 立即无感热重载」即可免重启 Antigravity 切换至新版服务端（plugin_data 账号与在用 GPU 保活完整保留）。`
                      : isEn
                        ? `A newer plugin build on disk (v${pendingDiskVersion}) differs from the running MCP worker. Click "⚡ Hot-Reload Now" below to activate it live with zero Antigravity restart.`
                        : `检测到磁盘插件目录已更新至新构建（v${pendingDiskVersion}），与当前运行中的 MCP 服务端不一致。点击下方「⚡ 立即无感热重载」即可免重启 Antigravity 立即生效。`
                    : isLoopbackConsole
                      ? isEn
                        ? `${updateInfo.appliedVersion ? `v${updateInfo.appliedVersion} has been verified (SHA-256) and installed to disk.` : `A newer plugin build (v${pendingDiskVersion}) is installed on disk.`} Restart your MCP host session (Codex / DSH) and refresh this page to activate. All accounts & settings in plugin_data are preserved.`
                        : `${updateInfo.appliedVersion ? `v${updateInfo.appliedVersion} 已通过 SHA-256 校验并写入插件目录。` : `磁盘插件目录已更新至新构建（v${pendingDiskVersion}）。`}请重启当前宿主（Codex / DSH）MCP 会话并刷新此页面生效；plugin_data 中的账号凭据与配置均完整保留。`
                      : isWorkspaceInstall
                        ? isEn
                          ? `${updateInfo.appliedVersion ? `v${updateInfo.appliedVersion} has been verified (SHA-256) and installed to disk.` : `A newer plugin build (v${pendingDiskVersion}) is installed on disk.`} This workspace plugin (.agents/plugins/agy-colab) was started without the zero-restart supervisor and requires one final Antigravity restart to activate zero-restart hot-reload for all future updates. All accounts & settings in plugin_data are preserved.`
                          : `${updateInfo.appliedVersion ? `v${updateInfo.appliedVersion} 已通过 SHA-256 校验并写入插件目录。` : `磁盘插件目录已更新至新构建（v${pendingDiskVersion}）。`}当前工作区插件（.agents/plugins/agy-colab）由旧版非托管进程启动，本次需最后重启一次 Antigravity 以激活零重启热切换守护进程，此后所有更新均可免重启一键热重载；plugin_data 中的账号凭据与配置均完整保留。`
                        : isEn
                          ? `${updateInfo.appliedVersion ? `v${updateInfo.appliedVersion} has been verified (SHA-256) and installed to disk.` : `A newer plugin build (v${pendingDiskVersion}) is installed on disk.`} For global plugins (~/.gemini/config/plugins/agy-colab), toggle agy-colab off and back on in Antigravity Plugins Manager to activate; workspace plugins (.agents/plugins/agy-colab) running without the new supervisor require one final Antigravity restart to enable zero-restart hot-reload for all future updates. All accounts & settings in plugin_data are preserved.`
                          : `${updateInfo.appliedVersion ? `v${updateInfo.appliedVersion} 已通过 SHA-256 校验并写入插件目录。` : `磁盘插件目录已更新至新构建（v${pendingDiskVersion}）。`}全局插件（~/.gemini/config/plugins/agy-colab）请在 Antigravity Plugins Manager 中关闭再开启 agy-colab 生效；工作区插件（.agents/plugins/agy-colab）若仍为旧版非托管进程，需最后重启一次 Antigravity 以激活后续零重启热重载。plugin_data 中的账号凭据与配置均完整保留。`}
                </div>
              )}

              {updateInfo?.error && (
                <div
                  className="badge crit"
                  style={{ padding: '7px 10px', borderRadius: 6, whiteSpace: 'normal', lineHeight: 1.45 }}
                  role="alert"
                >
                  {pick(`检查更新失败：${updateInfo.error}`, `Update check failed: ${updateInfo.error}`)}
                </div>
              )}

              {updateInfo && !updateInfo.canAutoUpdate && updateInfo.autoUpdateBlockedReason && (
                <div
                  className="badge run"
                  style={{ padding: '7px 10px', borderRadius: 6, whiteSpace: 'normal', lineHeight: 1.45 }}
                >
                  {updateInfo.installMode === 'source-checkout'
                    ? pick(
                        '当前处于源码仓库目录模式（检测到 .git 或 src/），已锁定禁止覆盖源码。请使用 git pull && npm run build 更新，或通过便携版安装后启用面板一键更新。',
                        updateInfo.autoUpdateBlockedReason
                      )
                    : updateInfo.autoUpdateBlockedReason}
                </div>
              )}

              {isRaceRunning &&
                (canHotReloadNow || (updateInfo?.updateAvailable && updateInfo.canAutoUpdate)) && (
                  <div
                    className="badge run"
                    style={{ padding: '7px 10px', borderRadius: 6, whiteSpace: 'normal' }}
                  >
                    {canHotReloadNow
                      ? pick(
                          '当前有抢卡任务正在运行，请先停止抢卡后再执行无感热重载。',
                          'A GPU race is currently running. Stop the race before hot-reloading the MCP server.'
                        )
                      : pick(
                          '当前有抢卡任务正在运行，请先停止抢卡后再执行一键更新。',
                          'A GPU race is currently running. Stop the race before applying an update.'
                        )}
                  </div>
                )}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn"
                    disabled={updateChecking || updateApplying || updateReloading}
                    onClick={() => void onCheckUpdate?.(true)}
                  >
                    {updateChecking ? pick('检查中…', 'Checking…') : pick('↻ 立即检查更新', '↻ Check for Updates')}
                  </button>
                  {updateInfo?.releaseUrl && (
                    <button
                      type="button"
                      className="btn"
                      disabled={updateApplying || updateReloading}
                      onClick={() => void mcpClient.openExternalUrl(updateInfo.releaseUrl!)}
                    >
                      {pick('GitHub Release ↗', 'View Release ↗')}
                    </button>
                  )}
                </div>

                {(updateReloading || canHotReloadNow) ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={updateChecking || updateApplying || updateReloading || isRaceRunning}
                    onClick={() => void onReloadServer?.()}
                  >
                    {updateReloading
                      ? pick('⚡ 正在无感热切换 MCP 服务端…', '⚡ Hot-swapping MCP server…')
                      : pick('⚡ 立即无感热重载', '⚡ Hot-Reload Now')}
                  </button>
                ) : updateInfo?.updateAvailable && updateInfo.canAutoUpdate && !updateInfo.restartRequired ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={updateChecking || updateApplying || updateReloading || isRaceRunning}
                    onClick={() => void onApplyUpdate?.()}
                  >
                    {updateApplying
                      ? pick('正在下载并校验更新…', 'Downloading & Verifying…')
                      : isEn
                        ? `⬇ Update to v${updateInfo.latestVersion}`
                        : `⬇ 一键更新到 v${updateInfo.latestVersion}`}
                  </button>
                ) : null}
              </div>

              {updateInfo?.releaseNotes && (
                <div className="field">
                  <label>
                    {isEn
                      ? `Release Notes (${updateInfo.releaseTag || updateInfo.latestVersion})`
                      : `版本更新说明（${updateInfo.releaseTag || updateInfo.latestVersion}）`}
                  </label>
                  <pre className="update-notes-box">{updateInfo.releaseNotes}</pre>
                </div>
              )}

              <div className="field-hint">
                {pick(
                  '安全说明：更新仅从 GitHub Releases 下载便携包并强制校验 SHA256SUMS.txt，替换失败自动回滚，全程不修改 ~/.gemini/antigravity/plugin_data/agy-colab 中的账号、余额账本与代理配置。',
                  'Safety: Updates download verified portable bundles from GitHub Releases with mandatory SHA256SUMS.txt checks and automatic rollback on error. Accounts, ledger, and settings in plugin_data are never touched.'
                )}
              </div>
            </div>
          );
        })()}
      </div>
    </div>
  );
};
