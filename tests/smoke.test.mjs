import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const serverEntry = path.join(repoRoot, 'dist', 'server.mjs');

class StdioMcpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.buffer = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      while (true) {
        const nl = this.buffer.indexOf('\n');
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result);
        } else if (msg.id === undefined && typeof msg.method === 'string') {
          this.notifications.push(msg);
        }
      }
    });
    proc.once('exit', (code, signal) => {
      for (const { reject } of this.pending.values()) {
        reject(new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 10000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
}

async function stopChildProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => {
    proc.once('exit', () => resolve());
    proc.once('close', () => resolve());
  });
  try {
    proc.stdin?.end();
  } catch {
    // ignore
  }
  const killTimer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, 500);
  killTimer.unref?.();
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
  clearTimeout(killTimer);
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

test('MCP stdio server initializes with MCP-App capabilities, serves ui:// resource, and enforces visibility metadata', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-test-'));
  const proc = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      AGY_COLAB_DATA_DIR: tempDataDir,
      AGY_COLAB_DISABLE_OS_NOTIFY: '1',
      AGY_COLAB_DISABLE_DAEMON: '1',
      AGY_COLAB_NO_BROWSER: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const client = new StdioMcpClient(proc);
  try {
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': {
            mimeTypes: ['text/html;profile=mcp-app'],
          },
        },
      },
      clientInfo: { name: 'antigravity-smoke-test', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo.name, 'agy-colab');
    assert.ok(initRes.capabilities.resources);
    assert.ok(initRes.capabilities.tools);

    client.notify('notifications/initialized', {});

    const toolsRes = await client.request('tools/list', {});
    const byName = Object.fromEntries(toolsRes.tools.map((t) => [t.name, t]));

    assert.ok(byName.colab_open_panel, 'colab_open_panel must exist');
    const entrypoints = byName.colab_open_panel._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.deepEqual(
      entrypoints.map((e) => e.type),
      ['global']
    );
    assert.equal(byName.colab_open_panel._meta?.ui?.resourceUri, 'ui://agy-colab/panel.html');
    assert.deepEqual(Object.keys(byName.colab_open_panel.inputSchema?.properties || {}), []);

    // Verify no model-visible keepalive tool exists and app_set_keepalive stays app-only
    for (const toolName of Object.keys(byName)) {
      if (toolName.startsWith('colab_')) {
        assert.ok(!toolName.includes('keepalive'), `Keep-alive must stay UI-only, found ${toolName}`);
      }
    }
    assert.ok(byName.app_set_keepalive, 'app_set_keepalive must exist');
    assert.deepEqual(byName.app_set_keepalive._meta?.ui?.visibility, ['app']);

    assert.ok(byName.app_get_dashboard, 'app_get_dashboard must exist');
    assert.deepEqual(byName.app_get_dashboard._meta?.ui?.visibility, ['app']);
    assert.deepEqual(
      Object.keys(byName.app_get_dashboard.inputSchema?.properties || {}),
      ['localOnly', 'background']
    );
    assert.deepEqual(byName.app_get_dashboard.inputSchema?.required || [], []);
    assert.equal('demo' in (byName.app_get_dashboard.inputSchema?.properties || {}), false);
    assert.deepEqual(byName.app_stop_runtime._meta?.ui?.visibility, ['app']);

    // New app-only tools & model-visible token refresh tool
    assert.ok(byName.app_refresh_dashboard, 'app_refresh_dashboard must exist');
    assert.deepEqual(byName.app_refresh_dashboard._meta?.ui?.visibility, ['app']);
    assert.deepEqual(Object.keys(byName.app_refresh_dashboard.inputSchema?.properties || {}), []);

    assert.ok(byName.app_test_proxy_pool, 'app_test_proxy_pool must exist');
    assert.deepEqual(byName.app_test_proxy_pool._meta?.ui?.visibility, ['app']);

    assert.ok(byName.app_add_balance_batch, 'app_add_balance_batch must exist');
    assert.deepEqual(byName.app_add_balance_batch._meta?.ui?.visibility, ['app']);

    assert.ok(byName.app_check_update, 'app_check_update must exist');
    assert.deepEqual(byName.app_check_update._meta?.ui?.visibility, ['app']);

    assert.ok(byName.app_apply_update, 'app_apply_update must exist');
    assert.deepEqual(byName.app_apply_update._meta?.ui?.visibility, ['app']);

    assert.ok(byName.app_reload_server, 'app_reload_server must exist');
    assert.deepEqual(byName.app_reload_server._meta?.ui?.visibility, ['app']);

    assert.ok(byName.app_account_remove, 'app_account_remove must exist');
    assert.deepEqual(byName.app_account_remove._meta?.ui?.visibility, ['app']);

    assert.ok(byName.app_account_set_frozen, 'app_account_set_frozen must exist');
    assert.deepEqual(byName.app_account_set_frozen._meta?.ui?.visibility, ['app']);

    assert.ok(byName.app_account_update, 'app_account_update must exist');
    assert.deepEqual(byName.app_account_update._meta?.ui?.visibility, ['app']);
    assert.equal(
      byName.app_account_update.inputSchema?.properties?.autoMountDrive?.type,
      'boolean',
      'app_account_update must expose boolean autoMountDrive preference'
    );

    // Dual-visibility boundary: no model-visible colab_* tool may expose credential delete or freeze
    for (const tool of toolsRes.tools) {
      if (tool._meta?.ui?.visibility === undefined) {
        assert.ok(
          !/^colab_.*(?:account|credential).*(?:remove|delete|freeze|unfreeze)|^colab_.*(?:remove_account|freeze)/i.test(
            tool.name
          ),
          `Model-visible tool ${tool.name} must not expose credential delete/freeze`
        );
      }
    }

    assert.ok(byName.colab_refresh_card_token, 'colab_refresh_card_token must exist');
    assert.equal(byName.colab_refresh_card_token._meta?.ui?.visibility, undefined, 'colab_refresh_card_token must be model-visible');

    assert.ok(byName.colab_release_card, 'colab_release_card must exist');
    assert.equal(byName.colab_release_card._meta?.ui?.visibility, undefined, 'colab_release_card must be model-visible');
    const releaseActionEnum = byName.colab_release_card.inputSchema?.properties?.action?.enum || [];
    assert.ok(releaseActionEnum.includes('ready'), 'colab_release_card action enum must include ready');
    assert.ok(releaseActionEnum.includes('release_to_ready'), 'colab_release_card action enum must include release_to_ready');
    assert.ok(releaseActionEnum.includes('stop'), 'colab_release_card action enum must include stop');

    for (const raceAgentTool of ['colab_race_start', 'colab_race_status', 'colab_race_stop']) {
      assert.ok(byName[raceAgentTool], `${raceAgentTool} must exist`);
      assert.equal(
        byName[raceAgentTool]._meta?.ui?.visibility,
        undefined,
        `${raceAgentTool} must be model-visible`
      );
    }
    for (const raceAppTool of ['app_race_start', 'app_race_status', 'app_race_stop', 'app_race_dismiss']) {
      assert.ok(byName[raceAppTool], `${raceAppTool} must exist`);
      assert.deepEqual(byName[raceAppTool]._meta?.ui?.visibility, ['app']);
    }

    // Verify v1.3.2+ data-plane colab_* tools & UI-only app_hub_* / app_drive_mount_* / app_tunnel_* tools
    for (const execTool of [
      'colab_exec',
      'colab_exec_logs',
      'colab_files',
      'colab_kernel',
      'colab_mount_drive',
      'colab_tunnel',
    ]) {
      assert.ok(byName[execTool], `${execTool} must exist`);
      assert.equal(byName[execTool]._meta?.ui?.visibility, undefined, `${execTool} must be model-visible`);
    }
    for (const hubTool of [
      'app_hub_get',
      'app_hub_save_token',
      'app_hub_delete_token',
      'app_hub_verify_token',
      'app_hub_save_settings',
      'app_hub_sync_runtime',
      'app_drive_mount_start',
      'app_drive_mount_confirm',
      'app_drive_mount_cancel',
      'app_tunnel_manage',
    ]) {
      assert.ok(byName[hubTool], `${hubTool} must exist`);
      assert.deepEqual(byName[hubTool]._meta?.ui?.visibility, ['app'], `${hubTool} must stay app-only`);
    }

    const colabTools = toolsRes.tools.filter((t) => t.name.startsWith('colab_'));
    const appTools = toolsRes.tools.filter((t) => t.name.startsWith('app_'));
    assert.equal(colabTools.length, 19, `Expected 19 colab_* tools, got ${colabTools.length}`);
    assert.equal(appTools.length, 35, `Expected 35 app_* tools, got ${appTools.length}`);

    // Verify app_test_race_notify stays app-only and no colab_* tool exposes notify test/config
    assert.ok(byName.app_test_race_notify, 'app_test_race_notify must exist');
    assert.deepEqual(byName.app_test_race_notify._meta?.ui?.visibility, ['app']);
    for (const tool of colabTools) {
      assert.ok(!/notify/i.test(tool.name), `Model-visible tool ${tool.name} must not expose notify test/config`);
    }

    const resRead = await client.request('resources/read', { uri: 'ui://agy-colab/panel.html' });
    assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');
    const html = resRead.contents[0].text;
    assert.ok(html.includes('<div id="root"></div>'));
    assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);

    // Extract injected serverBuildId handshake tag from HTML resource and ensure loopback flag is NOT injected
    const buildIdMatch = html.match(/<script>window\.__AGY_DISK_BUILD_ID__\s*=\s*"([^"]+)";([^<]*)<\/script>/);
    assert.ok(buildIdMatch && buildIdMatch[1], 'UI HTML must inject window.__AGY_DISK_BUILD_ID__');
    assert.ok(
      !buildIdMatch[2].includes('__AGY_LOOPBACK_CONSOLE__'),
      'MCP-App ui:// resource head injection must not include __AGY_LOOPBACK_CONSOLE__'
    );
    assert.ok(
      !/window\.__AGY_LOOPBACK_CONSOLE__\s*=\s*true/.test(html),
      'MCP-App ui:// resource must not inject window.__AGY_LOOPBACK_CONSOLE__=true'
    );
    const diskBuildId = buildIdMatch[1];

    // Call colab_open_panel, app_get_dashboard, and app_refresh_dashboard with empty {}
    const openRes = await client.request('tools/call', { name: 'colab_open_panel', arguments: {} });
    assert.ok(!openRes.isError);
    assert.ok(Array.isArray(openRes.structuredContent.accounts));
    assert.ok(Array.isArray(openRes.structuredContent.runtimes));
    assert.equal(openRes.structuredContent.mode, 'live');
    assert.equal(openRes.structuredContent.protocolVersion, 3);
    assert.equal(openRes.structuredContent.serverBuildId, diskBuildId);
    assert.ok(openRes.structuredContent.proxyPoolStatus);
    assert.ok('activeRace' in openRes.structuredContent);
    assert.equal(openRes.structuredContent.panelMode, undefined, 'MCP-App client must stay in native panel mode');
    assert.equal(
      fs.existsSync(path.join(tempDataDir, 'ui-console.json')),
      false,
      'colab_open_panel from MCP-App client must NOT spawn loopback server or create ui-console.json'
    );

    const dashRes = await client.request('tools/call', { name: 'app_get_dashboard', arguments: {} });
    assert.equal(dashRes.structuredContent.mode, 'live');
    assert.equal(dashRes.structuredContent.protocolVersion, 3);
    assert.equal(dashRes.structuredContent.serverBuildId, diskBuildId);
    assert.equal(dashRes.structuredContent.config.defaultKeepAlive, true);
    assert.ok(typeof dashRes.structuredContent.pluginVersion === 'string' && dashRes.structuredContent.pluginVersion.length > 0);
    assert.ok(dashRes.structuredContent.proxyPoolStatus);

    const refreshRes = await client.request('tools/call', { name: 'app_refresh_dashboard', arguments: {} });
    assert.equal(refreshRes.structuredContent.protocolVersion, 3);
    assert.equal(refreshRes.structuredContent.serverBuildId, diskBuildId);
    assert.ok(refreshRes.structuredContent.proxyPoolStatus);

    // Verify app_set_config validates proxyPool strictly and masks credentials in proxyPoolStatus
    let rejectedSocks = false;
    try {
      const badCfg = await client.request('tools/call', {
        name: 'app_set_config',
        arguments: {
          proxyPool: [{ id: 'bad-1', name: 'Socks', url: 'socks5://127.0.0.1:1080', enabled: true }],
        },
      });
      rejectedSocks = Boolean(badCfg?.isError);
    } catch {
      rejectedSocks = true;
    }
    assert.equal(rejectedSocks, true, 'app_set_config must reject socks5:// proxy nodes');

    // Local stub proxy on 127.0.0.1 so app_test_proxy_pool never touches the internet
    const stubProxy = net.createServer((socket) => {
      socket.once('data', () => {
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n');
      });
      socket.on('error', () => {});
    });
    await new Promise((resolve) => stubProxy.listen(0, '127.0.0.1', resolve));
    const stubPort = stubProxy.address().port;
    try {
      const secretProxyUrl = `http://alice:superSecretPass99@127.0.0.1:${stubPort}`;
      const setCfgRes = await client.request('tools/call', {
        name: 'app_set_config',
        arguments: {
          proxyEnabled: true,
          proxyPoolStrategy: 'fastest',
          proxyPool: [{ id: 'node-local', name: 'Local Stub', url: secretProxyUrl, enabled: true }],
        },
      });
      assert.ok(!setCfgRes.isError);
      assert.equal(setCfgRes.structuredContent.config.proxyPoolStrategy, 'fastest');
      assert.equal(setCfgRes.structuredContent.proxyPoolStatus.nodes.length, 1);
      assert.ok(
        !JSON.stringify(setCfgRes.structuredContent.proxyPoolStatus).includes('superSecretPass99'),
        'proxyPoolStatus must mask proxy credentials'
      );

      // Probe via app_test_proxy_pool against local stub (ZERO real internet requests)
      const probeRes = await client.request('tools/call', {
        name: 'app_test_proxy_pool',
        arguments: {
          proxyEnabled: true,
          proxyPoolStrategy: 'fastest',
          proxyPool: [{ id: 'node-local', name: 'Local Stub', url: secretProxyUrl, enabled: true }],
        },
      });
      assert.ok(!probeRes.isError);
      assert.equal(probeRes.structuredContent.nodes.length, 1);
      assert.equal(probeRes.structuredContent.nodes[0].id, 'node-local');
      assert.ok(
        !JSON.stringify(probeRes.structuredContent).includes('superSecretPass99'),
        'app_test_proxy_pool output must never leak proxy credentials'
      );
    } finally {
      stubProxy.close();
    }

    // Verify app_add_balance_batch records a 90-day batch
    const batchRes = await client.request('tools/call', {
      name: 'app_add_balance_batch',
      arguments: {
        accountId: 'smoke-acct',
        amountCu: 500,
        grantedAt: '2026-12-01T00:00:00.000Z',
      },
    });
    assert.ok(!batchRes.isError);
    assert.equal(batchRes.structuredContent.batch.initialCu, 500);
    assert.ok(batchRes.structuredContent.batch.expiresAt);
    assert.equal(batchRes.structuredContent.summary.remainingCu, 500);

    // Verify PKCE OAuth start returns official Cloud SDK redirect URI
    const oauthRes = await client.request('tools/call', { name: 'app_oauth_start', arguments: {} });
    const authUrl = oauthRes.structuredContent.authUrl;
    assert.ok(authUrl.includes('sdk.cloud.google.com%2Fapplicationdefaultauthcode.html'));
    assert.ok(authUrl.includes('token_usage=remote'));
    assert.ok(authUrl.includes('code_challenge_method=S256'));

    // Verify legacy scanner does not leak secrets
    const scanRes = await client.request('tools/call', { name: 'app_legacy_scan', arguments: {} });
    const serialized = JSON.stringify(scanRes.structuredContent);
    assert.ok(!serialized.includes('refresh_token'));
    assert.ok(!serialized.includes('client_secret'));

    // Verify app_set_config persists defaultKeepAlive, persistentKeepAlive, kernelKeepAlive, and raceNotify* toggles
    const disableDefaultRes = await client.request('tools/call', {
      name: 'app_set_config',
      arguments: {
        defaultKeepAlive: false,
        persistentKeepAlive: false,
        kernelKeepAlive: false,
        raceNotifyDesktop: false,
        raceNotifySound: false,
      },
    });
    assert.ok(!disableDefaultRes.isError);
    assert.equal(disableDefaultRes.structuredContent.config.defaultKeepAlive, false);
    assert.equal(disableDefaultRes.structuredContent.config.persistentKeepAlive, false);
    assert.equal(disableDefaultRes.structuredContent.config.kernelKeepAlive, false);
    assert.equal(disableDefaultRes.structuredContent.config.raceNotifyDesktop, false);
    assert.equal(disableDefaultRes.structuredContent.config.raceNotifySound, false);

    const enableDefaultRes = await client.request('tools/call', {
      name: 'app_set_config',
      arguments: {
        defaultKeepAlive: true,
        persistentKeepAlive: true,
        kernelKeepAlive: true,
        raceNotifyDesktop: true,
        raceNotifySound: true,
      },
    });
    assert.ok(!enableDefaultRes.isError);
    assert.equal(enableDefaultRes.structuredContent.config.defaultKeepAlive, true);
    assert.equal(enableDefaultRes.structuredContent.config.persistentKeepAlive, true);
    assert.equal(enableDefaultRes.structuredContent.config.kernelKeepAlive, true);
    assert.equal(enableDefaultRes.structuredContent.config.raceNotifyDesktop, true);
    assert.equal(enableDefaultRes.structuredContent.config.raceNotifySound, true);

    // Verify app_test_race_notify executes cleanly under AGY_COLAB_DISABLE_OS_NOTIFY=1
    const notifyTestRes = await client.request('tools/call', {
      name: 'app_test_race_notify',
      arguments: { locale: 'en' },
    });
    assert.ok(!notifyTestRes.isError);
    assert.equal(notifyTestRes.structuredContent.desktopSent, false);
    assert.equal(notifyTestRes.structuredContent.soundPlayed, false);
    assert.equal(notifyTestRes.structuredContent.platform, process.platform);

    // Verify app_set_keepalive toggles per-endpoint keepalive and persists to leases.json
    const setKaRes = await client.request('tools/call', {
      name: 'app_set_keepalive',
      arguments: {
        endpoint: 'm-s-smoke-test',
        enabled: true,
        accountId: 'acct-smoke',
      },
    });
    assert.ok(!setKaRes.isError);
    assert.equal(setKaRes.structuredContent.endpoint, 'm-s-smoke-test');
    assert.equal(setKaRes.structuredContent.keepAliveEnabled, true);
    const leasesDisk = JSON.parse(fs.readFileSync(path.join(tempDataDir, 'leases.json'), 'utf8'));
    assert.equal(leasesDisk['m-s-smoke-test']?.keepAliveEnabled, true);
    assert.equal(leasesDisk['m-s-smoke-test']?.accountId, 'acct-smoke');
    assert.equal(leasesDisk['m-s-smoke-test']?.owner, '');
    assert.equal(leasesDisk['m-s-smoke-test']?.state, undefined);

    // Verify Model Hub token isolation: raw token NEVER leaves app_hub_* or appears in colab_status
    const testHfSecret = 'hf_' + 'SmokeSecretVal'.repeat(2);
    const saveHubRes = await client.request('tools/call', {
      name: 'app_hub_save_token',
      arguments: {
        label: 'Smoke Profile',
        token: testHfSecret,
        note: 'smoke isolation check',
        isDefault: true,
        verify: false,
      },
    });
    assert.ok(!saveHubRes.isError);
    assert.ok(!JSON.stringify(saveHubRes).includes(testHfSecret), 'app_hub_save_token must not echo raw HF token');
    assert.ok(saveHubRes.structuredContent.token.maskedToken.includes('...'));

    const statusAfterHub = await client.request('tools/call', { name: 'colab_status', arguments: {} });
    assert.ok(!statusAfterHub.isError);
    assert.ok(
      !JSON.stringify(statusAfterHub).includes(testHfSecret),
      'colab_status must never expose raw HF token'
    );
    assert.equal(statusAfterHub.structuredContent.hubSummary?.totalTokens, 1);

    const delHubRes = await client.request('tools/call', {
      name: 'app_hub_delete_token',
      arguments: { id: saveHubRes.structuredContent.token.id },
    });
    assert.ok(!delHubRes.isError);
    assert.equal(delHubRes.structuredContent.deleted, true);

    // Parallel MCP tool burst over live stdio transport (Bug #4 regression check)
    const burst = await Promise.all([
      client.request('tools/call', { name: 'colab_open_panel', arguments: {} }),
      client.request('tools/call', { name: 'app_get_dashboard', arguments: {} }),
      client.request('tools/call', { name: 'app_refresh_dashboard', arguments: {} }),
      client.request('tools/call', { name: 'colab_discover_ready_cards', arguments: {} }),
      client.request('tools/call', { name: 'colab_status', arguments: {} }),
      client.request('tools/call', { name: 'colab_race_status', arguments: {} }),
    ]);
    for (const [idx, res] of burst.entries()) {
      assert.ok(!res.isError, `Concurrent burst call #${idx} returned isError=true`);
    }
    assert.equal(
      fs.existsSync(path.join(tempDataDir, 'ui-console.json')),
      false,
      'MCP-App session must never create ui-console.json'
    );
    const listChangedNotifications = client.notifications.filter(
      (n) => n.method === 'notifications/tools/list_changed'
    );
    assert.equal(
      listChangedNotifications.length,
      0,
      'MCP-App handshake must not emit unsolicited notifications/tools/list_changed'
    );
  } finally {
    await stopChildProcess(proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Plain MCP stdio client hides all app_* tools with zero list_changed notifications and rejects direct app_* calls', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-plain-mcp-'));
  const proc = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      AGY_COLAB_DATA_DIR: tempDataDir,
      AGY_COLAB_DISABLE_OS_NOTIFY: '1',
      AGY_COLAB_DISABLE_DAEMON: '1',
      AGY_COLAB_NO_BROWSER: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const client = new StdioMcpClient(proc);
  try {
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'codex-mcp-client', version: '0.166.0' },
    });
    assert.equal(initRes.serverInfo.name, 'agy-colab');
    assert.ok(initRes.capabilities.tools);

    client.notify('notifications/initialized', {});

    const toolsRes = await client.request('tools/list', {});
    const colabTools = toolsRes.tools.filter((t) => t.name.startsWith('colab_'));
    const appTools = toolsRes.tools.filter((t) => t.name.startsWith('app_'));

    assert.equal(colabTools.length, 19, `Expected exactly 19 colab_* tools, got ${colabTools.length}`);
    assert.equal(appTools.length, 0, `Expected 0 app_* tools for plain MCP client, got ${appTools.length}`);
    assert.equal(toolsRes.tools.length, 19, 'Plain MCP client tools/list must expose only the 19 colab_* tools');

    // Allow a brief tick to verify zero unsolicited notifications/tools/list_changed arrive
    await new Promise((resolve) => setTimeout(resolve, 60));
    const listChanged = client.notifications.filter(
      (n) => n.method === 'notifications/tools/list_changed'
    );
    assert.equal(
      listChanged.length,
      0,
      `Expected 0 notifications/tools/list_changed notifications, got ${listChanged.length}`
    );

    // Direct calls to disabled app_* tools must be rejected (JSON-RPC error or isError: true)
    for (const callSpec of [
      { name: 'app_get_dashboard', arguments: {} },
      { name: 'app_account_remove', arguments: { accountId: 'nonexistent' } },
      { name: 'app_reload_server', arguments: {} },
      { name: 'app_tunnel_manage', arguments: { action: 'list' } },
    ]) {
      let rejected = false;
      try {
        const res = await client.request('tools/call', callSpec);
        rejected = Boolean(res?.isError);
      } catch {
        rejected = true;
      }
      assert.equal(
        rejected,
        true,
        `Plain MCP client tools/call on ${callSpec.name} must be rejected`
      );
    }
  } finally {
    await stopChildProcess(proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
