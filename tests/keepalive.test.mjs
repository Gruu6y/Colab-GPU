import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import esbuild from 'esbuild';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const colabRunEntry = path.join(repoRoot, 'dist', 'colab-run.mjs');

let sharedBuildDir = '';
let sharedMods = null;

async function loadModules() {
  if (sharedMods) {
    return sharedMods;
  }
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-keepalive-build-'));
  const entries = {
    apiMod: path.join(repoRoot, 'src', 'server', 'colab', 'api.ts'),
    keepAliveMod: path.join(repoRoot, 'src', 'server', 'colab', 'keepalive.ts'),
    keepAliveDaemonMod: path.join(repoRoot, 'src', 'server', 'colab', 'keepalive-daemon.ts'),
    execMod: path.join(repoRoot, 'src', 'server', 'colab', 'runtime-exec.ts'),
    storeMod: path.join(repoRoot, 'src', 'server', 'state', 'store.ts'),
    legacySyncMod: path.join(repoRoot, 'src', 'server', 'state', 'legacy-sync.ts'),
    cacheMod: path.join(repoRoot, 'src', 'server', 'state', 'dashboard-cache.ts'),
    dashboardMod: path.join(repoRoot, 'src', 'server', 'tools', 'dashboard.ts'),
    appToolsMod: path.join(repoRoot, 'src', 'server', 'tools', 'app-tools.ts'),
  };

  const outFiles = {};
  for (const [key, entry] of Object.entries(entries)) {
    const outfile = path.join(sharedBuildDir, `${key}.mjs`);
    esbuild.buildSync({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile,
    });
    outFiles[key] = outfile;
  }

  const loaded = {};
  await Promise.all(
    Object.entries(outFiles).map(async ([key, outfile]) => {
      loaded[key] = await import(pathToFileURL(outfile).href);
    })
  );
  sharedMods = loaded;
  return sharedMods;
}

test.after(() => {
  if (sharedBuildDir) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true });
    sharedBuildDir = '';
  }
});

function waitTick() {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

test('resolveEffectiveKeepAlive covers all ghost, override, and default combinations', async () => {
  const { keepAliveMod } = await loadModules();
  const { resolveEffectiveKeepAlive } = keepAliveMod;

  // Non-ghost inherits defaultKeepAlive when leaseKeepAlive is undefined
  assert.equal(resolveEffectiveKeepAlive({ isGhost: false, leaseKeepAlive: undefined, defaultKeepAlive: true }), true);
  assert.equal(resolveEffectiveKeepAlive({ isGhost: false, leaseKeepAlive: undefined, defaultKeepAlive: false }), false);

  // Ghost NEVER auto-enables when leaseKeepAlive is undefined
  assert.equal(resolveEffectiveKeepAlive({ isGhost: true, leaseKeepAlive: undefined, defaultKeepAlive: true }), false);
  assert.equal(resolveEffectiveKeepAlive({ isGhost: true, leaseKeepAlive: undefined, defaultKeepAlive: false }), false);

  // Explicit override always wins regardless of ghost status or default
  for (const isGhost of [false, true]) {
    for (const defaultKeepAlive of [false, true]) {
      assert.equal(resolveEffectiveKeepAlive({ isGhost, leaseKeepAlive: true, defaultKeepAlive }), true);
      assert.equal(resolveEffectiveKeepAlive({ isGhost, leaseKeepAlive: false, defaultKeepAlive }), false);
    }
  }
});

test('ColabApiClient.sendKeepAlive sends TFE headers, retries 401 once, handles 404, and scrubs credentials', async (t) => {
  const { apiMod, storeMod } = await loadModules();
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ka-api-'));
  t.after(() => fs.rmSync(tmpData, { recursive: true, force: true }));

  const requests = [];
  let mode = '200';
  let authRetryAttempt = 0;

  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
    });

    if (mode === '401_then_200') {
      authRetryAttempt += 1;
      if (authRetryAttempt === 1) {
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
      res.statusCode = 200;
      res.end('{}');
      return;
    }

    if (mode === '404') {
      res.statusCode = 404;
      res.end('not found');
      return;
    }

    if (mode === '500_secret') {
      res.statusCode = 500;
      res.end('proxy connect failed via http://alice:topSecretPass@10.0.0.1:7897');
      return;
    }

    res.statusCode = 204;
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const store = new storeMod.PluginStore(tmpData);
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false });

  let tokenSeq = 0;
  let invalidatedCount = 0;
  const fakeAuth = {
    async getAccessToken(_accountId, forceRefresh) {
      if (forceRefresh) tokenSeq += 1;
      return `tok-${tokenSeq}`;
    },
    invalidateToken() {
      invalidatedCount += 1;
    },
  };

  const api = new apiMod.ColabApiClient(store, fakeAuth, {
    colabDomain: `http://127.0.0.1:${port}`,
  });

  // 1. Happy path checks exact path, query, headers
  mode = '200';
  const okRes = await api.sendKeepAlive('acct-1', 'm-s-abc:123');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 204);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, '/tun/m/m-s-abc%3A123/keep-alive/?authuser=0');
  assert.equal(requests[0].headers['x-colab-tunnel'], 'Google');
  assert.equal(requests[0].headers['x-colab-client-agent'], 'colab-cli');
  assert.equal(requests[0].headers['authorization'], 'Bearer tok-0');

  // 2. 401 triggers invalidateToken + single retry with refreshed token
  mode = '401_then_200';
  authRetryAttempt = 0;
  const retryRes = await api.sendKeepAlive('acct-1', 'm-s-abc');
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.status, 200);
  assert.equal(invalidatedCount, 1);
  assert.equal(requests[1].headers['authorization'], 'Bearer tok-0');
  assert.equal(requests[2].headers['authorization'], 'Bearer tok-1');

  // 3. 404 returns notFound: true
  mode = '404';
  const notFoundRes = await api.sendKeepAlive('acct-1', 'm-s-gone');
  assert.equal(notFoundRes.ok, false);
  assert.equal(notFoundRes.status, 404);
  assert.equal(notFoundRes.notFound, true);

  // 4. Error message scrubs proxy credentials
  mode = '500_secret';
  const errRes = await api.sendKeepAlive('acct-1', 'm-s-err');
  assert.equal(errRes.ok, false);
  assert.equal(errRes.status, 500);
  assert.ok(!errRes.error?.includes('topSecretPass'), 'Proxy password must be scrubbed from error');
});

