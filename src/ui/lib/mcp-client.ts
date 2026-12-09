import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import { getCurrentLocale } from './i18n';
import type {
  AccountView,
  DashboardSnapshot,
  DriveMountResult,
  HfTokenPublicView,
  HubInjectionSettings,
  HubPublicState,
  HubSyncResultItem,
  ProxyNodeConfig,
  ProxyPoolSnapshot,
  ProxyPoolStrategy,
  UpdateApplyResult,
  UpdateCheckResult,
} from '../types';

export const EXPECTED_PROTOCOL_VERSION = 3;
export const HOST_CONNECT_TIMEOUT_MS = 4000;

export interface HostBridgeEvents {
  onThemeChange: (theme: 'light' | 'dark') => void;
  onLocaleHint?: (locale: string) => void;
  onHostConnected: (connected: boolean, canOpenLink: boolean, error?: string | null) => void;
  onToolDashboard: (snapshot: DashboardSnapshot) => void;
}

export interface TestProxyPoolArgs {
  proxyEnabled?: boolean;
  proxyUrl?: string;
  proxyPool?: Array<Partial<ProxyNodeConfig> & { url: string }>;
  proxyPoolStrategy?: ProxyPoolStrategy;
}

function isUnknownToolError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /unknown tool|tool .* not found|not found|method not found|does not exist|not registered/i.test(
    msg
  );
}

class McpBridgeClient {
  private app: App | null = null;
  private connected = false;
  private canOpenLink = false;
  private lastConnectError: string | null = null;
  private events: HostBridgeEvents | null = null;
  private connectPromise: Promise<boolean> | null = null;
  private mutationEpoch = 0;
  private inFlightDashboard: { promise: Promise<DashboardSnapshot>; epoch: number } | null = null;
  private inFlightRefresh: { promise: Promise<DashboardSnapshot>; epoch: number } | null = null;

  isEmbedded(): boolean {
    return typeof window !== 'undefined' && window.parent !== window;
  }

  getLastConnectError(): string | null {
    return this.lastConnectError;
  }

  async init(events: HostBridgeEvents): Promise<boolean> {
    this.events = events;
    if (typeof window === 'undefined') return false;

    if (!this.isEmbedded()) {
      // Standalone browser preview mode
      this.connected = false;
      this.canOpenLink = true;
      this.lastConnectError = null;
      events.onHostConnected(false, true, null);
      return false;
    }

    return this.connectToHost(events);
  }

  async reconnect(): Promise<boolean> {
    if (typeof window === 'undefined' || !this.isEmbedded() || !this.events) {
      return false;
    }
    if (this.connected && this.app) {
      return true;
    }
    return this.connectToHost(this.events);
  }

