import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let sharedBuildDir = '';
let tempDataRoot = '';
let storeMod = null;
let fileLockMod = null;
let proxyPoolMod = null;
let schedulerMod = null;

test.before(async () => {
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-perf-bench-build-'));
  tempDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perf-bench-data-'));

  const specs = [
    { src: 'src/server/state/store.ts', out: 'store.mjs' },
    { src: 'src/server/state/file-lock.ts', out: 'file-lock.mjs' },
    { src: 'src/server/net/proxy-pool.ts', out: 'proxy-pool.mjs' },
    { src: 'src/ui/lib/scheduler.ts', out: 'scheduler.mjs' },
  ];

  await Promise.all(
    specs.map((spec) =>
      esbuild.build({
        entryPoints: [path.join(repoRoot, spec.src)],
        bundle: true,
        platform: 'node',
        format: 'esm',
        packages: 'external',
        outfile: path.join(sharedBuildDir, spec.out),
        logLevel: 'silent',
      })
    )
  );

  [storeMod, fileLockMod, proxyPoolMod, schedulerMod] = await Promise.all([
    import(pathToFileURL(path.join(sharedBuildDir, 'store.mjs')).href),
    import(pathToFileURL(path.join(sharedBuildDir, 'file-lock.mjs')).href),
    import(pathToFileURL(path.join(sharedBuildDir, 'proxy-pool.mjs')).href),
    import(pathToFileURL(path.join(sharedBuildDir, 'scheduler.mjs')).href),
  ]);
});

test.after(() => {
  if (sharedBuildDir) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true });
  }
  if (tempDataRoot) {
    fs.rmSync(tempDataRoot, { recursive: true, force: true });
  }
});

test('Perf 1: PluginStore cached reads throughput & cross-mutation invalidation', async () => {
  const dataDir = path.join(tempDataRoot, 'store-bench');
  const store1 = new storeMod.PluginStore(dataDir);
  const store2 = new storeMod.PluginStore(dataDir);

  await store1.ensureInitialized();
  await store1.updateConfig({ proxyEnabled: false, pollIntervalSec: 30 });
  await store1.setLeaseKeepAlive('ep-bench-1', true, { accountId: 'acct-1' });
  const seededTask = await store1.upsertTask({
    id: 'task-bench-1',
    title: 'Benchmark Task',
    status: 'running',
    estimatedMinutes: 15,
  });

  // Warm the stat-validated cache
  await store1.getConfig();
  await store1.getLeases();
  await store1.listTasks();

  const iterations = 500;
  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) {
    await store1.getConfig();
    await store1.getLeases();
    await store1.listTasks();
  }
  const elapsedMs = performance.now() - t0;
  const totalReads = iterations * 3;
  const opsPerSec = Math.round((totalReads / elapsedMs) * 1000);
  console.log(
    `[perf] PluginStore cached reads: ${totalReads} ops (${iterations}x getConfig+getLeases+listTasks) in ${elapsedMs.toFixed(2)} ms (${opsPerSec} ops/sec)`
  );

  // Defensive clone isolation: mutating returned objects must not corrupt cache
  const cfgClone = await store1.getConfig();
  cfgClone.pollIntervalSec = 299;
  cfgClone.proxyPool.push({ id: 'mutated', name: 'mutated', url: 'http://127.0.0.1:1', enabled: true });
  const cfgCheck = await store1.getConfig();
  assert.equal(cfgCheck.pollIntervalSec, 30);
  assert.equal(cfgCheck.proxyPool.length, 0);

  const leasesClone = await store1.getLeases();
  leasesClone['ep-bench-1'].keepAliveEnabled = false;
  const leasesCheck = await store1.getLeases();
  assert.equal(leasesCheck['ep-bench-1']?.keepAliveEnabled, true);

  const tasksClone = await store1.listTasks();
  tasksClone[0].title = 'CORRUPTED';
  const tasksCheck = await store1.listTasks();
  assert.equal(tasksCheck[0]?.title, 'Benchmark Task');

  // Same-process immediate cache invalidation on mutation
  await store1.updateConfig({ pollIntervalSec: 45 });
  assert.equal((await store1.getConfig()).pollIntervalSec, 45);

  await store1.setLeaseKeepAlive('ep-bench-1', false, { accountId: 'acct-1' });
  assert.equal((await store1.getLeases())['ep-bench-1']?.keepAliveEnabled, false);

  await store1.updateTask(seededTask.id, { status: 'done', progress: 100 });
  assert.equal((await store1.listTasks())[0]?.status, 'done');

  // Cross-instance / external disk write cache invalidation
  await store2.updateConfig({ pollIntervalSec: 60 });
  assert.equal((await store1.getConfig()).pollIntervalSec, 60);

  await store2.setLeaseKeepAlive('ep-bench-2', true, { accountId: 'acct-2' });
  const afterCrossLease = await store1.getLeases();
  assert.equal(afterCrossLease['ep-bench-2']?.keepAliveEnabled, true);

  await store2.upsertTask({
    id: 'task-bench-2',
    title: 'External Process Task',
    status: 'queued',
    estimatedMinutes: 5,
  });
  const afterCrossTasks = await store1.listTasks();
  assert.equal(afterCrossTasks.length, 2);

  await store1.removeLease('ep-bench-2');
  assert.equal((await store1.getLeases())['ep-bench-2'], undefined);
  assert.ok(elapsedMs < 2000, `PluginStore cached reads too slow: ${elapsedMs.toFixed(2)} ms`);
});