test('KeepAliveManager auto-starts non-ghost runtimes, exempts ghost, handles backoff, 404 untrack, per-account prune, defaults, hydration, and stop', async (t) => {
  const { keepAliveMod, storeMod } = await loadModules();
  const { KeepAliveManager } = keepAliveMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ka-mgr-'));
  t.after(() => fs.rmSync(tmpData, { recursive: true, force: true }));
  const store = new storeMod.PluginStore(tmpData);
  await store.ensureInitialized();

  let fakeNow = Date.parse('2026-12-02T00:00:00.000Z');
  const pingCalls = [];
  const nextResultByEndpoint = new Map();
  let holdPendingResolve = null;

  const mockApi = {
    async sendKeepAlive(accountId, endpoint, options) {
      pingCalls.push({ accountId, endpoint, at: fakeNow, aborted: () => Boolean(options?.signal?.aborted) });
      if (endpoint === 'ep-in-flight') {
        return await new Promise((resolve) => {
          holdPendingResolve = () =>
            resolve(
              options?.signal?.aborted
                ? { ok: false, status: 0, error: '已取消' }
                : { ok: true, status: 200 }
            );
          options?.signal?.addEventListener('abort', holdPendingResolve, { once: true });
        });
      }
      return nextResultByEndpoint.get(endpoint) ?? { ok: true, status: 200 };
    },
  };

  const mgr = new KeepAliveManager(store, mockApi, {
    intervalMs: 60_000,
    tickIntervalMs: 60_000, // disable background interval firing during deterministic tick tests
    backoffIntervalMs: 120_000,
    authBackoffIntervalMs: 300_000,
    notFoundLimit: 2,
    now: () => fakeNow,
  });
  t.after(() => mgr.stop());

  mgr.start();
  await waitTick();

  // 1. Sync non-ghost + ghost runtimes under acct-a, plus acct-b runtime
  mgr.syncAccountRuntimes(
    'acct-a',
    [
      { endpoint: 'ep-ready', accountId: 'acct-a', isGhost: false },
      { endpoint: 'ep-ghost', accountId: 'acct-a', isGhost: true },
    ],
    true
  );
  mgr.syncAccountRuntimes(
    'acct-b',
    [{ endpoint: 'ep-b1', accountId: 'acct-b', isGhost: false }],
    true
  );
  await waitTick();

  // Immediate pings sent only for non-ghost runtimes
  assert.deepEqual(
    pingCalls.map((c) => c.endpoint).sort(),
    ['ep-b1', 'ep-ready']
  );
  assert.equal(mgr.getStatus('ep-ready')?.enabled, true);
  assert.equal(mgr.getStatus('ep-ready')?.lastHeartbeatSecAgo, 0);
  assert.equal(mgr.getStatus('ep-ghost')?.enabled, false);
  assert.equal(mgr.getStatus('ep-ghost')?.lastHeartbeatSecAgo, null);

  // 2. Ghost remains OFF on tick at +60s, while non-ghost pings on 60s cadence
  fakeNow += 30_000;
  assert.equal(mgr.getStatus('ep-ready')?.lastHeartbeatSecAgo, 30);
  await mgr.tick();
  assert.equal(pingCalls.length, 2, 'Should NOT ping before 60s elapsed');

  fakeNow += 30_000; // +60s total
  await mgr.tick();
  assert.equal(pingCalls.length, 4, 'Non-ghost endpoints ping again at 60s');
  assert.ok(!pingCalls.some((c) => c.endpoint === 'ep-ghost'), 'Ghost endpoint must still not ping');

  // 3. Explicit manual toggle ON enables Ghost endpoint immediately
  mgr.setEndpointEnabled('ep-ghost', 'acct-a', true, { isGhost: true });
  await waitTick();
  assert.equal(mgr.getStatus('ep-ghost')?.enabled, true);
  assert.ok(pingCalls.some((c) => c.endpoint === 'ep-ghost'));

  // 4. applyDefaultKeepAlive(false) disables inherited entries but preserves explicit override on ep-ghost
  mgr.applyDefaultKeepAlive(false);
  assert.equal(mgr.getStatus('ep-ready')?.enabled, false);
  assert.equal(mgr.getStatus('ep-b1')?.enabled, false);
  assert.equal(mgr.getStatus('ep-ghost')?.enabled, true);

  // Re-enable defaultKeepAlive(true): ep-ready comes back ON; untracked/new ghost stays OFF
  mgr.applyDefaultKeepAlive(true);
  await waitTick();
  assert.equal(mgr.getStatus('ep-ready')?.enabled, true);
  mgr.syncAccountRuntimes(
    'acct-a',
    [
      { endpoint: 'ep-ready', accountId: 'acct-a', isGhost: false },
      { endpoint: 'ep-ghost', accountId: 'acct-a', isGhost: true, leaseKeepAlive: true },
      { endpoint: 'ep-ghost-2', accountId: 'acct-a', isGhost: true },
    ],
    true
  );
  await waitTick();
  assert.equal(mgr.getStatus('ep-ghost-2')?.enabled, false);

  // 5. Per-account pruning leaves acct-b untouched when acct-a removes ep-ghost
  mgr.syncAccountRuntimes(
    'acct-a',
    [{ endpoint: 'ep-ready', accountId: 'acct-a', isGhost: false }],
    true
  );
  assert.equal(mgr.getStatus('ep-ghost'), null);
  assert.equal(mgr.getStatus('ep-ghost-2'), null);
  assert.ok(mgr.getStatus('ep-b1'), 'acct-b runtime must remain tracked');

  // 6. Failure backoff: 3 consecutive 500s -> 120s backoff; 401 -> 5m backoff
  nextResultByEndpoint.set('ep-ready', { ok: false, status: 500, error: 'upstream error' });
  fakeNow += 60_000;
  await mgr.tick(); // failure 1
  fakeNow += 60_000;
  await mgr.tick(); // failure 2
  fakeNow += 60_000;
  await mgr.tick(); // failure 3
  assert.equal(mgr.getStatus('ep-ready')?.consecutiveFailures, 3);

  const countBeforeBackoff = pingCalls.filter((c) => c.endpoint === 'ep-ready').length;
  fakeNow += 60_000; // only 60s since fail 3 -> must NOT ping during 120s backoff
  await mgr.tick();
  assert.equal(pingCalls.filter((c) => c.endpoint === 'ep-ready').length, countBeforeBackoff);
  fakeNow += 60_000; // now 120s since fail 3 -> pings again
  await mgr.tick();
  assert.equal(pingCalls.filter((c) => c.endpoint === 'ep-ready').length, countBeforeBackoff + 1);

  // 401 triggers 5-minute backoff
  nextResultByEndpoint.set('ep-ready', { ok: false, status: 401, error: '账号授权已失效 (401)' });
  fakeNow += 120_000;
  await mgr.tick();
  const countAtAuthFail = pingCalls.filter((c) => c.endpoint === 'ep-ready').length;
  fakeNow += 120_000; // < 300s
  await mgr.tick();
  assert.equal(pingCalls.filter((c) => c.endpoint === 'ep-ready').length, countAtAuthFail);
  fakeNow += 180_000; // 300s elapsed
  nextResultByEndpoint.set('ep-ready', { ok: true, status: 200 });
  await mgr.tick();
  assert.equal(pingCalls.filter((c) => c.endpoint === 'ep-ready').length, countAtAuthFail + 1);
  assert.equal(mgr.getStatus('ep-ready')?.consecutiveFailures, 0);

  // 7. 2 consecutive 404 responses auto-untrack endpoint
  nextResultByEndpoint.set('ep-b1', { ok: false, status: 404, notFound: true, error: 'Runtime not found (404)' });
  fakeNow += 60_000;
  await mgr.tick(); // notFound #1
  assert.ok(mgr.getStatus('ep-b1'), 'Should stay tracked after first 404');
  fakeNow += 60_000;
  await mgr.tick(); // notFound #2 -> auto-untracked
  assert.equal(mgr.getStatus('ep-b1'), null, 'Should auto-untrack after 2 consecutive 404s');

  // 8. In-flight abort on stop()
  mgr.setEndpointEnabled('ep-in-flight', 'acct-a', true);
  await waitTick();
  mgr.stop();
  await waitTick();
  const inflightCall = pingCalls.find((c) => c.endpoint === 'ep-in-flight');
  assert.ok(inflightCall?.aborted(), 'stop() must abort in-flight keepalive requests');

  // 9. hydrateFromStore picks up persisted leases on restart without UI open
  await store.saveAccount(
    {
      id: 'acct-p',
      label: 'Persisted Account',
      email: 'persisted@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    {
      type: 'authorized_user',
      client_id: 'cid',
      client_secret: 'csec',
      refresh_token: 'rtok',
    }
  );
  await store.registerReadyCard({
    endpoint: 'ep-persisted',
    sessionName: 'sess-p1',
    accountId: 'acct-p',
    accelerator: 'A100',
    machineShape: 'Standard',
    vramGb: 40,
  });
  await store.setLeaseKeepAlive('ep-ghost-persisted', false, { accountId: 'acct-p' });

  const mgrRestart = new KeepAliveManager(store, mockApi, {
    tickIntervalMs: 60_000,
    now: () => fakeNow,
  });
  t.after(() => mgrRestart.stop());
  mgrRestart.start();
  await waitTick();
  await waitTick();
  assert.equal(mgrRestart.getStatus('ep-persisted')?.enabled, true);
  assert.ok(pingCalls.some((c) => c.endpoint === 'ep-persisted'), 'Hydrated active lease must ping without UI');
  assert.equal(mgrRestart.getStatus('ep-ghost-persisted')?.enabled, false);
});