  private connectToHost(events: HostBridgeEvents): Promise<boolean> {
    if (this.connectPromise) {
      return this.connectPromise;
    }

    const attempt = (async (): Promise<boolean> => {
      if (this.app) {
        const oldApp = this.app;
        this.app = null;
        this.connected = false;
        await oldApp.close().catch(() => {});
      }

      const app = new App({ name: 'Colab GPU', version: '1.3.4' }, {});

      app.ontoolresult = (result) => {
        const sc = result?.structuredContent as Partial<DashboardSnapshot> | undefined;
        if (sc && Array.isArray(sc.accounts) && Array.isArray(sc.runtimes)) {
          events.onToolDashboard(sc as DashboardSnapshot);
        }
      };

      app.onhostcontextchanged = (ctx: McpUiHostContext) => {
        this.applyContext(ctx, events);
      };

      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          app.connect(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    getCurrentLocale() === 'en'
                      ? `Timed out connecting to Antigravity host (${HOST_CONNECT_TIMEOUT_MS}ms)`
                      : `连接 Antigravity 宿主超时 (${HOST_CONNECT_TIMEOUT_MS}ms)`
                  )
                ),
              HOST_CONNECT_TIMEOUT_MS
            );
          }),
        ]);
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.app = app;
        this.connected = true;
        this.lastConnectError = null;
        const caps = app.getHostCapabilities();
        this.canOpenLink = Boolean(caps?.openLinks);
        const ctx = app.getHostContext();
        if (ctx) {
          this.applyContext(ctx, events);
        }
        events.onHostConnected(true, this.canOpenLink, null);
        return true;
      } catch (err) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        void app.close().catch(() => {});
        this.app = null;
        this.connected = false;
        this.canOpenLink = true;
        const msg =
          err instanceof Error
            ? err.message
            : String(err || (getCurrentLocale() === 'en' ? 'Failed to connect host' : '连接宿主失败'));
        this.lastConnectError = msg;
        events.onHostConnected(false, true, msg);
        return false;
      } finally {
        this.connectPromise = null;
      }
    })();

    this.connectPromise = attempt;
    return attempt;
  }

  private applyContext(ctx: McpUiHostContext, events: HostBridgeEvents): void {
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute('data-theme', ctx.theme);
      events.onThemeChange(ctx.theme);
    }
    const rawLocale = (ctx as { locale?: unknown }).locale;
    if (typeof rawLocale === 'string' && rawLocale.trim().length > 0) {
      events.onLocaleHint?.(rawLocale);
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
  }

  isHostConnected(): boolean {
    return this.connected;
  }

  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<T> {
    if (!this.app || !this.connected) {
      throw new Error(
        getCurrentLocale() === 'en'
          ? 'Not connected to Antigravity MCP Host. Please open the Colab GPU panel inside Antigravity.'
          : '未连接到 Antigravity MCP Host，请在 Antigravity 全局面板中打开插件'
      );
    }
    const res = await this.app.callServerTool({ name, arguments: args });
    if (res.isError) {
      const errText =
        res.content?.map((c) => ('text' in c ? c.text : '')).filter(Boolean).join('\n') ||
        (getCurrentLocale() === 'en' ? 'Tool call failed' : '工具调用失败');
      throw new Error(errText);
    }
    if (
      name !== 'app_get_dashboard' &&
      name !== 'app_refresh_dashboard' &&
      name !== 'app_race_status' &&
      name !== 'app_hub_get'
    ) {
      this.mutationEpoch += 1;
      if (this.inFlightDashboard && this.inFlightDashboard.epoch < this.mutationEpoch) {
        this.inFlightDashboard = null;
      }
      if (this.inFlightRefresh && this.inFlightRefresh.epoch < this.mutationEpoch) {
        this.inFlightRefresh = null;
      }
    }
    return (res.structuredContent || {}) as T;
  }

  async getDashboard(): Promise<DashboardSnapshot> {
    const epoch = this.mutationEpoch;
    if (this.inFlightDashboard && this.inFlightDashboard.epoch === epoch) {
      return this.inFlightDashboard.promise;
    }
    const flight = {
      epoch,
      promise: this.callTool<DashboardSnapshot>('app_get_dashboard', {}).finally(() => {
        if (this.inFlightDashboard?.promise === flight.promise) {
          this.inFlightDashboard = null;
        }
      }),
    };
    this.inFlightDashboard = flight;
    return flight.promise;
  }

  async refreshDashboard(options?: { bypassInFlight?: boolean }): Promise<DashboardSnapshot> {
    const epoch = this.mutationEpoch;
    if (
      !options?.bypassInFlight &&
      this.inFlightRefresh &&
      this.inFlightRefresh.epoch === epoch
    ) {
      return this.inFlightRefresh.promise;
    }
    const flight = {
      epoch,
      promise: (async () => {
        try {
          return await this.callTool<DashboardSnapshot>('app_refresh_dashboard', {});
        } catch (err) {
          if (isUnknownToolError(err)) {
            return this.callTool<DashboardSnapshot>('app_get_dashboard', {});
          }
          throw err;
        }
      })().finally(() => {
        if (this.inFlightRefresh?.promise === flight.promise) {
          this.inFlightRefresh = null;
        }
      }),
    };
    this.inFlightRefresh = flight;
    return flight.promise;
  }

  async testProxyPool(args: TestProxyPoolArgs = {}): Promise<ProxyPoolSnapshot> {
    try {
      const res = await this.callTool<Partial<ProxyPoolSnapshot>>(
        'app_test_proxy_pool',
        args as Record<string, unknown>
      );
      const nodes = Array.isArray(res.nodes) ? res.nodes : [];
      const totalCount = typeof res.totalCount === 'number' ? res.totalCount : nodes.length;
      const enabledCount =
        typeof res.enabledCount === 'number'
          ? res.enabledCount
          : nodes.filter((n) => n.enabled).length;
      const healthyCount =
        typeof res.healthyCount === 'number'
          ? res.healthyCount
          : nodes.filter((n) => n.enabled && n.healthy).length;
      return {
        enabled:
          typeof res.enabled === 'boolean' ? res.enabled : Boolean(args.proxyEnabled ?? true),
        strategy: res.strategy || args.proxyPoolStrategy || 'per_account',
        totalCount,
        enabledCount,
        healthyCount,
        nodes,
      };
    } catch (err) {
      if (isUnknownToolError(err)) {
        throw new Error(
          getCurrentLocale() === 'en'
            ? 'Backend server not yet reloaded (proxy pool probe unavailable). Toggle agy-colab off/on in Plugins Manager.'
            : '后端进程尚未重载（不支持代理池全池测速），请重载 agy-colab 插件后重试'
        );
      }
      throw err;
    }
  }

  async setAccountFrozen(
    accountId: string,
    frozen: boolean,
    force = false
  ): Promise<{ account?: AccountView }> {
    try {
      return await this.callTool<{ account?: AccountView }>('app_account_set_frozen', {
        accountId,
        frozen,
        ...(force ? { force: true } : {}),
      });
    } catch (err) {
      if (isUnknownToolError(err)) {
        throw new Error(
          getCurrentLocale() === 'en'
            ? 'Backend server not yet reloaded (credential freeze unavailable). Toggle agy-colab off/on in Plugins Manager.'
            : '后端进程尚未重载（暂不支持冻结凭据），请在 Plugins Manager 重载 agy-colab 后重试'
        );
      }
      throw err;
    }
  }

  async removeAccount(accountId: string, force = false): Promise<{ removed?: boolean }> {
    return this.callTool<{ removed?: boolean }>('app_account_remove', {
      accountId,
      ...(force ? { force: true } : {}),
    });
  }

  async checkUpdate(force = false): Promise<UpdateCheckResult> {
    try {
      return await this.callTool<UpdateCheckResult>('app_check_update', { force });
    } catch (err) {
      if (isUnknownToolError(err)) {
        throw new Error(
          getCurrentLocale() === 'en'
            ? 'Backend server not yet reloaded (plugin updater unavailable). Toggle agy-colab off/on in Plugins Manager.'
            : '后端进程尚未重载（暂不支持内置更新检查），请在 Plugins Manager 重载 agy-colab 后重试'
        );
      }
      throw err;
    }
  }

  async applyUpdate(args: { targetTag?: string; force?: boolean } = {}): Promise<UpdateApplyResult> {
    try {
      return await this.callTool<UpdateApplyResult>(
        'app_apply_update',
        args as Record<string, unknown>
      );
    } catch (err) {
      if (isUnknownToolError(err)) {
        throw new Error(
          getCurrentLocale() === 'en'
            ? 'Backend server not yet reloaded (plugin updater unavailable). Toggle agy-colab off/on in Plugins Manager.'
            : '后端进程尚未重载（暂不支持内置一键更新），请在 Plugins Manager 重载 agy-colab 后重试'
        );
      }
      throw err;
    }
  }

  async getHubState(): Promise<HubPublicState> {
    return this.callTool<HubPublicState>('app_hub_get', {});
  }

  async saveHubToken(input: {
    id?: string;
    label: string;
    token?: string;
    note?: string;
    isDefault?: boolean;
    verify?: boolean;
  }): Promise<{
    token: HfTokenPublicView;
    verification?: { ok: boolean; username?: string; error?: string };
    hub: HubPublicState;
  }> {
    return this.callTool('app_hub_save_token', input as Record<string, unknown>);
  }

  async deleteHubToken(id: string): Promise<{ deleted: boolean; hub: HubPublicState }> {
    return this.callTool('app_hub_delete_token', { id });
  }

  async verifyHubToken(id: string): Promise<{
    verification: { ok: boolean; username?: string; fullname?: string; tokenType?: string; error?: string };
    token: HfTokenPublicView;
    hub: HubPublicState;
  }> {
    return this.callTool('app_hub_verify_token', { id });
  }

  async saveHubSettings(
    patch: Partial<HubInjectionSettings>
  ): Promise<{ settings: HubInjectionSettings; hub: HubPublicState }> {
    return this.callTool('app_hub_save_settings', patch as Record<string, unknown>);
  }

  async syncHubToRuntime(input?: {
    endpoint?: string;
    hfProfile?: string;
  }): Promise<{ results: HubSyncResultItem[]; hub: HubPublicState }> {
    return this.callTool('app_hub_sync_runtime', (input ?? {}) as Record<string, unknown>);
  }

  async startDriveMount(input: {
    endpoint: string;
    mountPath?: string;
    forceRemount?: boolean;
    timeoutSec?: number;
  }): Promise<DriveMountResult> {
    try {
      return await this.callTool<DriveMountResult>(
        'app_drive_mount_start',
        input as Record<string, unknown>
      );
    } catch (err) {
      if (isUnknownToolError(err)) {
        throw new Error(
          getCurrentLocale() === 'en'
            ? 'Backend server not yet reloaded (Drive mount unavailable). Toggle agy-colab off/on in Plugins Manager.'
            : '后端进程尚未重载（暂不支持原生 Drive 挂载），请在 Plugins Manager 重载 agy-colab 后重试'
        );
      }
      throw err;
    }
  }

  async confirmDriveMount(input: {
    authSessionId: string;
    timeoutSec?: number;
  }): Promise<DriveMountResult> {
    try {
      return await this.callTool<DriveMountResult>(
        'app_drive_mount_confirm',
        input as Record<string, unknown>
      );
    } catch (err) {
      if (isUnknownToolError(err)) {
        throw new Error(
          getCurrentLocale() === 'en'
            ? 'Backend server not yet reloaded (Drive mount confirmation unavailable). Toggle agy-colab off/on in Plugins Manager.'
            : '后端进程尚未重载（暂不支持确认 Drive 挂载），请在 Plugins Manager 重载 agy-colab 后重试'
        );
      }
      throw err;
    }
  }

  async cancelDriveMount(authSessionId: string): Promise<DriveMountResult> {
    try {
      return await this.callTool<DriveMountResult>('app_drive_mount_cancel', {
        authSessionId,
      });
    } catch (err) {
      if (isUnknownToolError(err)) {
        return {
          ok: true,
          status: 'cancelled',
          endpoint: '',
          accountId: '',
          mountPath: '/content/drive',
          message: 'Cancelled',
          durationMs: 0,
        };
      }
      throw err;
    }
  }

  async openExternalUrl(url: string): Promise<boolean> {
    if (this.app && this.connected && this.canOpenLink) {
      try {
        await this.app.openLink({ url });
        return true;
      } catch {
        // fallback below
      }
    }
    if (!this.connected && typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
      return true;
    }
    return false;
  }
}

export const mcpClient = new McpBridgeClient();
