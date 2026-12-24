import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const builtDistDir = path.join(repoRoot, 'dist');
const builtServerEntry = path.join(builtDistDir, 'server.mjs');
const repoNodeModules = path.join(repoRoot, 'node_modules');

const EXTERNAL_RUNTIME_PACKAGES = ['@modelcontextprotocol', 'undici', 'zod'];

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitFor(predicate, timeoutMs = 15_000, intervalMs = 30, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function buildChildEnv(overrides) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') env[k] = v;
  }
  delete env.AGY_COLAB_MCP_WORKER;
  delete env.AGY_COLAB_NO_SUPERVISOR;
  delete env.AGY_COLAB_SUPERVISED;
  return {
    ...env,
    AGY_COLAB_DISABLE_OS_NOTIFY: '1',
    AGY_COLAB_DISABLE_DAEMON: '1',
    AGY_COLAB_NO_BROWSER: '1',
    ...overrides,
  };
}

/**
 * Starts a minimal local mock GitHub Releases HTTP server so app_check_update
 * runs deterministically offline with zero external network traffic.
 */
async function startMockUpdateServer(latestTag = 'v1.3.8') {
  const server = http.createServer((req, res) => {
    const reqPath = req.url || '/';
    if (reqPath === '/repos/Gruu6y/Colab-GPU/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: latestTag,
          name: `Colab GPU ${latestTag}`,
          html_url: `https://github.com/Gruu6y/Colab-GPU/releases/tag/${latestTag}`,
          published_at: '2026-12-24T00:00:00Z',
          body: 'Mock release metadata for stdio-supervisor tests',
          assets: [],
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Creates an isolated temporary copy of { plugin.json, dist/ } plus a portable
 * node_modules directory linking only the external runtime packages back to repoRoot.
 */
function createIsolatedPluginEnv(initialVersion = '1.3.8') {
  assert.ok(fs.existsSync(builtServerEntry), 'dist/server.mjs must be built before running supervisor tests');

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-supervisor-'));
  const pluginDir = path.join(rootDir, 'plugin');
  const dataDir = path.join(rootDir, 'data');
  const nmDir = path.join(pluginDir, 'node_modules');

  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(nmDir, { recursive: true });

  const baseManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
  const manifestPath = path.join(pluginDir, 'plugin.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ ...baseManifest, version: initialVersion }, null, 2),
    'utf8'
  );

  fs.cpSync(builtDistDir, path.join(pluginDir, 'dist'), { recursive: true });

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const createdLinks = [];
  for (const pkg of EXTERNAL_RUNTIME_PACKAGES) {
    const srcPkg = path.join(repoNodeModules, pkg);
    const dstPkg = path.join(nmDir, pkg);
    fs.symlinkSync(srcPkg, dstPkg, linkType);
    createdLinks.push(dstPkg);
  }

  return {
    rootDir,
    pluginDir,
    dataDir,
    manifestPath,
    serverPath: path.join(pluginDir, 'dist', 'server.mjs'),
    cleanup() {
      for (const linkPath of createdLinks) {
        try {
          if (fs.existsSync(linkPath) || fs.lstatSync(linkPath)) {
            fs.unlinkSync(linkPath);
          }
        } catch {
          // ignore already removed links
        }
      }
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
    },
  };
}

async function connectSupervisorClient({ serverPath, dataDir, mockApiBase, mcpApp }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: buildChildEnv({
      AGY_COLAB_DATA_DIR: dataDir,
      AGY_COLAB_UPDATE_API_BASE: mockApiBase,
      AGY_COLAB_UPDATE_WEB_BASE: mockApiBase,
    }),
    stderr: 'pipe',
  });

  const stderrChunks = [];
  transport.stderr?.on('data', (chunk) => {
    stderrChunks.push(String(chunk));
  });

  const capabilities = mcpApp
    ? {
        experimental: {
          'io.modelcontextprotocol/ui': {
            mimeTypes: ['text/html;profile=mcp-app'],
          },
        },
      }
    : {};

  const client = new Client(
    { name: mcpApp ? 'supervisor-mcp-app-test' : 'supervisor-plain-mcp-test', version: '1.0.0' },
    { capabilities }
  );

  let toolsListChangedCount = 0;
  let resourcesListChangedCount = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    toolsListChangedCount += 1;
  });
  client.setNotificationHandler(ResourceListChangedNotificationSchema, () => {
    resourcesListChangedCount += 1;
  });

  await client.connect(transport);
  return {
    client,
    transport,
    getSupervisorPid: () => transport.pid,
    getToolsListChangedCount: () => toolsListChangedCount,
    getResourcesListChangedCount: () => resourcesListChangedCount,
    getStderr: () => stderrChunks.join(''),
    async close() {
      try {
        await client.close();
      } catch {
        // ignore close errors during cleanup
      }
      try {
        await transport.close();
      } catch {
        // ignore close errors during cleanup
      }
    },
  };
}