test('PluginStore.setLeaseKeepAlive handles concurrency safely, preserves readySince/ghost invariant, and prunes cleanly', async (t) => {
  const { storeMod } = await loadModules();
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ka-store-'));
  t.after(() => fs.rmSync(tmpData, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpData);
  await store.ensureInitialized();

  // Default config has defaultKeepAlive = true
  const initialCfg = await store.getConfig();
  assert.equal(initialCfg.defaultKeepAlive, true);

  // Ready card keeps readySince when toggling keepAlive and snooze concurrently
  const readyLease = await store.registerReadyCard({
    endpoint: 'ep-ready-1',
    sessionName: 'sess-1',
    accountId: 'acct-1',
    accelerator: 'G4',
    machineShape: 'Standard',
    vramGb: 96,
  });
  const ghostEndpoints = ['ep-ghost-1', 'ep-ghost-2', 'ep-ghost-3', 'ep-ghost-4'];

  await Promise.all([
    store.setLeaseKeepAlive('ep-ready-1', false, { accountId: 'acct-1' }),
    store.setLeaseSnooze('ep-ready-1', 60),
    ...ghostEndpoints.map((ep) => store.setLeaseKeepAlive(ep, true, { accountId: 'acct-1' })),
  ]);

  const leases = await store.getLeases();
  assert.equal(leases['ep-ready-1']?.readySince, readyLease.readySince, 'readySince must be preserved');
  assert.equal(leases['ep-ready-1']?.state, 'ready', 'state must remain ready');
  assert.equal(leases['ep-ready-1']?.keepAliveEnabled, false);
  assert.ok(leases['ep-ready-1']?.snoozeUntil);

  // Ghost GPU toggle preserves hasLocalLease === false (no owner/state/sessionName)
  for (const ep of ghostEndpoints) {
    const g = leases[ep];
    assert.ok(g, `${ep} lease entry must exist`);
    assert.equal(g.keepAliveEnabled, true);
    assert.equal(g.accountId, 'acct-1');
    const hasLocalLease = Boolean(g && (g.state || g.sessionName || g.owner));
    assert.equal(hasLocalLease, false, `Ghost entry ${ep} must keep hasLocalLease === false`);
  }

  // pruneMissingLeases cleans up missing ghost keepAlive overrides when endpoint disappears remotely
  const removed = await store.pruneMissingLeases('acct-1', new Set(['ep-ready-1', 'ep-ghost-1']));
  assert.equal(removed, 3, 'Should prune the 3 missing ghost lease overrides');
  const afterPrune = await store.getLeases();
  assert.ok(afterPrune['ep-ghost-1']);
  assert.equal(afterPrune['ep-ghost-2'], undefined);
});

test('buildLiveDashboard integrates defaultKeepAlive, ghost exemption, and fresh heartbeat status overlay', async (t) => {
  const { keepAliveMod, storeMod, cacheMod, dashboardMod } = await loadModules();
  const { KeepAliveManager } = keepAliveMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ka-dash-'));
  t.after(() => fs.rmSync(tmpData, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpData);
  await store.ensureInitialized();
  await store.saveAccount(
    {
      id: 'acct-dash',
      label: 'Dash Account',
      email: 'dash@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    {
      type: 'authorized_user',
      client_id: 'cid',
      client_secret: 'csec',
      refresh_token: 'rtok',
    }
  );
  await store.registerReadyCard({
    endpoint: 'ep-known',
    sessionName: 'sess-known',
    accountId: 'acct-dash',
    accelerator: 'L4',
    machineShape: 'Standard',
    vramGb: 24,
  });

  // Start a tiny local stub runtime server so fetchRuntimeResources/Kernels don't hit the internet
  const rtServer = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => rtServer.listen(0, '127.0.0.1', resolve));
  t.after(() => rtServer.close());
  const rtUrl = `http://127.0.0.1:${rtServer.address().port}`;

  let fakeNow = Date.parse('2026-12-02T01:00:00.000Z');
  const mockApi = {
    async getCcuInfo() {
      return {
        currentBalance: 100,
        balanceKnown: true,
        consumptionRateHourly: 2,
        assignmentsCount: 2,
      };
    },
    async listAssignments() {
      return [
        {
          endpoint: 'ep-known',
          accelerator: 'L4',
          variant: 'GPU',
          machineShape: 0,
          runtimeProxyInfo: { url: rtUrl, token: 't', tokenExpiresInSeconds: 3600 },
        },
        {
          endpoint: 'ep-ghost',
          accelerator: 'T4',
          variant: 'GPU',
          machineShape: 0,
          runtimeProxyInfo: { url: rtUrl, token: 't', tokenExpiresInSeconds: 3600 },
        },
      ];
    },
    async sendKeepAlive() {
      return { ok: true, status: 200 };
    },
  };

  const cache = new cacheMod.DashboardCache(() => fakeNow);
  const keepAlive = new KeepAliveManager(store, mockApi, {
    tickIntervalMs: 60_000,
    now: () => fakeNow,
  });
  t.after(() => keepAlive.stop());
  keepAlive.start();

  const snap1 = await dashboardMod.buildLiveDashboard(store, {}, mockApi, cache, undefined, {
    force: true,
    keepAlive,
  });
  await waitTick(); // allow immediate async ping from syncAccountRuntimes to resolve

  fakeNow += 12_000;
  // Subsequent dashboard build (even hitting 3s cache!) must reflect live overlay from KeepAliveManager
  const snap2 = await dashboardMod.buildLiveDashboard(store, {}, mockApi, cache, undefined, {
    keepAlive,
  });

  const knownRt = snap2.runtimes.find((r) => r.endpoint === 'ep-known');
  const ghostRt = snap2.runtimes.find((r) => r.endpoint === 'ep-ghost');

  assert.equal(snap1.config.defaultKeepAlive, true);
  assert.equal(knownRt?.isGhost, false);
  assert.equal(knownRt?.keepAliveEnabled, true);
  assert.equal(knownRt?.lastHeartbeatSecAgo, 12);
  assert.ok(knownRt?.lastHeartbeatAt);

  assert.equal(ghostRt?.isGhost, true);
  assert.equal(ghostRt?.keepAliveEnabled, false);
  assert.equal(ghostRt?.lastHeartbeatSecAgo, null);
});

test('KeepAliveManager and app-tools exclude frozen and removed accounts', async (t) => {
  const { keepAliveMod, storeMod, appToolsMod } = await loadModules();
  const { KeepAliveManager } = keepAliveMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ka-freeze-'));
  t.after(() => fs.rmSync(tmpData, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpData);
  await store.ensureInitialized();

  const credTemplate = {
    type: 'authorized_user',
    client_id: 'cid',
    client_secret: 'csec',
    refresh_token: 'rtok',
  };
  await store.saveAccount(
    {
      id: 'acct-active',
      label: 'Active Account',
      email: 'active@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    credTemplate
  );
  await store.saveAccount(
    {
      id: 'acct-frozen',
      label: 'Frozen Account',
      email: 'frozen@example.com',
      source: 'oauth',
      frozen: true,
      frozenAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    },
    credTemplate
  );

  // Seed leases for active, frozen, and orphan/removed accounts
  await store.registerReadyCard({
    endpoint: 'ep-active-1',
    sessionName: 'sess-active-1',
    accountId: 'acct-active',
    accelerator: 'L4',
    machineShape: 'Standard',
    vramGb: 24,
  });
  await store.registerReadyCard({
    endpoint: 'ep-frozen-1',
    sessionName: 'sess-frozen-1',
    accountId: 'acct-frozen',
    accelerator: 'T4',
    machineShape: 'Standard',
    vramGb: 16,
  });
  await store.registerReadyCard({
    endpoint: 'ep-removed-1',
    sessionName: 'sess-removed-1',
    accountId: 'acct-removed',
    accelerator: 'T4',
    machineShape: 'Standard',
    vramGb: 16,
  });

  const pinged = [];
  const mockApi = {
    async listAssignments() {
      return [];
    },
    async sendKeepAlive(_accountId, endpoint) {
      pinged.push(endpoint);
      return { ok: true, status: 200 };
    },
  };

  // 1) hydrateFromStore() skips leases belonging to frozen or removed accounts
  const keepAlive = new KeepAliveManager(store, mockApi, { tickIntervalMs: 60_000 });
  await keepAlive.hydrateFromStore();
  assert.ok(keepAlive.getStatus('ep-active-1'), 'Active account lease must be hydrated');
  assert.equal(keepAlive.getStatus('ep-frozen-1'), null, 'Frozen account lease must be skipped');
  assert.equal(keepAlive.getStatus('ep-removed-1'), null, 'Removed account lease must be skipped');

  // 2) untrackAccount(accountId) removes only that account's tracked endpoints
  keepAlive.syncAccountRuntimes(
    'acct-other',
    [{ endpoint: 'ep-other-1', accountId: 'acct-other', isGhost: false }],
    true
  );
  keepAlive.untrackAccount('acct-active');
  assert.equal(keepAlive.getStatus('ep-active-1'), null);
  assert.ok(keepAlive.getStatus('ep-other-1'), 'Other accounts remain tracked');

  // Re-track acct-active and test app-tools integration
  keepAlive.syncAccountRuntimes(
    'acct-active',
    [{ endpoint: 'ep-active-1', accountId: 'acct-active', isGhost: false }],
    true
  );
  assert.ok(keepAlive.getStatus('ep-active-1'));

  const tools = new Map();
  const fakeServer = {
    registerTool(name, _spec, handler) {
      tools.set(name, handler);
    },
  };
  const mockAuth = { invalidateToken() {} };
  appToolsMod.registerAppOnlyTools(
    fakeServer,
    'ui://agy-colab/panel.html',
    store,
    mockAuth,
    mockApi,
    undefined,
    undefined,
    'test-build',
    undefined,
    keepAlive
  );

  // 3) app_set_keepalive rejects enabled: true on a frozen account without writing lease/keepalive state
  const leasesBeforeReject = await store.getLeases();
  const rejectRes = await tools.get('app_set_keepalive')({
    endpoint: 'ep-frozen-1',
    enabled: true,
    accountId: 'acct-frozen',
  });
  assert.equal(rejectRes.isError, true);
  assert.ok(rejectRes.content[0].text.includes('冻结'));
  assert.equal(keepAlive.getStatus('ep-frozen-1'), null);
  const leasesAfterReject = await store.getLeases();
  assert.equal(leasesAfterReject['ep-frozen-1']?.keepAliveEnabled, leasesBeforeReject['ep-frozen-1']?.keepAliveEnabled);

  // 4) app_account_set_frozen (freezing) untracks active keep-alive entries
  await tools.get('app_account_set_frozen')({
    accountId: 'acct-active',
    frozen: true,
  });
  assert.equal(keepAlive.getStatus('ep-active-1'), null);

  // 5) app_account_remove untracks keep-alive entries for deleted account
  keepAlive.syncAccountRuntimes(
    'acct-active',
    [{ endpoint: 'ep-active-ghost', accountId: 'acct-active', isGhost: false }],
    true
  );
  assert.ok(keepAlive.getStatus('ep-active-ghost'));
  await tools.get('app_account_remove')({ accountId: 'acct-active' });
  assert.equal(keepAlive.getStatus('ep-active-ghost'), null);
  assert.equal(pinged.length, 0);
});

test('refreshLegacySessionTokenAsync preserves kernel_id/session_id/running and KeepAliveManager auto-renews proxyToken with backoff', async () => {
  const { keepAliveMod, storeMod, legacySyncMod } = await loadModules();
  const { KeepAliveManager } = keepAliveMod;
  const { PluginStore } = storeMod;
  const { refreshLegacySessionTokenAsync } = legacySyncMod;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ka-token-refresh-'));
  try {
    const store = new PluginStore(tmpRoot);
    await store.ensureInitialized();
    await store.updateConfig({ defaultKeepAlive: true });

    const sessDir = path.join(tmpRoot, 'acct-legacy');
    fs.mkdirSync(sessDir, { recursive: true });
    const sessPath = path.join(sessDir, 'sessions.json');
    const writeInitialSession = () => {
      fs.writeFileSync(
        sessPath,
        JSON.stringify(
          {
            's-main': {
              name: 's-main',
              endpoint: 'ep-renew-1',
              token: 'tok-initial',
              url: 'https://initial.colab.dev',
              token_expires_at: new Date(Date.UTC(2026, 11, 2, 11, 0, 0)).toISOString(),
              kernel_id: 'kern-abc-123',
              session_id: 'sess-xyz-789',
              running: true,
              last_execution: ['2026-12-02', 'train', '10:55:00'],
              customField: 'keep-intact',
            },
          },
          null,
          2
        ),
        'utf8'
      );
    };
    writeInitialSession();

    // 1. Direct refreshLegacySessionTokenAsync preserves kernel_id/session_id/running/customField
    const directUpdated = await refreshLegacySessionTokenAsync(sessPath, {
      endpoint: 'ep-renew-1',
      url: 'https://refreshed-1.colab.dev',
      token: 'tok-direct-2',
      tokenExpiresInSeconds: 3600,
    });
    assert.equal(directUpdated, true);
    const afterDirect = JSON.parse(fs.readFileSync(sessPath, 'utf8'));
    assert.equal(afterDirect['s-main'].token, 'tok-direct-2');
    assert.equal(afterDirect['s-main'].url, 'https://refreshed-1.colab.dev');
    assert.equal(afterDirect['s-main'].kernel_id, 'kern-abc-123');
    assert.equal(afterDirect['s-main'].session_id, 'sess-xyz-789');
    assert.equal(afterDirect['s-main'].running, true);
    assert.equal(afterDirect['s-main'].customField, 'keep-intact');

    // 2. KeepAliveManager auto-renewal test
    await store.saveAccount(
      {
        id: 'acct-renew',
        label: 'Renew Acct',
        email: 'renew@example.com',
        source: 'imported',
        legacySessionsPath: sessPath,
        createdAt: new Date().toISOString(),
      },
      { refreshToken: 'rt-renew', clientId: 'cid', clientSecret: 'csec' }
    );
    await store.registerReadyCard({
      endpoint: 'ep-renew-1',
      sessionName: 's-main',
      accountId: 'acct-renew',
      accelerator: 'L4',
      machineShape: 'High-RAM',
      vramGb: 24,
    });
    await store.claimReadyCard('ep-renew-1', 'agent-renew');

    let fakeNow = Date.UTC(2026, 11, 2, 12, 0, 0);
    let failRefresh = false;
    const refreshCalls = [];

    const mockApi = {
      async sendKeepAlive() {
        return { ok: true, status: 200 };
      },
      async refreshRuntimeProxyToken(accountId, endpoint) {
        refreshCalls.push({ accountId, endpoint, at: fakeNow });
        if (failRefresh) {
          throw new Error('upstream 503 temporary');
        }
        return {
          endpoint,
          accountId,
          accelerator: 'L4',
          machineShape: 1,
          proxyUrl: `https://renewed-${refreshCalls.length}.colab.dev`,
          proxyToken: `tok-bg-${refreshCalls.length}`,
          tokenExpiresInSeconds: 3600,
          refreshedAt: new Date(fakeNow).toISOString(),
        };
      },
    };

    const mgr = new KeepAliveManager(store, mockApi, {
      tickIntervalMs: 60_000,
      intervalMs: 60_000,
      tokenRefreshLeadMs: 15 * 60_000,
      tokenRefreshMinRetryMs: 5 * 60_000,
      now: () => fakeNow,
    });

    // Track with 60m TTL, plus a ghost that must be exempt
    mgr.syncAccountRuntimes(
      'acct-renew',
      [
        {
          endpoint: 'ep-renew-1',
          accountId: 'acct-renew',
          isGhost: false,
          tokenExpiresInSeconds: 3600,
        },
        {
          endpoint: 'ep-ghost-exempt',
          accountId: 'acct-renew',
          isGhost: true,
          tokenExpiresInSeconds: 600,
        },
      ],
      true
    );

    await mgr.tick();
    assert.equal(refreshCalls.length, 0, 'must NOT refresh when >15m remains and must skip ghost');

    // Regression check: repeated syncAccountRuntimes (30s dashboard polls reporting fresh 3600s) MUST NOT reset existing tokenExpiresAtMs
    fakeNow += 46 * 60_000; // +46m -> only 14m remaining from initial 60m TTL
    mgr.syncAccountRuntimes(
      'acct-renew',
      [
        {
          endpoint: 'ep-renew-1',
          accountId: 'acct-renew',
          isGhost: false,
          tokenExpiresInSeconds: 3600,
        },
      ],
      true
    );
    await mgr.tick();
    assert.equal(
      refreshCalls.length,
      1,
      'must refresh inside 15m lead window even after repeated syncAccountRuntimes poll calls'
    );
    assert.ok(mgr.getStatus('ep-renew-1')?.lastTokenRefreshAt, 'lastTokenRefreshAt must be set after refresh');

    const afterBg = JSON.parse(fs.readFileSync(sessPath, 'utf8'));
    assert.equal(afterBg['s-main'].token, 'tok-bg-1');
    assert.equal(afterBg['s-main'].url, 'https://renewed-1.colab.dev');
    assert.equal(afterBg['s-main'].kernel_id, 'kern-abc-123');
    assert.equal(afterBg['s-main'].session_id, 'sess-xyz-789');
    assert.equal(afterBg['s-main'].running, true);

    // Next refresh failure triggers 5m retry backoff
    failRefresh = true;
    fakeNow += 46 * 60_000;
    await mgr.tick();
    assert.equal(refreshCalls.length, 2);

    fakeNow += 2 * 60_000; // < 5m min retry backoff
    await mgr.tick();
    assert.equal(refreshCalls.length, 2, 'must wait tokenRefreshMinRetryMs (5m) before retrying');

    failRefresh = false;
    fakeNow += 3 * 60_000; // 5m elapsed -> retries and succeeds
    await mgr.tick();
    assert.equal(refreshCalls.length, 3);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('decideKernelHeartbeat handles eligibility, busy/fresh skips, GPU noop, telemetry outages, and idle auto-pause', async () => {
  const { keepAliveMod } = await loadModules();
  const { decideKernelHeartbeat } = keepAliveMod;

  const baseNow = Date.parse('2026-12-09T02:00:00.000Z');
  const baseCtx = {
    enabled: true,
    isGhost: false,
    leaseState: 'in_use',
    kernelKeepAlive: true,
    lastKernelPingAtMs: null,
    kernelPausedIdle: false,
    lastKernelPausedAtMs: null,
    consecutiveIdleProbes: 0,
    resources: { gpuName: 'A100', vramUsedGb: 0, vramTotalGb: 80, gpuUtilPct: 0, ramUsedGb: 2, ramTotalGb: 83, diskUsedGb: 20, diskTotalGb: 200, fetchedAt: new Date(baseNow).toISOString() },
    kernels: { kernelCount: 1, busyKernelCount: 0, lastActivityAt: new Date(baseNow - 200_000).toISOString() },
    hasShellKernel: true,
    proxyReady: true,
    hasActiveTask: false,
    nowMs: baseNow,
  };

  // Ready, ghost, disabled, or kernelKeepAlive=false must skip
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, leaseState: 'ready' }),
    { action: 'skip', reason: 'not_eligible', resetIdle: false }
  );
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, isGhost: true }),
    { action: 'skip', reason: 'not_eligible', resetIdle: false }
  );
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, enabled: false }),
    { action: 'skip', reason: 'not_eligible', resetIdle: false }
  );
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, kernelKeepAlive: false }),
    { action: 'skip', reason: 'not_eligible', resetIdle: false }
  );

  // Cooldown skip
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, lastKernelPingAtMs: baseNow - 60_000 }),
    { action: 'skip', reason: 'cooldown', resetIdle: false }
  );

  // Busy kernel skips and resets idle counter
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, kernels: { kernelCount: 1, busyKernelCount: 1, lastActivityAt: new Date(baseNow).toISOString() } }),
    { action: 'skip', reason: 'kernel_busy', resetIdle: true }
  );

  // Fresh lastActivity skips
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, kernels: { kernelCount: 1, busyKernelCount: 0, lastActivityAt: new Date(baseNow - 60_000).toISOString() } }),
    { action: 'skip', reason: 'activity_fresh', resetIdle: false }
  );

  // VRAM / GPU util / active Task returns noop without running ps probe
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, resources: { ...baseCtx.resources, vramUsedGb: 24.5 } }),
    { action: 'noop', reason: 'vram_active', resetIdle: true }
  );
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, resources: { ...baseCtx.resources, gpuUtilPct: 80 } }),
    { action: 'noop', reason: 'gpu_active', resetIdle: true }
  );
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, hasActiveTask: true }),
    { action: 'noop', reason: 'task_active', resetIdle: true }
  );

  // Telemetry outage does NOT probe or advance idle pause counter
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, proxyReady: false }),
    { action: 'skip', reason: 'telemetry_unavailable', resetIdle: false }
  );
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, resources: null, kernels: null }),
    { action: 'skip', reason: 'telemetry_unavailable', resetIdle: false }
  );

  // Untouched VM with 0 kernels and 0 shellKernelId must NOT spawn a fresh shell kernel just to probe
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, hasShellKernel: false, kernels: { kernelCount: 0, busyKernelCount: 0, lastActivityAt: null } }),
    { action: 'skip', reason: 'no_kernel_to_probe', resetIdle: false }
  );

  // Idle VM with existing kernel runs probe until pause threshold (3), then pauses; external activity or VRAM jump resumes
  assert.deepEqual(
    decideKernelHeartbeat(baseCtx),
    { action: 'probe', reason: 'check_bg_jobs', resetIdle: false }
  );
  assert.deepEqual(
    decideKernelHeartbeat({ ...baseCtx, kernelPausedIdle: true, lastKernelPausedAtMs: baseNow - 180_000, consecutiveIdleProbes: 3 }),
    { action: 'skip', reason: 'paused_idle', resetIdle: false }
  );
  assert.deepEqual(
    decideKernelHeartbeat({
      ...baseCtx,
      kernelPausedIdle: true,
      lastKernelPausedAtMs: baseNow - 300_000,
      consecutiveIdleProbes: 3,
    }),
    { action: 'probe', reason: 'check_bg_jobs', resetIdle: true }
  );
  assert.deepEqual(
    decideKernelHeartbeat({
      ...baseCtx,
      kernelPausedIdle: true,
      lastKernelPausedAtMs: baseNow - 180_000,
      consecutiveIdleProbes: 3,
      resources: { ...baseCtx.resources, vramUsedGb: 2.0 },
    }),
    { action: 'noop', reason: 'vram_active', resetIdle: true }
  );
});

