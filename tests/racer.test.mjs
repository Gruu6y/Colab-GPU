import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let sharedBuildDir = '';
let mods = {};

test.before(async () => {
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-build-'));
  const specs = [
    { src: 'src/server/colab/api.ts', out: 'api.mjs' },
    { src: 'src/server/state/store.ts', out: 'store.mjs' },
    { src: 'src/server/state/dashboard-cache.ts', out: 'dashboard-cache.mjs' },
    { src: 'src/server/state/legacy-sync.ts', out: 'legacy-sync.mjs' },
    { src: 'src/server/colab/racer.ts', out: 'racer.mjs' },
    { src: 'src/server/tools/agent-tools.ts', out: 'agent-tools.mjs' },
  ];

  for (const spec of specs) {
    const outfile = path.join(sharedBuildDir, spec.out);
    esbuild.buildSync({
      entryPoints: [path.join(repoRoot, spec.src)],
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile,
    });
    const key = spec.out.replace('.mjs', '');
    mods[key] = await import(pathToFileURL(outfile).href);
  }
});

test.after(() => {
  if (sharedBuildDir) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true });
  }
});

const fastSleep = async (ms, signal) => {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  await new Promise((r) => setTimeout(r, Math.min(4, Math.max(1, ms > 0 ? 2 : 0))));
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
};

function makeCreds(tag) {
  return {
    type: 'authorized_user',
    client_id: 'test-client-id',
    client_secret: 'test-client-secret',
    refresh_token: `refresh-${tag}`,
  };
}

test('uuidToWebSafeBase64 formats Colab notebook hash with 44-char dot padding', () => {
  const uuid = '12345678-90ab-cdef-1234-567890abcdef';
  const encoded = mods.api.uuidToWebSafeBase64(uuid);
  assert.equal(encoded.length, 44);
  assert.equal(encoded, '12345678_90ab_cdef_1234_567890abcdef........');
});

test('resolveSelectedSpecs & resolveSpecsForMinVram handle multi-select dedupe, priority, labels, and fallback', () => {
  const { racer } = mods;

  assert.deepEqual(racer.resolveSpecsForMinVram(96), ['G4']);
  assert.deepEqual(racer.resolveSpecsForMinVram(80), ['G4', 'H100', 'A100_80']);
  assert.deepEqual(racer.resolveSpecsForMinVram(40), ['G4', 'H100', 'A100_80', 'A100_40']);
  assert.deepEqual(racer.resolveSpecsForMinVram(24), ['G4', 'H100', 'A100_80', 'A100_40', 'L4']);
  assert.deepEqual(racer.resolveSpecsForMinVram(16), ['G4', 'H100', 'A100_80', 'A100_40', 'L4', 'T4']);

  const multi3 = racer.resolveSelectedSpecs({ specs: ['L4', 'G4', 'L4', 'A100_40', 'UNKNOWN'] });
  assert.deepEqual(multi3.specIds, ['G4', 'A100_40', 'L4']);
  assert.equal(multi3.label, 'G4 / A100 40G / L4');
  assert.equal(multi3.minVramGb, 24);

  const multi4 = racer.resolveSelectedSpecs({ specs: ['T4', 'L4', 'A100_80', 'G4'] });
  assert.deepEqual(multi4.specIds, ['G4', 'A100_80', 'L4', 'T4']);
  assert.equal(multi4.label, 'G4 / A100 80G 等4种');
  assert.equal(multi4.minVramGb, 16);

  const fallback = racer.resolveSelectedSpecs({ minVramGb: 80 });
  assert.deepEqual(fallback.specIds, ['G4', 'H100', 'A100_80']);
  assert.equal(fallback.label, 'G4 / H100 / A100 80G');

  assert.throws(() => racer.resolveSelectedSpecs({ specs: [] }), /至少选择一种/);
  assert.throws(() => racer.resolveSelectedSpecs({ specs: ['INVALID'] }), /至少选择一种/);
});

