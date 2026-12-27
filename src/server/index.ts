import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getUiCapability,
  RESOURCE_MIME_TYPE,
  registerAppResource,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  InitializeRequestSchema,
  type ClientCapabilities,
  type InitializeRequest,
  type InitializeResult,
} from '@modelcontextprotocol/sdk/types.js';
import { ColabApiClient } from './colab/api.js';
import { AuthManager } from './colab/auth.js';
import { KeepAliveManager } from './colab/keepalive.js';
import { ensureKeepAliveDaemon } from './colab/keepalive-daemon.js';
import { createRaceNotifier } from './colab/notifier.js';
import { RaceManager } from './colab/racer.js';
import { RuntimeExecutor } from './colab/runtime-exec.js';
import { globalProxyPool } from './net/proxy-pool.js';
import { DashboardCache } from './state/dashboard-cache.js';
import { PluginStore } from './state/store.js';
import { registerAgentTools } from './tools/agent-tools.js';
import { registerAppOnlyTools } from './tools/app-tools.js';
import { runStdioSupervisor } from './stdio-supervisor.js';
import {
  closeInProcessLoopbackUiServers,
  openLoopbackUiPanel,
  readUiHtml,
  runLoopbackUiServerLoop,
  startLoopbackUiServer,
} from './ui/loopback-server.js';
import { PluginUpdater } from './updater/updater.js';

export { runLoopbackUiServerLoop, startLoopbackUiServer };

const APP_URI = 'ui://agy-colab/panel.html';
const SERVER_ENTRY_PATH = fileURLToPath(import.meta.url);
const __dirname = path.dirname(SERVER_ENTRY_PATH);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

export type ExtendedClientCapabilities =
  | (ClientCapabilities & {
      extensions?: Record<string, unknown>;
      experimental?: Record<string, unknown>;
    })
  | null
  | undefined;

export function clientSupportsMcpApps(
  capabilities: ExtendedClientCapabilities,
  clientInfo?: { name?: string; version?: string } | null
): boolean {
  if (capabilities && typeof capabilities === 'object') {
    const uiCap = getUiCapability(capabilities);
    if (uiCap) {
      if (!Array.isArray(uiCap.mimeTypes) || uiCap.mimeTypes.includes(RESOURCE_MIME_TYPE)) {
        return true;
      }
    }
    const extensions = capabilities.extensions;
    if (extensions && typeof extensions === 'object' && extensions['com.google.antigravity/ui']) {
      return true;
    }
    const experimental = capabilities.experimental;
    if (
      experimental &&
      typeof experimental === 'object' &&
      (experimental['io.modelcontextprotocol/ui'] || experimental['com.google.antigravity/ui'])
    ) {
      return true;
    }
  }
  if (typeof clientInfo?.name === 'string' && /antigravity/i.test(clientInfo.name)) {
    return true;
  }
  return false;
}