test('KeepAliveManager runs guarded shell kernel heartbeat for in_use jobs, pauses on consecutive idle, and deduplicates with healthy daemon', async (t) => {
  const { keepAliveMod, storeMod } = await loadModules();
  const { KeepAliveManager } = keepAliveMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ka-kernel-'));
  t.after(() => fs.rmSync(tmpData, { recursive: true, force: true }));
  const store = new storeMod.PluginStore(tmpData);
  await store.ensureInitialized();
  await store.saveAccount(
    {
      id: 'acct-kern',
      label: 'Kern Acct',
      email: 'kern@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    {
      type: 'authorized_user',
      client_id: 'cid',
      client_secret: 'csec',
      refresh_token: 'rt-kern',
    }
  );
  await store.registerReadyCard({
    endpoint: 'ep-ready-skip',
    sessionName: 's-ready',
    accountId: 'acct-kern',
    accelerator: 'L4',
    machineShape: 'Standard',
    vramGb: 24,
  });
  await store.registerReadyCard({
    endpoint: 'ep-inuse-job',
    sessionName: 's-inuse',
    accountId: 'acct-kern',
    accelerator: 'A100',
    machineShape: 'High-RAM',
    vramGb: 80,
  });
  await store.claimReadyCard('ep-inuse-job', 'agent-1', 'train job');

  let fakeNow = Date.parse('2026-12-09T03:00:00.000Z');
  await store.upsertRuntimeSession('ep-inuse-job', {
    accountId: 'acct-kern',
    proxyUrl: 'https://mock-proxy.example.test',
    proxyToken: 'tok-init',
    tokenExpiresAt: new Date(fakeNow + 20 * 60_000).toISOString(), // 20m left (>15m lead)
  });

  const pingCalls = [];
  const kernelInspectCalls = [];
  const kernelExecCalls = [];
  let mockVramGb = 42.0;
  let mockProbeActive = false;
  let daemonAlive = false;

  const mockApi = {
    async sendKeepAlive(accountId, endpoint) {
      pingCalls.push({ accountId, endpoint, at: fakeNow });
      return { ok: true, status: 200 };
    },
  };

  const mockBridge = {
    async inspectRuntimeForKeepAlive(endpoint) {
      kernelInspectCalls.push({ endpoint, at: fakeNow });
      return {
        proxyReady: true,
        hasShellKernel: true,
        resources: {
          gpuName: 'A100',
          vramUsedGb: mockVramGb,
          vramTotalGb: 80,
          gpuUtilPct: mockVramGb >= 0.5 ? 92 : 0,
          ramUsedGb: 10,
          ramTotalGb: 83,
          diskUsedGb: 40,
          diskTotalGb: 200,
          fetchedAt: new Date(fakeNow).toISOString(),
        },
        kernels: {
          kernelCount: 1,
          busyKernelCount: 0,
          lastActivityAt: new Date(fakeNow - 200_000).toISOString(),
        },
      };
    },
    async runShellKeepAlive(endpoint, mode) {
      kernelExecCalls.push({ endpoint, mode, at: fakeNow });
      return { ok: true, active: mode === 'noop' ? true : mockProbeActive };
    },
  };

  const mgr = new KeepAliveManager(store, mockApi, {
    tickIntervalMs: 60_000,
    intervalMs: 60_000,
    kernelIntervalMs: 180_000,
    kernelInspectIntervalMs: 60_000,
    kernelActivityFreshMs: 150_000,
    kernelIdlePauseProbes: 3,
    isPidAliveFn: (pid) => daemonAlive && pid === 44556,
    kernelBridge: mockBridge,
    now: () => fakeNow,
  });
  t.after(() => mgr.stop());

  await mgr.hydrateFromStore();
  await mgr.tick();

  // Ready card gets TFE ping ONLY (zero kernel inspection/execution); in_use gets TFE + noop
  assert.equal(kernelInspectCalls.length, 1);
  assert.equal(kernelInspectCalls[0].endpoint, 'ep-inuse-job');
  assert.deepEqual(
    kernelExecCalls.map((c) => `${c.endpoint}:${c.mode}`),
    ['ep-inuse-job:noop']
  );
  assert.equal(mgr.getStatus('ep-inuse-job')?.kernelActionReason, 'noop:vram_active');
  assert.ok(mgr.getStatus('ep-ready-skip')?.lastHeartbeatAt);
  assert.equal(mgr.getStatus('ep-ready-skip')?.lastKernelPingAt, null);

  // Drop VRAM & GPU to 0 with no running bg process -> 3 idle probes pause kernel heartbeat cleanly
  mockVramGb = 0;
  mockProbeActive = false;
  for (let i = 1; i <= 3; i += 1) {
    fakeNow += 180_000;
    await mgr.tick();
  }
  assert.equal(kernelExecCalls.length, 4, '1 initial noop + 3 idle probes');
  assert.equal(mgr.getStatus('ep-inuse-job')?.kernelPausedIdle, true);
  assert.equal(mgr.getStatus('ep-inuse-job')?.kernelActionReason, 'paused_idle');

  // Next 180s cycle stays paused (no runShellKeepAlive call)
  fakeNow += 180_000;
  await mgr.tick();
  assert.equal(kernelExecCalls.length, 4, 'Paused idle VM must NOT trigger further shell exec');

  // Starting a fresh GPU workload resumes kernel heartbeat automatically
  mockVramGb = 18.0;
  fakeNow += 180_000;
  await mgr.tick();
  assert.equal(kernelExecCalls.length, 5);
  assert.equal(kernelExecCalls[4].mode, 'noop');
  assert.equal(mgr.getStatus('ep-inuse-job')?.kernelPausedIdle, false);

  // External healthy daemon deduplication & status overlay (and proxy secret scrubbing)
  daemonAlive = true;
  await store.mutateKeepAliveState((current) => ({
    next: {
      ...current,
      daemon: {
        pid: 44556,
        instanceId: 'daemon-test-1',
        startedAt: new Date(fakeNow - 120_000).toISOString(),
        updatedAt: new Date(fakeNow - 5_000).toISOString(),
        platform: process.platform,
      },
      endpoints: {
        ...current.endpoints,
        'ep-inuse-job': {
          ...current.endpoints['ep-inuse-job'],
          endpoint: 'ep-inuse-job',
          accountId: 'acct-kern',
          isGhost: false,
          leaseState: 'in_use',
          enabled: true,
          lastAttemptAt: new Date(fakeNow).toISOString(),
          lastHeartbeatAt: new Date(fakeNow).toISOString(),
          lastError: 'http://user:secretPass123@10.0.0.1:7897 failed',
          consecutiveFailures: 1,
          lastTokenRefreshAt: new Date(fakeNow).toISOString(),
          lastKernelPingAt: new Date(fakeNow).toISOString(),
          kernelActionReason: 'noop:vram_active',
          kernelPausedIdle: false,
          consecutiveIdleProbes: 0,
          updatedAt: new Date(fakeNow - 5_000).toISOString(),
        },
      },
      updatedAt: new Date(fakeNow - 5_000).toISOString(),
    },
    result: undefined,
  }));

  const pingsBeforeDaemonOverlay = pingCalls.filter((c) => c.endpoint === 'ep-inuse-job').length;
  fakeNow += 60_000;
  await mgr.tick();
  assert.equal(
    pingCalls.filter((c) => c.endpoint === 'ep-inuse-job').length,
    pingsBeforeDaemonOverlay,
    'In-process KeepAliveManager must defer to healthy external daemon instead of double-pinging'
  );
  const overlaid = mgr.getStatus('ep-inuse-job');
  assert.equal(overlaid?.daemonActive, true);
  assert.equal(overlaid?.daemonPid, 44556);
  assert.ok(!String(overlaid?.lastError || '').includes('secretPass123'), 'Persisted error must be scrubbed');

  // If external daemon dies, in-process KeepAliveManager seamlessly takes back over
  daemonAlive = false;
  await mgr.tick();
  assert.equal(
    pingCalls.filter((c) => c.endpoint === 'ep-inuse-job').length,
    pingsBeforeDaemonOverlay + 1,
    'In-process KeepAliveManager must seamlessly take over when external daemon exits'
  );
});