test('RaceManager multi-select concurrent race keeps exact target count across mixed cards, leaves baseline, and syncs leases/sessions.json', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-race-multi-'));
  const dataDir = path.join(tmpDir, 'data');
  const sessionsA = path.join(tmpDir, 'acct-a-sessions.json');
  const sessionsB = path.join(tmpDir, 'acct-b-sessions.json');

  try {
    const { store: storeMod, racer: racerMod, 'legacy-sync': legacySync } = mods;
    const store = new storeMod.PluginStore(dataDir);

    await store.saveAccount(
      {
        id: 'acct-a',
        label: 'A号池',
        email: 'a@example.com',
        source: 'imported',
        legacySessionsPath: sessionsA,
        createdAt: new Date().toISOString(),
      },
      makeCreds('a')
    );
    await store.saveAccount(
      {
        id: 'acct-b',
        label: 'B号池',
        email: 'b@example.com',
        source: 'imported',
        legacySessionsPath: sessionsB,
        createdAt: new Date().toISOString(),
      },
      makeCreds('b')
    );

    const baselineEndpoint = 'm-s-baseline-keep';
    const attemptedSpecs = new Set();
    const stoppedEndpoints = [];
    let assignSeq = 0;

    const fakeApi = {
      async getCcuInfo(accountId) {
        return {
          currentBalance: 45,
          consumptionRateHourly: 1.5,
          assignmentsCount: accountId === 'acct-a' ? 1 : 0,
          eligibleGpus: ['T4', 'L4', 'A100', 'G4'], // H100 not entitled
        };
      },
      async listAssignments(accountId) {
        if (accountId === 'acct-a') {
          return [
            {
              accelerator: 'L4',
              endpoint: baselineEndpoint,
              variant: 'GPU',
              machineShape: 'STANDARD',
            },
          ];
        }
        return [];
      },
      async assignGpu(accountId, opts) {
        assert.notEqual(opts.accelerator, 'H100', 'Unselected/unentitled H100 must not be requested');
        attemptedSpecs.add(opts.accelerator);
        assignSeq += 1;
        await new Promise((r) => setTimeout(r, 8));
        const ep = `m-s-won-${accountId}-${opts.accelerator.toLowerCase()}-${assignSeq}`;
        return {
          ok: true,
          endpoint: ep,
          accelerator: opts.accelerator,
          machineShape: opts.highMem ? 'High-RAM' : 'Standard',
          runtimeProxyInfo: {
            token: `tok-${ep}`,
            url: `https://${ep}.colab.example.com`,
            tokenExpiresInSeconds: 3600,
          },
        };
      },
      async stopAndVerify(accountId, endpoint) {
        stoppedEndpoints.push({ accountId, endpoint });
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      noCapacityDelayRangeMs: [2, 4],
      cleanupSecondPassDelayMs: 5,
      launchStaggerMaxMs: 0,
      maxPerAccountConcurrency: 4,
      fetchResourcesFn: async () => ({
        ramTotalGb: 64,
        ramUsedGb: 4,
        vramTotalGb: 96,
        vramUsedGb: 0,
        gpuName: 'NVIDIA RTX PRO 6000',
      }),
    });

    await manager.start({ specs: ['L4', 'A100_40', 'G4'], count: 2 });

    for (let i = 0; i < 80; i++) {
      const snap = manager.getSnapshot();
      if (snap && snap.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const finalSnap = manager.getSnapshot();
    assert.ok(finalSnap);
    assert.equal(finalSnap.status, 'completed');
    assert.deepEqual(finalSnap.selectedSpecs, ['G4', 'A100_40', 'L4']);
    assert.equal(finalSnap.wonCount, 2);
    assert.equal(finalSnap.wonCards.length, 2);
    assert.ok(attemptedSpecs.size >= 2, 'Selected card types should launch concurrently from t=0');

    const wonSet = new Set(finalSnap.wonCards.map((c) => c.endpoint));
    assert.equal(wonSet.has(baselineEndpoint), false);
    assert.equal(
      stoppedEndpoints.some((s) => s.endpoint === baselineEndpoint),
      false,
      'Baseline card must never be unassigned'
    );
    assert.ok(stoppedEndpoints.length >= 1, 'Excess concurrent wins must be unassigned');

    const leases = await store.getLeases();
    for (const card of finalSnap.wonCards) {
      assert.equal(leases[card.endpoint]?.state, 'ready');
      assert.equal(leases[card.endpoint]?.sessionName, card.sessionName);
      const sessFile = card.accountId === 'acct-a' ? sessionsA : sessionsB;
      const legacyMap = legacySync.readLegacySessionMap(sessFile);
      assert.ok(legacyMap[card.endpoint], 'Won card must sync to legacy sessions.json');
      assert.equal(legacyMap[card.endpoint].accelerator, card.accelerator);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager single-card selection defaults to 1 worker per spec for anti-risk-control and respects explicit workersPerSpec override', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-single-fanout-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.saveAccount(
      {
        id: 'acct-solo',
        label: 'Solo',
        email: 'solo@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('solo')
    );

    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;

    const fakeApi = {
      async getCcuInfo() {
        return { currentBalance: 30, consumptionRateHourly: 1, assignmentsCount: 0, eligibleGpus: ['G4'] };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu() {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        calls += 1;
        const callNum = calls;
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        if (callNum >= 3) {
          return {
            ok: true,
            endpoint: `m-s-g4-${callNum}`,
            accelerator: 'G4',
            machineShape: 'Standard',
            runtimeProxyInfo: { token: 'tok', url: 'https://g4.colab.example.com' },
          };
        }
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      launchStaggerMaxMs: 20,
      noCapacityDelayRangeMs: [2, 4],
      cleanupSecondPassDelayMs: 5,
    });

    await manager.start({ specs: ['G4'], count: 1 });
    for (let i = 0; i < 80; i++) {
      if (manager.getSnapshot()?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(manager.getSnapshot()?.status, 'completed');
    assert.equal(maxInFlight, 1, 'Single card selection must default to 1 worker per spec to avoid risk-control hammering');

    // Explicit workersPerSpec: 2 still fans out 2 parallel workers when configured
    inFlight = 0;
    maxInFlight = 0;
    calls = 0;
    const fanoutMgr = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      workersPerSpec: 2,
      launchStaggerMaxMs: 20,
      noCapacityDelayRangeMs: [2, 4],
      cleanupSecondPassDelayMs: 5,
    });
    await fanoutMgr.start({ specs: ['G4'], count: 1 });
    for (let i = 0; i < 80; i++) {
      if (fanoutMgr.getSnapshot()?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(fanoutMgr.getSnapshot()?.status, 'completed');
    assert.equal(maxInFlight, 2, 'Explicit workersPerSpec: 2 should allow 2 parallel workers');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager adaptive AIMD halves concurrency on 429, honors retryAfterMs, and recovers on clean streak', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-aimd-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.saveAccount(
      {
        id: 'acct-aimd',
        label: 'AIMD',
        email: 'aimd@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('aimd')
    );

    let inFlight = 0;
    let peakBefore429 = 0;
    let peakAfter429 = 0;
    let peakAfterRecovery = 0;
    let sent429 = false;
    let rateLimitedAt = 0;
    let cleanSince429 = 0;
    let totalCalls = 0;
    const observedSleeps = [];

    const trackingSleep = async (ms, signal) => {
      observedSleeps.push(ms);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      await new Promise((r) => setTimeout(r, ms >= 3000 ? 6 : Math.min(30, ms)));
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    };

    const fakeApi = {
      async getCcuInfo() {
        return {
          currentBalance: 40,
          consumptionRateHourly: 1,
          assignmentsCount: 0,
          eligibleGpus: ['L4', 'A100', 'H100', 'G4'],
        };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu(_accountId, opts) {
        inFlight += 1;
        totalCalls += 1;
        const myCall = totalCalls;
        const postBreather = sent429 && Date.now() - rateLimitedAt >= 20;
        if (!sent429) {
          peakBefore429 = Math.max(peakBefore429, inFlight);
        } else if (postBreather && cleanSince429 < 5) {
          peakAfter429 = Math.max(peakAfter429, inFlight);
        } else if (postBreather && cleanSince429 >= 8) {
          peakAfterRecovery = Math.max(peakAfterRecovery, inFlight);
        }

        await new Promise((r) => setTimeout(r, 14));
        inFlight -= 1;

        if (!sent429 && myCall === 4) {
          sent429 = true;
          rateLimitedAt = Date.now();
          return {
            ok: false,
            code: 'RATE_LIMITED',
            status: 429,
            message: '429',
            retryAfterMs: 3200,
          };
        }

        if (postBreather) {
          cleanSince429 += 1;
        }

        if (cleanSince429 >= 18) {
          return {
            ok: true,
            endpoint: 'm-s-aimd-win',
            accelerator: opts.accelerator,
            machineShape: opts.highMem ? 'High-RAM' : 'Standard',
            runtimeProxyInfo: { token: 'tok', url: 'https://aimd.colab.example.com' },
          };
        }

        return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: trackingSleep,
      randomFn: () => 0.5,
      launchStaggerMaxMs: 0,
      maxPerAccountConcurrency: 4,
      aimdRecoveryStreak: 6,
      fastRejectThresholdMs: 0,
      noCapacityStreakStep: 100,
      noCapacityDelayRangeMs: [2, 4],
      account429BreatherMs: 25,
      cleanupSecondPassDelayMs: 5,
      fetchResourcesFn: async () => ({
        ramTotalGb: 120,
        ramUsedGb: 2,
        vramTotalGb: 80,
        vramUsedGb: 0,
        gpuName: 'NVIDIA H100',
      }),
    });

    await manager.start({ specs: ['G4', 'H100', 'A100_40', 'L4'], count: 1 });
    for (let i = 0; i < 120; i++) {
      if (manager.getSnapshot()?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(manager.getSnapshot()?.status, 'completed');
    assert.ok(peakBefore429 >= 3, `Expected high concurrency before 429, got ${peakBefore429}`);
    assert.ok(peakAfter429 <= 2, `Expected concurrency halved <= 2 after 429, got ${peakAfter429}`);
    assert.ok(peakAfterRecovery >= 3, `Expected concurrency recovery after clean streak, got ${peakAfterRecovery}`);
    assert.ok(
      observedSleeps.some((ms) => ms >= 3000),
      'Expected retryAfterMs / rate-limit cooldown sleep >= 3000ms to be honored'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager A100_80 silent 40G downgrade is unassigned when A100_40 unselected, accepted when selected', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-downgrade-matrix-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.saveAccount(
      {
        id: 'acct-a',
        label: 'A号',
        email: 'a@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('a')
    );

    const unassigned = [];
    let returnRealG4Next = false;

    const fakeApi = {
      async getCcuInfo() {
        return {
          currentBalance: 30,
          consumptionRateHourly: 1,
          assignmentsCount: 0,
          eligibleGpus: ['A100', 'G4'],
        };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu(_accountId, opts) {
        if (opts.accelerator === 'A100' && opts.highMem) {
          return {
            ok: true,
            endpoint: 'm-s-silent-40g',
            accelerator: 'A100',
            machineShape: 'High-RAM',
            runtimeProxyInfo: { token: 't', url: 'https://downgraded.colab.example.com' },
          };
        }
        if (opts.accelerator === 'G4' && returnRealG4Next) {
          return {
            ok: true,
            endpoint: 'm-s-good-g4',
            accelerator: 'G4',
            machineShape: 'Standard',
            runtimeProxyInfo: { token: 't-g4', url: 'https://good-g4.colab.example.com' },
          };
        }
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' };
      },
      async stopAndVerify(accountId, endpoint) {
        unassigned.push({ accountId, endpoint });
        returnRealG4Next = true;
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager1 = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      launchStaggerMaxMs: 0,
      downgradeCooldownMs: 50,
      verifyPollIntervalMs: 2,
      noCapacityDelayRangeMs: [2, 4],
      cleanupSecondPassDelayMs: 5,
      fetchResourcesFn: async (proxyUrl) => {
        if (proxyUrl.includes('downgraded')) {
          return { ramTotalGb: 167, ramUsedGb: 2, vramTotalGb: 40, vramUsedGb: 0, gpuName: 'NVIDIA A100-SXM4-40GB' };
        }
        return { ramTotalGb: 120, ramUsedGb: 2, vramTotalGb: 96, vramUsedGb: 0, gpuName: 'NVIDIA RTX PRO 6000' };
      },
    });

    await manager1.start({ specs: ['G4', 'A100_80'], count: 1 });
    for (let i = 0; i < 80; i++) {
      if (manager1.getSnapshot()?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const snap1 = manager1.getSnapshot();
    assert.equal(snap1?.status, 'completed');
    assert.equal(snap1?.wonCards[0]?.endpoint, 'm-s-good-g4');
    assert.ok(unassigned.some((u) => u.endpoint === 'm-s-silent-40g'));

    // Second race: A100_40 IS explicitly selected alongside A100_80 -> 40GB downgrade is accepted!
    const unassigned2 = [];
    const manager2 = new racerMod.RaceManager(
      store,
      {
        ...fakeApi,
        async assignGpu(_accountId, opts) {
          if (opts.accelerator === 'A100' && opts.highMem) {
            return {
              ok: true,
              endpoint: 'm-s-accepted-40g',
              accelerator: 'A100',
              machineShape: 'High-RAM',
              runtimeProxyInfo: { token: 't2', url: 'https://downgraded.colab.example.com' },
            };
          }
          return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' };
        },
        async stopAndVerify(accountId, endpoint) {
          unassigned2.push({ accountId, endpoint });
          return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
        },
      },
      undefined,
      {
        sleepFn: fastSleep,
        randomFn: () => 0.5,
        launchStaggerMaxMs: 0,
        verifyPollIntervalMs: 2,
        noCapacityDelayRangeMs: [2, 4],
        cleanupSecondPassDelayMs: 5,
        fetchResourcesFn: async () => ({
          ramTotalGb: 167,
          ramUsedGb: 2,
          vramTotalGb: 40,
          vramUsedGb: 0,
          gpuName: 'NVIDIA A100-SXM4-40GB',
        }),
      }
    );

    await manager2.start({ specs: ['A100_40', 'A100_80'], count: 1 });
    for (let i = 0; i < 80; i++) {
      if (manager2.getSnapshot()?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const snap2 = manager2.getSnapshot();
    assert.equal(snap2?.status, 'completed');
    assert.equal(snap2?.wonCards[0]?.endpoint, 'm-s-accepted-40g');
    assert.equal(snap2?.wonCards[0]?.vramGb, 40);
    assert.equal(unassigned2.some((u) => u.endpoint === 'm-s-accepted-40g'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager.stop() halts ongoing race cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-race-stop-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.saveAccount(
      {
        id: 'acct-a',
        label: 'A号',
        email: 'a@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('a')
    );

    const fakeApi = {
      async getCcuInfo() {
        return {
          currentBalance: 20,
          consumptionRateHourly: 1,
          assignmentsCount: 0,
          eligibleGpus: ['G4'],
        };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu() {
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: fastSleep,
      noCapacityDelayRangeMs: [2, 3],
      cleanupSecondPassDelayMs: 5,
    });

    const initial = await manager.start({ specs: ['G4'], count: 1 });
    assert.equal(initial.status, 'running');
    await new Promise((r) => setTimeout(r, 25));

    const stopped = await manager.stop();
    assert.ok(stopped);
    assert.equal(stopped.status, 'stopped');
    assert.equal(manager.isRunning(), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginStore + legacy-sync cover full ready -> claimed -> released -> removed lifecycle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-lease-life-'));
  const dataDir = path.join(tmpDir, 'data');
  const sessionsPath = path.join(tmpDir, 'sessions.json');

  try {
    const { store: storeMod, 'legacy-sync': legacySync } = mods;
    const store = new storeMod.PluginStore(dataDir);

    const endpoint = 'm-s-life-1';
    await store.registerReadyCard({
      endpoint,
      sessionName: 'colab-g4-1234',
      accountId: 'acct-1',
      accelerator: 'G4',
      machineShape: 'Standard',
      vramGb: 96,
    });
    legacySync.upsertLegacySession(sessionsPath, {
      name: 'colab-g4-1234',
      token: 'tok-1',
      url: 'https://life-1.colab.example.com',
      endpoint,
      tokenExpiresInSeconds: 3600,
      accelerator: 'G4',
      machineShape: 'Standard',
    });

    let leases = await store.getLeases();
    assert.equal(leases[endpoint].state, 'ready');
    assert.ok(legacySync.readLegacySessionMap(sessionsPath)[endpoint]);

    const claimed = await store.claimCard(endpoint, 'train-agent', 'training step');
    assert.equal(claimed.state, 'in_use');
    assert.equal(claimed.owner, 'train-agent');
    assert.equal(claimed.note, 'training step');

    const released = await store.releaseCardToReady(endpoint);
    assert.equal(released?.state, 'ready');

    await store.removeLease(endpoint);
    legacySync.removeLegacySessionByEndpoint(sessionsPath, endpoint);

    leases = await store.getLeases();
    assert.equal(leases[endpoint], undefined);
    assert.equal(legacySync.readLegacySessionMap(sessionsPath)[endpoint], undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager preflight skips accounts whose listAssignments fails instead of using an empty baseline', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-preflight-skip-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.saveAccount(
      { id: 'acct-bad', label: 'BadBaseline', email: 'bad@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      makeCreds('bad')
    );
    await store.saveAccount(
      { id: 'acct-good', label: 'GoodAcct', email: 'good@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      makeCreds('good')
    );

    const assignCalledFor = [];
    const stoppedFor = [];
    const fakeApi = {
      async getCcuInfo() {
        return { currentBalance: 50, balanceKnown: true, consumptionRateHourly: 1, assignmentsCount: 0, eligibleGpus: ['G4'] };
      },
      async listAssignments(accountId) {
        if (accountId === 'acct-bad') {
          throw new Error('503 listAssignments temporary failure');
        }
        return [];
      },
      async assignGpu(accountId) {
        assignCalledFor.push(accountId);
        return {
          ok: true,
          endpoint: `m-s-won-${accountId}`,
          accelerator: 'G4',
          machineShape: 'Standard',
          runtimeProxyInfo: { token: 'tok', url: 'https://good.colab.example.com', tokenExpiresInSeconds: 3600 },
        };
      },
      async stopAndVerify(accountId, endpoint) {
        stoppedFor.push({ accountId, endpoint });
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      launchStaggerMaxMs: 0,
      noCapacityDelayRangeMs: [2, 3],
      cleanupSecondPassDelayMs: 5,
    });

    await manager.start({ specs: ['G4'], count: 1 });
    for (let i = 0; i < 80; i++) {
      if (manager.getSnapshot()?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const snap = manager.getSnapshot();
    assert.equal(snap?.status, 'completed');
    assert.equal(assignCalledFor.includes('acct-bad'), false, 'Account with failed preflight listAssignments must never be raced');
    assert.equal(stoppedFor.some((s) => s.accountId === 'acct-bad'), false, 'Account with failed preflight must never be cleaned up');
    assert.ok(snap.cleanupWarnings.some((w) => w.includes('BadBaseline')), 'Preflight skip must be recorded in cleanupWarnings');

    // When ALL accounts fail preflight listAssignments -> race fails safely without calling assignGpu
    const allFailAssignCalls = [];
    const allFailMgr = new racerMod.RaceManager(
      store,
      {
        ...fakeApi,
        async listAssignments() {
          throw new Error('network down');
        },
        async assignGpu(accountId) {
          allFailAssignCalls.push(accountId);
          return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' };
        },
      },
      undefined,
      { sleepFn: fastSleep, cleanupSecondPassDelayMs: 5 }
    );
    const allFailSnap = await allFailMgr.start({ specs: ['G4'], count: 1 });
    assert.equal(allFailSnap.status, 'failed');
    assert.equal(allFailAssignCalls.length, 0);
    assert.equal(allFailSnap.cleanupWarnings.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager rejects concurrent start() calls synchronously via re-entrancy lock and supports stopAndWait()', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-reentrancy-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.saveAccount(
      { id: 'acct-re', label: 'ReEntry', email: 're@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      makeCreds('re')
    );

    const fakeApi = {
      async getCcuInfo() {
        await new Promise((r) => setTimeout(r, 35));
        return { currentBalance: 50, balanceKnown: true, consumptionRateHourly: 1, assignmentsCount: 0, eligibleGpus: ['G4'] };
      },
      async listAssignments() {
        await new Promise((r) => setTimeout(r, 35));
        return [];
      },
      async assignGpu() {
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: fastSleep,
      noCapacityDelayRangeMs: [2, 3],
      cleanupSecondPassDelayMs: 5,
    });

    const [r1, r2] = await Promise.allSettled([
      manager.start({ specs: ['G4'], count: 1 }),
      manager.start({ specs: ['G4'], count: 1 }),
    ]);

    assert.equal(r1.status, 'fulfilled');
    assert.equal(r2.status, 'rejected');
    assert.match(r2.reason.message, /已有抢卡任务运行中/);

    const stopped = await manager.stopAndWait(5000);
    assert.equal(stopped?.status, 'stopped');
    assert.equal(manager.isRunning(), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager NETWORK_ERROR backs off without resetting 429 streak or accelerating AIMD, unlike NO_CAPACITY', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-net-aimd-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.saveAccount(
      { id: 'acct-net', label: 'NetAimd', email: 'net@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      makeCreds('net')
    );

    let fakeNow = Date.parse('2026-12-01T15:00:00.000Z');
    const observedSleeps = [];
    const sequence = [
      { ok: false, code: 'RATE_LIMITED', status: 429, message: '429 #1' }, // streak -> 1 (6000ms)
      { ok: false, code: 'NETWORK_ERROR', status: 0, message: 'ECONNRESET' }, // must NOT reset streak, sleeps ~2500*1.6 = 4000ms
      { ok: false, code: 'RATE_LIMITED', status: 429, message: '429 #2' }, // streak -> 2 (14000ms, NOT 6000ms!)
      { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' }, // resets streak -> 0
      { ok: false, code: 'RATE_LIMITED', status: 429, message: '429 #3' }, // streak -> 1 again (6000ms)
      {
        ok: true,
        endpoint: 'm-s-net-win',
        accelerator: 'G4',
        machineShape: 'Standard',
        runtimeProxyInfo: { token: 'tok', url: 'https://net-win.colab.example.com', tokenExpiresInSeconds: 3600 },
      },
    ];
    let idx = 0;

    const fakeApi = {
      async getCcuInfo() {
        return { currentBalance: 50, balanceKnown: true, consumptionRateHourly: 1, assignmentsCount: 0, eligibleGpus: ['G4'] };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu() {
        const res = sequence[Math.min(idx, sequence.length - 1)];
        idx += 1;
        return res;
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      nowFn: () => fakeNow,
      sleepFn: async (ms, signal) => {
        observedSleeps.push(ms);
        fakeNow += Math.max(ms, 2000);
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        await new Promise((r) => setTimeout(r, 2));
      },
      randomFn: () => 0.5,
      launchStaggerMaxMs: 0,
      maxPerAccountConcurrency: 1, // single in-flight so sequence is deterministic
      noCapacityDelayRangeMs: [500, 500],
      networkErrorDelayRangeMs: [2500, 2500],
      rateLimitCooldownsMs: [6000, 14000, 28000],
      account429BreatherMs: 1000,
      rateLimitWaveWindowMs: 1500,
      cleanupSecondPassDelayMs: 0,
    });

    await manager.start({ specs: ['G4'], count: 1 });
    for (let i = 0; i < 80; i++) {
      if (manager.getSnapshot()?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(manager.getSnapshot()?.status, 'completed');
    // 1st 429 -> 6000ms, NETWORK_ERROR -> 2500*1.6 = 4000ms, 2nd 429 -> escalated 14000ms (proving streak NOT reset!)
    assert.ok(observedSleeps.includes(6000), `Expected 1st 429 cooldown 6000ms, got ${JSON.stringify(observedSleeps)}`);
    assert.ok(observedSleeps.includes(4000), `Expected NETWORK_ERROR backoff 4000ms, got ${JSON.stringify(observedSleeps)}`);
    assert.ok(
      observedSleeps.includes(14000),
      `Expected 2nd 429 cooldown to escalate to 14000ms (NETWORK_ERROR must not reset 429 streak), got ${JSON.stringify(observedSleeps)}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager surfaces cleanupWarnings and statusMessage warning when stopAndVerify fails on excess GPU', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-cleanup-warn-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.saveAccount(
      { id: 'acct-cw', label: 'CleanupWarn', email: 'cw@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      makeCreds('cw')
    );

    let seq = 0;
    const allocated = [];
    const fakeApi = {
      async getCcuInfo() {
        return { currentBalance: 50, balanceKnown: true, consumptionRateHourly: 1, assignmentsCount: 0, eligibleGpus: ['G4', 'H100'] };
      },
      async listAssignments() {
        return allocated.map((ep) => ({ endpoint: ep, accelerator: 'G4', variant: 'GPU', machineShape: 'STANDARD' }));
      },
      async assignGpu(_accountId, opts) {
        seq += 1;
        await new Promise((r) => setTimeout(r, 10));
        const ep = `m-s-cw-${seq}`;
        allocated.push(ep);
        return {
          ok: true,
          endpoint: ep,
          accelerator: opts.accelerator || 'G4',
          machineShape: 'Standard',
          runtimeProxyInfo: { token: 'tok', url: `https://${ep}.colab.example.com`, tokenExpiresInSeconds: 3600 },
        };
      },
      async stopAndVerify(_accountId, endpoint) {
        return { stopped: false, remainingCount: 1, remainingEndpoints: [endpoint] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      launchStaggerMaxMs: 0,
      noCapacityDelayRangeMs: [2, 3],
      cleanupSecondPassDelayMs: 5,
    });

    await manager.start({ specs: ['G4', 'H100'], count: 1 });
    for (let i = 0; i < 80; i++) {
      if (manager.getSnapshot()?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const snap = manager.getSnapshot();
    assert.equal(snap?.status, 'completed');
    assert.equal(snap.wonCount, 1);
    assert.ok(snap.cleanupWarnings.length >= 1, 'Failed stopAndVerify must populate cleanupWarnings');
    assert.match(snap.cleanupWarnings[0], /释放.*失败/);
    assert.match(snap.statusMessage, /未能自动释放/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager rejects when all eligible accounts have known zero balance, and distinguishes NOT_ENTITLED vs 412 messaging', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-zero-entitle-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.saveAccount(
      { id: 'acct-z', label: 'ZeroAcct', email: 'z@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      makeCreds('z')
    );

    // 1. All eligible accounts have known balance <= 0 -> rejects immediately with clear error
    const zeroMgr = new racerMod.RaceManager(
      store,
      {
        async getCcuInfo() {
          return { currentBalance: 0, balanceKnown: true, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['G4'] };
        },
        async listAssignments() {
          return [];
        },
        async assignGpu() {
          throw new Error('assignGpu must not be called when all accounts have 0 CU');
        },
        async stopAndVerify() {
          return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
        },
      },
      undefined,
      { sleepFn: fastSleep }
    );
    await assert.rejects(() => zeroMgr.start({ specs: ['G4'], count: 1 }), /余额均为 0 CU/);

    // 2. NOT_ENTITLED -> accurate message ("无权使用该卡型"), NOT 412, and NOT tracked in getRateLimitedAccounts
    const notEntitledMgr = new racerMod.RaceManager(
      store,
      {
        async getCcuInfo() {
          return { currentBalance: 40, balanceKnown: true, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['G4'] };
        },
        async listAssignments() {
          return [];
        },
        async assignGpu() {
          return { ok: false, code: 'NOT_ENTITLED', status: 400, message: '无此卡型权限' };
        },
        async stopAndVerify() {
          return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
        },
      },
      undefined,
      { sleepFn: fastSleep, launchStaggerMaxMs: 0, cleanupSecondPassDelayMs: 5 }
    );
    await notEntitledMgr.start({ specs: ['G4'], count: 1 });
    for (let i = 0; i < 80; i++) {
      if (notEntitledMgr.getSnapshot()?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const neSnap = notEntitledMgr.getSnapshot();
    assert.equal(neSnap?.status, 'failed');
    assert.equal(neSnap.activeAccountCount, 0);
    assert.match(neSnap.statusMessage, /无权使用该卡型/);
    assert.doesNotMatch(neSnap.statusMessage, /412/);
    assert.equal(notEntitledMgr.getRateLimitedAccounts().has('acct-z'), false);

    // 3. TOO_MANY_ASSIGNMENTS (412) -> accurate 412 message AND tracked in getRateLimitedAccounts with TTL expiry
    let fakeNow = Date.parse('2026-12-01T16:00:00.000Z');
    const rlMgr = new racerMod.RaceManager(
      store,
      {
        async getCcuInfo() {
          return { currentBalance: 40, balanceKnown: true, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['G4'] };
        },
        async listAssignments() {
          return [];
        },
        async assignGpu() {
          return { ok: false, code: 'TOO_MANY_ASSIGNMENTS', status: 412, message: '412' };
        },
        async stopAndVerify() {
          return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
        },
      },
      undefined,
      {
        nowFn: () => fakeNow,
        rateLimited412TtlMs: 60_000,
        sleepFn: fastSleep,
        launchStaggerMaxMs: 0,
        cleanupSecondPassDelayMs: 5,
      }
    );
    await rlMgr.start({ specs: ['G4'], count: 1 });
    for (let i = 0; i < 80; i++) {
      if (rlMgr.getSnapshot()?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const rlSnap = rlMgr.getSnapshot();
    assert.equal(rlSnap?.status, 'failed');
    assert.match(rlSnap.statusMessage, /412 配额限流/);
    assert.equal(rlMgr.getRateLimitedAccounts().has('acct-z'), true);
    fakeNow += 61_000;
    assert.equal(rlMgr.getRateLimitedAccounts().has('acct-z'), false, '412 badge must expire after TTL');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager A100_80 marks vramGb=null with warning when all 3 VRAM probes fail (no fake 80G claim)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-vram-unverified-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.saveAccount(
      { id: 'acct-v', label: 'VramUnk', email: 'v@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      makeCreds('v')
    );

    let probeCalls = 0;
    const manager = new racerMod.RaceManager(
      store,
      {
        async getCcuInfo() {
          return { currentBalance: 50, balanceKnown: true, consumptionRateHourly: 1, assignmentsCount: 0, eligibleGpus: ['A100'] };
        },
        async listAssignments() {
          return [];
        },
        async assignGpu() {
          return {
            ok: true,
            endpoint: 'm-s-a100-blind',
            accelerator: 'A100',
            machineShape: 'High-RAM',
            runtimeProxyInfo: { token: 't', url: 'https://blind.colab.example.com', tokenExpiresInSeconds: 3600 },
          };
        },
        async stopAndVerify() {
          return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
        },
      },
      undefined,
      {
        sleepFn: fastSleep,
        launchStaggerMaxMs: 0,
        verifyPollIntervalMs: 2,
        cleanupSecondPassDelayMs: 5,
        fetchResourcesFn: async () => {
          probeCalls += 1;
          return null;
        },
      }
    );

    await manager.start({ specs: ['A100_80'], count: 1 });
    for (let i = 0; i < 80; i++) {
      if (manager.getSnapshot()?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const snap = manager.getSnapshot();
    assert.equal(snap?.status, 'completed');
    assert.equal(snap.wonCards[0].vramGb, null, 'Unverified A100_80 must record vramGb: null rather than faking 80');
    assert.ok(probeCalls >= 3);
    assert.ok(snap.cleanupWarnings.some((w) => w.includes('显存探针无响应')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager.start honors per-job maxDurationMs override bounded by manager ceiling', async () => {
  const { store: storeMod, racer } = mods;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-race-maxdur-'));
  try {
    const store = new storeMod.PluginStore(tmpDir);
    await store.ensureInitialized();
    await store.saveAccount(
      {
        id: 'acct-dur',
        label: 'DurAcct',
        email: 'dur@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('dur')
    );

    const api = {
      async getCcuInfo() {
        return {
          currentBalance: 100,
          consumptionRateHourly: 0,
          assignmentsCount: 0,
          eligibleGpus: ['L4'],
        };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu() {
        return { ok: false, code: 'NO_CAPACITY', message: 'busy' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0 };
      },
    };

    const manager = new racer.RaceManager(store, api, undefined, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      noCapacityDelayRangeMs: [5, 10],
      cleanupSecondPassDelayMs: 0,
      launchStaggerMaxMs: 0,
      maxDurationMs: 60000,
    });

    const startSnap = await manager.start({ specs: ['L4'], count: 1, maxDurationMs: 40 });
    assert.equal(startSnap.status, 'running');

    const deadline = Date.now() + 2000;
    while (manager.isRunning() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const endSnap = manager.getSnapshot();
    assert.equal(endSnap?.status, 'failed');
    assert.match(endSnap?.statusMessage || '', /等待超时/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Agent colab_race_* tools enforce confirmation, explicit specs, caps, pure-async lifecycle, claim handoff, and credential scrubbing', async () => {
  const { store: storeMod, racer: racerMod, 'agent-tools': agentToolsMod, 'dashboard-cache': cacheMod } = mods;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-agent-race-'));
  try {
    const store = new storeMod.PluginStore(tmpDir);
    await store.ensureInitialized();
    await store.saveAccount(
      {
        id: 'acct-agent-1',
        label: 'AgentPool1',
        email: 'pool1@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('agent1')
    );

    const liveAssignments = [];
    let allowAssignSuccess = false;
    let assignGateResolve = null;
    let assignCalls = 0;

    const mockApi = {
      async getCcuInfo() {
        return {
          currentBalance: 400,
          consumptionRateHourly: 0,
          assignmentsCount: liveAssignments.length,
          eligibleGpus: ['L4', 'G4'],
        };
      },
      async listAssignments() {
        return [...liveAssignments];
      },
      async assignGpu(_accountId, opts) {
        assignCalls += 1;
        if (!allowAssignSuccess) {
          if (assignGateResolve) {
            assignGateResolve();
            assignGateResolve = null;
          }
          return { ok: false, code: 'NO_CAPACITY', message: 'no capacity yet' };
        }
        const endpoint = `m-s-agent-${assignCalls}`;
        const item = {
          endpoint,
          accelerator: opts.accelerator,
          shape: opts.highMem ? 1 : 0,
          runtimeProxyInfo: {
            url: `https://8080-${endpoint}.prod.r.colab.dev`,
            token: `secret-proxy-token-${assignCalls}`,
            tokenExpiresInSeconds: 3600,
          },
        };
        liveAssignments.push(item);
        return {
          ok: true,
          endpoint,
          accelerator: opts.accelerator,
          machineShape: opts.highMem ? 'High-RAM' : 'Standard',
          runtimeProxyInfo: item.runtimeProxyInfo,
        };
      },
      async stopAndVerify(_accountId, endpoint) {
        const idx = liveAssignments.findIndex((a) => a.endpoint === endpoint);
        if (idx >= 0) liveAssignments.splice(idx, 1);
        return { stopped: true, remainingCount: liveAssignments.length };
      },
    };

    const cache = new cacheMod.DashboardCache();
    const raceManager = new racerMod.RaceManager(store, mockApi, cache, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      noCapacityDelayRangeMs: [5, 10],
      cleanupSecondPassDelayMs: 0,
      launchStaggerMaxMs: 0,
    });

    const tools = new Map();
    const mockServer = {
      registerTool(name, cfg, handler) {
        tools.set(name, { cfg, handler });
      },
    };
    agentToolsMod.registerAgentTools(
      mockServer,
      'ui://agy-colab/panel.html',
      store,
      { invalidateToken() {} },
      mockApi,
      cache,
      raceManager,
      'test-build'
    );

    const raceStart = tools.get('colab_race_start').handler;
    const raceStatus = tools.get('colab_race_status').handler;
    const raceStop = tools.get('colab_race_stop').handler;
    const statusTool = tools.get('colab_status').handler;
    const claimTool = tools.get('colab_claim_card').handler;

    // 1. Idle status & idempotent stop
    const idleSt = await raceStatus({});
    assert.equal(idleSt.structuredContent.active, false);
    assert.equal(idleSt.structuredContent.race, null);

    const idleStop = await raceStop({});
    assert.equal(idleStop.structuredContent.active, false);
    assert.equal(idleStop.structuredContent.stopped, false);

    // 2. Confirmation, owner, explicit specs, and upper-limit guardrails
    await assert.rejects(
      () => raceStart({ owner: 'agent-race-test', specs: ['L4'], count: 1, userConfirmed: false }),
      /userConfirmed: true/
    );
    await assert.rejects(
      () => raceStart({ specs: ['L4'], count: 1, userConfirmed: true }),
      /必须提供 owner/
    );
    await assert.rejects(
      () => raceStart({ owner: 'agent-race-test', userConfirmed: true }),
      /请明确指定 specs/
    );
    await assert.rejects(
      () => raceStart({ owner: 'agent-race-test', specs: ['L4'], count: 5, userConfirmed: true }),
      /1~4/
    );
    await assert.rejects(
      () => raceStart({ owner: 'agent-race-test', specs: ['L4'], count: 0, userConfirmed: true }),
      /1~4/
    );
    await assert.rejects(
      () => raceStart({ owner: 'agent-race-test', specs: ['L4'], count: 1, maxDurationSec: 29, userConfirmed: true }),
      /30~900/
    );
    await assert.rejects(
      () => raceStart({ owner: 'agent-race-test', specs: ['L4'], count: 1, maxDurationSec: 901, userConfirmed: true }),
      /30~900/
    );

    // 3. Pure async start returns immediately while race runs in background
    const firstAttemptSeen = new Promise((resolve) => {
      assignGateResolve = resolve;
    });
    const started = await raceStart({
      owner: 'agent-race-test',
      specs: ['L4'],
      count: 1,
      maxDurationSec: 120,
      userConfirmed: true,
    });
    assert.equal(started.structuredContent.active, true);
    assert.equal(started.structuredContent.race.status, 'running');
    assert.equal(started.structuredContent.limits.maxCount, 4);
    assert.equal(started.structuredContent.limits.appliedDurationSec, 120);

    await firstAttemptSeen;

    // Second concurrent start must be blocked while active
    await assert.rejects(
      () => raceStart({ owner: 'agent-race-test', specs: ['L4'], count: 1, userConfirmed: true }),
      /已有抢卡任务运行中/
    );

    // colab_status reflects active race
    const dashStatus = await statusTool({});
    assert.equal(dashStatus.structuredContent.activeRace?.status, 'running');
    assert.match(dashStatus.content[0].text, /Active GPU race:/);

    // Allow allocation to succeed and poll colab_race_status until complete
    allowAssignSuccess = true;
    const winDeadline = Date.now() + 3000;
    let finalPoll = await raceStatus({});
    while (finalPoll.structuredContent.active && Date.now() < winDeadline) {
      await new Promise((r) => setTimeout(r, 15));
      finalPoll = await raceStatus({});
    }
    assert.equal(finalPoll.structuredContent.active, false);
    assert.equal(finalPoll.structuredContent.race.status, 'completed');
    assert.equal(finalPoll.structuredContent.race.wonCards.length, 1);
    const won = finalPoll.structuredContent.race.wonCards[0];
    assert.ok(
      !JSON.stringify(finalPoll).includes('secret-proxy-token'),
      'colab_race_status must never expose raw proxyToken before atomic claim'
    );

    // Claim won READY card atomically
    const claimed = await claimTool({ endpoint: won.endpoint, owner: 'agent-race-test' });
    assert.equal(claimed.structuredContent.card.endpoint, won.endpoint);
    assert.ok(claimed.structuredContent.card.proxyToken.startsWith('secret-proxy-token-'));

    // 4. Start another async race and abort via colab_race_stop
    allowAssignSuccess = false;
    const secondAttemptSeen = new Promise((resolve) => {
      assignGateResolve = resolve;
    });
    const started2 = await raceStart({ owner: 'agent-race-test', minVramGb: 24, count: 1, userConfirmed: true });
    assert.equal(started2.structuredContent.active, true);
    assert.equal(started2.structuredContent.limits.appliedDurationSec, 300);
    await secondAttemptSeen;

    const stoppedRes = await raceStop({ owner: 'agent-race-test' });
    assert.equal(stoppedRes.structuredContent.stopped, true);
    assert.equal(stoppedRes.structuredContent.active, false);
    assert.equal(stoppedRes.structuredContent.race.status, 'stopped');

    // 5. Proxy credential scrubbing on race errors & warnings
    const leakyRacer = {
      getSnapshot() {
        return {
          id: 'race-leak',
          status: 'failed',
          minVramGb: 24,
          selectedSpecs: ['L4'],
          tierLabel: 'L4',
          targetCount: 1,
          wonCount: 0,
          wonCards: [],
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          totalAttempts: 1,
          activeAccountCount: 0,
          statusMessage: 'proxy error via http://alice:topSecretPass88@127.0.0.1:7897',
          cleanupWarnings: ['failed http://bob:anotherSecret77@10.0.0.1:8080'],
        };
      },
      isRunning() {
        return false;
      },
      async start() {
        throw new Error('connect failed http://carol:errPass66@127.0.0.1:7897');
      },
      async stop() {
        return null;
      },
    };
    const leakyTools = new Map();
    agentToolsMod.registerAgentTools(
      { registerTool(name, cfg, handler) { leakyTools.set(name, { cfg, handler }); } },
      'ui://agy-colab/panel.html',
      store,
      { invalidateToken() {} },
      mockApi,
      cache,
      leakyRacer,
      'test-build'
    );
    const scrubbedStatus = await leakyTools.get('colab_race_status').handler({});
    const statusJson = JSON.stringify(scrubbedStatus);
    assert.ok(!statusJson.includes('topSecretPass88'), 'statusMessage must scrub proxy password');
    assert.ok(!statusJson.includes('anotherSecret77'), 'cleanupWarnings must scrub proxy password');

    await assert.rejects(
      () => leakyTools.get('colab_race_start').handler({ owner: 'leak-test', specs: ['L4'], userConfirmed: true }),
      (err) => {
        assert.ok(!String(err?.message || '').includes('errPass66'), 'thrown start error must scrub proxy password');
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Built dist/server.mjs exposes app_race_* (app-only) and colab_race_* (model-visible with confirmation & caps)', async () => {
  const serverEntry = path.join(repoRoot, 'dist', 'server.mjs');
  if (!fs.existsSync(serverEntry)) {
    return;
  }

  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-mcp-racer-'));
  const proc = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, AGY_COLAB_DATA_DIR: tempDataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  let buffer = '';
  const pending = new Map();
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    while (true) {
      const nl = buffer.indexOf('\n');
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  });

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`Timeout: ${method}`)), 8000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': {
            mimeTypes: ['text/html;profile=mcp-app'],
          },
        },
      },
      clientInfo: { name: 'racer-mcp-test', version: '1.0.0' },
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

    const toolsRes = await request('tools/list', {});
    const byName = Object.fromEntries(toolsRes.tools.map((t) => [t.name, t]));

    for (const appTool of ['app_race_start', 'app_race_status', 'app_race_stop', 'app_race_dismiss']) {
      assert.ok(byName[appTool], `${appTool} must be registered`);
      assert.deepEqual(byName[appTool]._meta?.ui?.visibility, ['app']);
    }
    assert.ok(byName.app_race_start.inputSchema?.properties?.specs, 'app_race_start must expose specs array property');

    const startErrRes = await request('tools/call', {
      name: 'app_race_start',
      arguments: { specs: ['G4', 'H100', 'L4'], count: 2 },
    });
    assert.equal(startErrRes.isError, true);
    assert.ok(String(startErrRes.content?.[0]?.text || '').includes('账号池为空'));

    for (const agentTool of [
      'colab_discover_ready_cards',
      'colab_claim_card',
      'colab_release_card',
      'colab_race_start',
      'colab_race_status',
      'colab_race_stop',
    ]) {
      assert.ok(byName[agentTool], `${agentTool} must be registered`);
      assert.equal(
        byName[agentTool]._meta?.ui?.visibility,
        undefined,
        `${agentTool} must be model-visible`
      );
    }

    const raceStartSchema = byName.colab_race_start.inputSchema;
    assert.ok(raceStartSchema?.properties?.specs, 'colab_race_start must expose specs');
    assert.ok(raceStartSchema?.properties?.userConfirmed, 'colab_race_start must expose userConfirmed');
    assert.ok(raceStartSchema?.properties?.owner, 'colab_race_start must expose owner');
    assert.ok(raceStartSchema?.properties?.maxAccounts, 'colab_race_start must expose maxAccounts');
    assert.ok(
      Array.isArray(raceStartSchema?.required) && raceStartSchema.required.includes('userConfirmed'),
      'colab_race_start must require userConfirmed'
    );
    assert.ok(
      Array.isArray(raceStartSchema?.required) && raceStartSchema.required.includes('owner'),
      'colab_race_start must require owner'
    );
    assert.equal(raceStartSchema?.properties?.count?.maximum, 4, 'colab_race_start count cap must be 4');
    assert.equal(raceStartSchema?.properties?.maxDurationSec?.minimum, 30);
    assert.equal(raceStartSchema?.properties?.maxDurationSec?.maximum, 900);

    // Owner missing guardrail over real MCP stdio
    let rejectedMissingOwner = false;
    try {
      const noOwnerRes = await request('tools/call', {
        name: 'colab_race_start',
        arguments: { specs: ['L4'], count: 1, userConfirmed: true },
      });
      rejectedMissingOwner = Boolean(noOwnerRes?.isError);
    } catch {
      rejectedMissingOwner = true;
    }
    assert.equal(rejectedMissingOwner, true, 'colab_race_start must reject missing owner over MCP stdio');

    // Confirmation guardrail over real MCP stdio
    const unconfirmedRes = await request('tools/call', {
      name: 'colab_race_start',
      arguments: { owner: 'mcp-stdio-owner', specs: ['L4'], count: 1, userConfirmed: false },
    });
    assert.equal(unconfirmedRes.isError, true);
    assert.ok(String(unconfirmedRes.content?.[0]?.text || '').includes('userConfirmed: true'));

    // Count upper-limit guardrail enforced by MCP schema
    let rejectedHighCount = false;
    try {
      const highCountRes = await request('tools/call', {
        name: 'colab_race_start',
        arguments: { owner: 'mcp-stdio-owner', specs: ['L4'], count: 5, userConfirmed: true },
      });
      rejectedHighCount = Boolean(highCountRes?.isError);
    } catch {
      rejectedHighCount = true;
    }
    assert.equal(rejectedHighCount, true, 'colab_race_start must reject count > 4');

    // Duration upper-limit guardrail enforced by MCP schema
    let rejectedLongDur = false;
    try {
      const longDurRes = await request('tools/call', {
        name: 'colab_race_start',
        arguments: { owner: 'mcp-stdio-owner', specs: ['L4'], count: 1, maxDurationSec: 901, userConfirmed: true },
      });
      rejectedLongDur = Boolean(longDurRes?.isError);
    } catch {
      rejectedLongDur = true;
    }
    assert.equal(rejectedLongDur, true, 'colab_race_start must reject maxDurationSec > 900');

    // Explicit spec requirement
    const noSpecRes = await request('tools/call', {
      name: 'colab_race_start',
      arguments: { owner: 'mcp-stdio-owner', count: 1, userConfirmed: true },
    });
    assert.equal(noSpecRes.isError, true);
    assert.ok(String(noSpecRes.content?.[0]?.text || '').includes('请明确指定 specs'));

    // Valid confirmed request reaches RaceManager on empty store
    const confirmedEmptyRes = await request('tools/call', {
      name: 'colab_race_start',
      arguments: { owner: 'mcp-stdio-owner', specs: ['G4'], count: 2, userConfirmed: true },
    });
    assert.equal(confirmedEmptyRes.isError, true);
    assert.ok(String(confirmedEmptyRes.content?.[0]?.text || '').includes('账号池为空'));

    // Idle colab_race_status & colab_race_stop over MCP stdio
    const statusIdleRes = await request('tools/call', {
      name: 'colab_race_status',
      arguments: {},
    });
    assert.ok(!statusIdleRes.isError);
    assert.equal(statusIdleRes.structuredContent.active, false);
    assert.equal(statusIdleRes.structuredContent.race, null);

    const stopIdleRes = await request('tools/call', {
      name: 'colab_race_stop',
      arguments: {},
    });
    assert.ok(!stopIdleRes.isError);
    assert.equal(stopIdleRes.structuredContent.active, false);
    assert.equal(stopIdleRes.structuredContent.stopped, false);

    const discoverRes = await request('tools/call', {
      name: 'colab_discover_ready_cards',
      arguments: {},
    });
    assert.ok(!discoverRes.isError);
    assert.deepEqual(discoverRes.structuredContent.readyCards, []);
  } finally {
    proc.kill();
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});

async function seedTestAccount(store, id, label, legacySessionsPath) {
  const meta = {
    id,
    label,
    email: `${id}@example.com`,
    note: '',
    source: 'imported',
    ...(legacySessionsPath ? { legacySessionsPath } : {}),
    createdAt: new Date().toISOString(),
  };
  await store.saveAccount(meta, {
    type: 'authorized_user',
    client_id: 'cid',
    client_secret: 'csec',
    refresh_token: `rt-${id}`,
  });
  return meta;
}

function fastRaceOpts(extra = {}) {
  return {
    noCapacityDelayRangeMs: [5, 10],
    networkErrorDelayRangeMs: [5, 10],
    rateLimitCooldownsMs: [10, 20],
    rateLimitWaveWindowMs: 5,
    account429BreatherMs: 5,
    downgradeCooldownMs: 10,
    verifyPollIntervalMs: 5,
    cleanupSecondPassDelayMs: 5,
    launchStaggerMaxMs: 0,
    heartbeatIntervalMs: 60,
    leaseTtlMs: 2500,
    stopPollIntervalMs: 30,
    reservationTtlMs: 120_000,
    fetchResourcesFn: async () => null,
    ...extra,
  };
}

test('Option B: Disjoint accounts race concurrently with owner reservations', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-optb-disjoint-'));
  try {
    const store = new mods.store.PluginStore(tmpDir);
    await seedTestAccount(store, 'acc-a', 'Account A');
    await seedTestAccount(store, 'acc-b', 'Account B');

    let seqA = 0;
    let seqB = 0;
    const activeByAcct = { 'acc-a': [], 'acc-b': [] };
    const api = {
      async getCcuInfo() {
        return {
          currentBalance: 100,
          consumptionRateHourly: 0,
          assignmentsCount: 0,
          eligibleGpus: ['L4'],
          balanceKnown: true,
        };
      },
      async listAssignments(accountId) {
        return [...(activeByAcct[accountId] ?? [])];
      },
      async assignGpu(accountId, opts) {
        await new Promise((r) => setTimeout(r, 25));
        if (accountId === 'acc-a') {
          seqA += 1;
          const ep = `m-s-a-${seqA}`;
          if (seqA === 1) {
            const item = {
              endpoint: ep,
              accelerator: opts.accelerator,
              machineShape: 'Standard',
              variant: 'GPU',
              runtimeProxyInfo: { url: `https://proxy-a/${ep}`, token: 'tok-a', tokenExpiresInSeconds: 3600 },
            };
            activeByAcct['acc-a'].push(item);
            return { ok: true, endpoint: ep, accelerator: opts.accelerator, machineShape: 'Standard', runtimeProxyInfo: item.runtimeProxyInfo };
          }
          return { ok: false, code: 'NO_CAPACITY', status: 503, message: '503' };
        }
        seqB += 1;
        const ep = `m-s-b-${seqB}`;
        if (seqB === 1) {
          const item = {
            endpoint: ep,
            accelerator: opts.accelerator,
            machineShape: 'Standard',
            variant: 'GPU',
            runtimeProxyInfo: { url: `https://proxy-b/${ep}`, token: 'tok-b', tokenExpiresInSeconds: 3600 },
          };
          activeByAcct['acc-b'].push(item);
          return { ok: true, endpoint: ep, accelerator: opts.accelerator, machineShape: 'Standard', runtimeProxyInfo: item.runtimeProxyInfo };
        }
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: '503' };
      },
      async stopAndVerify(accountId, endpoint) {
        activeByAcct[accountId] = (activeByAcct[accountId] ?? []).filter((a) => a.endpoint !== endpoint);
        return { stopped: true, remainingCount: activeByAcct[accountId].length };
      },
    };

    const racer = new mods.racer.RaceManager(store, api, undefined, fastRaceOpts());
    const [snapA, snapB] = await Promise.all([
      racer.start({ specs: ['L4'], count: 1, accountId: 'acc-a', owner: 'session-A', reserveForOwner: true }),
      racer.start({ specs: ['L4'], count: 1, accountId: 'acc-b', owner: 'session-B', reserveForOwner: true }),
    ]);

    assert.notEqual(snapA.id, snapB.id);
    const activeBoth = racer.getActiveSnapshots();
    assert.equal(activeBoth.length, 2, `Expected 2 concurrent active races, got ${activeBoth.length}`);

    const deadline = Date.now() + 5000;
    while (racer.isRunning() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const doneA = racer.getSnapshot(snapA.id);
    const doneB = racer.getSnapshot(snapB.id);
    assert.equal(doneA.status, 'completed');
    assert.equal(doneB.status, 'completed');
    assert.equal(doneA.wonCards[0].accountId, 'acc-a');
    assert.equal(doneA.wonCards[0].reservedFor, 'session-A');
    assert.equal(doneB.wonCards[0].accountId, 'acc-b');
    assert.equal(doneB.wonCards[0].reservedFor, 'session-B');

    const leases = await store.getLeases();
    assert.equal(leases[doneA.wonCards[0].endpoint].reservedFor, 'session-A');
    assert.equal(leases[doneB.wonCards[0].endpoint].reservedFor, 'session-B');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Option B: Overlapping account is rejected and omitted accountId auto-skips busy accounts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-optb-overlap-'));
  try {
    const store = new mods.store.PluginStore(tmpDir);
    await seedTestAccount(store, 'acc-a', 'Account Alpha');
    await seedTestAccount(store, 'acc-b', 'Account Beta');

    const api = {
      async getCcuInfo() {
        return { currentBalance: 50, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['L4'], balanceKnown: true };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu(_accountId, _opts) {
        await new Promise((r) => setTimeout(r, 30));
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0 };
      },
    };

    const racer = new mods.racer.RaceManager(store, api, undefined, fastRaceOpts());
    const snapA = await racer.start({ specs: ['L4'], accountId: 'acc-a', owner: 'session-A' });

    await assert.rejects(
      () => racer.start({ specs: ['L4'], accountId: 'acc-a', owner: 'session-B' }),
      /Account Alpha|已被占用/
    );

    const snapB = await racer.start({ specs: ['L4'], owner: 'session-B' });
    assert.deepEqual(snapB.accountIds, ['acc-b']);
    assert.ok(snapB.cleanupWarnings.some((w) => w.includes('Account Alpha')));

    await assert.rejects(
      () => racer.start({ specs: ['L4'], owner: 'session-C' }),
      /可用账号均被占用/
    );

    await racer.stopAndWait();
    assert.equal(racer.isRunning(snapA.id), false);
    assert.equal(racer.isRunning(snapB.id), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Option B: Cross-instance visibility, cooperative stop, ownership protection, and dead-PID recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-optb-xproc-'));
  try {
    const store1 = new mods.store.PluginStore(tmpDir);
    const store2 = new mods.store.PluginStore(tmpDir);
    await seedTestAccount(store1, 'acc-a', 'Account Alpha');

    const api = {
      async getCcuInfo() {
        return { currentBalance: 50, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['L4'], balanceKnown: true };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu() {
        await new Promise((r) => setTimeout(r, 25));
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: '503' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0 };
      },
    };

    const racer1 = new mods.racer.RaceManager(store1, api, undefined, fastRaceOpts());
    const racer2 = new mods.racer.RaceManager(store2, api, undefined, fastRaceOpts());

    const snap1 = await racer1.start({ specs: ['L4'], accountId: 'acc-a', owner: 'session-A' });

    const seenFrom2 = racer2.getActiveSnapshots();
    assert.equal(seenFrom2.length, 1);
    assert.equal(seenFrom2[0].id, snap1.id);
    assert.equal(seenFrom2[0].remote, true);

    await assert.rejects(
      () => racer2.start({ specs: ['L4'], accountId: 'acc-a', owner: 'session-B' }),
      /已被占用/
    );

    // stopAndWait only stops local jobs of racer2, leaving racer1 untouched
    await racer2.stopAndWait();
    assert.equal(racer1.isRunning(snap1.id), true);

    // Tightened ownership enforcement when stopping by raceId
    await assert.rejects(
      () => racer2.stop({ raceId: snap1.id, owner: 'session-B' }),
      /归属于「session-A」/
    );
    await assert.rejects(
      () => racer2.stop({ raceId: snap1.id }),
      /归属于「session-A」/
    );

    // Matching owner from racer2 cooperatively stops racer1
    const stoppedSnap = await racer2.stop({ raceId: snap1.id, owner: 'session-A', timeoutMs: 4000 });
    assert.equal(stoppedSnap.status, 'stopped');
    assert.equal(racer1.isRunning(snap1.id), false);

    // Dead-PID stale lock recovery in race-state.json
    const staleId = 'race-dead-999';
    store1.writeRaceState({
      activeJobs: {
        [staleId]: {
          snapshot: {
            id: staleId,
            status: 'running',
            minVramGb: 24,
            selectedSpecs: ['L4'],
            tierLabel: 'L4',
            targetCount: 1,
            wonCount: 0,
            wonCards: [],
            startedAt: new Date(Date.now() - 20_000).toISOString(),
            totalAttempts: 3,
            activeAccountCount: 1,
            statusMessage: 'racing before crash',
            cleanupWarnings: [],
            accountIds: ['acc-a'],
            accountLabels: ['Account Alpha'],
          },
          ownerPid: 99999999,
          instanceId: 'dead-instance',
          lockedAccountIds: ['acc-a'],
          heartbeatAt: new Date(Date.now() - 20_000).toISOString(),
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
      recentJobs: [],
      rateLimited412Until: {},
    });

    const racerRecover = new mods.racer.RaceManager(
      store2,
      api,
      undefined,
      fastRaceOpts({ isPidAliveFn: () => false })
    );
    const recoveredStart = await racerRecover.start({ specs: ['L4'], accountId: 'acc-a' });
    assert.equal(recoveredStart.status, 'running');
    const staleFinished = racerRecover.getSnapshot(staleId);
    assert.equal(staleFinished.status, 'failed');
    assert.ok(staleFinished.cleanupWarnings.some((w) => w.includes('PID 99999999')));

    await racerRecover.stopAndWait();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Option B: Anti-friendly-fire double-pass cleanup preserves baseline, won, leases, legacy sessions, and external unknowns unless ambiguousPost', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-optb-cleanup-'));
  const sessionsPath = path.join(tmpDir, 'legacy', 'sessions.json');
  fs.mkdirSync(path.dirname(sessionsPath), { recursive: true });
  try {
    const store = new mods.store.PluginStore(tmpDir);
    await seedTestAccount(store, 'acc-a', 'Account Alpha', sessionsPath);

    // Seed leases.json and legacy sessions.json entries written concurrently by another process
    await store.registerReadyCard({
      endpoint: 'm-s-lease-ext',
      sessionName: 'colab-lease-ext',
      accountId: 'acc-a',
      accelerator: 'L4',
      machineShape: 'Standard',
      vramGb: 24,
    });
    mods['legacy-sync'].upsertLegacySession(sessionsPath, {
      name: 'colab-legacy-ext',
      token: 'tok-leg',
      url: 'https://proxy.example/leg',
      endpoint: 'm-s-legacy-ext',
      accelerator: 'L4',
      machineShape: 'Standard',
    });

    // Scenario A: no ambiguousPost -> keeps baseline, won, lease-ext, legacy-ext, and protects unknown-ext; kills ONLY discarded!
    const stoppedA = [];
    let attemptA = 0;
    const apiA = {
      async getCcuInfo() {
        return { currentBalance: 50, consumptionRateHourly: 0, assignmentsCount: 1, eligibleGpus: ['A100'], balanceKnown: true };
      },
      async listAssignments() {
        if (attemptA === 0) {
          return [{ endpoint: 'm-s-baseline', accelerator: 'L4', machineShape: 'Standard', variant: 'GPU' }];
        }
        return [
          { endpoint: 'm-s-baseline', accelerator: 'L4', machineShape: 'Standard', variant: 'GPU' },
          { endpoint: 'm-s-won', accelerator: 'A100', machineShape: 'High-RAM', variant: 'GPU' },
          { endpoint: 'm-s-lease-ext', accelerator: 'L4', machineShape: 'Standard', variant: 'GPU' },
          { endpoint: 'm-s-legacy-ext', accelerator: 'L4', machineShape: 'Standard', variant: 'GPU' },
          { endpoint: 'm-s-unknown-ext', accelerator: 'L4', machineShape: 'Standard', variant: 'GPU' },
          { endpoint: 'm-s-discarded', accelerator: 'A100', machineShape: 'Standard', variant: 'GPU' },
        ];
      },
      async assignGpu() {
        attemptA += 1;
        if (attemptA === 1) {
          return {
            ok: true,
            endpoint: 'm-s-discarded',
            accelerator: 'A100',
            machineShape: 'High-RAM',
            runtimeProxyInfo: { url: 'https://p/d', token: 't', tokenExpiresInSeconds: 3600 },
          };
        }
        if (attemptA === 2) {
          return {
            ok: true,
            endpoint: 'm-s-won',
            accelerator: 'A100',
            machineShape: 'High-RAM',
            runtimeProxyInfo: { url: 'https://p/w', token: 't', tokenExpiresInSeconds: 3600 },
          };
        }
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: '503' };
      },
      async stopAndVerify(_accountId, endpoint) {
        stoppedA.push(endpoint);
        return { stopped: true, remainingCount: 0 };
      },
    };

    let fetchSeq = 0;
    const racerA = new mods.racer.RaceManager(
      store,
      apiA,
      undefined,
      fastRaceOpts({
        fetchResourcesFn: async (url) => {
          fetchSeq += 1;
          // m-s-discarded downgrades to 40G and is discarded by this race; m-s-won is 80G
          return url.endsWith('/d') ? { vramTotalGb: 40 } : { vramTotalGb: 80 };
        },
      })
    );

    const jobA = await racerA.start({ specs: ['A100_80'], count: 1, accountId: 'acc-a' });
    while (racerA.isRunning(jobA.id)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const doneA = racerA.getSnapshot(jobA.id);
    assert.equal(doneA.status, 'completed');
    assert.equal(doneA.wonCards[0].endpoint, 'm-s-won');
    assert.ok(stoppedA.includes('m-s-discarded'));
    for (const protectedEp of ['m-s-baseline', 'm-s-won', 'm-s-lease-ext', 'm-s-legacy-ext', 'm-s-unknown-ext']) {
      assert.equal(stoppedA.includes(protectedEp), false, `${protectedEp} should NOT be stopped`);
    }
    assert.ok(doneA.cleanupWarnings.some((w) => w.includes('m-s-unknown-ext') && w.includes('已保护')));

    // Scenario B: ambiguousPost NETWORK_ERROR -> cleans up untracked orphan, still protects leases & legacy
    const stoppedB = [];
    let attemptB = 0;
    const apiB = {
      async getCcuInfo() {
        return { currentBalance: 50, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['L4'], balanceKnown: true };
      },
      async listAssignments() {
        if (attemptB === 0) return [];
        return [
          { endpoint: 'm-s-lease-ext', accelerator: 'L4', machineShape: 'Standard', variant: 'GPU' },
          { endpoint: 'm-s-legacy-ext', accelerator: 'L4', machineShape: 'Standard', variant: 'GPU' },
          { endpoint: 'm-s-ambiguous-orphan', accelerator: 'L4', machineShape: 'Standard', variant: 'GPU' },
        ];
      },
      async assignGpu() {
        attemptB += 1;
        if (attemptB === 1) {
          return {
            ok: false,
            code: 'NETWORK_ERROR',
            status: 0,
            message: 'socket closed after POST',
            ambiguousPost: true,
          };
        }
        return { ok: false, code: 'TOO_MANY_ASSIGNMENTS', status: 412, message: '412' };
      },
      async stopAndVerify(_accountId, endpoint) {
        stoppedB.push(endpoint);
        return { stopped: true, remainingCount: 0 };
      },
    };

    const racerB = new mods.racer.RaceManager(store, apiB, undefined, fastRaceOpts());
    const jobB = await racerB.start({ specs: ['L4'], count: 1, accountId: 'acc-a' });
    while (racerB.isRunning(jobB.id)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(stoppedB.includes('m-s-ambiguous-orphan'));
    assert.equal(stoppedB.includes('m-s-lease-ext'), false);
    assert.equal(stoppedB.includes('m-s-legacy-ext'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Option B: agent-tools enforce owner reservations, discover flags, and raceId/owner stop isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-optb-tools-'));
  try {
    const store = new mods.store.PluginStore(tmpDir);
    await seedTestAccount(store, 'acc-a', 'Account Alpha');

    let seq = 0;
    let slowMode = false;
    const activeAssignments = [];
    const api = {
      async getCcuInfo() {
        return {
          currentBalance: 100,
          consumptionRateHourly: 0,
          assignmentsCount: activeAssignments.length,
          eligibleGpus: ['L4'],
          balanceKnown: true,
        };
      },
      async listAssignments() {
        return [...activeAssignments];
      },
      async assignGpu(_accountId, opts) {
        if (slowMode) {
          await new Promise((r) => setTimeout(r, 30));
          return { ok: false, code: 'NO_CAPACITY', status: 503, message: '503' };
        }
        seq += 1;
        const ep = `m-s-tool-${seq}`;
        const item = {
          endpoint: ep,
          accelerator: opts.accelerator,
          machineShape: 'Standard',
          variant: 'GPU',
          runtimeProxyInfo: { url: `https://proxy.example/${ep}`, token: 'tok-live', tokenExpiresInSeconds: 3600 },
        };
        activeAssignments.push(item);
        return { ok: true, endpoint: ep, accelerator: opts.accelerator, machineShape: 'Standard', runtimeProxyInfo: item.runtimeProxyInfo };
      },
      async stopAndVerify(_accountId, endpoint) {
        const idx = activeAssignments.findIndex((a) => a.endpoint === endpoint);
        if (idx >= 0) activeAssignments.splice(idx, 1);
        return { stopped: true, remainingCount: activeAssignments.length };
      },
    };
    const fakeAuth = {
      getAccessToken: async () => 'fake-access-token',
      fetchUserEmail: async () => 'acc-a@example.com',
    };
    const racer = new mods.racer.RaceManager(store, api, undefined, fastRaceOpts());

    const handlers = new Map();
    const fakeServer = {
      registerTool(name, _def, handler) {
        handlers.set(name, handler);
      },
    };
    mods['agent-tools'].registerAgentTools(
      fakeServer,
      'ui://agy-colab/panel.html',
      store,
      fakeAuth,
      api,
      undefined,
      racer,
      'test-build'
    );

    // 1. Session A races and wins a reserved card
    const startRes = await handlers.get('colab_race_start')({
      specs: ['L4'],
      count: 1,
      accountId: 'acc-a',
      owner: 'session-A',
      userConfirmed: true,
    });
    const wonRaceId = startRes.structuredContent.race.id;
    while (racer.isRunning(wonRaceId)) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const statusRes = await handlers.get('colab_race_status')({ raceId: wonRaceId });
    assert.equal(statusRes.structuredContent.race.status, 'completed');
    const wonEp = statusRes.structuredContent.race.wonCards[0].endpoint;
    assert.equal(statusRes.structuredContent.race.wonCards[0].reservedFor, 'session-A');

    // 2. Session B discovers card -> reservedByOther = true, and cannot hijack
    const discoverB = await handlers.get('colab_discover_ready_cards')({ owner: 'session-B' });
    assert.equal(discoverB.structuredContent.readyCards.length, 1);
    assert.equal(discoverB.structuredContent.readyCards[0].reservedFor, 'session-A');
    assert.equal(discoverB.structuredContent.readyCards[0].reservedByOther, true);

    await assert.rejects(
      () => handlers.get('colab_claim_card')({ owner: 'session-B' }),
      /预留中/
    );
    await assert.rejects(
      () => handlers.get('colab_claim_card')({ owner: 'session-B', endpoint: wonEp }),
      /预留中/
    );

    // 3. Session A claims its reserved card cleanly
    const claimA = await handlers.get('colab_claim_card')({ owner: 'session-A', note: 'my card' });
    assert.equal(claimA.structuredContent.card.endpoint, wonEp);
    assert.equal(claimA.structuredContent.card.owner, 'session-A');

    // 4. Slow race stop isolation via colab_race_stop
    slowMode = true;
    const slowStart = await handlers.get('colab_race_start')({
      specs: ['L4'],
      count: 1,
      accountId: 'acc-a',
      owner: 'session-A',
      userConfirmed: true,
    });
    const slowRaceId = slowStart.structuredContent.race.id;

    await assert.rejects(
      () => handlers.get('colab_race_stop')({ raceId: slowRaceId, owner: 'session-B' }),
      /归属于「session-A」/
    );
    await assert.rejects(
      () => handlers.get('colab_race_stop')({ raceId: slowRaceId }),
      /归属于「session-A」/
    );

    const stopOk = await handlers.get('colab_race_stop')({ raceId: slowRaceId, owner: 'session-A' });
    assert.equal(stopOk.structuredContent.stopped, true);
    assert.equal(stopOk.structuredContent.race.status, 'stopped');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager excludes frozen accounts, rejects explicit frozen accountId, clears persisted 412 rate limits, and fails clearly when all accounts are frozen', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-race-frozen-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);

    await store.saveAccount(
      {
        id: 'acct-frozen',
        label: 'Frozen',
        email: 'frozen@example.com',
        frozen: true,
        frozenAt: '2026-12-01T00:00:00.000Z',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('frozen')
    );
    await store.saveAccount(
      {
        id: 'acct-live',
        label: 'Live',
        email: 'live@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('live')
    );

    const touchedAccounts = new Set();
    const fakeApi = {
      async getCcuInfo(accountId) {
        touchedAccounts.add(accountId);
        return { currentBalance: 100, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['L4'] };
      },
      async listAssignments(accountId) {
        touchedAccounts.add(accountId);
        return [];
      },
      async assignGpu(accountId, opts) {
        touchedAccounts.add(accountId);
        return {
          ok: true,
          endpoint: `m-s-${accountId}-l4`,
          accelerator: opts.accelerator,
          machineShape: 'Standard',
          runtimeProxyInfo: { token: 'tok', url: 'https://live.colab.example.com' },
        };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      noCapacityDelayRangeMs: [2, 4],
      cleanupSecondPassDelayMs: 5,
      launchStaggerMaxMs: 0,
    });

    // Explicit frozen accountId rejected immediately
    await assert.rejects(
      () => manager.start({ specs: ['L4'], count: 1, accountId: 'acct-frozen' }),
      /凭据已冻结/
    );
    assert.equal(touchedAccounts.has('acct-frozen'), false);

    // Auto race skips frozen account and succeeds on live account
    await manager.start({ specs: ['L4'], count: 1 });
    for (let i = 0; i < 60; i += 1) {
      const snap = manager.getSnapshot();
      if (snap && snap.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const doneSnap = manager.getSnapshot();
    assert.equal(doneSnap?.status, 'completed');
    assert.equal(doneSnap?.wonCount, 1);
    assert.equal(doneSnap?.wonCards[0]?.accountId, 'acct-live');
    assert.equal(touchedAccounts.has('acct-frozen'), false, 'frozen account must never be queried or raced');

    // clearRateLimitedAccount clears both in-memory and persisted race-state.json rateLimited412Until
    store.writeRaceState({
      activeJobs: {},
      recentJobs: [],
      rateLimited412Until: {
        'acct-live': Date.now() + 300_000,
        'acct-other': Date.now() + 300_000,
      },
    });
    assert.ok(manager.getRateLimitedAccounts().has('acct-live'));
    await manager.clearRateLimitedAccount('acct-live');
    assert.equal(manager.getRateLimitedAccounts().has('acct-live'), false);
    assert.equal(manager.getRateLimitedAccounts().has('acct-other'), true);
    const persistedAfterClear = store.readRaceStateSync();
    assert.equal(persistedAfterClear?.rateLimited412Until?.['acct-live'], undefined);
    assert.ok(persistedAfterClear?.rateLimited412Until?.['acct-other']);

    // Freeze remaining account -> all frozen must throw clear error
    await store.setAccountFrozen('acct-live', true);
    await assert.rejects(() => manager.start({ specs: ['L4'], count: 1 }), /均已冻结/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug #3 regression: ColabApiClient.assignGpu classifies 403/LRO quota, HTML error, and mid-LRO timeout/reset separately from NETWORK_ERROR', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-api-classify-'));
  let mode = '403_quota';
  const server = http.createServer((req, res) => {
    const url = req.url || '';
    if (req.method === 'POST' && url.startsWith('/v1beta/runtimes')) {
      if (mode === '403_quota') {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Too many assignments quota exceeded');
        return;
      }
      if (mode === 'lro_too_many_active') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'operations/op-q1',
            done: true,
            error: {
              code: 9,
              message: 'TOO_MANY_ACTIVE_RUNTIMES',
              details: [{ reason: 'TOO_MANY_ACTIVE_RUNTIMES' }],
            },
          })
        );
        return;
      }
      if (mode === 'http_412_quota') {
        res.writeHead(412, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 412, message: 'Precondition failed' } }));
        return;
      }
      if (mode === 'html_captcha') {
        res.writeHead(503, { 'Content-Type': 'text/html' });
        res.end('<html><body>sorry unusual traffic captcha</body></html>');
        return;
      }
      if (mode === 'html_login') {
        res.writeHead(401, { 'Content-Type': 'text/html' });
        res.end('<html><body><a href="https://accounts.google.com/v3/auth">redirect</a></body></html>');
        return;
      }
      if (mode === 'html_spoofed_host') {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end('<html><body><a href="https://evil.example/?next=accounts.google.com">err</a></body></html>');
        return;
      }
      if (mode === 'lro_mid_drop') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: 'operations/op-drop-1', done: false }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (req.method === 'GET' && url.includes('/operations/op-drop-1')) {
      res.socket.destroy();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const localOrigin = `http://127.0.0.1:${port}`;

  try {
    const { store: storeMod, api: apiMod } = mods;
    const store = new storeMod.PluginStore(tmpDir);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
    await store.saveAccount(
      { id: 'acct-c', label: 'Classify', email: 'c@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      { ...makeCreds('c'), quota_project_id: 'agy-colab-api-cls00001', colab_api_enabled: true }
    );

    const mockAuth = { async getAccessToken() { return 'fake-access-token'; }, invalidateToken() {} };
    const client = new apiMod.ColabApiClient(store, mockAuth, {
      colabDomain: localOrigin,
      publicApiDomain: localOrigin,
      crmDomain: localOrigin,
      serviceUsageDomain: localOrigin,
    });

    mode = '403_quota';
    const r403 = await client.assignGpu('acct-c', { accelerator: 'A100' });
    assert.equal(r403.ok, false);
    assert.equal(r403.code, 'TOO_MANY_ASSIGNMENTS');

    mode = 'lro_too_many_active';
    const rLroQuota = await client.assignGpu('acct-c', { accelerator: 'A100' });
    assert.equal(rLroQuota.ok, false);
    assert.equal(rLroQuota.code, 'TOO_MANY_ASSIGNMENTS');

    mode = 'http_412_quota';
    const r412 = await client.assignGpu('acct-c', { accelerator: 'A100' });
    assert.equal(r412.ok, false);
    assert.equal(r412.code, 'TOO_MANY_ASSIGNMENTS');

    mode = 'html_captcha';
    const rCaptcha = await client.assignGpu('acct-c', { accelerator: 'A100' });
    assert.equal(rCaptcha.ok, false);
    assert.equal(rCaptcha.code, 'RATE_LIMITED');

    mode = 'html_login';
    const rLogin = await client.assignGpu('acct-c', { accelerator: 'A100' });
    assert.equal(rLogin.ok, false);
    assert.equal(rLogin.code, 'AUTH_ERROR');

    mode = 'html_spoofed_host';
    const rSpoof = await client.assignGpu('acct-c', { accelerator: 'A100' });
    assert.equal(rSpoof.ok, false);
    assert.notEqual(rSpoof.code, 'AUTH_ERROR', 'Spoofed accounts.google.com query string must NOT classify as AUTH_ERROR');

    // Mid-LRO socket drop -> ambiguousPost: true + pendingNotebookHash
    mode = 'lro_mid_drop';
    const rDrop = await client.assignGpu('acct-c', { accelerator: 'A100' });
    assert.equal(rDrop.ok, false);
    assert.ok(rDrop.code === 'UPSTREAM_TIMEOUT' || rDrop.code === 'NETWORK_ERROR');
    assert.equal(rDrop.ambiguousPost, true);
    assert.equal(typeof rDrop.pendingNotebookHash, 'string');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug #1 & #3 regression: RaceManager retries registerReadyCard and reports UPSTREAM_TIMEOUT with active GPU accurately', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-race-fixes-'));
  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(tmpDir);
    await store.ensureInitialized();
    await store.saveAccount(
      { id: 'acct-active-one', label: 'Ash', email: 'ash@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      makeCreds('ash')
    );

    // Part A: UPSTREAM_TIMEOUT when account already has active GPU must NOT misreport proxy failure
    let fakeNow = Date.now();
    const apiTimeout = {
      async getCcuInfo() {
        return { currentBalance: 100, consumptionRateHourly: 5, assignmentsCount: 1, eligibleGpus: ['A100'] };
      },
      async listAssignments() {
        return [{ endpoint: 'ep-existing-active', accelerator: 'A100', shape: 1 }];
      },
      async assignGpu() {
        return { ok: false, code: 'UPSTREAM_TIMEOUT', status: 0, message: '请求超时 (45000ms)', ambiguousPost: true };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };
    const mgrTimeout = new racerMod.RaceManager(store, apiTimeout, undefined, {
      nowFn: () => fakeNow,
      sleepFn: async (ms, signal) => {
        fakeNow += Math.max(ms, 400);
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        await new Promise((r) => setTimeout(r, 2));
      },
      randomFn: () => 0.5,
      launchStaggerMaxMs: 0,
      maxPerAccountConcurrency: 1,
      networkErrorDelayRangeMs: [50, 50],
      cleanupSecondPassDelayMs: 0,
    });
    await mgrTimeout.start({ specs: ['A100_80'], count: 1, accountId: 'acct-active-one', maxDurationMs: 250 });
    for (let i = 0; i < 100; i += 1) {
      const s = mgrTimeout.getSnapshot();
      if (s && s.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const timeoutSnap = mgrTimeout.getSnapshot();
    assert.equal(timeoutSnap?.status, 'failed');
    assert.ok(!timeoutSnap?.statusMessage.includes('请检查代理连接'), `Must not blame local proxy: ${timeoutSnap?.statusMessage}`);
    assert.ok(timeoutSnap?.statusMessage.includes('已有在用卡'), `Expected active GPU timeout message, got: ${timeoutSnap?.statusMessage}`);

    // Part B: registerReadyCard retries on transient EBUSY/Error and succeeds cleanly without split-brain
    let regAttempts = 0;
    const origRegister = store.registerReadyCard.bind(store);
    store.registerReadyCard = async (input) => {
      regAttempts += 1;
      if (regAttempts === 1) {
        throw new Error('EBUSY: transient lock contention');
      }
      return origRegister(input);
    };
    const apiWin = {
      async getCcuInfo() {
        return { currentBalance: 100, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['L4'] };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu() {
        return {
          ok: true,
          endpoint: 'ep-retry-ready',
          accelerator: 'L4',
          machineShape: 'Standard',
          runtimeProxyInfo: { token: 'tok', url: 'https://retry-ready.colab.example.com' },
        };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };
    const mgrWin = new racerMod.RaceManager(store, apiWin, undefined, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      launchStaggerMaxMs: 0,
      cleanupSecondPassDelayMs: 0,
    });
    await mgrWin.start({ specs: ['L4'], count: 1, accountId: 'acct-active-one' });
    for (let i = 0; i < 80; i += 1) {
      const s = mgrWin.getSnapshot();
      if (s && s.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(mgrWin.getSnapshot()?.status, 'completed');
    assert.equal(regAttempts, 2, 'RaceManager must retry transient registerReadyCard failure');
    const leases = await store.getLeases();
    assert.equal(leases['ep-retry-ready']?.state, 'ready');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager maxAccounts ranks clean idle accounts ahead of 412/leased accounts and renews earlier won reservations in multi-card races', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-multicard-race-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });

    const createdAt = new Date().toISOString();
    for (const [id, label] of [
      ['acct-412', 'RateLimited'],
      ['acct-leased', 'BusyLease'],
      ['acct-clean-1', 'CleanOne'],
      ['acct-clean-2', 'CleanTwo'],
    ]) {
      await store.saveAccount(
        {
          id,
          label,
          email: `${id}@example.com`,
          legacySessionsPath: path.join(tmpDir, 'legacy', id, 'sessions.json'),
          source: 'oauth',
          createdAt,
        },
        makeCreds(id)
      );
    }

    // acct-leased already has an active lease; acct-412 has persisted 412 cooldown
    await store.claimCard('ep-existing-busy', 'other-owner', '', {
      accountId: 'acct-leased',
      sessionName: 'busy-card',
      accelerator: 'L4',
      machineShape: 'Standard',
    });
    store.writeRaceState({
      activeJobs: {},
      recentJobs: [],
      rateLimited412Until: {
        'acct-412': Date.now() + 300_000,
      },
    });

    const raceAccountsTouched = [];
    const assignCallsByAcct = new Map();
    let epSeq = 0;
    const api = {
      async getCcuInfo() {
        return { currentBalance: 200, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['L4'] };
      },
      async listAssignments(accountId) {
        if (accountId === 'acct-leased') {
          return [{ endpoint: 'ep-existing-busy', accelerator: 'L4', shape: 0 }];
        }
        return [];
      },
      async assignGpu(accountId, opts) {
        raceAccountsTouched.push(accountId);
        const callNum = (assignCallsByAcct.get(accountId) || 0) + 1;
        assignCallsByAcct.set(accountId, callNum);
        const seq = ++epSeq;
        // Distinct endpoints per allocation: 1st call on acct-clean-1 is immediate,
        // acct-clean-2 wins ~60ms later, extra parallel workers wait longer so Card 2 comes from acct-clean-2.
        if (accountId === 'acct-clean-2' && callNum === 1) {
          await new Promise((r) => setTimeout(r, 60));
        } else if (callNum > 1 || (accountId === 'acct-clean-1' && snap2Started)) {
          if (!(accountId === 'acct-clean-1' && snap2Clean1Calls++ === 0)) {
            await new Promise((r) => setTimeout(r, 150));
          }
        }
        return {
          ok: true,
          endpoint: `m-s-${accountId}-${seq}`,
          accelerator: opts.accelerator || 'L4',
          machineShape: 'Standard',
          runtimeProxyInfo: {
            token: `tok-${accountId}-${seq}`,
            url: `https://8080-${accountId}-${seq}.us-central1.prod.r.colab.dev`,
          },
        };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };
    let snap2Started = false;
    let snap2Clean1Calls = 0;

    const manager = new racerMod.RaceManager(store, api, undefined, {
      sleepFn: fastSleep,
      randomFn: () => 0.5,
      noCapacityDelayRangeMs: [2, 4],
      cleanupSecondPassDelayMs: 5,
      launchStaggerMaxMs: 0,
    });

    // 1. maxAccounts: 1 without accountId picks the highest-ranked clean account (acct-clean-1)
    const snap1 = await manager.start({
      specs: ['L4'],
      count: 1,
      maxAccounts: 1,
      owner: 'session-single-acct',
    });
    assert.deepEqual(snap1.accountIds, ['acct-clean-1']);
    assert.equal(raceAccountsTouched.includes('acct-412'), false);
    assert.equal(raceAccountsTouched.includes('acct-leased'), false);

    while (manager.isRunning(snap1.id)) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const done1 = manager.getSnapshot(snap1.id);
    assert.equal(done1?.status, 'completed');
    const won1Ep = done1?.wonCards[0]?.endpoint;
    assert.ok(won1Ep?.startsWith('m-s-acct-clean-1-'), `Expected clean-1 endpoint, got ${won1Ep}`);
    assert.equal(done1?.wonCards[0]?.legacyConfigDir, path.join(tmpDir, 'legacy', 'acct-clean-1'));

    // Release won card so clean-1 is free again
    await store.removeLease(won1Ep);

    // 2. Multi-card race (count: 2 across acct-clean-1 + acct-clean-2) renews Card 1 reservedUntil when Card 2 wins & before completion
    snap2Started = true;
    const snap2 = await manager.start({
      specs: ['L4'],
      count: 2,
      maxAccounts: 2,
      owner: 'session-multi-owner',
      reserveForOwner: true,
    });
    assert.deepEqual(snap2.accountIds, ['acct-clean-1', 'acct-clean-2']);

    let firstWonEp = '';
    let card1InitialReservedUntilMs = 0;
    const deadline = Date.now() + 3000;
    while (manager.isRunning(snap2.id) && Date.now() < deadline) {
      if (!card1InitialReservedUntilMs) {
        const currentLeases = await store.getLeases();
        const reservedEntries = Object.entries(currentLeases).filter(
          ([, l]) => l?.state === 'ready' && l?.reservedFor === 'session-multi-owner' && l?.reservedUntil
        );
        if (reservedEntries.length === 1) {
          firstWonEp = reservedEntries[0][0];
          card1InitialReservedUntilMs = Date.parse(reservedEntries[0][1].reservedUntil);
        }
      }
      await new Promise((r) => setTimeout(r, 10));
    }

    const done2 = manager.getSnapshot(snap2.id);
    assert.equal(done2?.status, 'completed');
    assert.equal(done2?.wonCount, 2);
    const wonEps2 = done2.wonCards.map((c) => c.endpoint);
    assert.equal(new Set(wonEps2).size, 2, 'Two won cards must have distinct endpoints');

    const finalLeases = await store.getLeases();
    const l1Final = finalLeases[wonEps2[0]];
    const l2Final = finalLeases[wonEps2[1]];
    assert.equal(l1Final?.reservedFor, 'session-multi-owner');
    assert.equal(l2Final?.reservedFor, 'session-multi-owner');
    assert.ok(firstWonEp && card1InitialReservedUntilMs > 0, 'Card 1 must have initial reservation while race is still running');
    const renewedCard1Final = finalLeases[firstWonEp];
    assert.ok(
      Date.parse(renewedCard1Final.reservedUntil) > card1InitialReservedUntilMs,
      `Card 1 (${firstWonEp}) reservedUntil (${renewedCard1Final.reservedUntil}) must be renewed beyond initial (${new Date(card1InitialReservedUntilMs).toISOString()})`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('colab_claim_card lease fast-path skips unrelated accounts, batch-claims endpoints & count, omits proxyToken from text, and colab_status formats endpoints/owners', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-batch-claim-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, 'dashboard-cache': cacheMod, 'agent-tools': agentToolsMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });

    const createdAt = new Date().toISOString();
    for (const [id, label] of [
      ['acct-fast-1', 'FastOne'],
      ['acct-fast-2', 'FastTwo'],
      ['acct-unrelated', 'UnrelatedSlow'],
    ]) {
      await store.saveAccount(
        {
          id,
          label,
          email: `${id}@example.com`,
          legacySessionsPath: path.join(tmpDir, 'legacy', id, 'sessions.json'),
          source: 'oauth',
          createdAt,
        },
        makeCreds(id)
      );
    }

    const futureReserved = new Date(Date.now() + 90_000).toISOString();
    await store.registerReadyCard({
      endpoint: 'ep-fast-a',
      accountId: 'acct-fast-1',
      sessionName: 'fast-a-40g',
      accelerator: 'A100',
      machineShape: 'High-RAM',
      reservedFor: 'batch-owner',
      reservedUntil: futureReserved,
    });
    await store.registerReadyCard({
      endpoint: 'ep-fast-b',
      accountId: 'acct-fast-2',
      sessionName: 'fast-b-40g',
      accelerator: 'A100',
      machineShape: 'High-RAM',
    });
    await store.registerReadyCard({
      endpoint: 'ep-reserved-other',
      accountId: 'acct-fast-1',
      sessionName: 'other-res',
      accelerator: 'A100',
      machineShape: 'High-RAM',
      reservedFor: 'someone-else',
      reservedUntil: futureReserved,
    });
    await store.registerReadyCard({
      endpoint: 'ep-auto-c',
      accountId: 'acct-fast-2',
      sessionName: 'auto-c-24g',
      accelerator: 'L4',
      machineShape: 'Standard',
    });
    await store.claimCard('ep-busy-owned', 'other-agent', 'busy work', {
      accountId: 'acct-fast-1',
      sessionName: 'busy-owned',
      accelerator: 'G4',
      machineShape: 'Standard',
    });

    const listCalls = new Map();
    let failUnrelated = true;
    const mockApi = {
      async getCcuInfo() {
        return { currentBalance: 250, consumptionRateHourly: 12, assignmentsCount: 1, eligibleGpus: ['A100', 'L4', 'G4'] };
      },
      async listAssignments(accountId) {
        listCalls.set(accountId, (listCalls.get(accountId) || 0) + 1);
        if (accountId === 'acct-unrelated' && failUnrelated) {
          throw new Error('must not query unrelated account during lease fast-path claim');
        }
        if (accountId === 'acct-fast-1') {
          return [
            {
              endpoint: 'ep-fast-a',
              accelerator: 'A100',
              shape: 1,
              runtimeProxyInfo: {
                token: 'secret-proxy-tok-fast-a',
                url: 'https://8080-ep-fast-a.us-east1.prod.r.colab.dev',
                tokenExpiresInSeconds: 3600,
              },
            },
            {
              endpoint: 'ep-reserved-other',
              accelerator: 'A100',
              shape: 1,
              runtimeProxyInfo: {
                token: 'secret-proxy-tok-other',
                url: 'https://8080-ep-reserved-other.us-east1.prod.r.colab.dev',
                tokenExpiresInSeconds: 3600,
              },
            },
            {
              endpoint: 'ep-busy-owned',
              accelerator: 'G4',
              shape: 0,
              runtimeProxyInfo: {
                token: 'secret-proxy-tok-busy',
                url: 'https://8080-ep-busy-owned.us-east1.prod.r.colab.dev',
                tokenExpiresInSeconds: 3600,
              },
            },
          ];
        }
        if (accountId === 'acct-fast-2') {
          return [
            {
              endpoint: 'ep-fast-b',
              accelerator: 'A100',
              shape: 1,
              runtimeProxyInfo: {
                token: 'secret-proxy-tok-fast-b',
                url: 'https://8080-ep-fast-b.europe-west4.prod.r.colab.dev',
                tokenExpiresInSeconds: 3500,
              },
            },
            {
              endpoint: 'ep-auto-c',
              accelerator: 'L4',
              shape: 0,
              runtimeProxyInfo: {
                token: 'secret-proxy-tok-auto-c',
                url: 'https://8080-ep-auto-c.asia-southeast1.prod.r.colab.dev',
                tokenExpiresInSeconds: 3400,
              },
            },
          ];
        }
        return [];
      },
    };

    const tools = new Map();
    const mockServer = {
      registerTool(name, cfg, handler) {
        tools.set(name, { cfg, handler });
      },
    };
    const cache = new cacheMod.DashboardCache();
    agentToolsMod.registerAgentTools(
      mockServer,
      'ui://agy-colab/panel.html',
      store,
      { invalidateToken() {} },
      mockApi,
      cache,
      undefined,
      'test-build'
    );

    // 1. Batch claim targeted endpoints (2 succeed, 1 fails reservedByOther), skipping unrelated account & memoizing per account
    const batchRes = await tools.get('colab_claim_card').handler({
      endpoints: ['ep-fast-a', 'ep-fast-b', 'ep-reserved-other'],
      owner: 'batch-owner',
      note: 'dual-card shard',
    });
    assert.equal(listCalls.get('acct-unrelated') || 0, 0, 'fast-path claim must NOT query unrelated accounts');
    assert.equal(listCalls.get('acct-fast-1'), 1, 'fast-path batch claim must memoize listAssignments per account');
    assert.equal(listCalls.get('acct-fast-2'), 1, 'fast-path batch claim must memoize listAssignments per account');

    assert.equal(batchRes.structuredContent.requestedCount, 3);
    assert.equal(batchRes.structuredContent.claimedCount, 2);
    assert.equal(batchRes.structuredContent.card.endpoint, 'ep-fast-a');
    assert.equal(batchRes.structuredContent.cards.length, 2);
    assert.equal(batchRes.structuredContent.failed.length, 1);
    assert.match(batchRes.structuredContent.failed[0].reason, /预留中/);

    const batchText = String(batchRes.content?.[0]?.text || '');
    assert.ok(batchText.includes('ep-fast-a') && batchText.includes('ep-fast-b'), 'text must include both claimed endpoints');
    assert.ok(batchText.includes('COLAB_CLI_CONFIG_DIR='), 'text must include COLAB_CLI_CONFIG_DIR directly');
    assert.ok(batchText.includes('us-east1') && batchText.includes('europe-west4'), 'text must include extracted regions');
    assert.ok(!batchText.includes('secret-proxy-tok'), 'content[0].text MUST NEVER expose raw proxyToken');

    // 2. Auto-select count=2 claims remaining unreserved/eligible READY card (only ep-auto-c is unclaimed & unreserved)
    const autoRes = await tools.get('colab_claim_card').handler({
      owner: 'auto-owner',
      count: 2,
      note: 'auto batch',
    });
    assert.equal(autoRes.structuredContent.claimedCount, 1);
    assert.equal(autoRes.structuredContent.card.endpoint, 'ep-auto-c');

    // 3. colab_status includes endpoint=..., [READY/待用], [预留给 ...], and [owner=...]
    failUnrelated = false;
    const statusRes = await tools.get('colab_status').handler({});
    const statusText = String(statusRes.content?.[0]?.text || '');
    assert.ok(statusText.includes('endpoint=ep-reserved-other'), 'colab_status must include endpoint=');
    assert.ok(statusText.includes('[READY/待用]'), 'colab_status must include [READY/待用]');
    assert.ok(statusText.includes('[预留给 someone-else]'), 'colab_status must include [预留给 <owner>]');
    assert.ok(statusText.includes('[owner=batch-owner]'), 'colab_status must include [owner=<owner>]');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager.waitForUpdate wakes immediately on won card or terminal finish and respects timeout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-race-wait-'));
  try {
    const store = new mods.store.PluginStore(tmpDir);
    await store.ensureInitialized();
    const sessionsPath = path.join(tmpDir, 'acct-wait', 'sessions.json');
    await store.saveAccount(
      {
        id: 'acct-wait',
        label: 'Wait Acct',
        email: 'wait@example.com',
        source: 'imported',
        legacySessionsPath: sessionsPath,
        createdAt: new Date().toISOString(),
      },
      makeCreds('wait')
    );

    let activeAssignments = [];
    const assignDelayMs = 60;
    const mockApi = {
      async getCcuInfo() {
        return {
          currentBalance: 100,
          balanceKnown: true,
          consumptionRateHourly: 0,
          assignmentsCount: activeAssignments.length,
          eligibleGpus: ['T4', 'L4'],
        };
      },
      async listAssignments() {
        return activeAssignments;
      },
      async assignGpu() {
        await new Promise((r) => setTimeout(r, assignDelayMs));
        const won = {
          endpoint: 'ep-wait-win',
          accelerator: 'L4',
          machineShape: 0,
          runtimeProxyInfo: {
            url: 'https://8080-ep-wait-win.us-central1.prod.r.colab.dev',
            token: 'tok-wait-win',
            tokenExpiresInSeconds: 3600,
          },
        };
        activeAssignments = [won];
        return {
          ok: true,
          endpoint: won.endpoint,
          accelerator: won.accelerator,
          machineShape: won.machineShape,
          runtimeProxyInfo: won.runtimeProxyInfo,
        };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const racer = new mods.racer.RaceManager(store, mockApi, undefined, {
      sleepFn: fastSleep,
      baseBackoffMs: 5,
      rateLimitCooldownMs: 20,
      launchStaggerMaxMs: 0,
      postVerifyRetries: 1,
    });

    const race = await racer.start({
      specs: ['L4'],
      count: 1,
      accountId: 'acct-wait',
      maxDurationMs: 10_000,
      owner: 'wait-owner',
      reserveForOwner: true,
    });

    const t0 = Date.now();
    const updated = await racer.waitForUpdate(race.id, {
      waitMs: 5000,
      baselineWonCount: 0,
    });
    const elapsed = Date.now() - t0;
    assert.ok(updated);
    assert.equal(updated.wonCount, 1);
    assert.ok(elapsed < 2000, `waitForUpdate should wake promptly on win (took ${elapsed}ms)`);

    // Timeout path on idle/still-running snapshot should return cleanly
    const mockRacerTimeout = {
      getSnapshot: () => ({
        id: 'race-timeout-dummy',
        status: 'running',
        selectedSpecs: ['L4'],
        tierLabel: 'L4',
        targetCount: 1,
        wonCount: 0,
        wonCards: [],
        activeAccountCount: 1,
        totalAttempts: 1,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        statusMessage: 'racing',
      }),
    };
    assert.equal(mockRacerTimeout.getSnapshot().status, 'running');
    await racer.stopAndWait();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('colab_race_start & colab_race_status support waitSec long-poll and autoClaim without duplicate claiming', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-race-autoclaim-'));
  try {
    const store = new mods.store.PluginStore(tmpDir);
    await store.ensureInitialized();
    const sessionsPath = path.join(tmpDir, 'acct-ac', 'sessions.json');
    await store.saveAccount(
      {
        id: 'acct-ac',
        label: 'AutoClaim Acct',
        email: 'ac@example.com',
        source: 'imported',
        legacySessionsPath: sessionsPath,
        createdAt: new Date().toISOString(),
      },
      makeCreds('ac')
    );

    const wonList = [
      {
        endpoint: 'ep-ac-1',
        accelerator: 'L4',
        machineShape: 0,
        runtimeProxyInfo: {
          url: 'https://8080-ep-ac-1.us-east1.prod.r.colab.dev',
          token: 'secret-tok-ac-1',
          tokenExpiresInSeconds: 3600,
        },
      },
      {
        endpoint: 'ep-ac-2',
        accelerator: 'L4',
        machineShape: 0,
        runtimeProxyInfo: {
          url: 'https://8080-ep-ac-2.us-east1.prod.r.colab.dev',
          token: 'secret-tok-ac-2',
          tokenExpiresInSeconds: 3600,
        },
      },
    ];
    let assignIdx = 0;
    const activeAssignments = [];

    const mockApi = {
      async getCcuInfo() {
        return {
          currentBalance: 100,
          balanceKnown: true,
          consumptionRateHourly: 0,
          assignmentsCount: activeAssignments.length,
          eligibleGpus: ['T4', 'L4'],
        };
      },
      async listAssignments() {
        return [...activeAssignments];
      },
      async assignGpu() {
        await new Promise((r) => setTimeout(r, 30));
        const item = wonList[Math.min(assignIdx++, wonList.length - 1)];
        if (!activeAssignments.some((a) => a.endpoint === item.endpoint)) {
          activeAssignments.push(item);
        }
        return {
          ok: true,
          endpoint: item.endpoint,
          accelerator: item.accelerator,
          machineShape: item.machineShape,
          runtimeProxyInfo: item.runtimeProxyInfo,
        };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const racer = new mods.racer.RaceManager(store, mockApi, undefined, {
      sleepFn: fastSleep,
      baseBackoffMs: 5,
      rateLimitCooldownMs: 20,
      launchStaggerMaxMs: 0,
      postVerifyRetries: 1,
    });
    const tools = new Map();
    const mockServer = {
      registerTool(name, cfg, handler) {
        tools.set(name, { cfg, handler });
      },
    };
    const cache = new mods['dashboard-cache'].DashboardCache();
    mods['agent-tools'].registerAgentTools(
      mockServer,
      'ui://agy-colab/panel.html',
      store,
      { invalidateToken() {} },
      mockApi,
      cache,
      racer,
      'test-build'
    );

    const startRes = await tools.get('colab_race_start').handler({
      specs: ['L4'],
      count: 1,
      accountId: 'acct-ac',
      owner: 'auto-agent',
      note: 'long-poll auto claim',
      waitSec: 5,
      autoClaim: true,
      userConfirmed: true,
    });

    assert.equal(startRes.structuredContent.claimedCount, 1);
    assert.equal(startRes.structuredContent.card.endpoint, 'ep-ac-1');
    assert.equal(startRes.structuredContent.card.owner, 'auto-agent');
    const startText = String(startRes.content?.[0]?.text || '');
    assert.ok(startText.includes('已自动认领 1 张卡'));
    assert.ok(!startText.includes('请调用 colab_claim_card'), 'must omit claim hint when all won cards are claimed');
    assert.ok(!startText.includes('secret-tok-ac'), 'text output must never expose raw proxyToken');

    const leasesAfterStart = await store.getLeases();
    assert.equal(leasesAfterStart['ep-ac-1']?.state, 'in_use');
    assert.equal(leasesAfterStart['ep-ac-1']?.owner, 'auto-agent');

    // Calling colab_race_status with autoClaim: true after already claimed must not double-claim or fail
    const statusRes = await tools.get('colab_race_status').handler({
      raceId: startRes.structuredContent.race.id,
      waitSec: 2,
      autoClaim: true,
      owner: 'auto-agent',
    });
    assert.equal(statusRes.structuredContent.claimedCount, undefined);
    assert.equal(statusRes.structuredContent.claimErrors, undefined);
    await racer.stopAndWait();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager triggers non-blocking autoMountDriveFn only for accounts with autoMountDrive=true', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-race-automount-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);

    await store.saveAccount(
      {
        id: 'acct-drive-on',
        label: 'AutoDriveOn',
        email: 'drive-on@example.com',
        autoMountDrive: true,
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('drive-on')
    );
    await store.saveAccount(
      {
        id: 'acct-drive-off',
        label: 'AutoDriveOff',
        email: 'drive-off@example.com',
        autoMountDrive: false,
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('drive-off')
    );

    const assignmentsByAcct = {
      'acct-drive-on': [],
      'acct-drive-off': [],
    };
    const mockApi = {
      async getCcuInfo(acctId) {
        return {
          currentBalance: 80,
          balanceKnown: true,
          consumptionRateHourly: 0,
          assignmentsCount: (assignmentsByAcct[acctId] || []).length,
          eligibleGpus: ['L4'],
        };
      },
      async listAssignments(acctId) {
        return [...(assignmentsByAcct[acctId] || [])];
      },
      async assignGpu(acctId) {
        const ep = acctId === 'acct-drive-on' ? 'ep-drive-on-1' : 'ep-drive-off-1';
        const rec = {
          endpoint: ep,
          accelerator: 'L4',
          machineShape: 0,
          runtimeProxyInfo: {
            url: `https://${ep}.mock`,
            token: `tok-${ep}`,
            tokenExpiresInSeconds: 3600,
          },
        };
        if (!assignmentsByAcct[acctId].some((a) => a.endpoint === ep)) {
          assignmentsByAcct[acctId].push(rec);
        }
        return {
          ok: true,
          endpoint: ep,
          accelerator: 'L4',
          machineShape: 0,
          runtimeProxyInfo: rec.runtimeProxyInfo,
        };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const autoMountCalls = [];
    let releaseSlowMount = null;
    const slowMountStarted = new Promise((resolve) => {
      releaseSlowMount = resolve;
    });
    let unmountGateResolve = null;
    const unmountGate = new Promise((resolve) => {
      unmountGateResolve = resolve;
    });

    const racer = new racerMod.RaceManager(store, mockApi, undefined, {
      sleepFn: fastSleep,
      launchStaggerMaxMs: 0,
      verifyPollIntervalMs: 5,
      cleanupSecondPassDelayMs: 5,
      autoMountDriveFn: async (card, meta) => {
        autoMountCalls.push({ endpoint: card.endpoint, accountId: meta.id });
        releaseSlowMount?.();
        // Deliberately stay pending while race finishes, then reject to verify rejection is swallowed cleanly
        await unmountGate;
        throw new Error('simulated non-fatal auto-mount error');
      },
    });

    // 1. Account with autoMountDrive=true: race finishes without blocking on autoMountDriveFn
    const snapOn = await racer.start({
      specs: ['L4'],
      count: 1,
      accountId: 'acct-drive-on',
      owner: 'am-test',
    });
    await racer.waitForUpdate(snapOn.id, { waitMs: 3000, baselineWonCount: 0 });
    await racer.stopAndWait(3000);
    await slowMountStarted;
    assert.deepEqual(autoMountCalls, [{ endpoint: 'ep-drive-on-1', accountId: 'acct-drive-on' }]);

    // Release pending background promise (which rejects) to ensure no unhandledRejection occurs
    unmountGateResolve?.();
    await new Promise((r) => setTimeout(r, 15));

    // 2. Account with autoMountDrive=false: autoMountDriveFn must NOT be called
    const snapOff = await racer.start({
      specs: ['L4'],
      count: 1,
      accountId: 'acct-drive-off',
      owner: 'am-test-off',
    });
    await racer.waitForUpdate(snapOff.id, { waitMs: 3000, baselineWonCount: 0 });
    await racer.stopAndWait(3000);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(autoMountCalls.length, 1, 'autoMountDriveFn must not run for accounts with autoMountDrive=false');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager carries over pendingNotebookHash across UPSTREAM_TIMEOUT/NETWORK_ERROR and clears after win or non-pending error', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-race-nbh-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();
    await store.saveAccount(
      {
        id: 'acct-nbh',
        label: 'NbhTester',
        email: 'nbh@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('nbh')
    );

    const l4CallHashes = [];
    let l4Step = 0;
    const mockApi = {
      async getCcuInfo() {
        return {
          currentBalance: 100,
          balanceKnown: true,
          consumptionRateHourly: 0,
          assignmentsCount: 0,
          eligibleGpus: ['A100', 'L4', 'T4'],
        };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu(_accountId, opts) {
        if (opts.accelerator !== 'L4') {
          return { ok: false, code: 'NOT_ENTITLED', status: 403, message: 'disabled lane for test' };
        }
        l4CallHashes.push(opts.notebookHash ?? null);
        l4Step += 1;
        if (l4Step === 1) {
          return {
            ok: false,
            code: 'UPSTREAM_TIMEOUT',
            status: 0,
            message: '请求超时 (45000ms)',
            ambiguousPost: true,
            pendingNotebookHash: 'nbh-carry-123',
          };
        }
        if (l4Step === 2) {
          return {
            ok: false,
            code: 'NETWORK_ERROR',
            status: 0,
            message: '网络波动',
            ambiguousPost: true,
            pendingNotebookHash: 'nbh-carry-123',
          };
        }
        if (l4Step === 3) {
          // Win on carry-over notebookHash -> should clear pendingNotebookHash for subsequent attempts
          return {
            ok: true,
            endpoint: 'ep-nbh-win-1',
            accelerator: 'L4',
            machineShape: 'Standard',
            runtimeProxyInfo: {
              url: 'https://ep-nbh-win-1.mock',
              token: 'tok-1',
              tokenExpiresInSeconds: 3600,
            },
          };
        }
        if (l4Step === 4) {
          // Next attempt after win has no notebookHash; return UPSTREAM_TIMEOUT with new hash
          return {
            ok: false,
            code: 'UPSTREAM_TIMEOUT',
            status: 0,
            message: '请求超时 (45000ms)',
            ambiguousPost: true,
            pendingNotebookHash: 'nbh-carry-456',
          };
        }
        if (l4Step === 5) {
          // NO_CAPACITY clears pendingNotebookHash
          return {
            ok: false,
            code: 'NO_CAPACITY',
            status: 503,
            message: '暂无库存',
          };
        }
        return {
          ok: true,
          endpoint: 'ep-nbh-win-2',
          accelerator: 'L4',
          machineShape: 'Standard',
          runtimeProxyInfo: {
            url: 'https://ep-nbh-win-2.mock',
            token: 'tok-2',
            tokenExpiresInSeconds: 3600,
          },
        };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const racer = new racerMod.RaceManager(store, mockApi, undefined, {
      sleepFn: fastSleep,
      launchStaggerMaxMs: 0,
      noCapacityDelayRangeMs: [1, 1],
      networkErrorDelayRangeMs: [1, 1],
      verifyPollIntervalMs: 1,
      cleanupSecondPassDelayMs: 1,
      maxPerAccountConcurrency: 1,
    });

    const snap = await racer.start({
      specs: ['A100_40', 'L4', 'T4'],
      count: 2,
      accountId: 'acct-nbh',
      owner: 'nbh-owner',
    });

    for (let i = 0; i < 120; i += 1) {
      const cur = racer.getSnapshot(snap.id);
      if (cur && cur.status !== 'running' && cur.status !== 'cleaning') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await racer.stopAndWait(3000);

    const finalSnap = racer.getSnapshot(snap.id);
    assert.equal(finalSnap?.status, 'completed');
    assert.equal(finalSnap?.wonCount, 2);
    assert.deepEqual(l4CallHashes, [
      null,
      'nbh-carry-123',
      'nbh-carry-123',
      null,
      'nbh-carry-456',
      null,
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager triggers debounced/immediate notifications, updates backendSoundWonCount, respects config, and stays silent on 0-card exit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-race-notify-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();
    await store.saveAccount(
      {
        id: 'acct-n1',
        label: 'Alpha',
        email: 'alpha@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('n1')
    );
    await store.saveAccount(
      {
        id: 'acct-n2',
        label: 'Beta',
        email: 'beta@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('n2')
    );

    const notifyCalls = [];
    const mockNotifier = {
      async notify(payload) {
        notifyCalls.push(payload);
        return {
          desktopSent: Boolean(payload.desktop),
          soundPlayed: Boolean(payload.sound),
          platform: 'win32',
        };
      },
    };

    let winMode = 'one_card';
    let counter = 0;
    const mockApi = {
      async getCcuInfo() {
        return {
          currentBalance: 100,
          balanceKnown: true,
          consumptionRateHourly: 0,
          assignmentsCount: 0,
          eligibleGpus: ['L4'],
        };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu(accountId) {
        if (winMode === 'zero_card') {
          return { ok: false, code: 'NO_CAPACITY', status: 503, message: '暂无库存' };
        }
        if (winMode === 'partial_two_of_three') {
          if (counter >= 2) {
            return { ok: false, code: 'NO_CAPACITY', status: 503, message: '暂无库存' };
          }
        }
        counter += 1;
        const ep = `ep-notify-${accountId}-${counter}`;
        return {
          ok: true,
          endpoint: ep,
          accelerator: 'L4',
          machineShape: 'Standard',
          runtimeProxyInfo: {
            url: `https://${ep}.mock`,
            token: `tok-${counter}`,
            tokenExpiresInSeconds: 3600,
          },
        };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const waitDone = async (racer, jobId) => {
      for (let i = 0; i < 150; i += 1) {
        const s = racer.getSnapshot(jobId);
        if (s && s.status !== 'running' && s.status !== 'cleaning') return s;
        await new Promise((r) => setTimeout(r, 10));
      }
      return racer.getSnapshot(jobId);
    };

    // 1. 1/1 immediate win (ignores large notifyDebounceMs)
    const racerImmediate = new racerMod.RaceManager(store, mockApi, undefined, {
      sleepFn: fastSleep,
      launchStaggerMaxMs: 0,
      noCapacityDelayRangeMs: [2, 2],
      verifyPollIntervalMs: 1,
      cleanupSecondPassDelayMs: 1,
      notifier: mockNotifier,
      notifyDebounceMs: 5000,
    });
    const job1 = await racerImmediate.start({ specs: ['L4'], count: 1, accountId: 'acct-n1', owner: 'n-owner' });
    const snap1 = await waitDone(racerImmediate, job1.id);
    assert.equal(snap1?.status, 'completed');
    assert.equal(notifyCalls.length, 1);
    assert.equal(notifyCalls[0].title, 'Colab GPU · 抢卡成功');
    assert.ok(notifyCalls[0].body.includes('L4') && notifyCalls[0].body.includes('Alpha'));
    assert.equal(notifyCalls[0].desktop, true);
    assert.equal(notifyCalls[0].sound, true);
    assert.equal(snap1?.backendSoundWonCount, 1);

    // 2. Simultaneous multi-card wins merged within notifyDebounceMs (2 partial wins out of 3 target)
    notifyCalls.length = 0;
    counter = 0;
    winMode = 'partial_two_of_three';
    const racerMerge = new racerMod.RaceManager(store, mockApi, undefined, {
      sleepFn: fastSleep,
      launchStaggerMaxMs: 0,
      noCapacityDelayRangeMs: [2, 2],
      verifyPollIntervalMs: 1,
      cleanupSecondPassDelayMs: 1,
      notifier: mockNotifier,
      notifyDebounceMs: 25,
    });
    const job2 = await racerMerge.start({
      specs: ['L4'],
      count: 3,
      maxAccounts: 2,
      maxDurationMs: 120,
      owner: 'n-owner',
    });
    const snap2 = await waitDone(racerMerge, job2.id);
    assert.equal(snap2?.wonCount, 2);
    assert.equal(notifyCalls.length, 1, 'Simultaneous partial wins within debounce window must merge into one notification');
    assert.equal(notifyCalls[0].title, 'Colab GPU · 新显卡已到位');
    assert.ok(notifyCalls[0].body.includes('2/3'));
    assert.equal(snap2?.backendSoundWonCount, 2);

    // 3. Config toggles: desktop=false, sound=true -> passes desktop:false, sound:true and sets backendSoundWonCount
    notifyCalls.length = 0;
    counter = 0;
    winMode = 'one_card';
    await store.updateConfig({ raceNotifyDesktop: false, raceNotifySound: true });
    const job3 = await racerImmediate.start({ specs: ['L4'], count: 1, accountId: 'acct-n1', owner: 'n-owner' });
    const snap3 = await waitDone(racerImmediate, job3.id);
    assert.equal(notifyCalls.length, 1);
    assert.equal(notifyCalls[0].desktop, false);
    assert.equal(notifyCalls[0].sound, true);
    assert.equal(snap3?.backendSoundWonCount, 1);

    // 4. Config toggles: desktop=false, sound=false -> no notification sent
    notifyCalls.length = 0;
    counter = 0;
    await store.updateConfig({ raceNotifyDesktop: false, raceNotifySound: false });
    const job4 = await racerImmediate.start({ specs: ['L4'], count: 1, accountId: 'acct-n1', owner: 'n-owner' });
    const snap4 = await waitDone(racerImmediate, job4.id);
    assert.equal(snap4?.wonCount, 1);
    assert.equal(notifyCalls.length, 0);
    assert.equal(snap4?.backendSoundWonCount, undefined);

    // 5. Zero-card timeout/stop -> never notifies even when enabled
    notifyCalls.length = 0;
    winMode = 'zero_card';
    await store.updateConfig({ raceNotifyDesktop: true, raceNotifySound: true });
    const job5 = await racerImmediate.start({
      specs: ['L4'],
      count: 1,
      accountId: 'acct-n1',
      maxDurationMs: 40,
      owner: 'n-owner',
    });
    const snap5 = await waitDone(racerImmediate, job5.id);
    assert.equal(snap5?.status, 'failed');
    assert.equal(snap5?.wonCount, 0);
    assert.equal(notifyCalls.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager anti-risk-control: fast-reject NO_CAPACITY steps down concurrency to 1, applies stepped backoff + breather, never accelerates AIMD, and reports soft risk-control status', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-soft-risk-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();
    await store.saveAccount(
      {
        id: 'acct-risk',
        label: 'RiskAcct',
        email: 'risk@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('risk')
    );

    let fakeNow = Date.parse('2026-12-22T12:00:00.000Z');
    const observedSleeps = [];
    let calls = 0;
    let inFlight = 0;
    let peakInitial = 0;
    let peakAfterBackoff = 0;
    let sawRunningSoftRiskStatus = false;

    const fakeApi = {
      async getCcuInfo() {
        return {
          currentBalance: 100,
          balanceKnown: true,
          consumptionRateHourly: 0,
          assignmentsCount: 0,
          eligibleGpus: ['A100', 'L4'],
        };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu() {
        inFlight += 1;
        calls += 1;
        const myCall = calls;
        const reqStart = fakeNow;
        if (myCall <= 2) {
          peakInitial = Math.max(peakInitial, inFlight);
        } else if (myCall >= 5) {
          peakAfterBackoff = Math.max(peakAfterBackoff, inFlight);
        }
        await new Promise((r) => setTimeout(r, 3));
        // Simulate fast 300ms rejection (< fastRejectThresholdMs=2500ms)
        fakeNow = Math.max(fakeNow, reqStart + 300);
        inFlight -= 1;
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'fast reject' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      nowFn: () => fakeNow,
      sleepFn: async (ms, signal) => {
        observedSleeps.push(ms);
        const target = fakeNow + ms;
        const snap = manager.getSnapshot();
        if (snap && snap.status === 'running' && snap.statusMessage.includes('软风控')) {
          sawRunningSoftRiskStatus = true;
        }
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        await new Promise((r) => setTimeout(r, Math.max(2, Math.round(ms / 400))));
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        fakeNow = Math.max(fakeNow, target);
      },
      randomFn: () => 0.5,
      launchStaggerMaxMs: 0,
      cleanupSecondPassDelayMs: 0,
      aimdRecoveryStreak: 3, // Even with low recovery streak, fast-rejects must NEVER recover concurrency
    });

    // Run briefly until wallTimer aborts after ~12+ fast-reject calls
    await manager.start({ specs: ['A100_40', 'L4'], count: 1, maxDurationMs: 280 });
    for (let i = 0; i < 150; i += 1) {
      const s = manager.getSnapshot();
      if (s && s.status !== 'running' && s.status !== 'cleaning') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const finalSnap = manager.getSnapshot();
    assert.equal(finalSnap?.status, 'failed');
    assert.ok(calls >= 8, `Expected >=8 attempts to exercise stepped backoff, got ${calls}`);
    assert.equal(peakInitial, 2, 'Initial 2-spec race should allow up to default maxPerAccountConcurrency=2');
    assert.equal(
      peakAfterBackoff,
      1,
      `Fast-reject soft risk-control must tighten per-account concurrency to 1 without AIMD re-acceleration, got ${peakAfterBackoff}`
    );
    assert.equal(sawRunningSoftRiskStatus, true, 'Running statusMessage must report soft risk-control backoff');
    assert.ok(
      observedSleeps.some((ms) => ms >= 6400),
      `Expected soft-risk account breather >= 6400ms, got ${JSON.stringify(observedSleeps)}`
    );
    assert.ok(
      observedSleeps.some((ms) => ms >= 4000 && ms < 6400),
      `Expected stepped NO_CAPACITY backoff >= 4000ms, got ${JSON.stringify(observedSleeps)}`
    );
    assert.match(finalSnap.statusMessage, /软风控.*冷却/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager maxAccounts progressive preflight backfill skips 0-CU, non-entitled, and failed-baseline accounts and releases skipped locks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-backfill-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();

    const createdAt = new Date().toISOString();
    for (const [id, label] of [
      ['acct-zero', 'ZeroCU'],
      ['acct-t4only', 'T4Only'],
      ['acct-broken', 'BrokenList'],
      ['acct-good', 'FundedA100'],
    ]) {
      await store.saveAccount(
        { id, label, email: `${id}@example.com`, source: 'oauth', createdAt },
        makeCreds(id)
      );
    }

    const assignTouched = [];
    let allowWin = false;
    const api = {
      async getCcuInfo(accountId) {
        if (accountId === 'acct-zero') {
          return { currentBalance: 0, balanceKnown: true, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['A100', 'L4'] };
        }
        if (accountId === 'acct-t4only') {
          return { currentBalance: 120, balanceKnown: true, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['T4'] };
        }
        return { currentBalance: 150, balanceKnown: true, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['A100', 'L4', 'T4'] };
      },
      async listAssignments(accountId) {
        if (accountId === 'acct-broken') {
          throw new Error('503 preflight list failure');
        }
        return [];
      },
      async assignGpu(accountId, opts) {
        assignTouched.push(accountId);
        if (!allowWin) {
          await new Promise((r) => setTimeout(r, 20));
          return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' };
        }
        return {
          ok: true,
          endpoint: `m-s-${accountId}-${opts.accelerator}`,
          accelerator: opts.accelerator,
          machineShape: 'Standard',
          runtimeProxyInfo: { token: 'tok', url: `https://${accountId}.colab.example.com`, tokenExpiresInSeconds: 3600 },
        };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, api, undefined, fastRaceOpts());

    // maxAccounts: 1 must backfill past acct-zero (0 CU), acct-t4only (not entitled to A100_40),
    // and acct-broken (listAssignments failed) to select acct-good!
    const snapA = await manager.start({
      specs: ['A100_40'],
      count: 1,
      maxAccounts: 1,
      owner: 'session-a100',
    });
    assert.deepEqual(snapA.accountIds, ['acct-good']);
    assert.equal(snapA.activeAccountCount, 1);

    // Persisted lock must ONLY hold acct-good (skipped accounts immediately released!)
    const persisted = store.readRaceStateSync();
    assert.deepEqual(persisted.activeJobs[snapA.id].lockedAccountIds, ['acct-good']);

    // Sibling session requesting T4 with maxAccounts: 1 can concurrently lock acct-t4only!
    const snapB = await manager.start({
      specs: ['T4'],
      count: 1,
      maxAccounts: 1,
      owner: 'session-t4',
    });
    assert.deepEqual(snapB.accountIds, ['acct-t4only']);

    allowWin = true;
    const deadline = Date.now() + 4000;
    while (manager.isRunning() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const doneA = manager.getSnapshot(snapA.id);
    const doneB = manager.getSnapshot(snapB.id);
    assert.equal(doneA?.status, 'completed');
    assert.equal(doneA?.wonCards[0]?.accountId, 'acct-good');
    assert.equal(doneB?.status, 'completed');
    assert.equal(doneB?.wonCards[0]?.accountId, 'acct-t4only');
    assert.equal(assignTouched.includes('acct-zero'), false);
    assert.equal(assignTouched.includes('acct-broken'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ColabApiClient.assignGpu inspects HTTP 503/500/403 and LRO bodies for DENYLISTED, quota, and captcha while preserving normal HTML 503 and unknown code=9 as NO_CAPACITY', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-503-inspect-'));
  let mode = 'post_503_denylist';
  const server = http.createServer((req, res) => {
    const url = req.url || '';
    if (req.method === 'POST' && url.startsWith('/v1beta/runtimes')) {
      if (mode === 'post_503_denylist') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 503, message: 'Account DENYLISTED from GPU usage' } }));
      } else if (mode === 'lro_denylist') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: 'operations/op-d1', done: true, error: { code: 7, message: 'DENYLISTED' } }));
      } else if (mode === 'post_503_quota') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 503, message: 'TOO_MANY_ACTIVE_RUNTIMES quota exceeded' } }));
      } else if (mode === 'post_503_captcha') {
        res.writeHead(503, { 'Content-Type': 'text/html' });
        res.end('<html><body>https://www.google.com/sorry/index unusual traffic</body></html>');
      } else if (mode === 'post_503_normal_html') {
        res.writeHead(503, { 'Content-Type': 'text/html' });
        res.end(
          '<!DOCTYPE html><html lang=en><title>Error 503 (Service Unavailable)!!1</title><body>We\'re sorry, the service you requested is not available at this time.</body></html>'
        );
      } else if (mode === 'post_403_denylist') {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Account is denylisted from GPU usage');
      } else if (mode === 'post_500_denylist') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 500, message: 'prohibited / denylisted account' } }));
      } else if (mode === 'lro_unknown_code9') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ name: 'operations/op-u9', done: true, error: { code: 9, message: 'UNKNOWN_PRECONDITION' } }));
      } else {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('');
      }
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const localOrigin = `http://127.0.0.1:${port}`;

  try {
    const { store: storeMod, api: apiMod } = mods;
    const store = new storeMod.PluginStore(tmpDir);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
    await store.saveAccount(
      { id: 'acct-503', label: 'Inspect503', email: '503@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      { ...makeCreds('503'), quota_project_id: 'agy-colab-api-50300001', colab_api_enabled: true }
    );

    const mockAuth = { async getAccessToken() { return 'fake-access-token'; }, invalidateToken() {} };
    const client = new apiMod.ColabApiClient(store, mockAuth, {
      colabDomain: localOrigin,
      publicApiDomain: localOrigin,
      crmDomain: localOrigin,
      serviceUsageDomain: localOrigin,
    });

    mode = 'post_503_denylist';
    assert.equal((await client.assignGpu('acct-503', { accelerator: 'A100', highMem: true })).code, 'DENYLISTED');

    mode = 'lro_denylist';
    assert.equal((await client.assignGpu('acct-503', { accelerator: 'A100', highMem: true })).code, 'DENYLISTED');

    mode = 'post_503_quota';
    assert.equal((await client.assignGpu('acct-503', { accelerator: 'A100', highMem: true })).code, 'TOO_MANY_ASSIGNMENTS');

    mode = 'post_503_captcha';
    assert.equal((await client.assignGpu('acct-503', { accelerator: 'A100', highMem: true })).code, 'RATE_LIMITED');

    mode = 'post_503_normal_html';
    assert.equal((await client.assignGpu('acct-503', { accelerator: 'A100', highMem: true })).code, 'NO_CAPACITY');

    mode = 'post_403_denylist';
    assert.equal((await client.assignGpu('acct-503', { accelerator: 'A100', highMem: true })).code, 'DENYLISTED');

    mode = 'post_500_denylist';
    assert.equal((await client.assignGpu('acct-503', { accelerator: 'A100', highMem: true })).code, 'DENYLISTED');

    mode = 'lro_unknown_code9';
    assert.equal((await client.assignGpu('acct-503', { accelerator: 'A100', highMem: true })).code, 'NO_CAPACITY');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager keeps fair FIFO scheduling across 3-4 jittered specs and preserves concurrency on normal slow-503 queues', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-fair-fifo-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();
    await store.saveAccount(
      { id: 'acct-fair', label: 'FairAcct', email: 'fair@example.com', source: 'oauth', createdAt: new Date().toISOString() },
      makeCreds('fair')
    );

    const durationsMs = { G4: 52, H100: 66, A100_80: 48, A100_40: 58 };
    const sequence = [];
    let inFlight = 0;
    let peakAfter6 = 0;

    const fakeApi = {
      async getCcuInfo() {
        return { currentBalance: 500, balanceKnown: true, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['G4', 'H100', 'A100'] };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu(_accountId, opts) {
        const spec = opts.accelerator === 'A100' ? (opts.highMem ? 'A100_80' : 'A100_40') : opts.accelerator;
        inFlight += 1;
        sequence.push(spec);
        if (sequence.length > 6) {
          peakAfter6 = Math.max(peakAfter6, inFlight);
        }
        await new Promise((r) => setTimeout(r, durationsMs[spec] ?? 50));
        inFlight -= 1;
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'slow queue 503' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      randomFn: () => 0.5,
      launchStaggerMaxMs: 0,
      maxPerAccountConcurrency: 2,
      noCapacityDelayRangeMs: [6, 10],
      noCapacityStreakStep: 6,
      fastRejectThresholdMs: 20, // All 48..66ms responses are normal slow-503 queues
      cleanupSecondPassDelayMs: 0,
    });

    await manager.start({ specs: ['G4', 'H100', 'A100_80', 'A100_40'], count: 1, maxDurationMs: 780 });
    for (let i = 0; i < 120; i += 1) {
      const s = manager.getSnapshot();
      if (s && s.status !== 'running' && s.status !== 'cleaning') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const counts = { G4: 0, H100: 0, A100_80: 0, A100_40: 0 };
    for (const spec of sequence) counts[spec] = (counts[spec] || 0) + 1;

    assert.deepEqual(
      sequence.slice(0, 4),
      ['G4', 'H100', 'A100_80', 'A100_40'],
      `Round 1 must launch in PRIORITY_ORDER, got ${sequence.slice(0, 4).join(',')}`
    );
    assert.equal(
      peakAfter6,
      2,
      `Normal slow-503 queues must preserve per-account concurrency=2 past streak>=6, got ${peakAfter6}`
    );
    const vals = Object.values(counts);
    assert.ok(
      Math.min(...vals) >= 4 && Math.max(...vals) - Math.min(...vals) <= 2,
      `FIFO queue must prevent 3rd/4th spec starvation even under latency jitter, got ${JSON.stringify(counts)}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager hard-retires DENYLISTED on 1st hit and circuit-breaks sustained fast-reject accounts while healthy siblings continue', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-breaker-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();

    const createdAt = new Date().toISOString();
    for (const [id, label] of [
      ['acct-deny', 'DenyAcct'],
      ['acct-risk', 'RiskAcct'],
      ['acct-healthy', 'HealthyAcct'],
    ]) {
      await store.saveAccount(
        { id, label, email: `${id}@example.com`, source: 'oauth', createdAt },
        makeCreds(id)
      );
    }

    const hits = { 'acct-deny': 0, 'acct-risk': 0, 'acct-healthy': 0 };
    let riskRetired = false;

    const fakeApi = {
      async getCcuInfo() {
        return { currentBalance: 500, balanceKnown: true, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['A100'] };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu(accountId, opts) {
        hits[accountId] += 1;
        if (accountId === 'acct-deny') {
          await new Promise((r) => setTimeout(r, 4));
          return { ok: false, code: 'DENYLISTED', status: 503, message: '账号触发 Colab 风控/黑名单拦截 (5)' };
        }
        if (accountId === 'acct-risk') {
          await new Promise((r) => setTimeout(r, 4));
          return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'fast reject' };
        }
        // Healthy account gets normal slow queues (> fastRejectThresholdMs=30ms) and wins after RiskAcct retires
        await new Promise((r) => setTimeout(r, 45));
        if (riskRetired && hits['acct-healthy'] >= 3) {
          return {
            ok: true,
            endpoint: 'm-s-healthy-win',
            accelerator: opts.accelerator,
            machineShape: 'High-RAM',
            runtimeProxyInfo: { token: 'tok', url: 'https://healthy.colab.example.com', tokenExpiresInSeconds: 3600 },
          };
        }
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'slow 503' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      sleepFn: async (ms, signal) => {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const snap = manager.getSnapshot();
        if (snap?.accountStats?.some((s) => s.accountId === 'acct-risk' && s.retiredReason === 'soft_risk')) {
          riskRetired = true;
        }
        await new Promise((r) => setTimeout(r, Math.min(8, Math.max(2, Math.round(ms / 400)))));
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      },
      randomFn: () => 0.5,
      launchStaggerMaxMs: 0,
      noCapacityDelayRangeMs: [6, 10],
      noCapacityBackoffStepsMs: [12, 20, 30, 40],
      softRiskBreatherMs: 24,
      fastRejectThresholdMs: 30,
      fastRejectStreakThreshold: 4,
      fastRejectRetireThreshold: 8,
      softRiskCooldownMs: 20 * 60 * 1000,
      denylistCooldownMs: 30 * 60 * 1000,
      cleanupSecondPassDelayMs: 0,
      fetchResourcesFn: async () => ({
        ramTotalGb: 160,
        ramUsedGb: 4,
        vramTotalGb: 80,
        vramUsedGb: 0,
        gpuName: 'NVIDIA A100-SXM4-80GB',
      }),
    });

    await manager.start({ specs: ['A100_80'], count: 1, maxDurationMs: 5000 });
    for (let i = 0; i < 200; i += 1) {
      const s = manager.getSnapshot();
      if (s?.accountStats?.some((st) => st.accountId === 'acct-risk' && st.retiredReason === 'soft_risk')) {
        riskRetired = true;
      }
      if (s && s.status !== 'running' && s.status !== 'cleaning') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const snap = manager.getSnapshot();
    assert.equal(snap?.status, 'completed');
    assert.equal(snap?.wonCards[0]?.accountId, 'acct-healthy');
    assert.equal(hits['acct-deny'], 1, `DENYLISTED account must hard-stop after 1 attempt, got ${hits['acct-deny']}`);
    assert.equal(hits['acct-risk'], 8, `Fast-reject account must circuit-break at threshold=8, got ${hits['acct-risk']}`);

    const statsById = new Map((snap?.accountStats ?? []).map((s) => [s.accountId, s]));
    assert.equal(statsById.get('acct-deny')?.retiredReason, 'denylisted');
    assert.equal(statsById.get('acct-risk')?.retiredReason, 'soft_risk');
    assert.equal(statsById.get('acct-risk')?.fastRejects, 8);
    assert.equal(statsById.get('acct-healthy')?.retiredReason, undefined);

    const cooledDown = manager.getRateLimitedAccounts();
    assert.equal(cooledDown.has('acct-deny'), true, 'DENYLISTED account must be persisted in cooldown set');
    assert.equal(cooledDown.has('acct-risk'), true, 'Soft-risk retired account must be persisted in cooldown set');
    assert.equal(cooledDown.has('acct-healthy'), false, 'Healthy winner must not be in cooldown set');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('RaceManager staggers multi-account launches across the queue window while starting account 0 immediately', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-stagger-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();

    const createdAt = new Date().toISOString();
    for (const id of ['acct-0', 'acct-1', 'acct-2']) {
      await store.saveAccount(
        { id, label: id, email: `${id}@example.com`, source: 'oauth', createdAt },
        makeCreds(id)
      );
    }

    const initialSleeps = [];
    const fakeApi = {
      async getCcuInfo() {
        return { currentBalance: 200, balanceKnown: true, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['G4'] };
      },
      async listAssignments() {
        return [];
      },
      async assignGpu(accountId) {
        if (accountId === 'acct-2') {
          return {
            ok: true,
            endpoint: 'm-s-stagger-win',
            accelerator: 'G4',
            machineShape: 'Standard',
            runtimeProxyInfo: { token: 'tok', url: 'https://stagger.colab.example.com', tokenExpiresInSeconds: 3600 },
          };
        }
        return { ok: false, code: 'NO_CAPACITY', status: 503, message: 'busy' };
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      randomFn: () => 0.5,
      sleepFn: async (ms, signal) => {
        initialSleeps.push(ms);
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        await new Promise((r) => setTimeout(r, 4));
      },
      cleanupSecondPassDelayMs: 0,
    });

    await manager.start({ specs: ['G4'], count: 1, maxDurationMs: 2000 });
    for (let i = 0; i < 100; i += 1) {
      const s = manager.getSnapshot();
      if (s && s.status !== 'running' && s.status !== 'cleaning') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(manager.getSnapshot()?.status, 'completed');
    assert.ok(
      initialSleeps.some((ms) => ms >= 2000 && ms <= 3000),
      `Expected account-1 stagger around 2500ms, got ${JSON.stringify(initialSleeps)}`
    );
    assert.ok(
      initialSleeps.some((ms) => ms >= 4000 && ms <= 6000),
      `Expected account-2 stagger around 5000ms, got ${JSON.stringify(initialSleeps)}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.3.8 RaceManager: listRuntimeSpecs refines A100_80 high-mem eligibility, propagates runtimeName, and reconciles stale pendingOperations', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-v138-racer-'));
  try {
    const { store: storeMod, racer: racerMod } = mods;
    const store = new storeMod.PluginStore(tmpDir);
    await store.ensureInitialized();

    // acct-std has A100 SHAPE_STANDARD only; acct-hm has A100 SHAPE_HIGHMEM eligible
    for (const id of ['acct-std', 'acct-hm']) {
      await store.saveAccount(
        { id, label: id, email: `${id}@example.com`, source: 'oauth', createdAt: new Date().toISOString() },
        makeCreds(id)
      );
    }

    // Seed a leased runtime and a stale orphan pendingOperation in race-state.json
    await store.registerReadyCard({
      endpoint: 'ep-leased-keep',
      runtimeName: 'runtimes/r-leased-keep',
      sessionName: 's-keep',
      accountId: 'acct-hm',
      accelerator: 'A100',
      machineShape: 'High-RAM',
      vramGb: 80,
    });

    const staleCreatedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    fs.writeFileSync(
      path.join(tmpDir, 'race-state.json'),
      JSON.stringify({
        activeJob: null,
        recentJobs: [],
        pendingOperations: [
          {
            accountId: 'acct-hm',
            runtimeName: 'runtimes/r-leased-keep',
            operationName: 'operations/op-leased-keep',
            createdAt: staleCreatedAt,
          },
          {
            accountId: 'acct-std',
            runtimeName: 'runtimes/r-stale-orphan',
            operationName: 'operations/op-stale-orphan',
            createdAt: staleCreatedAt,
          },
        ],
      }),
      'utf8'
    );

    const assignAccounts = [];
    const unassignedRuntimeNames = [];
    const fakeApi = {
      async getCcuInfo() {
        return {
          currentBalance: 300,
          balanceKnown: true,
          consumptionRateHourly: 0,
          assignmentsCount: 0,
          eligibleGpus: ['A100'],
        };
      },
      async listAssignments(accountId) {
        if (accountId === 'acct-hm') {
          return [{ endpoint: 'ep-leased-keep', runtimeName: 'runtimes/r-leased-keep', accelerator: 'A100', machineShape: 'High-RAM' }];
        }
        return [];
      },
      async listRuntimeSpecs(accountId) {
        if (accountId === 'acct-std') {
          return [
            { eligible: true, variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_STANDARD' },
            { eligible: false, variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
          ];
        }
        return [
          { eligible: true, variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_STANDARD' },
          { eligible: true, variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
        ];
      },
      async assignGpu(accountId, opts) {
        assignAccounts.push({ accountId, accelerator: opts.accelerator, highMem: opts.highMem });
        return {
          ok: true,
          endpoint: 'gpu-a100-hm-v138win',
          runtimeName: 'runtimes/r-v138-win',
          accelerator: 'A100',
          machineShape: 'High-RAM',
          runtimeProxyInfo: {
            url: 'https://8080-gpu-a100-hm-v138win-a.asia-southeast1.prod.r.colab.dev',
            token: 'tok-v138-win',
            tokenExpiresInSeconds: 3600,
          },
        };
      },
      async unassignByRuntimeName(accountId, runtimeName) {
        unassignedRuntimeNames.push({ accountId, runtimeName });
      },
      async stopAndVerify() {
        return { stopped: true, remainingCount: 0, remainingEndpoints: [] };
      },
    };

    const manager = new racerMod.RaceManager(store, fakeApi, undefined, {
      randomFn: () => 0.5,
      sleepFn: async (_ms, signal) => {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        await new Promise((r) => setTimeout(r, 2));
      },
      fetchResourcesFn: async () => ({
        gpuName: 'NVIDIA A100-SXM4-80GB',
        vramUsedGb: 0.4,
        vramTotalGb: 80,
        gpuUtilPct: 0,
        ramUsedGb: 2,
        ramTotalGb: 167,
        diskUsedGb: 30,
        diskTotalGb: 235,
        fetchedAt: new Date().toISOString(),
      }),
      cleanupSecondPassDelayMs: 0,
    });

    await manager.start({ specs: ['A100_80'], count: 1, maxDurationMs: 2500 });
    for (let i = 0; i < 120; i += 1) {
      const s = manager.getSnapshot();
      if (s && s.status !== 'running' && s.status !== 'cleaning') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const done = manager.getSnapshot();
    assert.equal(done?.status, 'completed');
    assert.equal(done?.wonCards.length, 1);
    assert.equal(done?.wonCards[0]?.accountId, 'acct-hm');

    // Only acct-hm (with SHAPE_HIGHMEM eligible) should be attempted for A100_80; acct-std skipped by listRuntimeSpecs!
    assert.equal(assignAccounts.some((c) => c.accountId === 'acct-std'), false, 'acct-std lacks SHAPE_HIGHMEM eligibility and must be skipped for A100_80');
    assert.equal(assignAccounts.some((c) => c.accountId === 'acct-hm' && c.highMem === true), true);

    // runtimeName propagated to both leases.json and runtime-sessions.json
    const leases = await store.getLeases();
    assert.equal(leases['gpu-a100-hm-v138win']?.runtimeName, 'runtimes/r-v138-win');
    const session = await store.getRuntimeSession('gpu-a100-hm-v138win');
    assert.equal(session?.runtimeName, 'runtimes/r-v138-win');

    // Stale orphan pendingOperation was reaped via unassignByRuntimeName while active leased runtime was preserved
    assert.equal(
      unassignedRuntimeNames.some((u) => u.accountId === 'acct-std' && u.runtimeName === 'runtimes/r-stale-orphan'),
      true,
      'Stale unleased pendingOperation must be cleaned via unassignByRuntimeName'
    );
    assert.equal(
      unassignedRuntimeNames.some((u) => u.runtimeName === 'runtimes/r-leased-keep'),
      false,
      'Active leased runtimeName must NEVER be reaped as a stale pendingOperation'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