test('Supervisor Test 1: Capability negotiation exposes 18/0 tools for plain MCP and 18/34 + hotReloadSupported for MCP-App', async () => {
  const env = createIsolatedPluginEnv('1.3.8');
  const mockApi = await startMockUpdateServer('v1.3.8');
  let plainSession = null;
  let appSession = null;
  const knownWorkerPids = new Set();

  try {
    // 1a. Standard MCP client (capabilities: {})
    plainSession = await connectSupervisorClient({
      serverPath: env.serverPath,
      dataDir: env.dataDir,
      mockApiBase: mockApi.baseUrl,
      mcpApp: false,
    });
    const plainList = await plainSession.client.listTools();
    const plainColab = plainList.tools.filter((t) => t.name.startsWith('colab_'));
    const plainApp = plainList.tools.filter((t) => t.name.startsWith('app_'));
    assert.equal(plainColab.length, 18, `Expected 18 colab_* tools, got ${plainColab.length}`);
    assert.equal(plainApp.length, 0, `Expected 0 app_* tools for plain MCP client, got ${plainApp.length}`);
    assert.equal(plainList.tools.length, 18, 'Plain MCP client must only see the 18 colab_* tools');

    // Direct call to app_reload_server must be rejected for plain MCP client
    let plainReloadRejected = false;
    try {
      const res = await plainSession.client.callTool({ name: 'app_reload_server', arguments: {} });
      plainReloadRejected = Boolean(res?.isError);
    } catch {
      plainReloadRejected = true;
    }
    assert.equal(plainReloadRejected, true, 'Plain MCP client must not be able to invoke app_reload_server');

    await plainSession.close();
    const plainSupPid = plainSession.getSupervisorPid();
    if (plainSupPid) {
      await waitFor(() => !isPidAlive(plainSupPid), 8_000, 30, 'plain supervisor exit');
    }
    plainSession = null;

    // 1b. MCP-App client (capabilities.experimental['io.modelcontextprotocol/ui'])
    appSession = await connectSupervisorClient({
      serverPath: env.serverPath,
      dataDir: env.dataDir,
      mockApiBase: mockApi.baseUrl,
      mcpApp: true,
    });
    const supervisorPid = appSession.getSupervisorPid();
    assert.ok(Number.isInteger(supervisorPid) && supervisorPid > 0, 'Supervisor PID must be valid');

    const appList = await appSession.client.listTools();
    const appColab = appList.tools.filter((t) => t.name.startsWith('colab_'));
    const appOnly = appList.tools.filter((t) => t.name.startsWith('app_'));
    assert.equal(appColab.length, 18, `Expected 18 colab_* tools, got ${appColab.length}`);
    assert.equal(appOnly.length, 34, `Expected 34 app_* tools, got ${appOnly.length}`);

    const reloadTool = appList.tools.find((t) => t.name === 'app_reload_server');
    assert.ok(reloadTool, 'app_reload_server must be registered for MCP-App clients');
    assert.deepEqual(reloadTool._meta?.ui?.visibility, ['app']);

    const checkRes = await appSession.client.callTool({ name: 'app_check_update', arguments: { force: true } });
    assert.ok(!checkRes.isError, 'app_check_update must succeed');
    const sc = checkRes.structuredContent;
    assert.equal(sc.hotReloadSupported, true, 'Supervised worker must report hotReloadSupported=true');
    assert.equal(sc.currentVersion, '1.3.8');
    assert.ok(Number.isInteger(sc.pid) && sc.pid > 0 && sc.pid !== supervisorPid, 'Worker PID must differ from supervisor PID');
    knownWorkerPids.add(sc.pid);

    const reloadRes = await appSession.client.callTool({ name: 'app_reload_server', arguments: {} });
    assert.ok(!reloadRes.isError, 'app_reload_server must be callable by MCP-App client');
    assert.equal(reloadRes.structuredContent.reloading, true);
    assert.equal(reloadRes.structuredContent.supervised, true);
    assert.equal(reloadRes.structuredContent.pid, sc.pid);

    await waitFor(
      () => appSession.getToolsListChangedCount() >= 1 && appSession.getResourcesListChangedCount() >= 1,
      15_000,
      30,
      'list_changed notifications after app_reload_server'
    );

    const postCheck = await appSession.client.callTool({ name: 'app_check_update', arguments: { force: true } });
    assert.ok(!postCheck.isError);
    assert.ok(
      Number.isInteger(postCheck.structuredContent.pid) && postCheck.structuredContent.pid !== sc.pid,
      'Reloaded worker must run under a new PID'
    );
    knownWorkerPids.add(postCheck.structuredContent.pid);
  } finally {
    if (plainSession) await plainSession.close();
    if (appSession) await appSession.close();
    for (const pid of knownWorkerPids) {
      await waitFor(() => !isPidAlive(pid), 5_000, 30, `worker ${pid} teardown`).catch(() => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      });
    }
    await mockApi.close();
    env.cleanup();
  }
});