test('Perf 2: withFileLock 40-way concurrent FIFO contention & rejection safety', async () => {
  const lockPath = path.join(tempDataRoot, 'fifo-40.lock');
  const order = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: 40 }, (_, idx) =>
      fileLockMod.withFileLock(lockPath, 'perf-fifo', async () => {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        order.push(idx);
        await Promise.resolve();
        inFlight -= 1;
        return idx;
      })
    )
  );
  const elapsedMs = performance.now() - t0;
  const opsPerSec = Math.round((40 / elapsedMs) * 1000);
  console.log(
    `[perf] withFileLock 40-way FIFO contention: 40 ops in ${elapsedMs.toFixed(2)} ms (${opsPerSec} ops/sec)`
  );

  assert.equal(maxInFlight, 1, 'Mutual exclusion violated');
  assert.deepEqual(
    order,
    Array.from({ length: 40 }, (_, i) => i),
    'In-process FIFO queue ordering must be preserved'
  );
  assert.ok(elapsedMs < 5000, `40-way withFileLock took too long: ${elapsedMs.toFixed(2)} ms`);

  // Verify rejection inside queue does not deadlock subsequent waiters
  const results = await Promise.allSettled([
    fileLockMod.withFileLock(lockPath, 'perf-fifo', async () => 'ok-1'),
    fileLockMod.withFileLock(lockPath, 'perf-fifo', async () => {
      throw new Error('intentional-lock-body-failure');
    }),
    fileLockMod.withFileLock(lockPath, 'perf-fifo', async () => 'ok-3'),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[2].status, 'fulfilled');
  assert.equal(results[2].value, 'ok-3');
});

test('Perf 3: ProxyPoolManager memoized selectNode + getEnabledNodeCount (10,000 ops)', () => {
  const ppm = new proxyPoolMod.ProxyPoolManager();
  const cfg = {
    proxyEnabled: true,
    proxyUrl: 'http://127.0.0.1:7897',
    proxyPoolStrategy: 'round_robin',
    proxyPool: Array.from({ length: 8 }, (_, i) => ({
      id: `node-${i}`,
      name: `Node ${i}`,
      url: `http://127.0.0.1:${7890 + i}`,
      enabled: true,
    })),
  };

  assert.equal(ppm.getEnabledNodeCount(cfg), 8);

  const iterations = 10_000;
  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) {
    const sel = ppm.selectNode(cfg);
    assert.ok(sel && sel.node.id.startsWith('node-'));
    const cnt = ppm.getEnabledNodeCount(cfg);
    if (cnt !== 8) {
      throw new Error(`Unexpected enabled count: ${cnt}`);
    }
  }
  const elapsedMs = performance.now() - t0;
  const totalOps = iterations * 2;
  const opsPerSec = Math.round((totalOps / elapsedMs) * 1000);
  console.log(
    `[perf] ProxyPoolManager memoized dispatch: ${totalOps} ops (${iterations}x selectNode+getEnabledNodeCount) in ${elapsedMs.toFixed(2)} ms (${opsPerSec} ops/sec)`
  );

  // Verify memoization invalidates accurately on config mutation
  cfg.proxyPool[0].enabled = false;
  assert.equal(ppm.getEnabledNodeCount(cfg), 7);
  cfg.proxyEnabled = false;
  assert.equal(ppm.getEnabledNodeCount(cfg), 0);
  assert.equal(ppm.selectNode(cfg), null);
  cfg.proxyEnabled = true;
  cfg.proxyPool = [];
  cfg.proxyUrl = 'http://127.0.0.1:7899';
  assert.equal(ppm.getEnabledNodeCount(cfg), 1);
  assert.equal(ppm.selectNode(cfg)?.node.url, 'http://127.0.0.1:7899');
  assert.ok(elapsedMs < 1000, `ProxyPoolManager 10k ops too slow: ${elapsedMs.toFixed(2)} ms`);
});

