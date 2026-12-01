import React, { useEffect, useMemo, useRef, useState } from 'react';
import { mcpClient } from '../lib/mcp-client';
import type {
  AccountView,
  DiscoveredLegacyAccount,
  PluginConfig,
  ProxyNodeConfig,
  ProxyNodeHealth,
  ProxyPoolSnapshot,
  ProxyPoolStrategy,
} from '../types';

export type SettingsModalTab = 'oauth' | 'import' | 'accounts' | 'proxy';

interface AuthProxyModalProps {
  open: boolean;
  initialTab: SettingsModalTab;
  config: PluginConfig;
  accounts: AccountView[];
  proxyPoolStatus?: ProxyPoolSnapshot | null;
  onClose: () => void;
  onConfigUpdated: (next: PluginConfig) => void;
  onUpdateAccountNote: (accountId: string, note: string) => Promise<void> | void;
  onRenameAccount: (accountId: string, label: string) => Promise<void> | void;
  onRemoveAccount: (accountId: string) => Promise<void> | void;
  onAccountAdded: (msg: string) => void;
}

const STRATEGY_OPTIONS: Array<{ value: ProxyPoolStrategy; label: string }> = [
  { value: 'per_account', label: '按账号亲和（防关联推荐）' },
  { value: 'fastest', label: '最低延迟优先' },
  { value: 'round_robin', label: '轮询均衡' },
];