test('Supervisor Test 2: Zero-restart live hot-swap (1.3.8 -> 1.3.9 on disk) over single open stdio connection', async () => {
  const env = createIsolatedPluginEnv('1.3.8');
  const mockApi = await startMockUpdateServer('v1.3.9');
  let session = null;
  const knownWorkerPids = new Set();

  try {
    session = await connectSupervisorClient({
      serverPath: env.serverPath,
      dataDir: env.dataDir,
      mockApiBase: mockApi.baseUrl,
      mcpApp: true,
    });
    const supervisorPid = session.getSupervisorPid();

    // Step 1: Initial version check reports 1.3.8 with no drift
    const initialRes = await session.client.callTool({ name: 'app_check_update', arguments: { force: true } });
    assert.ok(!initialRes.isError);
    const initialSc = initialRes.structuredContent;
    assert.equal(initialSc.currentVersion, '1.3.8');
    assert.equal(initialSc.diskVersion, '1.3.8');
    assert.equal(initialSc.restartRequired, false);
    assert.equal(initialSc.hotReloadSupported, true);
    const oldPid = initialSc.pid;
    const oldBuildId = initialSc.serverBuildId;
    assert.ok(Number.isInteger(oldPid) && oldPid > 0 && oldPid !== supervisorPid);
    assert.ok(typeof oldBuildId === 'string' && oldBuildId.length > 0);
    knownWorkerPids.add(oldPid);

    // Zero unsolicited list_changed before any reload
    assert.equal(session.getToolsListChangedCount(), 0);
    assert.equal(session.getResourcesListChangedCount(), 0);

    // Step 2: Mutate temp plugin.json to 1.3.9 and bump dist/server.mjs mtime on disk
    const manifest = JSON.parse(fs.readFileSync(env.manifestPath, 'utf8'));
    fs.writeFileSync(env.manifestPath, JSON.stringify({ ...manifest, version: '1.3.9' }, null, 2), 'utf8');
    const futureTime = new Date(Date.now() + 10_000);
    fs.utimesSync(env.serverPath, futureTime, futureTime);

    // Step 3: Verify app_check_update immediately detects disk drift
    const driftRes = await session.client.callTool({ name: 'app_check_update', arguments: { force: false } });
    assert.ok(!driftRes.isError);
    const driftSc = driftRes.structuredContent;
    assert.equal(driftSc.currentVersion, '1.3.8');
    assert.equal(driftSc.diskVersion, '1.3.9');
    assert.equal(driftSc.restartRequired, true);
    assert.equal(driftSc.appliedVersion, '1.3.9');
    assert.equal(driftSc.hotReloadSupported, true);
    assert.notEqual(driftSc.diskBuildId, oldBuildId);

    // Step 4: Trigger live hot-swap via app_reload_server
    const reloadRes = await session.client.callTool({ name: 'app_reload_server', arguments: {} });
    assert.ok(!reloadRes.isError);
    assert.equal(reloadRes.structuredContent.reloading, true);
    assert.equal(reloadRes.structuredContent.supervised, true);
    assert.equal(reloadRes.structuredContent.pid, oldPid);
    assert.equal(reloadRes.structuredContent.previousVersion, '1.3.8');
    assert.equal(reloadRes.structuredContent.diskVersion, '1.3.9');

    // Step 5: Wait for supervisor notifications and verify over the EXACT SAME open connection
    await waitFor(
      () => session.getToolsListChangedCount() >= 1 && session.getResourcesListChangedCount() >= 1,
      15_000,
      30,
      'tools/resources list_changed after 1.3.8 -> 1.3.9 hot-swap'
    );

    const [postCheckRes, postStatusRes] = await Promise.all([
      session.client.callTool({ name: 'app_check_update', arguments: { force: true } }),
      session.client.callTool({ name: 'colab_status', arguments: {} }),
    ]);

    assert.ok(!postCheckRes.isError, 'app_check_update must succeed on same connection after hot-swap');
    assert.ok(!postStatusRes.isError, 'colab_status must succeed on same connection after hot-swap');

    const postSc = postCheckRes.structuredContent;
    assert.equal(postSc.currentVersion, '1.3.9', 'New worker must boot with updated disk version 1.3.9');
    assert.equal(postSc.diskVersion, '1.3.9');
    assert.equal(postSc.restartRequired, false, 'restartRequired must clear after hot-swap');
    assert.equal(postSc.hotReloadSupported, true);
    assert.notEqual(postSc.serverBuildId, oldBuildId, 'serverBuildId must reflect updated dist/server.mjs mtime');
    assert.ok(Number.isInteger(postSc.pid) && postSc.pid > 0 && postSc.pid !== oldPid, 'New worker PID must differ from oldPid');
    assert.equal(session.getSupervisorPid(), supervisorPid, 'Parent supervisor PID must remain unchanged');
    knownWorkerPids.add(postSc.pid);

    await waitFor(() => !isPidAlive(oldPid), 8_000, 30, 'old worker exit after hot-swap');
  } finally {
    if (session) await session.close();
    for (const pid of knownWorkerPids) {
      await waitFor(() => !isPidAlive(pid), 5_000, 30, `worker ${pid} teardown`).catch(() => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      });
    }
    await mockApi.close();
    env.cleanup();
  }
});

