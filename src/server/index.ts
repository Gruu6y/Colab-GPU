import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESOURCE_MIME_TYPE, registerAppResource } from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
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
import { PluginUpdater } from './updater/updater.js';

const APP_URI = 'ui://agy-colab/panel.html';
const SERVER_ENTRY_PATH = fileURLToPath(import.meta.url);
const __dirname = path.dirname(SERVER_ENTRY_PATH);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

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

function resolveUiHtmlPath(): string {
  const override = (process.env.AGY_COLAB_UI_HTML || '').trim();
  if (override && fs.existsSync(override)) {
    return override;
  }
  const candidates = [
    path.join(__dirname, 'ui', 'index.html'),
    path.resolve(__dirname, '..', '..', 'dist', 'ui', 'index.html'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

interface UiHtmlCacheEntry {
  htmlPath: string;
  mtimeMs: number;
  serverBuildId: string;
  rendered: string;
}

let uiHtmlCache: UiHtmlCacheEntry | null = null;

function readUiHtml(): string {
  const htmlPath = resolveUiHtmlPath();
  let htmlMtimeMs: number;
  try {
    htmlMtimeMs = fs.statSync(htmlPath).mtimeMs;
  } catch {
    uiHtmlCache = null;
    return `<!doctype html><html><body style="font-family:sans-serif;padding:24px;"><h3>agy-colab UI bundle not found</h3><p>Expected at: ${htmlPath}</p><p>Run <code>npm run build</code> to generate dist/ui/index.html.</p></body></html>`;
  }
  const serverBuildId = computeServerBuildId();
  if (
    uiHtmlCache &&
    uiHtmlCache.htmlPath === htmlPath &&
    uiHtmlCache.mtimeMs === htmlMtimeMs &&
    uiHtmlCache.serverBuildId === serverBuildId
  ) {
    return uiHtmlCache.rendered;
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  const buildIdScript = `<script>window.__AGY_DISK_BUILD_ID__=${JSON.stringify(serverBuildId)};</script>`;
  const headCloseIdx = html.toLowerCase().lastIndexOf('</head>');
  const rendered =
    headCloseIdx >= 0
      ? `${html.slice(0, headCloseIdx)}${buildIdScript}${html.slice(headCloseIdx)}`
      : `${buildIdScript}${html}`;
  uiHtmlCache = {
    htmlPath,
    mtimeMs: htmlMtimeMs,
    serverBuildId,
    rendered,
  };
  return rendered;
}

async function main(): Promise<void> {
  const store = new PluginStore();
  await store.ensureInitialized();
  const auth = new AuthManager(store);
  const api = new ColabApiClient(store, auth);
  const cache = new DashboardCache();
  const bootVersion = resolveBootVersion('1.3.4');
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
  const updater = new PluginUpdater({
    pluginRoot: PLUGIN_ROOT,
    currentVersion: bootVersion,
    store,
    racer,
  });

  let shuttingDown = false;
  const gracefulShutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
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

  const server = new McpServer(
    {
      name: 'agy-colab',
      version: '1.3.4',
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
          text: readUiHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    })
  );

  registerAgentTools(server, APP_URI, store, auth, api, cache, racer, SERVER_BOOT_BUILD_ID, updater, keepAlive, {
    taskPingScriptPath: path.join(__dirname, 'task-ping.mjs'),
    colabRunScriptPath,
    executor,
  });
  registerAppOnlyTools(
    server,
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
    notifier
  );

  keepAlive.start();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[agy-colab] Fatal error:', err);
  process.exit(1);
});