function validateProxyUrlClient(
  raw: string
): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: '代理地址不能为空，请以 http:// 或 https:// 开头（例如 http://127.0.0.1:7897）',
    };
  }
  if (/[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    return {
      ok: false,
      error: '代理地址包含非法空白或控制字符，请检查输入',
    };
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return {
      ok: false,
      error: '代理地址缺少协议前缀，仅支持 http:// 或 https://（不能仅写 host:port）',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: '代理地址格式无效，请检查主机名、端口或认证信息（例如 http://127.0.0.1:7897）',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const scheme = parsed.protocol.replace(/:$/, '') || 'unknown';
    return {
      ok: false,
      error: `不支持的代理协议 "${scheme}://"，仅支持 http:// 或 https://`,
    };
  }
  if (!parsed.hostname) {
    return {
      ok: false,
      error: '代理地址缺少有效主机名（例如 http://127.0.0.1:7897）',
    };
  }
  if (parsed.port === '0') {
    return {
      ok: false,
      error: '代理端口号无效，端口必须在 1–65535 之间',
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
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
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
  return trimmed.replace(/(\/\/|^)([^/\s?#]+)@/g, '$1***@');
}

function defaultNodeNameFromUrl(url: string, fallbackIndex: number): string {
  try {
    const parsed = new URL(url);
    return parsed.host || `节点 ${fallbackIndex}`;
  } catch {
    return `节点 ${fallbackIndex}`;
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
  health: ProxyNodeHealth | undefined
): { cls: string; text: string; title?: string } {
  if (!node.enabled) {
    return { cls: 'muted', text: '已停用' };
  }
  if (!health) {
    return { cls: 'muted', text: '未测速' };
  }
  const nowMs = Date.now();
  const cooldownMs = health.cooldownUntil ? Date.parse(health.cooldownUntil) : NaN;
  if (Number.isFinite(cooldownMs) && cooldownMs > nowMs) {
    const remSec = Math.max(1, Math.ceil((cooldownMs - nowMs) / 1000));
    return {
      cls: 'run',
      text: '熔断冷却中',
      title: `剩余冷却约 ${remSec}s${health.lastError ? ` · ${health.lastError}` : ''}`,
    };
  }
  if (!health.healthy && (health.lastCheckedAt || health.failureCount > 0 || health.lastError)) {
    return {
      cls: 'crit',
      text: '失败',
      title: health.lastError || '探针连接失败',
    };
  }
  if (health.healthy && typeof health.latencyMs === 'number' && Number.isFinite(health.latencyMs)) {
    return {
      cls: 'ok',
      text: `健康 ${Math.round(health.latencyMs)}ms`,
      title: health.lastCheckedAt ? `最近测速：${new Date(health.lastCheckedAt).toLocaleTimeString()}` : undefined,
    };
  }
  if (health.healthy && health.lastCheckedAt) {
    return { cls: 'ok', text: '健康' };
  }
  return { cls: 'muted', text: '未测速' };
}

export const AuthProxyModal: React.FC<AuthProxyModalProps> = ({
  open,
  initialTab,
  config,
  accounts,
  proxyPoolStatus,
  onClose,
  onConfigUpdated,
  onUpdateAccountNote,
  onRenameAccount,
  onRemoveAccount,
  onAccountAdded,
}) => {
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
      setConfirmDeleteId(null);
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

  // Escape key closes modal (cancelling inline rename/delete confirmation first)
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (busy || probingPool) return;
      if (renamingId) {
        e.preventDefault();
        setRenamingId(null);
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
  }, [open, busy, probingPool, renamingId, confirmDeleteId, onClose]);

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
      setErrMsg('尚未连接到 Antigravity 宿主，请在 Antigravity 插件侧边栏打开后重连宿主');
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
      setErrMsg('尚未连接到 Antigravity 宿主，请在 Antigravity 插件侧边栏打开后重连宿主');
      return;
    }
    if (!authCode.trim()) {
      setErrMsg('请先粘贴 Google 页面显示的授权码');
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
      onAccountAdded(`已登录 ${res.account.label} (${res.account.email})`);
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
      setErrMsg('尚未连接到 Antigravity 宿主，连接后可自动扫描本机 ~/.colab-accounts');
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
      setErrMsg('尚未连接到 Antigravity 宿主，请先重连宿主后再导入账号');
      return;
    }
    setBusy(true);
    try {
      const res = await mcpClient.callTool<{ account: { label: string; email: string } }>(
        'app_legacy_import',
        { dirPath: item.dirPath }
      );
      onAccountAdded(`已导入 ${res.account.label} (${res.account.email})`);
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
      setErrMsg('账号别名不能为空');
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

  const handleConfirmDeleteAccount = async (accountId: string) => {
    setErrMsg(null);
    setBusy(true);
    try {
      await onRemoveAccount(accountId);
      setConfirmDeleteId(null);
      if (renamingId === accountId) {
        setRenamingId(null);
      }
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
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
      setProxyInlineMsg({ kind: 'error', text: `代理池中已存在相同地址：${maskProxyUrlClient(check.normalized)}` });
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
    setProxyInlineMsg({ kind: 'info', text: `已添加节点「${name}」，记得点击底部「保存配置」生效` });
  };

  const handleBulkImport = () => {
    setProxyInlineMsg(null);
    const lines = bulkText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));

    if (lines.length === 0) {
      setProxyInlineMsg({ kind: 'error', text: '请先输入至少一行代理地址（每行一个 URL 或「名称|URL」）' });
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
        errors.push(`第 ${i + 1} 行：${check.error}`);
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
        text: `批量导入发现格式错误：${errors.slice(0, 2).join('；')}${errors.length > 2 ? `（共 ${errors.length} 行错误）` : ''}`,
      });
      return;
    }

    if (added.length === 0) {
      setProxyInlineMsg({
        kind: 'info',
        text: dupCount > 0 ? `全部 ${dupCount} 个地址已在代理池中，未重复添加` : '未导入任何节点',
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
      text: `已批量导入 ${added.length} 个节点${dupCount > 0 ? `（跳过 ${dupCount} 个重复）` : ''}，请点击「保存配置」生效`,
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
        setProxyInlineMsg({ kind: 'error', text: `节点「${n.name || `#${i + 1}`}」地址无效：${check.error}` });
        return;
      }
      validatedNodes.push({ ...n, url: check.normalized });
    }

    const enabledPoolNodes = validatedNodes.filter((n) => n.enabled);
    let fallbackNormalized = '';
    if (enabledPoolNodes.length === 0) {
      if (validatedNodes.length > 0 && !proxyUrl.trim()) {
        setProxyInlineMsg({ kind: 'error', text: '代理池中暂无已启用节点，请先启用至少一个节点或填写备用代理地址' });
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
        text: '尚未连接到 Antigravity 宿主，无法发起真实代理测速，请先重连宿主',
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
            ? '未检测到可测速的启用节点'
            : `全池测速完成：${result.healthyCount}/${result.enabledCount} 个启用节点健康`,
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
      setErrMsg('低利用率空烧告警阈值请输入 1–180 之间的整数（分钟）');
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
          text: `节点「${node.name || `#${i + 1}`}」配置无效：${check.error}`,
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
          text: '已开启代理穿透，请至少启用一个代理池节点或填写有效的 HTTP/HTTPS 备用地址',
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
    };

    if (!mcpClient.isHostConnected()) {
      setErrMsg('尚未连接到 Antigravity 宿主，无法保存配置；请在 Antigravity 侧边栏重连宿主后再试');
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
      });
      onConfigUpdated(res.config);
      onAccountAdded('配置已保存并立即生效');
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

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!busy && !probingPool) onClose();
      }}
    >
      <div
        className="modal-card modal-card-wide"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-head" style={{ marginBottom: 0 }}>
          <div className="panel-title" style={{ fontSize: 14 }}>账号登录 · 账号管理 · 代理池与护栏</div>
          <button
            type="button"
            className="btn"
            disabled={busy || probingPool}
            onClick={onClose}
          >
            ✕ 关闭
          </button>
        </div>

        <div className="tabs" style={{ flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`tab-btn ${tab === 'oauth' ? 'active' : ''}`}
            onClick={() => setTab('oauth')}
          >
            一键登录
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'import' ? 'active' : ''}`}
            onClick={() => setTab('import')}
          >
            导入本机
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'accounts' ? 'active' : ''}`}
            onClick={() => setTab('accounts')}
          >
            账号管理
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'proxy' ? 'active' : ''}`}
            onClick={() => setTab('proxy')}
          >
            代理池与护栏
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
                1. 生成并打开 Google 授权页
              </button>
              {authUrl && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => void mcpClient.openExternalUrl(authUrl)}
                >
                  再次打开链接
                </button>
              )}
            </div>

            {authUrl && (
              <div className="field">
                <label>授权链接（若浏览器未自动弹出可手动复制）</label>
                <input
                  className="input mono"
                  readOnly
                  value={authUrl}
                  onFocus={(e) => e.currentTarget.select()}
                />
              </div>
            )}

            <div className="field">
              <label>2. 粘贴浏览器页面显示的授权码</label>
              <input
                className="input mono"
                value={authCode}
                onChange={(e) => setAuthCode(e.target.value)}
                placeholder="4/0A..."
              />
            </div>

            <div className="form-grid" style={{ marginTop: 0 }}>
              <div className="field">
                <label>账号别名（选填）</label>
                <input
                  className="input"
                  value={acctLabel}
                  onChange={(e) => setAcctLabel(e.target.value)}
                  placeholder="默认取邮箱前缀"
                />
              </div>
              <div className="field">
                <label>备注（选填）</label>
                <input
                  className="input"
                  value={acctNote}
                  onChange={(e) => setAcctNote(e.target.value)}
                  placeholder="例如：主力号 / 仅跑大模型"
                />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={handleCompleteOAuth}>
                完成登录并验证余额
              </button>
            </div>
          </div>
        )}

        {tab === 'import' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                扫描 <span className="mono">~/.colab-accounts</span> / <span className="mono">~/.colab-cinema</span>
              </span>
              <button type="button" className="btn" onClick={() => void scanLegacy()} disabled={busy}>
                重新扫描
              </button>
            </div>

            {legacyList.length === 0 ? (
              <div className="empty-state" style={{ padding: 14 }}>未扫描到本机 ADC 账号目录</div>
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
                        {item.isReserved && <span className="badge run">备用目录</span>}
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
                      {item.alreadyImported ? '同步重导' : '一键导入'}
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
              <div className="empty-state" style={{ padding: 14 }}>暂无已连接账号，请先登录或导入</div>
            ) : (
              <div className="account-list">
                {accounts.map((acct) => {
                  const gpus = acct.eligibleGpus || acct.ccu?.eligibleGpus || [];
                  const noteDraft = noteDrafts[acct.id] ?? acct.note ?? '';
                  const isRenaming = renamingId === acct.id;
                  const isConfirmingDelete = confirmDeleteId === acct.id;

                  return (
                    <div key={acct.id} className="acct-card acct-manage-card">
                      <div className="acct-manage-head">
                        <div className="acct-main" style={{ flex: 1 }}>
                          <div className="acct-name-row" style={{ flexWrap: 'wrap' }}>
                            <strong>{acct.label}</strong>
                            {acct.tierTag && <span className="badge race">{acct.tierTag}</span>}
                            <span className="badge tabular">
                              {acct.ccu ? `${Number(acct.ccu.currentBalance || 0).toFixed(1)} CU` : '--'}
                            </span>
                            {acct.lockedByActiveGpu && (
                              <span
                                className="badge run"
                                title="该账号有活跃 GPU 运行中，已锁定禁止删除，请先停机"
                              >
                                🔒 活跃卡锁定
                              </span>
                            )}
                          </div>
                          <div className="acct-email">
                            {acct.email}
                            {gpus.length > 0 ? ` · ${gpus.join('/')}` : ''}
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
                              if (isRenaming) {
                                setRenamingId(null);
                              } else {
                                setRenamingId(acct.id);
                                setLabelDraft(acct.label);
                              }
                            }}
                          >
                            {isRenaming ? '取消改名' : '改名'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger-outline"
                            style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                            disabled={busy || acct.lockedByActiveGpu}
                            title={
                              acct.lockedByActiveGpu
                                ? '该账号仍有活跃 GPU 运行中，请先停机再删除'
                                : `删除账号 ${acct.label}`
                            }
                            onClick={() => {
                              setRenamingId(null);
                              setConfirmDeleteId(isConfirmingDelete ? null : acct.id);
                            }}
                          >
                            删除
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
                            placeholder="输入新的账号别名"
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
                            保存名称
                          </button>
                          <button
                            type="button"
                            className="btn"
                            style={{ height: 28 }}
                            disabled={busy}
                            onClick={() => setRenamingId(null)}
                          >
                            取消
                          </button>
                        </div>
                      )}

                      {isConfirmingDelete && !acct.lockedByActiveGpu && (
                        <div className="acct-delete-confirm" role="alert">
                          <span>
                            确认移除账号 <strong>{acct.label}</strong>？仅移除本插件凭据，不会影响 Google 云端账户。
                          </span>
                          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                            <button
                              type="button"
                              className="btn btn-danger"
                              style={{ height: 24, fontSize: 11.5 }}
                              disabled={busy}
                              onClick={() => void handleConfirmDeleteAccount(acct.id)}
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              className="btn"
                              style={{ height: 24, fontSize: 11.5 }}
                              disabled={busy}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="acct-inline-row">
                        <input
                          className="input"
                          style={{ height: 28, fontSize: 12, flex: 1 }}
                          value={noteDraft}
                          placeholder="输入个人备注（留空清除）"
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
                          保存备注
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
                <span>启用代理穿透与多节点代理池（防 Windows 超时 &amp; 多号防关联）</span>
              </button>
            </div>

            <div className="proxy-toolbar">
              <div className="field" style={{ flex: '1 1 200px' }}>
                <label>调度策略</label>
                <select
                  className="select"
                  value={proxyStrategy}
                  onChange={(e) => setProxyStrategy(e.target.value as ProxyPoolStrategy)}
                >
                  {STRATEGY_OPTIONS.map((opt) => (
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
                  {bulkOpen ? '收起批量导入' : '+ 批量导入'}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || probingPool}
                  onClick={() => void handleTestProxyPool()}
                >
                  {probingPool ? '全池测速中…' : '⚡ 一键全池测速'}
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
                  代理池节点列表（{enabledPoolNodesCount}/{proxyNodes.length} 已启用）
                </label>
                {effectivePoolSnapshot && proxyNodes.length > 0 && (
                  <span className="field-hint tabular">
                    最近状态：{effectivePoolSnapshot.healthyCount}/{effectivePoolSnapshot.enabledCount} 健康
                  </span>
                )}
              </div>

              {proxyNodes.length === 0 ? (
                <div className="proxy-empty-hint">
                  暂未添加多节点代理池；可在下方添加单个/批量节点，或直接使用下方的单代理兼容地址。
                </div>
              ) : (
                <div className="proxy-pool-list">
                  {proxyNodes.map((node) => {
                    const health = findHealthForNode(node);
                    const badge = resolveNodeHealthBadge(node, health);
                    const maskedUrl = maskProxyUrlClient(node.url);
                    return (
                      <div key={node.id} className={`proxy-node-row ${node.enabled ? '' : 'disabled'}`}>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={node.enabled}
                          aria-label={`切换代理节点 ${node.name}`}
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
                              title={`该节点累计触发 ${health.rateLimit429Count} 次 429 限流`}
                            >
                              429 ×{health.rateLimit429Count}
                            </span>
                          )}
                          <button
                            type="button"
                            className="btn btn-danger-outline"
                            style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                            disabled={busy || probingPool}
                            title={`删除节点 ${node.name}`}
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
                  placeholder="节点名称（选填）"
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
                  placeholder="http://127.0.0.1:7897 或 http://user:pass@host:port"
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
                  + 添加节点
                </button>
              </div>

              {/* Bulk import box */}
              {bulkOpen && (
                <div className="proxy-bulk-box">
                  <label className="field-hint" style={{ marginBottom: 4, display: 'block' }}>
                    每行一个代理（支持纯 URL 或「名称|URL」，自动去重并校验 http:// / https://）：
                  </label>
                  <textarea
                    className="proxy-textarea mono"
                    rows={4}
                    value={bulkText}
                    onChange={(e) => setBulkText(e.target.value)}
                    placeholder={'美西主节点|http://127.0.0.1:7897\n新加坡备用|http://127.0.0.1:7898\nhttp://user:pass@proxy.example.com:8080'}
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
                      取消
                    </button>
                    <button type="button" className="btn btn-primary" onClick={handleBulkImport}>
                      校验并导入节点
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Backward-compatible single proxyUrl fallback */}
            {enabledPoolNodesCount === 0 ? (
              <div className="field">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <label>备用单代理地址（兼容旧配置，仅当代理池无启用节点时使用）</label>
                  {fallbackLegacyHealth && (
                    <span
                      className={`badge ${resolveNodeHealthBadge({ enabled: true }, fallbackLegacyHealth).cls} tabular`}
                      title={resolveNodeHealthBadge({ enabled: true }, fallbackLegacyHealth).title}
                    >
                      {resolveNodeHealthBadge({ enabled: true }, fallbackLegacyHealth).text}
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
                兼容回退地址已自动同步至首个启用节点：
                <span className="mono">
                  {maskProxyUrlClient(proxyNodes.find((n) => n.enabled)?.url || '')}
                </span>
              </div>
            )}

            <div className="form-grid" style={{ marginTop: 0 }}>
              <div className="field">
                <label>自动刷新频率</label>
                <select
                  className="select"
                  value={pollSec}
                  onChange={(e) => setPollSec(Number(e.target.value))}
                >
                  <option value={0}>仅手动刷新（推荐最省心）</option>
                  <option value={15}>每 15 秒</option>
                  <option value={30}>每 30 秒（推荐）</option>
                  <option value={60}>每 60 秒</option>
                  <option value={120}>每 120 秒</option>
                </select>
              </div>

              <div className="field">
                <label>低利用率空烧告警阈值 (分钟)</label>
                <input
                  type="text"
                  inputMode="numeric"
                  className="input tabular"
                  value={idleMinsDraft}
                  placeholder="15"
                  onChange={(e) => setIdleMinsDraft(e.target.value.replace(/[^\d]/g, ''))}
                />
                <span className="field-hint">
                  有效范围 1–180 分钟（裸机空卡上限 10m；待用/保活下限 20–30m）
                </span>
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn"
                disabled={busy || probingPool}
                onClick={onClose}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || probingPool}
                onClick={() => void handleSaveConfig()}
              >
                {busy ? '保存中…' : '保存配置'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