test('KeepAliveDaemon loop runs sync/heartbeats, auto-exits when 0 active cards remain, and colab-run keepalive CLI manages detached lifecycle', async (t) => {
  const { apiMod, keepAliveDaemonMod, storeMod } = await loadModules();
  const { runKeepAliveDaemonLoop, runKeepAliveOnce, ensureKeepAliveDaemon, stopKeepAliveDaemon, getKeepAliveDaemonStatus } =
    keepAliveDaemonMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ka-daemon-'));
  t.after(() => fs.rmSync(tmpData, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpData);
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false, defaultKeepAlive: true, persistentKeepAlive: true });
  await store.saveAccount(
    {
      id: 'acct-d',
      label: 'Daemon Acct',
      email: 'daemon@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    {
      type: 'authorized_user',
      client_id: 'cid',
      client_secret: 'csec',
      refresh_token: 'rt-daemon',
    }
  );
  await store.registerReadyCard({
    endpoint: 'ep-daemon-1',
    sessionName: 's-d1',
    accountId: 'acct-d',
    accelerator: 'A100',
    machineShape: 'High-RAM',
    vramGb: 80,
  });
  await store.claimReadyCard('ep-daemon-1', 'agent-d', 'long job');

  const keepAliveReqs = [];
  let remoteHasCards = true;
  const mockServer = http.createServer((req, res) => {
    if (req.url?.includes('/keep-alive/')) {
      keepAliveReqs.push({ method: req.method, url: req.url, tunnel: req.headers['x-colab-tunnel'] });
      res.statusCode = 200;
      res.end('{}');
      return;
    }
    if (req.url?.includes('/assignments')) {
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          assignments: remoteHasCards
            ? [
                {
                  endpoint: 'ep-daemon-1',
                  accelerator: 'A100',
                  machineShape: 1,
                  runtimeProxyInfo: {
                    url: 'http://127.0.0.1:1',
                    token: 'ptok-daemon',
                    tokenExpiresInSeconds: 3600,
                  },
                },
              ]
            : [],
        })
      );
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockServer.close());
  const colabDomain = `http://127.0.0.1:${mockServer.address().port}`;
  const fakeAuth = {
    async getAccessToken() {
      return 'oauth-tok-daemon';
    },
    invalidateToken() {},
  };
  const api = new apiMod.ColabApiClient(store, fakeAuth, { colabDomain });

  // 1. Single sweep persists state cleanly
  const onceRes = await runKeepAliveOnce({ store, api });
  assert.equal(onceRes.endpointCount, 1);
  assert.equal(onceRes.status.enabledCount, 1);
  assert.ok(keepAliveReqs.some((r) => r.url.includes('authuser=0') && r.tunnel === 'Google'));

  // 2. Daemon loop stays alive while cards exist, then auto-exits cleanly after cards vanish
  await store.updateConfig({ kernelKeepAlive: false });
  let fakeNow = Date.parse('2026-12-09T04:00:00.000Z');
  const loopPromise = runKeepAliveDaemonLoop({
    store,
    api,
    tickIntervalMs: 50,
    assignmentSyncIntervalMs: 120,
    idleExitTicks: 2,
    keepAliveOptions: {
      intervalMs: 1000,
      now: () => {
        fakeNow += 500;
        return fakeNow;
      },
    },
  });
  await new Promise((r) => setTimeout(r, 120));
  const midStatus = await getKeepAliveDaemonStatus(store, { nowFn: () => fakeNow });
  assert.equal(midStatus.running, true);
  assert.equal(midStatus.pid, process.pid);

  // Release & stop remote card -> daemon auto-exits when 0 active runtimes remain
  remoteHasCards = false;
  await store.removeLease('ep-daemon-1');
  const loopOutcome = await loopPromise;
  assert.equal(loopOutcome.exitReason, 'no_active_runtimes');
  const afterLoop = await getKeepAliveDaemonStatus(store, { nowFn: () => fakeNow });
  assert.equal(afterLoop.running, false);

  // 3. Real detached CLI subprocess (`dist/colab-run.mjs keepalive --start / --status / --stop`)
  if (fs.existsSync(colabRunEntry)) {
    const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-cli-daemon-'));
    t.after(async () => {
      await stopKeepAliveDaemon({ store: new storeMod.PluginStore(cliDir), timeoutMs: 2000 }).catch(() => {});
      fs.rmSync(cliDir, { recursive: true, force: true });
    });
    const cliStore = new storeMod.PluginStore(cliDir);
    await cliStore.ensureInitialized();
    await cliStore.updateConfig({ proxyEnabled: false, defaultKeepAlive: true, persistentKeepAlive: true });

    const disabledEnvRes = await ensureKeepAliveDaemon({
      store: cliStore,
      colabRunScriptPath: colabRunEntry,
    });
    // Without AGY_COLAB_DISABLE_DAEMON, spawns cleanly
    assert.equal(disabledEnvRes.started, true);
    assert.ok(disabledEnvRes.pid > 0);

    // Second concurrent/follow-up ensureKeepAliveDaemon is idempotent (already_running)
    const secondRes = await ensureKeepAliveDaemon({
      store: cliStore,
      colabRunScriptPath: colabRunEntry,
    });
    assert.equal(secondRes.alreadyRunning, true);
    assert.equal(secondRes.pid, disabledEnvRes.pid);

    const { stdout: statusOut } = await execFileAsync(process.execPath, [
      colabRunEntry,
      'keepalive',
      '--status',
      '--data-dir',
      cliDir,
      '--json',
    ]);
    const statusJson = JSON.parse(statusOut.trim());
    assert.equal(statusJson.running, true);
    assert.equal(statusJson.pid, disabledEnvRes.pid);

    const { stdout: stopOut } = await execFileAsync(process.execPath, [
      colabRunEntry,
      'keepalive',
      '--stop',
      '--data-dir',
      cliDir,
      '--json',
    ]);
    const stopJson = JSON.parse(stopOut.trim());
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.previousPid, disabledEnvRes.pid);

    const afterStop = await getKeepAliveDaemonStatus(cliStore);
    assert.equal(afterStop.running, false);

    // Stopping when already stopped is idempotent
    const stopAgain = await stopKeepAliveDaemon({ store: cliStore });
    assert.equal(stopAgain.stopped, true);
    assert.equal(stopAgain.alreadyStopped, true);

    // Config persistentKeepAlive=false refuses daemon spawn cleanly
    await cliStore.updateConfig({ persistentKeepAlive: false });
    const cfgOffRes = await ensureKeepAliveDaemon({
      store: cliStore,
      colabRunScriptPath: colabRunEntry,
    });
    assert.equal(cfgOffRes.started, false);
    assert.equal(cfgOffRes.reason, 'disabled_by_config');
  }
});