test('Supervisor Test 3: Buffered requests during hot-swap and unexpected worker SIGKILL crash auto-recovery', async () => {
  const env = createIsolatedPluginEnv('1.3.8');
  const mockApi = await startMockUpdateServer('v1.3.8');
  let session = null;
  const knownWorkerPids = new Set();

  try {
    session = await connectSupervisorClient({
      serverPath: env.serverPath,
      dataDir: env.dataDir,
      mockApiBase: mockApi.baseUrl,
      mcpApp: true,
    });
    const supervisorPid = session.getSupervisorPid();

    const firstCheck = await session.client.callTool({ name: 'app_check_update', arguments: { force: true } });
    assert.ok(!firstCheck.isError);
    const workerPid1 = firstCheck.structuredContent.pid;
    assert.ok(Number.isInteger(workerPid1) && workerPid1 > 0 && workerPid1 !== supervisorPid);
    knownWorkerPids.add(workerPid1);

    // 3a. Trigger hot-swap and send requests while the worker swap is actively in progress
    const reloadRes = await session.client.callTool({ name: 'app_reload_server', arguments: {} });
    assert.ok(!reloadRes.isError);
    assert.equal(reloadRes.structuredContent.reloading, true);
    assert.equal(reloadRes.structuredContent.pid, workerPid1);

    // Dispatch requests continuously across the 60ms schedule + worker swap window before list_changed arrives
    const inSwapPromises = [];
    let dispatchedBeforeSwapComplete = 0;
    for (let i = 0; i < 12; i += 1) {
      if (session.getToolsListChangedCount() >= 1) break;
      dispatchedBeforeSwapComplete += 1;
      inSwapPromises.push(
        session.client.callTool({ name: 'app_check_update', arguments: { force: false } }).then((res) => ({
          kind: 'check',
          res,
        }))
      );
      inSwapPromises.push(
        session.client.callTool({ name: 'colab_status', arguments: {} }).then((res) => ({
          kind: 'status',
          res,
        }))
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(dispatchedBeforeSwapComplete >= 1, 'Must dispatch requests while swap is pending/in-flight');

    const inSwapResults = await Promise.all(inSwapPromises);
    for (const item of inSwapResults) {
      assert.ok(!item.res.isError, `Buffered ${item.kind} request during swap must succeed`);
    }

    await waitFor(
      () => session.getToolsListChangedCount() >= 1,
      15_000,
      30,
      'list_changed after buffered swap'
    );

    const checkPids = inSwapResults
      .filter((item) => item.kind === 'check')
      .map((item) => item.res.structuredContent.pid);
    assert.ok(
      checkPids.some((pid) => Number.isInteger(pid) && pid !== workerPid1),
      `At least one buffered request dispatched before list_changed must be served by new worker (oldPid=${workerPid1}, got=${JSON.stringify(checkPids)})`
    );

    const afterSwapCheck = await session.client.callTool({ name: 'app_check_update', arguments: { force: false } });
    assert.ok(!afterSwapCheck.isError);
    const workerPid2 = afterSwapCheck.structuredContent.pid;
    assert.ok(Number.isInteger(workerPid2) && workerPid2 > 0 && workerPid2 !== workerPid1);
    knownWorkerPids.add(workerPid2);
    await waitFor(() => !isPidAlive(workerPid1), 8_000, 30, 'worker 1 exit');

    // 3b. Simulate unexpected child worker crash via SIGKILL while supervisor stays open
    const listChangedBeforeCrash = session.getToolsListChangedCount();
    assert.equal(isPidAlive(workerPid2), true, 'Worker 2 must be alive before simulated crash');
    process.kill(workerPid2, 'SIGKILL');

    await waitFor(() => !isPidAlive(workerPid2), 8_000, 30, 'killed worker 2 termination');
    await waitFor(
      () => session.getToolsListChangedCount() > listChangedBeforeCrash,
      15_000,
      30,
      'supervisor auto-respawn and synthetic initialize replay after SIGKILL'
    );

    // Same open connection must transparently work again with replayed MCP-App capabilities
    const [recoveredStatus, recoveredCheck] = await Promise.all([
      session.client.callTool({ name: 'colab_status', arguments: {} }),
      session.client.callTool({ name: 'app_check_update', arguments: { force: true } }),
    ]);
    assert.ok(!recoveredStatus.isError, 'colab_status must succeed after worker crash auto-recovery');
    assert.ok(!recoveredCheck.isError, 'app_check_update must succeed after worker crash auto-recovery');

    const workerPid3 = recoveredCheck.structuredContent.pid;
    assert.ok(
      Number.isInteger(workerPid3) && workerPid3 > 0 && workerPid3 !== workerPid2 && workerPid3 !== workerPid1,
      `Respawned worker must have a brand new PID (got ${workerPid3})`
    );
    assert.equal(recoveredCheck.structuredContent.hotReloadSupported, true);
    assert.equal(isPidAlive(supervisorPid), true, 'Parent supervisor must stay alive across worker crash');
    knownWorkerPids.add(workerPid3);
  } finally {
    if (session) await session.close();
    for (const pid of knownWorkerPids) {
      await waitFor(() => !isPidAlive(pid), 5_000, 30, `worker ${pid} teardown`).catch(() => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      });
    }
    await mockApi.close();
    env.cleanup();
  }
});

test('Supervisor Test 4: Clean teardown terminates both supervisor and child worker with zero orphans', async () => {
  const env = createIsolatedPluginEnv('1.3.8');
  const mockApi = await startMockUpdateServer('v1.3.8');
  let session = null;
  let supervisorPid = null;
  let workerPid = null;

  try {
    session = await connectSupervisorClient({
      serverPath: env.serverPath,
      dataDir: env.dataDir,
      mockApiBase: mockApi.baseUrl,
      mcpApp: true,
    });
    supervisorPid = session.getSupervisorPid();
    assert.ok(Number.isInteger(supervisorPid) && supervisorPid > 0);

    const checkRes = await session.client.callTool({ name: 'app_check_update', arguments: { force: true } });
    assert.ok(!checkRes.isError);
    workerPid = checkRes.structuredContent.pid;
    assert.ok(Number.isInteger(workerPid) && workerPid > 0 && workerPid !== supervisorPid);

    assert.equal(isPidAlive(supervisorPid), true, 'Supervisor must be alive before close');
    assert.equal(isPidAlive(workerPid), true, 'Worker must be alive before close');

    // Close the MCP client transport -> supervisor stdin ends -> both processes must exit cleanly
    await session.close();
    session = null;

    await waitFor(
      () => !isPidAlive(supervisorPid) && !isPidAlive(workerPid),
      8_000,
      30,
      'clean exit of both supervisor and child worker'
    );
    assert.equal(isPidAlive(supervisorPid), false, 'Supervisor PID must not remain running');
    assert.equal(isPidAlive(workerPid), false, 'Child worker PID must not remain orphaned');
  } finally {
    if (session) await session.close();
    for (const pid of [workerPid, supervisorPid]) {
      if (pid && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    await mockApi.close();
    env.cleanup();
  }
});