test('Perf 4: normalizeDashboardSnapshot linear scaling (20 accounts x 60 runtimes, 1,000x)', () => {
  function makeSnapshot(numAccounts, numRuntimes) {
    const proxyPool = Array.from({ length: 4 }, (_, i) => ({
      id: `n-${i}`,
      name: `Node ${i}`,
      url: `http://127.0.0.1:${7890 + i}`,
      enabled: true,
    }));
    const accounts = Array.from({ length: numAccounts }, (_, i) => ({
      id: `acct-${i}`,
      label: `Account ${i}`,
      email: `acct${i}@example.com`,
      createdAt: '2026-01-01T00:00:00.000Z',
      syncState: 'ok',
      ccu: { currentBalance: 100, consumptionRateHourly: 1.5, assignmentsCount: 3, eligibleGpus: ['T4', 'L4'], eligibleTpus: ['v2-8'] },
    }));
    const runtimes = Array.from({ length: numRuntimes }, (_, i) => ({
      accountId: `acct-${i % numAccounts}`,
      endpoint: `ep-${i}`,
      accelerator: 'T4',
      state: 'running',
      idleSeconds: 10,
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    return {
      config: { pollIntervalSec: 30, proxyPool },
      accounts,
      runtimes,
      leases: [],
      tasks: [],
    };
  }

  const fallbackConfig = {
    proxyUrl: 'http://127.0.0.1:7897',
    proxyEnabled: false,
    proxyPool: [],
    proxyPoolStrategy: 'per_account',
    uiMode: 'live',
    pollIntervalSec: 30,
    idleAlertMinutes: 15,
    defaultKeepAlive: true,
    persistentKeepAlive: true,
    kernelKeepAlive: true,
    defaultStrategy: 'worry_free',
    defaultUrgency: 'normal',
  };

  const snap1x = makeSnapshot(20, 60);
  const snap2x = makeSnapshot(40, 120);

  // Warmup
  const check = schedulerMod.normalizeDashboardSnapshot(snap1x, fallbackConfig);
  assert.equal(check.accounts.length, 20);
  assert.equal(check.runtimes.length, 60);
  assert.equal(check.accounts[0].activeGpuCount, 3);
  assert.equal(check.totals.activeRuntimeCount, 60);
  assert.equal(check.totals.totalBalance, 2000);

  const iters1x = 1000;
  const t0 = performance.now();
  for (let i = 0; i < iters1x; i++) {
    schedulerMod.normalizeDashboardSnapshot(snap1x, fallbackConfig);
  }
  const ms1x = performance.now() - t0;
  const opsPerSec1x = Math.round((iters1x / ms1x) * 1000);

  const iters2x = 500;
  const t1 = performance.now();
  for (let i = 0; i < iters2x; i++) {
    schedulerMod.normalizeDashboardSnapshot(snap2x, fallbackConfig);
  }
  const ms2x = performance.now() - t1;
  const perCall1x = ms1x / iters1x;
  const perCall2x = ms2x / iters2x;
  const scaleRatio = perCall2x / Math.max(perCall1x, 0.0001);

  console.log(
    `[perf] normalizeDashboardSnapshot (20x60, ${iters1x}x): ${ms1x.toFixed(2)} ms (${opsPerSec1x} ops/sec, ${perCall1x.toFixed(4)} ms/op; 2x scale ratio=${scaleRatio.toFixed(2)}x)`
  );

  assert.ok(ms1x < 1000, `1,000x normalizeDashboardSnapshot too slow: ${ms1x.toFixed(2)} ms`);
  assert.ok(scaleRatio < 4.0, `Expected near-linear scaling for 2x input, got ${scaleRatio.toFixed(2)}x`);
});

test('Perf 5: dist/ bundle size budgets & task-ping.mjs --help cold-start latency', () => {
  const budgets = [
    { rel: 'dist/ui/index.html', maxBytes: 900 * 1024 },
    { rel: 'dist/server.mjs', maxBytes: 450 * 1024 },
    { rel: 'dist/colab-run.mjs', maxBytes: 280 * 1024 },
    { rel: 'dist/task-ping.mjs', maxBytes: 110 * 1024 },
  ];

  const sizes = {};
  for (const item of budgets) {
    const fullPath = path.join(repoRoot, item.rel);
    assert.ok(fs.existsSync(fullPath), `Missing build artifact: ${item.rel}`);
    const bytes = fs.statSync(fullPath).size;
    sizes[item.rel] = bytes;
    assert.ok(
      bytes <= item.maxBytes,
      `${item.rel} size ${bytes} B exceeds budget ${item.maxBytes} B`
    );
  }

  const taskPingPath = path.join(repoRoot, 'dist', 'task-ping.mjs');
  const runsMs = [];
  let helpOutput = '';
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    helpOutput = execFileSync(process.execPath, [taskPingPath, '--help'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    runsMs.push(performance.now() - t0);
  }
  const avgMs = runsMs.reduce((a, b) => a + b, 0) / runsMs.length;
  console.log(
    `[perf] dist/ sizes: ${JSON.stringify(sizes)} | task-ping --help avg=${avgMs.toFixed(2)} ms`
  );
  assert.match(helpOutput, /Usage:|task-ping/i);
  assert.ok(avgMs < 2000, `task-ping.mjs --help cold start too slow: ${avgMs.toFixed(2)} ms`);
});