test('RuntimeExecutor.inspectRuntimeForKeepAlive and runShellKeepAlive execute noop/probe on companion shell kernel with secret-free output', async (t) => {
  const { apiMod, execMod, storeMod } = await loadModules();
  const { RuntimeExecutor } = execMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-exec-ka-'));
  t.after(() => fs.rmSync(tmpData, { recursive: true, force: true }));
  const store = new storeMod.PluginStore(tmpData);
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false });
  await store.saveAccount(
    {
      id: 'acct-ex',
      label: 'Exec Acct',
      email: 'exec@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    {
      type: 'authorized_user',
      client_id: 'cid',
      client_secret: 'csec',
      refresh_token: 'rt-ex',
    }
  );
  await store.upsertRuntimeSession('ep-exec-ka', {
    accountId: 'acct-ex',
    proxyUrl: 'https://mock-runtime.example.test',
    proxyToken: 'ptok-exec',
    tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    shellKernelId: 'kern-shell-1',
  });

  const execCodes = [];
  let probeStdout = '__AGY_KA__:ACTIVE\n';

  const mockFetch = async (url) => {
    const sUrl = String(url);
    if (sUrl.endsWith('/api/colab/resources')) {
      return new Response(
        JSON.stringify({
          gpus: [{ name: 'A100', memoryUsedBytes: 2 * 1024 ** 3, memoryTotalBytes: 80 * 1024 ** 3, gpuUtilization: 0.45 }],
          memory: { totalBytes: 80 * 1024 ** 3, usedBytes: 10 * 1024 ** 3 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (sUrl.endsWith('/api/kernels/kern-shell-1')) {
      return new Response(JSON.stringify({ id: 'kern-shell-1', name: 'python3', execution_state: 'idle' }), { status: 200 });
    }
    if (sUrl.endsWith('/api/kernels')) {
      return new Response(
        JSON.stringify([{ id: 'kern-shell-1', name: 'python3', execution_state: 'idle', last_activity: '2026-12-09T03:00:00.000Z' }]),
        { status: 200 }
      );
    }
    return new Response('not found', { status: 404 });
  };

  class FakeWs {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor() {
      this.readyState = FakeWs.CONNECTING;
      this.listeners = new Map();
      queueMicrotask(() => {
        this.readyState = FakeWs.OPEN;
        this.emit('open', {});
      });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, evt) {
      for (const fn of this.listeners.get(type) || []) fn(evt);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const code = msg?.content?.code || '';
      const msgId = msg?.header?.msg_id;
      execCodes.push(code);
      queueMicrotask(() => {
        if (code.includes('agy_keepalive_probe')) {
          this.emit('message', {
            data: JSON.stringify({
              channel: 'iopub',
              msg_type: 'stream',
              parent_header: { msg_id: msgId },
              content: { name: 'stdout', text: probeStdout },
            }),
          });
        }
        this.emit('message', {
          data: JSON.stringify({
            channel: 'shell',
            msg_type: 'execute_reply',
            parent_header: { msg_id: msgId },
            content: { status: 'ok', execution_count: 1 },
          }),
        });
        this.emit('message', {
          data: JSON.stringify({
            channel: 'iopub',
            msg_type: 'status',
            parent_header: { msg_id: msgId },
            content: { execution_state: 'idle' },
          }),
        });
      });
    }
    close() {
      this.readyState = 3;
    }
  }

  const fakeAuth = {
    async getAccessToken() {
      return 'tok-ex';
    },
    invalidateToken() {},
  };
  const api = new apiMod.ColabApiClient(store, fakeAuth);
  const executor = new RuntimeExecutor(store, api, undefined, {
    fetchFn: mockFetch,
    webSocketCtor: FakeWs,
  });

  const inspected = await executor.inspectRuntimeForKeepAlive('ep-exec-ka');
  assert.equal(inspected.proxyReady, true);
  assert.equal(inspected.hasShellKernel, true);
  assert.equal(inspected.resources?.vramUsedGb, 2);
  assert.equal(inspected.resources?.gpuUtilPct, 45);
  assert.equal(inspected.kernels?.kernelCount, 1);

  const noopRes = await executor.runShellKeepAlive('ep-exec-ka', 'noop');
  assert.deepEqual(noopRes, { ok: true, active: true });

  probeStdout = '__AGY_KA__:ACTIVE\n';
  const activeProbeRes = await executor.runShellKeepAlive('ep-exec-ka', 'probe');
  assert.deepEqual(activeProbeRes, { ok: true, active: true });

  probeStdout = '__AGY_KA__:IDLE\n';
  const idleProbeRes = await executor.runShellKeepAlive('ep-exec-ka', 'probe');
  assert.deepEqual(idleProbeRes, { ok: true, active: false });

  assert.equal(execCodes.length, 3);
  assert.ok(execCodes[0].includes('agy-colab keepalive noop'));
  assert.ok(execCodes[1].includes('agy_keepalive_probe'));
});

test('ensureKeepAliveDaemon never overwrites a detached child that already claimed the slot (spawn placeholder race)', async (t) => {
  const { keepAliveDaemonMod, storeMod } = await loadModules();
  const { ensureKeepAliveDaemon } = keepAliveDaemonMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ka-race-'));
  t.after(() => fs.rmSync(tmpData, { recursive: true, force: true }));
  const store = new storeMod.PluginStore(tmpData);
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false, persistentKeepAlive: true });

  const fakePid = 424242;
  const fakeScript = path.join(tmpData, 'colab-run.mjs');
  fs.writeFileSync(fakeScript, '// placeholder');

  // Fake spawn: the "child" boots fast and claims the slot with its real instanceId
  // before the parent records its spawning placeholder.
  const spawnFn = () => {
    const child = { pid: fakePid, unref() {} };
    return child;
  };
  const claimedAt = new Date().toISOString();
  const res = await ensureKeepAliveDaemon({
    store,
    colabRunScriptPath: fakeScript,
    isPidAliveFn: () => false,
    spawnFn: (...args) => {
      const child = spawnFn(...args);
      // Simulate the child's atomic claim landing first (queued ahead of the parent write).
      void store.mutateKeepAliveState((current) => ({
        next: {
          ...current,
          stopRequestedAt: null,
          daemon: {
            pid: fakePid,
            instanceId: 'real-child-instance',
            startedAt: claimedAt,
            updatedAt: claimedAt,
            platform: process.platform,
          },
          updatedAt: claimedAt,
        },
        result: undefined,
      }));
      return child;
    },
  });
  assert.equal(res.started, true);
  assert.equal(res.pid, fakePid);

  const state = await store.readKeepAliveState();
  assert.equal(state.daemon?.pid, fakePid);
  assert.equal(state.daemon?.instanceId, 'real-child-instance');
});

test('Detached `colab-run keepalive --daemon` process keeps its event loop alive between ticks (no silent exit after first tick)', async (t) => {
  if (!fs.existsSync(colabRunEntry)) {
    t.diagnostic('dist/colab-run.mjs missing; run npm run build first');
    return;
  }
  const { storeMod } = await loadModules();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ka-alive-'));
  const store = new storeMod.PluginStore(dir);
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false, defaultKeepAlive: true, persistentKeepAlive: true });

  const child = spawn(process.execPath, [colabRunEntry, 'keepalive', '--daemon', '--data-dir', dir, '--json'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Default tick interval is 10s and idle exit needs 3 empty ticks, so a healthy daemon
  // must still be running well after its first tick completes.
  const early = await Promise.race([exited.then((code) => ({ code })), new Promise((r) => setTimeout(() => r(null), 2500))]);
  assert.equal(early, null, `daemon exited prematurely: ${JSON.stringify(early)}`);
  assert.equal(child.exitCode, null);

  const { stdout } = await execFileAsync(process.execPath, [colabRunEntry, 'keepalive', '--stop', '--data-dir', dir, '--json']);
  const stopJson = JSON.parse(stdout.trim());
  assert.equal(stopJson.previousPid, child.pid);
  await exited;
});
