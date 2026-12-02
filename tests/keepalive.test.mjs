import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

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