function resolveBootVersion(fallback: string): string {
  try {
    const manifestPath = path.join(PLUGIN_ROOT, 'plugin.json');
    if (fs.existsSync(manifestPath)) {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {
    // ignore and use compiled fallback
  }
  return fallback;
}

function computeServerBuildId(filePath = SERVER_ENTRY_PATH): string {
  try {
    return fs.statSync(filePath).mtimeMs.toString(36);
  } catch {
    return 'dev';
  }
}

export const SERVER_BOOT_BUILD_ID = computeServerBuildId();

function isMainEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const normalize = (filePath: string): string => {
    const resolved = path.resolve(filePath);
    try {
      const real = fs.realpathSync(resolved);
      return process.platform === 'win32' ? real.toLowerCase() : real;
    } catch {
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }
  };
  return normalize(argv1) === normalize(SERVER_ENTRY_PATH);
}

async function main(): Promise<void> {
  const store = new PluginStore();
  await store.ensureInitialized();
  const initialAccounts = await store.listAccounts().catch(() => []);
  globalProxyPool.setAffinityAccounts(initialAccounts.filter((a) => !a.frozen).map((a) => a.id));
  const auth = new AuthManager(store);
  const api = new ColabApiClient(store, auth);
  const cache = new DashboardCache();
  const bootVersion = resolveBootVersion('1.3.8');
  const colabRunScriptPath = path.join(__dirname, 'colab-run.mjs');
  const keepAlive = new KeepAliveManager(store, api, {
    ensureDaemonFn: async () => {
      await ensureKeepAliveDaemon({
        store,
        colabRunScriptPath,
        pluginVersion: bootVersion,
      });
    },
  });
  const executor = new RuntimeExecutor(store, api, keepAlive);
  keepAlive.setKernelBridge(executor);
  const notifier = createRaceNotifier();
  const racer = new RaceManager(store, api, cache, {
    keepAlive,
    notifier,
    autoMountDriveFn: async (card) => {
      await executor.trySilentAutoMountDrive(card.endpoint);
    },
  });
  const isSupervised = process.env.AGY_COLAB_SUPERVISED === '1' && typeof process.send === 'function';
  const requestHotReload = (reason: string): void => {
    if (isSupervised) {
      process.send?.({ type: 'agy-colab:hot-reload', reason });
    }
  };
  const updater = new PluginUpdater({
    pluginRoot: PLUGIN_ROOT,
    currentVersion: bootVersion,
    serverBuildId: SERVER_BOOT_BUILD_ID,
    hotReloadSupported: isSupervised,
    onRequestHotReload: isSupervised ? requestHotReload : undefined,
    store,
    racer,
  });

  let shuttingDown = false;
  const gracefulShutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await closeInProcessLoopbackUiServers();
      executor.dispose();
      keepAlive.stop();
      await racer.stopAndWait(8000);
    } catch (err) {
      console.error(`[agy-colab] Shutdown cleanup error (${reason}):`, err);
    } finally {
      try {
        globalProxyPool.recycleNode();
      } catch {
        // ignore proxy pool cleanup errors on exit
      }
    }
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void gracefulShutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void gracefulShutdown('SIGTERM');
  });
  process.stdin.once('end', () => {
    void gracefulShutdown('stdin:end');
  });
  process.stdin.once('close', () => {
    void gracefulShutdown('stdin:close');
  });
  if (isSupervised) {
    process.on('message', (msg: unknown) => {
      if (msg && typeof msg === 'object' && (msg as { type?: unknown }).type === 'agy-colab:shutdown-for-reload') {
        void gracefulShutdown('hot-reload');
      }
    });
    process.once('disconnect', () => {
      void gracefulShutdown('ipc:disconnect');
    });
  }

  const server = new McpServer(
    {
      name: 'agy-colab',
      version: '1.3.8',
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    }
  );

  registerAppResource(
    server,
    'Colab GPU Console',
    APP_URI,
    {
      description: 'Interactive Colab GPU monitor, simple OAuth login, racing dashboard, and runtime process manager.',
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: readUiHtml({
            pluginRoot: PLUGIN_ROOT,
            serverBuildId: computeServerBuildId(),
            loopbackConsole: false,
          }),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    })
  );

  let mcpAppClient = false;

  registerAgentTools(server, APP_URI, store, auth, api, cache, racer, SERVER_BOOT_BUILD_ID, updater, keepAlive, {
    taskPingScriptPath: path.join(__dirname, 'task-ping.mjs'),
    colabRunScriptPath,
    executor,
    isMcpAppClient: () => mcpAppClient,
    openFallbackPanel: () =>
      openLoopbackUiPanel({
        store,
        colabRunScriptPath,
        pluginVersion: bootVersion,
        pluginRoot: PLUGIN_ROOT,
      }),
  });

  const appOnlyTools: RegisteredTool[] = [];
  const appToolsServerProxy = new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === 'registerTool') {
        return (...args: unknown[]): RegisteredTool => {
          const registered = Reflect.apply(target.registerTool, target, args) as RegisteredTool;
          appOnlyTools.push(registered);
          return registered;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  registerAppOnlyTools(
    appToolsServerProxy,
    APP_URI,
    store,
    auth,
    api,
    cache,
    racer,
    SERVER_BOOT_BUILD_ID,
    updater,
    keepAlive,
    executor,
    notifier,
    colabRunScriptPath
  );

  for (const appTool of appOnlyTools) {
    appTool.enabled = false;
  }

  const syncAppToolsForClient = (
    capabilities: ExtendedClientCapabilities,
    clientInfo?: { name?: string; version?: string } | null
  ): void => {
    mcpAppClient = clientSupportsMcpApps(capabilities, clientInfo);
    for (const appTool of appOnlyTools) {
      appTool.enabled = mcpAppClient;
    }
  };

  const baseServer = server.server as unknown as {
    _oninitialize: (request: InitializeRequest) => Promise<InitializeResult>;
  };
  const originalOnInitialize = baseServer._oninitialize.bind(server.server);
  server.server.setRequestHandler(InitializeRequestSchema, async (request) => {
    const result = await originalOnInitialize(request);
    syncAppToolsForClient(
      request.params.capabilities as ExtendedClientCapabilities,
      request.params.clientInfo
    );
    return result;
  });
  server.server.oninitialized = () => {
    syncAppToolsForClient(
      server.server.getClientCapabilities() as ExtendedClientCapabilities,
      server.server.getClientVersion()
    );
  };

  keepAlive.start();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (isMainEntrypoint()) {
  const isWorker =
    process.argv.includes('--mcp-worker') ||
    process.env.AGY_COLAB_MCP_WORKER === '1' ||
    process.env.AGY_COLAB_NO_SUPERVISOR === '1';
  if (isWorker) {
    main().catch((err) => {
      console.error('[agy-colab] Fatal error:', err);
      process.exit(1);
    });
  } else {
    runStdioSupervisor(SERVER_ENTRY_PATH);
  }
}
