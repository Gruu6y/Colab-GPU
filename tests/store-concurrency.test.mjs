import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let sharedBuildDir = '';
let storeMod = null;
let ledgerMod = null;
let legacyMod = null;
let fileLockMod = null;

test.before(async () => {
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-store-conc-build-'));
  const specs = [
    { src: 'src/server/state/store.ts', out: 'store.mjs' },
    { src: 'src/server/state/balance-ledger.ts', out: 'balance-ledger.mjs' },
    { src: 'src/server/state/legacy-sync.ts', out: 'legacy-sync.mjs' },
    { src: 'src/server/state/file-lock.ts', out: 'file-lock.mjs' },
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
  }
  storeMod = await import(pathToFileURL(path.join(sharedBuildDir, 'store.mjs')).href);
  ledgerMod = await import(pathToFileURL(path.join(sharedBuildDir, 'balance-ledger.mjs')).href);
  legacyMod = await import(pathToFileURL(path.join(sharedBuildDir, 'legacy-sync.mjs')).href);
  fileLockMod = await import(pathToFileURL(path.join(sharedBuildDir, 'file-lock.mjs')).href);
});

test.after(() => {
  if (sharedBuildDir) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true });
  }
});

test('PluginStore domain locks prevent lost updates under concurrent Promise.all writes for leases, tasks, config, and ledger', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-conc-locks-'));
  try {
    const store = new storeMod.PluginStore(tmpData);
    await store.ensureInitialized();

    // 1. Concurrent leases RMW (20 parallel registrations + updates) -> zero lost updates
    const leaseCount = 20;
    await Promise.all(
      Array.from({ length: leaseCount }, (_, i) =>
        store.registerReadyCard({
          endpoint: `ep-conc-${i}`,
          sessionName: `sess-${i}`,
          accountId: i % 2 === 0 ? 'acct-a' : 'acct-b',
          accelerator: 'G4',
          machineShape: 'Standard',
          vramGb: 96,
        })
      )
    );
    const leases = await store.getLeases();
    assert.equal(Object.keys(leases).length, leaseCount, 'All 20 concurrent lease writes must persist');

    // Concurrent snooze updates on distinct endpoints -> zero lost updates
    await Promise.all(
      Array.from({ length: leaseCount }, (_, i) => store.setLeaseSnooze(`ep-conc-${i}`, 30))
    );
    const snoozedLeases = await store.getLeases();
    for (let i = 0; i < leaseCount; i += 1) {
      assert.ok(snoozedLeases[`ep-conc-${i}`]?.snoozeUntil, `ep-conc-${i} snoozeUntil must persist`);
    }

    // 2. Concurrent tasks RMW (20 parallel upserts + updates) -> zero lost updates
    const taskCount = 20;
    await Promise.all(
      Array.from({ length: taskCount }, (_, i) =>
        store.upsertTask({
          id: `task-conc-${i}`,
          title: `并发任务 ${i}`,
          status: 'running',
          estimatedMinutes: 30 + i,
          progress: i * 4,
        })
      )
    );
    const tasksAfterUpsert = await store.listTasks();
    assert.equal(tasksAfterUpsert.length, taskCount, 'All 20 concurrent task upserts must persist');

    await Promise.all(
      Array.from({ length: taskCount }, (_, i) =>
        store.updateTask(`task-conc-${i}`, {
          statusText: `updated-${i}`,
        })
      )
    );
    const tasksAfterUpdate = await store.listTasks();
    assert.equal(tasksAfterUpdate.length, taskCount);
    for (let i = 0; i < taskCount; i += 1) {
      const found = tasksAfterUpdate.find((t) => t.id === `task-conc-${i}`);
      assert.equal(found?.statusText, `updated-${i}`);
    }

    // 3. Concurrent config patches on orthogonal keys -> all fields preserved
    await Promise.all([
      store.updateConfig({ idleAlertMinutes: 25 }),
      store.updateConfig({ pollIntervalSec: 45 }),
      store.updateConfig({ proxyPoolStrategy: 'fastest' }),
      store.updateConfig({ defaultStrategy: 'economy' }),
    ]);
    const cfg = await store.getConfig();
    assert.equal(cfg.idleAlertMinutes, 25);
    assert.equal(cfg.pollIntervalSec, 45);
    assert.equal(cfg.proxyPoolStrategy, 'fastest');
    assert.equal(cfg.defaultStrategy, 'economy');

    // 4. Concurrent ledger writes across multiple accounts -> none lost
    const t0 = Date.parse('2026-11-01T00:00:00.000Z');
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        store.addManualBalanceBatch(`acct-ledger-${i}`, 100 + i * 10, new Date(t0).toISOString(), t0)
      )
    );
    for (let i = 0; i < 8; i += 1) {
      const sum = await store.getAccountExpiringBatch(`acct-ledger-${i}`, t0);
      assert.ok(sum, `acct-ledger-${i} batch must survive concurrent ledger writes`);
      assert.equal(sum.remainingCu, 100 + i * 10);
    }
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('claimReadyCard is atomic under concurrent contention: exactly one Agent wins and others get conflict errors', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-claim-atomic-'));
  try {
    const store = new storeMod.PluginStore(tmpData);
    await store.ensureInitialized();

    const ep = 'm-s-contested-gpu';
    await store.registerReadyCard({
      endpoint: ep,
      sessionName: 'ready-g4-race',
      accountId: 'acct-1',
      accelerator: 'G4',
      machineShape: 'Standard',
      vramGb: 96,
    });
    // Attach a snooze before claiming to verify claimReadyCard clears stale snoozeUntil
    await store.setLeaseSnooze(ep, 60);

    const contenders = Array.from({ length: 10 }, (_, i) => `agent-${i}`);
    const results = await Promise.allSettled(
      contenders.map((owner) => store.claimReadyCard(ep, owner, `job by ${owner}`))
    );

    const winners = results.filter((r) => r.status === 'fulfilled');
    const losers = results.filter((r) => r.status === 'rejected');

    assert.equal(winners.length, 1, 'Exactly one Agent must win atomic claimReadyCard');
    assert.equal(losers.length, 9, 'All remaining 9 contenders must receive conflict rejection');

    const winningLease = winners[0].value;
    assert.equal(winningLease.state, 'in_use');
    assert.equal(winningLease.snoozeUntil, undefined, 'claimReadyCard must clear stale snoozeUntil');
    assert.equal(winningLease.readySince, undefined, 'claimReadyCard must clear readySince');

    for (const loser of losers) {
      assert.match(loser.reason.message, new RegExp(`卡 ${ep} 已被 ${winningLease.owner} 认领`));
    }

    const persisted = (await store.getLeases())[ep];
    assert.equal(persisted.owner, winningLease.owner);
    assert.equal(persisted.state, 'in_use');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Lease lifecycle preserves readySince across snooze, clears snooze on transitions, and prunes missing leases safely', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ready-since-'));
  try {
    const store = new storeMod.PluginStore(tmpData);
    await store.ensureInitialized();

    const ep = 'm-s-ready-1';
    const reg = await store.registerReadyCard({
      endpoint: ep,
      sessionName: 'ready-a100-1',
      accountId: 'acct-a',
      accelerator: 'A100',
      machineShape: 'High-RAM',
      vramGb: 80,
    });
    assert.ok(reg.readySince, 'registerReadyCard must set readySince');
    const initialReadySince = reg.readySince;

    await new Promise((r) => setTimeout(r, 15));

    // Snoozing a ready card MUST NOT reset readySince
    const snoozed = await store.setLeaseSnooze(ep, 45);
    assert.ok(snoozed.snoozeUntil);
    assert.equal(snoozed.lease.readySince, initialReadySince, 'setLeaseSnooze must preserve readySince');

    await new Promise((r) => setTimeout(r, 15));

    // Clearing snooze MUST ALSO preserve readySince
    const unsnoozed = await store.setLeaseSnooze(ep, 0);
    assert.equal(unsnoozed.snoozeUntil, null);
    assert.equal(unsnoozed.lease.readySince, initialReadySince, 'clearing snooze must preserve readySince');

    // Re-snooze -> claimCard -> snoozeUntil cleared
    await store.setLeaseSnooze(ep, 30);
    const claimed = await store.claimCard(ep, 'worker-1', 'working');
    assert.equal(claimed.state, 'in_use');
    assert.equal(claimed.snoozeUntil, undefined, 'claimCard must clear stale snoozeUntil');
    assert.equal(claimed.readySince, undefined);

    // Snooze while in_use -> releaseCardToReady -> snoozeUntil cleared and fresh readySince set
    await store.setLeaseSnooze(ep, 60);
    await new Promise((r) => setTimeout(r, 15));
    const released = await store.releaseCardToReady(ep);
    assert.equal(released.state, 'ready');
    assert.equal(released.snoozeUntil, undefined, 'releaseCardToReady must clear stale snoozeUntil');
    assert.ok(released.readySince);
    assert.ok(Date.parse(released.readySince) > Date.parse(initialReadySince));

    // pruneMissingLeases removes only stale endpoints for target account
    await store.registerReadyCard({
      endpoint: 'm-s-alive-a',
      sessionName: 's-alive',
      accountId: 'acct-a',
      accelerator: 'L4',
      machineShape: 'Standard',
    });
    await store.registerReadyCard({
      endpoint: 'm-s-other-b',
      sessionName: 's-other',
      accountId: 'acct-b',
      accelerator: 'G4',
      machineShape: 'Standard',
    });

    const removedCount = await store.pruneMissingLeases('acct-a', new Set(['m-s-alive-a']));
    assert.equal(removedCount, 1);
    const remaining = await store.getLeases();
    assert.equal(remaining[ep], undefined);
    assert.ok(remaining['m-s-alive-a']);
    assert.ok(remaining['m-s-other-b'], 'Other account leases must not be pruned');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Task Pool preserves fine-grained progress on metadata-only stepUpdates, tracks startedAt, and rejects malformed estimatedFinishAt', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-task-edge-'));
  try {
    const store = new storeMod.PluginStore(tmpData);
    await store.ensureInitialized();

    // Reject malformed estimatedFinishAt on upsertTask
    await assert.rejects(
      () =>
        store.upsertTask({
          id: 'bad-eta-create',
          title: '非法时间测试',
          estimatedFinishAt: 'not-a-valid-iso-timestamp',
        }),
      /estimatedFinishAt 格式无效/
    );

    // Create queued task -> startedAt should be undefined until running
    const queued = await store.upsertTask({
      id: 't-prog',
      title: '精细进度保持测试',
      status: 'queued',
      estimatedMinutes: 60,
      steps: [
        { id: 's1', name: '准备数据', status: 'done', estMinutes: 10 },
        { id: 's2', name: '模型推理', status: 'running', estMinutes: 40 },
        { id: 's3', name: '打包上传', status: 'pending', estMinutes: 10 },
      ],
    });
    assert.equal(queued.startedAt, undefined);

    // Transition to running with explicit fine-grained progress=63 -> startedAt anchored
    const running = await store.updateTask('t-prog', { status: 'running', progress: 63 });
    assert.ok(running.startedAt, 'Transitioning to running must set startedAt');
    assert.equal(running.progress, 63);
    const firstStartedAt = running.startedAt;

    // Metadata-only stepUpdates (note/assignedGpu/estMinutes/name) MUST NOT regress progress from 63 to coarse 47!
    const noteOnly = await store.updateTask('t-prog', {
      statusText: '帧 630/1000',
      stepUpdates: [{ id: 's2', note: '630/1000', assignedGpu: 'G4 96G', estMinutes: 25 }],
    });
    assert.equal(noteOnly.progress, 63, 'Note-only stepUpdates must not overwrite fine-grained progress');
    assert.equal(noteOnly.steps[1].note, '630/1000');
    assert.equal(noteOnly.steps[1].assignedGpu, 'G4 96G');
    assert.equal(noteOnly.steps[1].estMinutes, 25);
    assert.equal(noteOnly.startedAt, firstStartedAt, 'startedAt must stay immutable once set');

    // Passing the SAME step status ('running' -> 'running') with note update MUST STILL preserve progress=63!
    const sameStatus = await store.updateTask('t-prog', {
      stepUpdates: [{ id: 's2', status: 'running', note: '700/1000' }],
    });
    assert.equal(sameStatus.progress, 63, 'Unchanged step status must not regress progress');

    // Actually changing step status ('running' -> 'done') DOES recompute progress: (2 done / 3) = 67%
    const stepDone = await store.updateTask('t-prog', {
      stepUpdates: [{ id: 's2', status: 'done', note: '完成' }],
    });
    assert.equal(stepDone.progress, 67);

    // Reject malformed estimatedFinishAt on updateTask
    await assert.rejects(
      () => store.updateTask('t-prog', { estimatedFinishAt: 'tomorrow-ish' }),
      /estimatedFinishAt 格式无效/
    );

    // Valid ISO estimatedFinishAt succeeds and normalizes
    const validIso = '2026-12-05T08:30:00+08:00';
    const revised = await store.updateTask('t-prog', { estimatedFinishAt: validIso });
    assert.equal(revised.estimatedFinishAt, new Date(validIso).toISOString());
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('PluginStore.updateConfig validates proxyUrl and proxyPool strictly without leaking credentials', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-cfg-val-'));
  try {
    const store = new storeMod.PluginStore(tmpData);
    await store.ensureInitialized();

    await assert.rejects(
      () => store.updateConfig({ proxyUrl: '127.0.0.1:7897' }),
      /协议|http:\/\//
    );
    await assert.rejects(
      () => store.updateConfig({ proxyUrl: 'socks5://127.0.0.1:1080' }),
      /不支持/
    );
    await assert.rejects(
      () =>
        store.updateConfig({
          proxyPool: [{ id: 'bad', name: '', url: 'socks5://alice:supersecret@10.0.0.1:1080', enabled: true }],
        }),
      (err) => {
        assert.match(err.message, /无效/);
        assert.ok(!err.message.includes('alice'));
        assert.ok(!err.message.includes('supersecret'));
        return true;
      }
    );

    const saved = await store.updateConfig({
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7897/',
      proxyPoolStrategy: 'round_robin',
      proxyPool: [
        { id: 'p1', name: 'Node A', url: 'http://127.0.0.1:8001/', enabled: true },
        { id: 'p2', name: 'Node B', url: 'https://127.0.0.1:8002', enabled: true },
      ],
    });
    assert.equal(saved.proxyUrl, 'http://127.0.0.1:7897');
    assert.equal(saved.proxyPoolStrategy, 'round_robin');
    assert.equal(saved.proxyPool.length, 2);
    assert.equal(saved.proxyPool[0].url, 'http://127.0.0.1:8001');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Balance ledger guards against single zero-balance API glitch and unknown balance, and supports manual credit batches', async () => {
  const { applyBalanceObservation, addManualCreditBatch, summarizeExpiringBatch, BATCH_TTL_MS } = ledgerMod;

  const dayMs = 86_400_000;
  const t0 = Date.parse('2026-10-01T00:00:00.000Z');

  // Seed baseline 500 -> refill +200 => 700 CU with 1 batch of 200 CU
  const r0 = applyBalanceObservation(undefined, 500, t0).next;
  const r1 = applyBalanceObservation(r0, 700, t0 + dayMs).next;
  assert.equal(r1.batches.length, 1);
  assert.equal(r1.batches[0].remainingCu, 200);

  // 1. balanceKnown: false preserves balance and batches untouched
  const rUnknown = applyBalanceObservation(r1, 0, t0 + 2 * dayMs, { balanceKnown: false });
  assert.equal(rUnknown.next.lastBalance, 700);
  assert.equal(rUnknown.next.batches.length, 1);
  assert.equal(rUnknown.next.batches[0].remainingCu, 200);

  // 2. Single anomalous 0 CU glitch from 700 CU preserves batch history and increments consecutiveZeroCount
  const rGlitch = applyBalanceObservation(r1, 0, t0 + 3 * dayMs);
  assert.equal(rGlitch.next.lastBalance, 700, 'Single 0-balance glitch must preserve lastBalance');
  assert.equal(rGlitch.next.batches.length, 1, 'Single 0-balance glitch must preserve 90-day batch history');
  assert.equal(rGlitch.next.batches[0].remainingCu, 200);
  assert.equal(rGlitch.next.consecutiveZeroCount, 1);

  // 3. Recovery to 690 CU clears consecutiveZeroCount and deducts only the real 10 CU delta
  const rRecovered = applyBalanceObservation(rGlitch.next, 690, t0 + 4 * dayMs);
  assert.equal(rRecovered.next.lastBalance, 690);
  assert.equal(rRecovered.next.consecutiveZeroCount, undefined);
  assert.equal(rRecovered.next.batches[0].remainingCu, 190);

  // 4. Two consecutive 0 CU observations confirm real depletion and wipe batches
  const rZero1 = applyBalanceObservation(rRecovered.next, 0, t0 + 5 * dayMs);
  assert.equal(rZero1.next.batches.length, 1);
  assert.equal(rZero1.next.consecutiveZeroCount, 1);
  const rZero2 = applyBalanceObservation(rZero1.next, 0, t0 + 6 * dayMs);
  assert.equal(rZero2.next.lastBalance, 0);
  assert.equal(rZero2.next.batches.length, 0);
  assert.equal(rZero2.next.consecutiveZeroCount, undefined);

  // 5. addManualCreditBatch validates inputs and records batch cleanly
  assert.throws(() => addManualCreditBatch(undefined, 0, undefined, t0), /大于 0/);
  assert.throws(() => addManualCreditBatch(undefined, 100, 'not-a-date', t0), /grantedAt 格式无效/);
  assert.throws(
    () => addManualCreditBatch(undefined, 100, new Date(t0 - BATCH_TTL_MS - 1000).toISOString(), t0),
    /已超过 90 天/
  );

  const manual = addManualCreditBatch(undefined, 350, new Date(t0 - 10 * dayMs).toISOString(), t0);
  assert.equal(manual.batch.initialCu, 350);
  assert.equal(manual.next.batches.length, 1);
  const sum = summarizeExpiringBatch(manual.next, t0);
  assert.equal(sum.remainingCu, 350);
  assert.equal(sum.daysLeft, 80);
});

test('importLegacyAccount preserves existing tierTag and note on re-import', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-legacy-reimport-'));
  const dataDir = path.join(tmpDir, 'data');
  const legacyDir = path.join(tmpDir, 'cinema-acct');
  try {
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, 'adc_credentials.json'),
      JSON.stringify({
        type: 'authorized_user',
        client_id: 'cid',
        client_secret: 'csec',
        refresh_token: 'rtok-v1',
      }),
      'utf8'
    );

    const store = new storeMod.PluginStore(dataDir);
    const fakeAuth = {
      async getAccessToken() {
        throw new Error('offline in test');
      },
      async fetchUserEmail() {
        return null;
      },
    };

    const first = await legacyMod.importLegacyAccount(store, fakeAuth, {
      dirPath: legacyDir,
      label: 'Cinema Main',
      note: '主力号',
    });
    await store.updateAccountMeta(first.id, { tierTag: 'Pro+' });

    // Re-import without note/label -> MUST preserve existing note and tierTag
    const reimported = await legacyMod.importLegacyAccount(store, fakeAuth, {
      dirPath: legacyDir,
    });
    assert.equal(reimported.id, first.id);
    assert.equal(reimported.label, 'Cinema Main');
    assert.equal(reimported.note, '主力号');
    assert.equal(reimported.tierTag, 'Pro+');

    // Freezing and then re-importing fresh ADC credentials must clear frozen state while keeping note/tierTag
    const frozenMeta = await store.setAccountFrozen(first.id, true);
    assert.equal(frozenMeta?.frozen, true);
    assert.ok(frozenMeta?.frozenAt);
    const unfrozenByImport = await legacyMod.importLegacyAccount(store, fakeAuth, {
      dirPath: legacyDir,
    });
    assert.equal(unfrozenByImport.frozen, undefined);
    assert.equal(unfrozenByImport.frozenAt, undefined);
    assert.equal(unfrozenByImport.note, '主力号');
    assert.equal(unfrozenByImport.tierTag, 'Pro+');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('file-lock recovers stale dead-PID, expired-TTL, and aged empty lockfiles cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-filelock-'));
  try {
    const lockPath = path.join(tmpDir, 'locks', 'leases.lock');
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    // 1. Dead PID lockfile (even with far-future expiresAt)
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 99999999,
        token: 'dead-token',
        domain: 'leases',
        acquiredAt: new Date().toISOString(),
        expiresAt: Date.now() + 600_000,
      })
    );
    const deadResult = await fileLockMod.withFileLock(lockPath, 'leases', () => 'acquired-dead', {
      isPidAliveFn: () => false,
    });
    assert.equal(deadResult, 'acquired-dead');
    assert.equal(fs.existsSync(lockPath), false);

    // 2. Live PID but expired TTL
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'expired-token',
        domain: 'leases',
        acquiredAt: new Date(Date.now() - 30_000).toISOString(),
        expiresAt: Date.now() - 1_000,
      })
    );
    const expiredResult = fileLockMod.withFileLockSync(lockPath, 'leases', () => 'acquired-expired', {
      isPidAliveFn: () => true,
    });
    assert.equal(expiredResult, 'acquired-expired');
    assert.equal(fs.existsSync(lockPath), false);

    // 3. Empty partial lockfile past emptyGraceMs
    fs.writeFileSync(lockPath, '');
    const past = new Date(Date.now() - 5_000);
    fs.utimesSync(lockPath, past, past);
    const emptyResult = await fileLockMod.withFileLock(lockPath, 'leases', () => 'acquired-empty', {
      emptyGraceMs: 100,
    });
    assert.equal(emptyResult, 'acquired-empty');
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('claimReadyCard enforces 120s reservation by owner and allows claim after expiry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-reserve-'));
  try {
    const store = new storeMod.PluginStore(tmpDir);
    const now = Date.now();
    await store.registerReadyCard({
      endpoint: 'm-s-reserved-1',
      sessionName: 'colab-res-1',
      accountId: 'acc-1',
      accelerator: 'NVIDIA_H100',
      machineShape: 'Standard',
      vramGb: 80,
      reservedFor: 'session-alpha',
      reservedUntil: new Date(now + 120_000).toISOString(),
    });

    // Competing session cannot hijack within reservation window
    await assert.rejects(
      () => store.claimReadyCard('m-s-reserved-1', 'session-beta', 'hijack', undefined, now + 10_000),
      /预留中|reserved/i
    );

    // Original owner can claim cleanly and reservation metadata is cleared
    const claimed = await store.claimReadyCard(
      'm-s-reserved-1',
      'session-alpha',
      'owner claim',
      undefined,
      now + 10_000
    );
    assert.equal(claimed.state, 'in_use');
    assert.equal(claimed.owner, 'session-alpha');
    assert.equal(claimed.reservedFor, undefined);
    assert.equal(claimed.reservedUntil, undefined);

    // Another card whose reservation expired can be claimed by anyone
    await store.registerReadyCard({
      endpoint: 'm-s-reserved-2',
      sessionName: 'colab-res-2',
      accountId: 'acc-1',
      accelerator: 'NVIDIA_A100',
      machineShape: 'High-RAM',
      vramGb: 80,
      reservedFor: 'session-alpha',
      reservedUntil: new Date(now + 10_000).toISOString(),
    });
    const expiredClaim = await store.claimReadyCard(
      'm-s-reserved-2',
      'session-beta',
      'post-expiry',
      undefined,
      now + 20_000
    );
    assert.equal(expiredClaim.state, 'in_use');
    assert.equal(expiredClaim.owner, 'session-beta');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function runWorkerProcess(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

test('Real multi-process contention on claimReadyCard allows exactly one winner', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-multiproc-claim-'));
  try {
    const store = new storeMod.PluginStore(tmpDir);
    await store.registerReadyCard({
      endpoint: 'm-s-proc-race',
      sessionName: 'colab-proc-race',
      accountId: 'acc-1',
      accelerator: 'NVIDIA_A100',
      machineShape: 'High-RAM',
      vramGb: 80,
    });

    const storeUrl = pathToFileURL(path.join(sharedBuildDir, 'store.mjs')).href;
    const workerScript = `
      import { PluginStore } from ${JSON.stringify(storeUrl)};
      const store = new PluginStore(process.env.TEST_DATA_DIR);
      try {
        const entry = await store.claimReadyCard('m-s-proc-race', process.env.TEST_OWNER, 'proc-test');
        console.log(JSON.stringify({ won: true, owner: entry.owner }));
      } catch (err) {
        console.log(JSON.stringify({ won: false, error: err instanceof Error ? err.message : String(err) }));
      }
    `;

    const workers = Array.from({ length: 6 }, (_, idx) =>
      runWorkerProcess(workerScript, {
        TEST_DATA_DIR: tmpDir,
        TEST_OWNER: `proc-worker-${idx}`,
      })
    );
    const results = await Promise.all(workers);
    for (const r of results) {
      assert.equal(r.code, 0, `Worker failed unexpectedly: ${r.stderr}`);
    }
    const parsed = results.map((r) => JSON.parse(r.stdout));
    const winners = parsed.filter((p) => p.won);
    const losers = parsed.filter((p) => !p.won);
    assert.equal(winners.length, 1, `Expected 1 winner, got ${JSON.stringify(parsed)}`);
    assert.equal(losers.length, 5);
    assert.ok(losers.every((l) => /已被/.test(l.error)));

    const leases = await store.getLeases();
    assert.equal(leases['m-s-proc-race'].state, 'in_use');
    assert.equal(leases['m-s-proc-race'].owner, winners[0].owner);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Real multi-process parallel mutations on tasks, leases, and legacy sessions.json lose zero updates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-multiproc-write-'));
  const legacyDir = path.join(tmpDir, 'legacy');
  const sessionsPath = path.join(legacyDir, 'sessions.json');
  fs.mkdirSync(legacyDir, { recursive: true });
  try {
    const storeUrl = pathToFileURL(path.join(sharedBuildDir, 'store.mjs')).href;
    const legacyUrl = pathToFileURL(path.join(sharedBuildDir, 'legacy-sync.mjs')).href;
    const workerScript = `
      import { PluginStore } from ${JSON.stringify(storeUrl)};
      import { upsertLegacySession } from ${JSON.stringify(legacyUrl)};
      const store = new PluginStore(process.env.TEST_DATA_DIR);
      const id = process.env.WORKER_ID;
      await Promise.all([
        store.upsertTask({
          id: 'task-' + id,
          title: 'Task ' + id,
          sourceAgent: 'agent-' + id,
          summary: 'multi-proc test',
          status: 'running',
          statusText: 'step 1',
          estimatedMinutes: 15,
        }),
        store.registerReadyCard({
          endpoint: 'm-s-mp-' + id,
          sessionName: 'colab-mp-' + id,
          accountId: 'acc-' + id,
          accelerator: 'NVIDIA_L4',
          machineShape: 'Standard',
          vramGb: 24,
        }),
        Promise.resolve().then(() =>
          upsertLegacySession(process.env.TEST_SESSIONS_PATH, {
            name: 'colab-mp-' + id,
            token: 'tok-' + id,
            url: 'https://proxy.example/' + id,
            endpoint: 'm-s-mp-' + id,
            accelerator: 'NVIDIA_L4',
            machineShape: 'Standard',
          })
        ),
      ]);
      console.log('ok-' + id);
    `;

    const workers = Array.from({ length: 4 }, (_, idx) =>
      runWorkerProcess(workerScript, {
        TEST_DATA_DIR: tmpDir,
        TEST_SESSIONS_PATH: sessionsPath,
        WORKER_ID: String(idx),
      })
    );
    const results = await Promise.all(workers);
    for (const r of results) {
      assert.equal(r.code, 0, `Worker stderr: ${r.stderr}`);
    }

    const store = new storeMod.PluginStore(tmpDir);
    const tasks = await store.listTasks();
    const leases = await store.getLeases();
    const legacyMap = legacyMod.readLegacySessionMap(sessionsPath);
    assert.equal(tasks.length, 4);
    assert.equal(Object.keys(leases).length, 4);
    assert.equal(Object.keys(legacyMap).length, 4);
    for (let i = 0; i < 4; i += 1) {
      assert.ok(tasks.some((t) => t.id === `task-${i}`));
      assert.equal(leases[`m-s-mp-${i}`].sessionName, `colab-mp-${i}`);
      assert.equal(legacyMap[`m-s-mp-${i}`].name, `colab-mp-${i}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginStore setAccountFrozen persists cleanly under concurrency and removeAccount prunes account leases & ledger', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-freeze-rm-'));
  try {
    const store = new storeMod.PluginStore(tmpData);
    await store.ensureInitialized();

    const makeCreds = (tag) => ({
      type: 'authorized_user',
      client_id: 'cid',
      client_secret: 'csec',
      refresh_token: `rt-${tag}`,
    });

    await store.saveAccount(
      {
        id: 'acct-freeze',
        label: 'Freeze Me',
        email: 'freeze@example.com',
        source: 'oauth',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      makeCreds('freeze')
    );
    await store.saveAccount(
      {
        id: 'acct-keep',
        label: 'Keep Me',
        email: 'keep@example.com',
        source: 'oauth',
        createdAt: '2026-12-01T00:01:00.000Z',
      },
      makeCreds('keep')
    );

    // Concurrent freeze + metadata updates on same account must not lose either update
    await Promise.all([
      store.setAccountFrozen('acct-freeze', true),
      store.updateAccountMeta('acct-freeze', { note: '暂停使用', tierTag: 'Pro' }),
    ]);
    const loadedFrozen = await store.getAccountMeta('acct-freeze');
    assert.equal(loadedFrozen?.frozen, true);
    assert.ok(loadedFrozen?.frozenAt);
    assert.equal(loadedFrozen?.note, '暂停使用');
    assert.equal(loadedFrozen?.tierTag, 'Pro');

    // Unfreezing removes frozen and frozenAt while preserving metadata
    const loadedUnfrozen = await store.setAccountFrozen('acct-freeze', false);
    assert.equal(loadedUnfrozen?.frozen, undefined);
    assert.equal(loadedUnfrozen?.frozenAt, undefined);
    assert.equal(loadedUnfrozen?.note, '暂停使用');
    assert.equal(loadedUnfrozen?.tierTag, 'Pro');
    assert.equal(await store.setAccountFrozen('missing-acct', true), null);

    // removeAccount deletes directory, ledger entry, and all leases owned by that account without touching others
    await store.addManualBalanceBatch('acct-freeze', 200, '2026-12-01T00:00:00.000Z');
    await store.registerReadyCard({
      endpoint: 'ep-freeze-1',
      sessionName: 'sess-freeze',
      accountId: 'acct-freeze',
      accelerator: 'L4',
      machineShape: 'Standard',
    });
    await store.registerReadyCard({
      endpoint: 'ep-keep-1',
      sessionName: 'sess-keep',
      accountId: 'acct-keep',
      accelerator: 'G4',
      machineShape: 'Standard',
    });

    assert.equal(await store.removeAccount('acct-freeze'), true);
    assert.equal(await store.removeAccount('acct-freeze'), false);
    assert.equal(await store.getAccountMeta('acct-freeze'), null);
    assert.equal(await store.getAccountCredentials('acct-freeze'), null);
    assert.equal(await store.getAccountExpiringBatch('acct-freeze'), null);

    const remainingLeases = await store.getLeases();
    assert.equal(remainingLeases['ep-freeze-1'], undefined, 'Removed account leases must be pruned');
    assert.ok(remainingLeases['ep-keep-1'], 'Other account leases must remain intact');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Bug #1 & #4 regression: pruneMissingLeases eligibleUpdatedAt guard, async legacy session sync, and concurrent ensureInitialized', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-store-guards-'));
  const sessionsPath = path.join(tmpData, 'legacy', 'sessions.json');
  try {
    const store = new storeMod.PluginStore(tmpData);
    // 1. Concurrent ensureInitialized must not throw or leave corrupt JSON
    await Promise.all(Array.from({ length: 8 }, () => store.ensureInitialized()));

    // 2. pruneMissingLeases with eligibleUpdatedAt keeps leases created or updated after snapshot
    await store.registerReadyCard({
      endpoint: 'ep-old-stale',
      sessionName: 'old-s',
      accountId: 'acc-1',
      accelerator: 'L4',
      machineShape: 'Standard',
    });
    await store.registerReadyCard({
      endpoint: 'ep-updated-midpoll',
      sessionName: 'upd-s',
      accountId: 'acc-1',
      accelerator: 'L4',
      machineShape: 'Standard',
    });
    const preLeases = await store.getLeases();
    const eligibleUpdatedAt = {
      'ep-old-stale': preLeases['ep-old-stale'].updatedAt || preLeases['ep-old-stale'].createdAt || '',
      'ep-updated-midpoll':
        preLeases['ep-updated-midpoll'].updatedAt || preLeases['ep-updated-midpoll'].createdAt || '',
    };
    await new Promise((r) => setTimeout(r, 25));
    await store.registerReadyCard({
      endpoint: 'ep-new-race',
      sessionName: 'new-s',
      accountId: 'acc-1',
      accelerator: 'A100',
      machineShape: 'High-RAM',
    });
    await store.updateLease('ep-updated-midpoll', 'agent-1');
    const pruned = await store.pruneMissingLeases('acc-1', new Set(), { eligibleUpdatedAt });
    assert.equal(pruned, 1);
    const leasesAfter = await store.getLeases();
    assert.equal(leasesAfter['ep-old-stale'], undefined);
    assert.equal(leasesAfter['ep-new-race']?.state, 'ready');
    assert.equal(leasesAfter['ep-updated-midpoll']?.owner, 'agent-1');

    // 3. Concurrent async legacy session upserts and removals must preserve non-removed entries cleanly
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        legacyMod.upsertLegacySessionAsync(sessionsPath, {
          name: `async-s-${idx}`,
          token: `tok-${idx}`,
          url: `https://proxy.example/${idx}`,
          endpoint: `ep-async-${idx}`,
          accelerator: 'L4',
          machineShape: 'Standard',
        })
      )
    );
    await Promise.all([
      legacyMod.removeLegacySessionByEndpointAsync(sessionsPath, 'ep-async-1'),
      legacyMod.removeLegacySessionByEndpointAsync(sessionsPath, 'ep-async-3'),
    ]);
    const finalMap = legacyMod.readLegacySessionMap(sessionsPath);
    assert.equal(finalMap['ep-async-1'], undefined);
    assert.equal(finalMap['ep-async-3'], undefined);
    for (const idx of [0, 2, 4, 5, 6, 7]) {
      assert.equal(finalMap[`ep-async-${idx}`]?.name, `async-s-${idx}`);
    }
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('scanLegacyAccounts and importLegacyAccount discover and import standard gcloud ADC and legacy_credentials cleanly', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-gcloud-adc-'));
  const prevCloudSdkConfig = process.env.CLOUDSDK_CONFIG;
  const prevXdgConfigHome = process.env.XDG_CONFIG_HOME;
  try {
    delete process.env.CLOUDSDK_CONFIG;
    delete process.env.XDG_CONFIG_HOME;

    const gcloudDir = path.join(tmpHome, '.config', 'gcloud');
    const colabCliDir = path.join(tmpHome, '.config', 'colab-cli');
    const legacyAliceDir = path.join(gcloudDir, 'legacy_credentials', 'alice@example.com');
    const legacyDupDir = path.join(gcloudDir, 'legacy_credentials', 'primary@example.com');
    const legacySvcDir = path.join(gcloudDir, 'legacy_credentials', 'svc@example.iam.gserviceaccount.com');
    fs.mkdirSync(gcloudDir, { recursive: true });
    fs.mkdirSync(colabCliDir, { recursive: true });
    fs.mkdirSync(legacyAliceDir, { recursive: true });
    fs.mkdirSync(legacyDupDir, { recursive: true });
    fs.mkdirSync(legacySvcDir, { recursive: true });

    // 1. Primary gcloud ADC linked to ~/.config/colab-cli/sessions.json
    fs.writeFileSync(
      path.join(gcloudDir, 'application_default_credentials.json'),
      JSON.stringify({
        type: 'authorized_user',
        client_id: 'cid-gcloud-main',
        client_secret: 'csec-gcloud-main',
        refresh_token: 'rtok-gcloud-primary',
        quota_project_id: 'gen-lang-client-123456',
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(colabCliDir, 'sessions.json'),
      JSON.stringify({
        'g4-work': {
          name: 'g4-work',
          endpoint: 'gpu-g4-s-example',
          accelerator: 'G4',
        },
      }),
      'utf8'
    );

    // 2. Duplicate refresh_token in legacy_credentials -> must be deduplicated
    fs.writeFileSync(
      path.join(legacyDupDir, 'adc.json'),
      JSON.stringify({
        account: 'primary@example.com',
        type: 'authorized_user',
        client_id: 'cid-gcloud-main',
        client_secret: 'csec-gcloud-main',
        refresh_token: 'rtok-gcloud-primary',
      }),
      'utf8'
    );

    // 3. Second distinct account under legacy_credentials
    fs.writeFileSync(
      path.join(legacyAliceDir, 'adc.json'),
      JSON.stringify({
        account: 'alice@example.com',
        type: 'authorized_user',
        client_id: 'cid-alice',
        client_secret: 'csec-alice',
        refresh_token: 'rtok-alice-distinct',
      }),
      'utf8'
    );

    // 4. Non-authorized_user service account credential -> must be skipped
    fs.writeFileSync(
      path.join(legacySvcDir, 'adc.json'),
      JSON.stringify({
        type: 'service_account',
        client_email: 'svc@example.iam.gserviceaccount.com',
        private_key: 'fake',
      }),
      'utf8'
    );

    const store = new storeMod.PluginStore(path.join(tmpHome, 'plugin_data'));
    const discovered = legacyMod.scanLegacyAccounts([], tmpHome);
    assert.equal(discovered.length, 2);

    const mainCand = discovered.find((d) => d.adcPath.endsWith('application_default_credentials.json'));
    const aliceCand = discovered.find((d) => d.idHint === 'alice@example.com');
    assert.ok(mainCand, 'Expected main gcloud application_default_credentials.json candidate');
    assert.equal(mainCand.idHint, 'gcloud-adc (gen-lang-client-123456)');
    assert.deepEqual(mainCand.activeSessionNames, ['g4-work']);
    assert.equal(mainCand.sessionsPath, path.join(colabCliDir, 'sessions.json'));

    assert.ok(aliceCand, 'Expected secondary legacy_credentials/alice@example.com/adc.json candidate');
    assert.equal(aliceCand.alreadyImported, false);

    // Import primary gcloud ADC and verify email resolution upgrades generic gcloud-adc label
    const fakeOnlineAuth = {
      async getAccessToken() {
        return 'fake-access-token';
      },
      async fetchUserEmail() {
        return 'primary@example.com';
      },
    };
    const importedMain = await legacyMod.importLegacyAccount(store, fakeOnlineAuth, {
      dirPath: mainCand.dirPath,
      homeDir: tmpHome,
    });
    assert.equal(importedMain.email, 'primary@example.com');
    assert.equal(importedMain.label, 'primary@example.com');
    assert.equal(importedMain.legacySessionsPath, path.join(colabCliDir, 'sessions.json'));
    const mainCreds = await store.getAccountCredentials(importedMain.id);
    assert.equal(mainCreds?.quota_project_id, 'gen-lang-client-123456');

    // Import secondary account offline and verify distinct account ID & email hint
    const fakeOfflineAuth = {
      async getAccessToken() {
        throw new Error('offline');
      },
      async fetchUserEmail() {
        return null;
      },
    };
    const importedAlice = await legacyMod.importLegacyAccount(store, fakeOfflineAuth, {
      dirPath: aliceCand.dirPath,
      homeDir: tmpHome,
    });
    assert.notEqual(importedAlice.id, importedMain.id);
    assert.equal(importedAlice.email, 'alice@example.com');

    const rescanned = legacyMod.scanLegacyAccounts(await store.listAccounts(), tmpHome);
    assert.equal(rescanned.every((d) => d.alreadyImported), true);
  } finally {
    if (prevCloudSdkConfig === undefined) delete process.env.CLOUDSDK_CONFIG;
    else process.env.CLOUDSDK_CONFIG = prevCloudSdkConfig;
    if (prevXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdgConfigHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
