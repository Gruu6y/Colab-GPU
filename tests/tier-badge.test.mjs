import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let sharedTmpDir = '';
let sharedMods = null;

async function loadModules() {
  if (sharedMods) {
    return sharedMods;
  }
  sharedTmpDir = fs.mkdtempSync(path.join(__dirname, '.tmp-tier-badge-build-'));
  const entries = {
    cacheMod: path.join(repoRoot, 'src', 'server', 'state', 'dashboard-cache.ts'),
    storeMod: path.join(repoRoot, 'src', 'server', 'state', 'store.ts'),
    dashboardMod: path.join(repoRoot, 'src', 'server', 'tools', 'dashboard.ts'),
    schedMod: path.join(repoRoot, 'src', 'ui', 'lib', 'scheduler.ts'),
    accountStripMod: path.join(repoRoot, 'src', 'ui', 'components', 'AccountStrip.tsx'),
    authProxyModalMod: path.join(repoRoot, 'src', 'ui', 'components', 'AuthProxyModal.tsx'),
  };

  const outFiles = {};
  for (const [key, entry] of Object.entries(entries)) {
    const outfile = path.join(sharedTmpDir, `${key}.mjs`);
    esbuild.buildSync({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      jsx: 'automatic',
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
  if (sharedTmpDir) {
    fs.rmSync(sharedTmpDir, { recursive: true, force: true });
    sharedTmpDir = '';
  }
});

const FALLBACK_CONFIG = {
  proxyUrl: '',
  proxyEnabled: false,
  proxyPool: [],
  proxyPoolStrategy: 'per_account',
  uiMode: 'live',
  pollIntervalSec: 30,
  idleAlertMinutes: 15,
  defaultKeepAlive: true,
  persistentKeepAlive: true,
  kernelKeepAlive: true,
  raceNotifyDesktop: true,
  raceNotifySound: true,
  defaultStrategy: 'worry_free',
  defaultUrgency: 'normal',
};

test('Legacy tierTag in meta.json is ignored by dashboard & localOnly overlay and never overrides or replaces detectedTier; frozen accounts emit no detectedTier', async () => {
  const { cacheMod, storeMod, dashboardMod } = await loadModules();
  const { DashboardCache } = cacheMod;
  const { PluginStore } = storeMod;
  const { buildLiveDashboard } = dashboardMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-tier-legacy-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });

    await store.saveAccount(
      {
        id: 'acct-override',
        label: 'Override Test',
        email: 'override@example.com',
        tierTag: '5x / Pro',
        source: 'oauth',
        createdAt: '2026-12-20T00:00:00.000Z',
      },
      { refreshToken: 'rt-1', clientId: 'cid', clientSecret: 'csec' }
    );
    await store.saveAccount(
      {
        id: 'acct-legacy-only',
        label: 'Legacy Only',
        email: 'legacy@example.com',
        tierTag: '按量备用',
        source: 'oauth',
        createdAt: '2026-12-20T00:01:00.000Z',
      },
      { refreshToken: 'rt-2', clientId: 'cid', clientSecret: 'csec' }
    );
    await store.saveAccount(
      {
        id: 'acct-frozen',
        label: 'Frozen Ultra',
        email: 'frozen@example.com',
        tierTag: '20x Ultra',
        frozen: true,
        frozenAt: '2026-12-21T00:00:00.000Z',
        source: 'oauth',
        createdAt: '2026-12-20T00:02:00.000Z',
      },
      { refreshToken: 'rt-3', clientId: 'cid', clientSecret: 'csec' }
    );

    const subRequestedFor = [];
    const mockApi = {
      async getCcuInfo(accountId) {
        assert.notEqual(accountId, 'acct-frozen', 'frozen account must not fetch CCU');
        return {
          currentBalance: 120,
          balanceKnown: true,
          consumptionRateHourly: 0,
          assignmentsCount: 0,
          eligibleGpus: ['T4'],
        };
      },
      async listAssignments(accountId) {
        assert.notEqual(accountId, 'acct-frozen', 'frozen account must not list assignments');
        return [];
      },
      async getSubscription(accountId) {
        subRequestedFor.push(accountId);
        if (accountId === 'acct-override') {
          return { tier: 'SUBSCRIPTION_TIER_NONE', detectedTier: 'Free' };
        }
        if (accountId === 'acct-legacy-only') {
          return { tier: 'UNKNOWN' };
        }
        return { tier: 'SUBSCRIPTION_TIER_PRO_PLUS', detectedTier: 'Pro+' };
      },
      async listRuntimeSpecs() {
        return [];
      },
    };

    const cache = new DashboardCache();
    const liveSnap = await buildLiveDashboard(store, {}, mockApi, cache);
    assert.deepEqual(
      subRequestedFor.sort(),
      ['acct-legacy-only', 'acct-override'],
      'frozen account must not query getSubscription'
    );

    const checkAccounts = (snap, label) => {
      const overrideAcct = snap.accounts.find((a) => a.id === 'acct-override');
      const legacyOnlyAcct = snap.accounts.find((a) => a.id === 'acct-legacy-only');
      const frozenAcct = snap.accounts.find((a) => a.id === 'acct-frozen');

      assert.equal(overrideAcct?.detectedTier, 'Free', `${label}: detectedTier must come from Colab API, not tierTag`);
      assert.equal('tierTag' in overrideAcct, false, `${label}: tierTag must not be emitted on active account`);

      assert.equal(legacyOnlyAcct?.detectedTier, undefined, `${label}: legacy tierTag must not stand in for missing detectedTier`);
      assert.equal('tierTag' in legacyOnlyAcct, false, `${label}: tierTag must not be emitted on legacy-only account`);

      assert.equal(frozenAcct?.frozen, true);
      assert.equal(frozenAcct?.detectedTier, undefined, `${label}: frozen account must not emit detectedTier`);
      assert.equal('detectedTier' in frozenAcct, false, `${label}: frozen account must omit detectedTier`);
      assert.equal('tierTag' in frozenAcct, false, `${label}: frozen account must not emit tierTag`);
    };

    checkAccounts(liveSnap, 'buildLiveDashboard');

    const localSnap = await buildLiveDashboard(store, {}, mockApi, cache, undefined, { localOnly: true });
    checkAccounts(localSnap, 'overlayLocalDashboardState');

    // Disk meta.json tolerance: PluginStore still reads legacy tierTag harmlessly without crashing
    const diskMeta = await store.getAccountMeta('acct-override');
    assert.equal(diskMeta?.tierTag, '5x / Pro');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('reusableIdleCcu fast-path in buildLiveDashboard still resolves detectedTier and eligibleGpus for idle 0-GPU accounts', async () => {
  const { cacheMod, storeMod, dashboardMod } = await loadModules();
  const { DashboardCache } = cacheMod;
  const { PluginStore } = storeMod;
  const { buildLiveDashboard } = dashboardMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-idle-tier-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
    await store.saveAccount(
      {
        id: 'acct-idle',
        label: 'Idle Tier Acct',
        email: 'idle-tier@example.com',
        tierTag: '按量备用',
        source: 'oauth',
        createdAt: '2026-12-20T00:00:00.000Z',
      },
      { refreshToken: 'rt-idle', clientId: 'cid', clientSecret: 'csec' }
    );

    let ccuCalls = 0;
    let listCalls = 0;
    let subCalls = 0;
    let specsCalls = 0;
    let subMode = 'fail'; // 'fail' | 'pro' | 'pro_plus'
    let specsMode = 'fail'; // 'fail' | 'ok'
    let activeGpu = false;

    const mockApi = {
      async getCcuInfo() {
        ccuCalls += 1;
        return {
          currentBalance: 320,
          balanceKnown: true,
          consumptionRateHourly: activeGpu ? 2.33 : 0,
          assignmentsCount: activeGpu ? 1 : 0,
          eligibleGpus: [],
          eligibleTpus: [],
        };
      },
      async listAssignments() {
        listCalls += 1;
        return activeGpu
          ? [
              {
                endpoint: 'ep-idle-woke',
                accelerator: 'L4',
                machineShape: 'Standard',
                runtimeProxyInfo: { url: '', token: '', tokenExpiresInSeconds: 3600 },
              },
            ]
          : [];
      },
      async getSubscription() {
        subCalls += 1;
        if (subMode === 'fail') throw new Error('transient 503');
        if (subMode === 'pro_plus') return { tier: 'SUBSCRIPTION_TIER_PRO_PLUS', detectedTier: 'Pro+' };
        return { tier: 'SUBSCRIPTION_TIER_PRO', detectedTier: 'Pro' };
      },
      async listRuntimeSpecs() {
        specsCalls += 1;
        if (specsMode === 'fail') throw new Error('transient 503');
        return [
          { eligible: true, variant: 'VARIANT_GPU', accelerator: 'L4', shape: 'SHAPE_STANDARD' },
          { eligible: true, variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' },
        ];
      },
    };

    let fakeNow = Date.parse('2026-12-20T10:00:00.000Z');
    const cache = new DashboardCache(() => fakeNow);

    // Poll 1: seeds idle CCU cache (0 GPUs), while getSubscription & listRuntimeSpecs fail transiently
    const snap1 = await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(ccuCalls, 1);
    assert.equal(listCalls, 1);
    assert.equal(subCalls, 1);
    assert.equal(specsCalls, 1);
    assert.equal(snap1.accounts[0].syncState, 'fresh');
    assert.equal(snap1.accounts[0].detectedTier, undefined);
    assert.equal(snap1.accounts[0].eligibleGpus, undefined);
    assert.equal('tierTag' in snap1.accounts[0], false);

    // Poll 2 at t+30s (within 5-min idle CCU TTL, force=false):
    // MUST reuse idle CCU (0 new getCcuInfo calls) AND still call getSubscription + listRuntimeSpecs!
    fakeNow += 30_000;
    subMode = 'pro';
    specsMode = 'ok';
    const snap2 = await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(ccuCalls, 1, 'reusableIdleCcu fast-path must keep skipping getCcuInfo while idle');
    assert.equal(listCalls, 2);
    assert.equal(subCalls, 2, 'reusableIdleCcu fast-path must still invoke getSubscription');
    assert.equal(specsCalls, 2, 'reusableIdleCcu fast-path must still invoke listRuntimeSpecs');
    assert.equal(snap2.accounts[0].detectedTier, 'Pro');
    assert.deepEqual(snap2.accounts[0].eligibleGpus, ['L4', 'T4']);
    assert.equal('tierTag' in snap2.accounts[0], false);

    // Poll 3 at t+60s (still idle within 5-min TTL): subscription updates to Pro+ cleanly
    fakeNow += 30_000;
    subMode = 'pro_plus';
    const snap3 = await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(ccuCalls, 1, 'idle account still skips getCcuInfo');
    assert.equal(subCalls, 3);
    assert.equal(snap3.accounts[0].detectedTier, 'Pro+');

    // Poll 4 at t+90s: GPU appears during reusableIdleCcu check -> fetches CCU without double-calling getSubscription
    fakeNow += 30_000;
    activeGpu = true;
    const snap4 = await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(ccuCalls, 2, 'appearing GPU must fetch fresh CCU');
    assert.equal(subCalls, 4, 'getSubscription must only be called once per poll even when GPU appears');
    assert.equal(specsCalls, 4, 'listRuntimeSpecs must only be called once per poll even when GPU appears');
    assert.equal(snap4.accounts[0].detectedTier, 'Pro+');
    assert.equal(snap4.accounts[0].activeGpuCount, 1);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('UI scheduler drops legacy tierTag, clears detectedTier when frozen, and preserves detectedTier across transient stale/error snapshots', async () => {
  const { schedMod } = await loadModules();
  const { normalizeDashboardSnapshot, createClientSyncTracker, mergeLiveSnapshotWithGuard } = schedMod;

  const baseAcct = {
    id: 'acct-1',
    label: 'Primary',
    email: 'primary@example.com',
    note: '',
    source: 'oauth',
    createdAt: '2026-12-20T00:00:00.000Z',
    hasLegacyLink: false,
    lockedByActiveGpu: false,
    activeGpuCount: 0,
    expiringBatch: null,
    status: 'ok',
    syncState: 'fresh',
    ccu: { currentBalance: 400, consumptionRateHourly: 0, assignmentsCount: 0 },
  };

  // 1. normalizeDashboardSnapshot strips legacy tierTag, rejects invalid strings, and clears detectedTier when frozen
  const normalized = normalizeDashboardSnapshot(
    {
      accounts: [
        { ...baseAcct, id: 'a-pro', tierTag: '5x / Pro', detectedTier: 'Pro' },
        { ...baseAcct, id: 'a-legacy-only', tierTag: '按量备用' },
        { ...baseAcct, id: 'a-invalid-tier', detectedTier: '20x Ultra' },
        { ...baseAcct, id: 'a-frozen-flag', frozen: true, tierTag: '20x Ultra', detectedTier: 'Pro+' },
        { ...baseAcct, id: 'a-frozen-state', syncState: 'frozen', detectedTier: 'Pro+' },
      ],
      runtimes: [],
      alerts: [],
      fetchedAt: '2026-12-20T12:00:00.000Z',
    },
    FALLBACK_CONFIG
  );

  const byId = Object.fromEntries(normalized.accounts.map((a) => [a.id, a]));
  assert.equal(byId['a-pro'].detectedTier, 'Pro');
  assert.equal('tierTag' in byId['a-pro'], false);
  assert.equal(byId['a-legacy-only'].detectedTier, undefined);
  assert.equal('tierTag' in byId['a-legacy-only'], false);
  assert.equal(byId['a-invalid-tier'].detectedTier, undefined);
  assert.equal(byId['a-frozen-flag'].frozen, true);
  assert.equal(byId['a-frozen-flag'].detectedTier, undefined);
  assert.equal('tierTag' in byId['a-frozen-flag'], false);
  assert.equal(byId['a-frozen-state'].frozen, true);
  assert.equal(byId['a-frozen-state'].detectedTier, undefined);

  // 2. mergeLiveSnapshotWithGuard preserves detectedTier across server stale, client-degraded stale, and error
  const tracker = createClientSyncTracker();
  const t0 = Date.parse('2026-12-20T12:00:00.000Z');
  const makeSnap = (acctOverrides, offsetMs) => ({
    mode: 'live',
    config: FALLBACK_CONFIG,
    accounts: [{ ...baseAcct, ...acctOverrides }],
    runtimes: [],
    alerts: [],
    totals: {
      totalBalance: 400,
      totalHourlyBurn: 0,
      activeRuntimeCount: 0,
      inUseCount: 0,
      readyCount: 0,
      idleBurnCount: 0,
      ghostCount: 0,
    },
    fetchedAt: new Date(t0 + offsetMs).toISOString(),
  });

  const m1 = mergeLiveSnapshotWithGuard(
    null,
    makeSnap({ detectedTier: 'Pro+', tierTag: '5x / Pro' }, 0),
    tracker,
    t0
  );
  assert.equal(m1.accounts[0].detectedTier, 'Pro+');
  assert.equal('tierTag' in m1.accounts[0], false);

  // Server-marked stale snapshot without detectedTier -> preserves 'Pro+'
  const mServerStale = mergeLiveSnapshotWithGuard(
    m1,
    makeSnap({ syncState: 'stale', detectedTier: undefined, lastSyncError: 'timeout' }, 30_000),
    tracker,
    t0 + 30_000
  );
  assert.equal(mServerStale.accounts[0].syncState, 'stale');
  assert.equal(mServerStale.accounts[0].detectedTier, 'Pro+');
  assert.equal('tierTag' in mServerStale.accounts[0], false);

  // Client-degraded transient error (streak < 3 -> stale) without detectedTier -> preserves 'Pro+'
  const mClientStale = mergeLiveSnapshotWithGuard(
    mServerStale,
    makeSnap({ status: 'error', syncState: 'error', error: 'network blip', detectedTier: undefined, ccu: null }, 60_000),
    tracker,
    t0 + 60_000
  );
  assert.equal(mClientStale.accounts[0].syncState, 'stale');
  assert.equal(mClientStale.accounts[0].detectedTier, 'Pro+');

  // Escalated error (streak >= 3 -> error) without detectedTier -> preserves 'Pro+'
  const mError = mergeLiveSnapshotWithGuard(
    mClientStale,
    makeSnap({ status: 'error', syncState: 'error', consecutiveFailures: 3, error: 'still timing out', detectedTier: undefined, ccu: null }, 90_000),
    tracker,
    t0 + 90_000
  );
  assert.equal(mError.accounts[0].syncState, 'error');
  assert.equal(mError.accounts[0].detectedTier, 'Pro+');

  // Account transitions to frozen (even if raw payload mistakenly carries detectedTier/tierTag) -> clears detectedTier!
  const mFrozen = mergeLiveSnapshotWithGuard(
    mError,
    makeSnap({ frozen: true, syncState: 'frozen', detectedTier: 'Pro+', tierTag: '20x Ultra', ccu: null }, 120_000),
    tracker,
    t0 + 120_000
  );
  assert.equal(mFrozen.accounts[0].frozen, true);
  assert.equal(mFrozen.accounts[0].syncState, 'frozen');
  assert.equal(mFrozen.accounts[0].detectedTier, undefined);
  assert.equal('tierTag' in mFrozen.accounts[0], false);

  // Subsequent unfreeze without detectedTier must NOT resurrect pre-freeze detectedTier
  const mUnfrozenNoTier = mergeLiveSnapshotWithGuard(
    mFrozen,
    makeSnap({ frozen: false, syncState: 'fresh', detectedTier: undefined }, 150_000),
    tracker,
    t0 + 150_000
  );
  assert.equal(mUnfrozenNoTier.accounts[0].detectedTier, undefined);
});

test('AccountStrip and AuthProxyModal render only detectedTier with Public API tooltip, drop legacy tierTag, and hide tier when frozen', async () => {
  const { accountStripMod, authProxyModalMod } = await loadModules();
  const { AccountStrip } = accountStripMod;
  const { AuthProxyModal } = authProxyModalMod;

  const tooltipRe = /由 Colab Public API 自动检测的订阅等级|Subscription tier auto-detected via Colab Public API/;

  const makeAcct = (overrides) => ({
    id: 'acct-1',
    label: 'Account One',
    email: 'one@example.com',
    note: '',
    autoMountDrive: false,
    frozen: false,
    activeGpuCount: 0,
    expiringBatch: null,
    source: 'oauth',
    createdAt: '2026-12-20T00:00:00.000Z',
    hasLegacyLink: false,
    lockedByActiveGpu: false,
    status: 'ok',
    syncState: 'fresh',
    ccu: { currentBalance: 100, consumptionRateHourly: 0, assignmentsCount: 0 },
    ...overrides,
  });

  const renderStrip = (accounts) =>
    renderToStaticMarkup(
      React.createElement(AccountStrip, {
        accounts,
        selectedAccountId: null,
        totalBalance: 100,
        onSelectAccount: () => {},
        onOpenAuthModal: () => {},
        onOpenAccountManageModal: () => {},
        onUpdateAccountNote: () => {},
        onToggleFreezeAccount: () => {},
        onRequestDeleteAccount: () => {},
      })
    );

  const renderModal = (accounts) =>
    renderToStaticMarkup(
      React.createElement(AuthProxyModal, {
        open: true,
        initialTab: 'accounts',
        config: FALLBACK_CONFIG,
        accounts,
        onClose: () => {},
        onConfigUpdated: () => {},
        onUpdateAccountNote: () => {},
        onRenameAccount: () => {},
        onToggleFreezeAccount: () => {},
        onRemoveAccount: () => {},
        onAccountAdded: () => {},
      })
    );

  for (const [name, renderFn] of [
    ['AccountStrip', renderStrip],
    ['AuthProxyModal', renderModal],
  ]) {
    // 1. Active Pro+ with legacy tierTag -> displays Pro+ with badge race & Public API tooltip, never legacy tierTag
    const proPlusHtml = renderFn([
      makeAcct({ label: 'AcctProPlus', detectedTier: 'Pro+', tierTag: '5x / Pro' }),
    ]);
    assert.ok(proPlusHtml.includes('badge race'), `${name}: Pro+ should use class "badge race"`);
    assert.ok(proPlusHtml.includes('>Pro+<'), `${name}: Pro+ should render detectedTier text`);
    assert.match(proPlusHtml, tooltipRe, `${name}: Pro+ badge must include Colab Public API tooltip`);
    assert.equal(proPlusHtml.includes('5x / Pro'), false, `${name}: legacy tierTag must never be rendered`);

    // 2. Active Free with legacy tierTag -> displays Free with class "badge" (not "badge race") & tooltip
    const freeHtml = renderFn([
      makeAcct({ label: 'AcctFree', detectedTier: 'Free', tierTag: '20x Ultra' }),
    ]);
    assert.match(freeHtml, /class="badge"[^>]*>Free<\/span>/, `${name}: Free should use class "badge"`);
    assert.equal(freeHtml.includes('badge race'), false, `${name}: Free must not use "badge race"`);
    assert.match(freeHtml, tooltipRe, `${name}: Free badge must include Colab Public API tooltip`);
    assert.equal(freeHtml.includes('20x Ultra'), false, `${name}: legacy tierTag must never override Free`);

    // 3. Active with only legacy tierTag and no detectedTier -> renders NO tier badge
    const legacyOnlyHtml = renderFn([
      makeAcct({ label: 'AcctLegacy', detectedTier: undefined, tierTag: '按量备用' }),
    ]);
    assert.equal(legacyOnlyHtml.includes('按量备用'), false, `${name}: legacy-only tierTag must never be rendered`);
    assert.equal(tooltipRe.test(legacyOnlyHtml), false, `${name}: no tier tooltip when detectedTier is absent`);

    // 4. Frozen account even with raw detectedTier & tierTag -> renders NO tier badge
    const frozenHtml = renderFn([
      makeAcct({ label: 'AcctFrozen', frozen: true, syncState: 'frozen', detectedTier: 'Pro+', tierTag: '5x / Pro', ccu: null }),
    ]);
    assert.equal(frozenHtml.includes('>Pro+<'), false, `${name}: frozen account must not display detectedTier`);
    assert.equal(frozenHtml.includes('5x / Pro'), false, `${name}: frozen account must not display legacy tierTag`);
    assert.equal(tooltipRe.test(frozenHtml), false, `${name}: frozen account must not render tier tooltip`);
  }
});
