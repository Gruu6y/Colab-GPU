import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let buildDir = '';
let etaMod = null;
let signalMod = null;
let storeMod = null;

const MIN = 60_000;

async function buildModule(entry, name) {
  const outfile = path.join(buildDir, `${name}.mjs`);
  esbuild.buildSync({
    entryPoints: [path.join(repoRoot, entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outfile,
  });
  return import(pathToFileURL(outfile).href);
}

test.before(async () => {
  buildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-eta-build-'));
  etaMod = await buildModule('src/server/state/task-eta.ts', 'task-eta');
  signalMod = await buildModule('src/server/colab/progress-signal.ts', 'progress-signal');
  storeMod = await buildModule('src/server/state/store.ts', 'store');
});

test.after(() => {
  if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
});

/** Offset clock: keeps real time flowing (file-lock sleeps still work) while allowing jumps. */
function installClock() {
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  return {
    advance(ms) {
      offset += ms;
    },
    restore() {
      Date.now = realNow;
    },
  };
}

function approxMinutes(actualMs, expectedMs, tolMin = 1) {
  assert.ok(
    Math.abs(actualMs - expectedMs) <= tolMin * MIN,
    `expected ~${new Date(expectedMs).toISOString()}, got ${new Date(actualMs).toISOString()}`
  );
}

// ---------------------------------------------------------------- pure engine

test('computeAutoEta: progress-rate extrapolation blends with Agent prior by observed progress', () => {
  const t0 = Date.parse('2026-12-09T05:00:00Z');
  const now = t0 + 10 * MIN;
  const eta = etaMod.computeAutoEta({
    nowMs: now,
    status: 'running',
    progress: 30,
    startedAtMs: t0,
    agentFinishMs: t0 + 30 * MIN,
    track: { samples: [[t0, 10], [now, 30]] },
    steps: [],
  });
  assert.equal(eta.source, 'progress');
  // observed finish t0+45m, prior t0+30m, weight 20/30 -> t0+40m
  approxMinutes(Date.parse(eta.finishAt), t0 + 40 * MIN);
  assert.equal(eta.remainingMinutes, 30);
  assert.ok(eta.lowMinutes <= eta.remainingMinutes && eta.highMinutes >= eta.remainingMinutes);

  // Too little evidence (span < 90s or delta < 3 points) -> no auto ETA
  assert.equal(
    etaMod.computeAutoEta({
      nowMs: t0 + 60_000,
      status: 'running',
      progress: 12,
      startedAtMs: t0,
      track: { samples: [[t0, 10], [t0 + 60_000, 12]] },
      steps: [],
    }),
    undefined
  );
  // Not running -> nothing
  assert.equal(
    etaMod.computeAutoEta({ nowMs: now, status: 'queued', progress: 0, track: { samples: [] }, steps: [] }),
    undefined
  );
});

test('computeAutoEta: fresh tqdm/log signal wins, stale or pre-revision signal is ignored', () => {
  const now = Date.parse('2026-12-09T05:00:00Z');
  const base = { nowMs: now, status: 'running', progress: 50, steps: [] };
  const fresh = etaMod.computeAutoEta({
    ...base,
    track: { samples: [], signal: { source: 'tqdm', remainingSec: 600, atMs: now - 60_000 } },
  });
  assert.equal(fresh.source, 'tqdm');
  assert.equal(fresh.remainingMinutes, 9);
  assert.ok(fresh.confidence >= 0.9);

  const stale = etaMod.computeAutoEta({
    ...base,
    track: { samples: [], signal: { source: 'tqdm', remainingSec: 600, atMs: now - 6 * MIN } },
  });
  assert.equal(stale, undefined);

  const revisedAfter = etaMod.computeAutoEta({
    ...base,
    track: {
      samples: [],
      signal: { source: 'log', remainingSec: 600, atMs: now - 2 * MIN },
      agentRevisedAtMs: now - MIN,
    },
  });
  assert.equal(revisedAfter, undefined);
});

test('computeAutoEta: step calibration scales remaining step estimates by measured ratio', () => {
  const t0 = Date.parse('2026-12-09T05:00:00Z');
  const iso = (ms) => new Date(ms).toISOString();
  const eta = etaMod.computeAutoEta({
    nowMs: t0 + 25 * MIN,
    status: 'running',
    progress: 47,
    startedAtMs: t0,
    track: { samples: [] },
    steps: [
      { id: 's1', status: 'done', estMinutes: 10, startedAt: iso(t0), finishedAt: iso(t0 + 20 * MIN) },
      { id: 's2', status: 'running', estMinutes: 10, startedAt: iso(t0 + 20 * MIN) },
      { id: 's3', status: 'pending', estMinutes: 10 },
    ],
  });
  // k = 20/10 = 2 -> running: 20 - 5 = 15, pending: 20 -> 35
  assert.equal(eta.source, 'steps');
  assert.equal(eta.remainingMinutes, 35);

  // Parallel running shards overlap (max, not sum)
  const parallel = etaMod.computeAutoEta({
    nowMs: t0 + 20 * MIN,
    status: 'running',
    progress: 40,
    startedAtMs: t0,
    track: { samples: [] },
    steps: [
      { id: 'a', status: 'done', estMinutes: 10, startedAt: iso(t0), finishedAt: iso(t0 + 10 * MIN) },
      { id: 'b', status: 'running', estMinutes: 10, startedAt: iso(t0 + 10 * MIN) },
      { id: 'c', status: 'running', estMinutes: 10, startedAt: iso(t0 + 10 * MIN) },
    ],
  });
  assert.equal(parallel.remainingMinutes, 1);
});

test('history calibration: median ratio per agent with global fallback', () => {
  let file = {};
  for (const actual of [20, 22, 18]) {
    file = etaMod.recordCalibration(file, 'Video Agent', actual, 10);
  }
  assert.deepEqual(file['video agent'], [2, 2.2, 1.8]);
  assert.equal(file._all.length, 3);
  assert.deepEqual(etaMod.historyFactorFor(file, 'video agent'), { factor: 2, samples: 3 });
  // Unknown agent falls back to the global pool
  assert.equal(etaMod.historyFactorFor(file, 'other').factor, 2);
  // Unusable samples are rejected
  assert.equal(etaMod.recordCalibration(file, 'x', 0.5, 10), null);
  assert.equal(etaMod.recordCalibration(file, 'x', 500, 10), null);
  assert.equal(etaMod.historyFactorFor({}, 'x'), null);

  const t0 = Date.parse('2026-12-09T05:00:00Z');
  const eta = etaMod.computeAutoEta({
    nowMs: t0 + MIN,
    status: 'running',
    progress: 10,
    startedAtMs: t0,
    track: { samples: [[t0, 10]], baselineMinutes: 10 },
    steps: [],
    historyFactor: { factor: 2, samples: 3 },
  });
  assert.equal(eta.source, 'history');
  assert.equal(eta.remainingMinutes, 19);
  // An explicit Agent revision disables history scaling
  assert.equal(
    etaMod.computeAutoEta({
      nowMs: t0 + MIN,
      status: 'running',
      progress: 10,
      startedAtMs: t0,
      track: { samples: [[t0, 10]], baselineMinutes: 10, agentRevisedAtMs: t0 + 30_000 },
      steps: [],
      historyFactor: { factor: 2, samples: 3 },
    }),
    undefined
  );
});

test('nextEtaTrack / stampStepTimes bookkeeping', () => {
  const t0 = Date.parse('2026-12-09T05:00:00Z');
  let track = etaMod.nextEtaTrack({
    nextStatus: 'running',
    nextProgress: 10,
    nowMs: t0,
    agentEtaProvided: true,
    baselineMinutes: 45,
  });
  assert.deepEqual(track.samples, [[t0, 10]]);
  assert.equal(track.baselineMinutes, 45);
  assert.equal(track.agentRevisedAtMs, undefined, 'initial ETA is a baseline, not a revision');

  track = etaMod.nextEtaTrack({
    prev: track,
    prevStatus: 'running',
    nextStatus: 'running',
    nextProgress: 30,
    nowMs: t0 + MIN,
    agentEtaProvided: false,
    signal: { source: 'tqdm', remainingSec: 120 },
  });
  assert.equal(track.samples.length, 2);
  assert.equal(track.signal.remainingSec, 120);

  // Explicit revision resets observations so the Agent's new value wins until fresh evidence arrives
  track = etaMod.nextEtaTrack({
    prev: track,
    prevStatus: 'running',
    nextStatus: 'running',
    nextProgress: 30,
    nowMs: t0 + 2 * MIN,
    agentEtaProvided: true,
  });
  assert.equal(track.agentRevisedAtMs, t0 + 2 * MIN);
  assert.equal(track.signal, undefined);
  assert.deepEqual(track.samples, [[t0 + 2 * MIN, 30]]);
  assert.equal(track.baselineMinutes, 45);

  // Progress regression restarts the window
  track = etaMod.nextEtaTrack({
    prev: track,
    prevStatus: 'running',
    nextStatus: 'running',
    nextProgress: 5,
    nowMs: t0 + 3 * MIN,
    agentEtaProvided: false,
  });
  assert.deepEqual(track.samples, [[t0 + 3 * MIN, 5]]);

  const steps = [
    { id: 'a', status: 'running' },
    { id: 'b', status: 'done' },
    { id: 'c', status: 'pending' },
  ];
  etaMod.stampStepTimes(
    [
      { id: 'a', status: 'pending' },
      { id: 'b', status: 'running', startedAt: '2026-12-09T04:00:00.000Z' },
      { id: 'c', status: 'running', startedAt: '2026-12-09T04:00:00.000Z' },
    ],
    steps,
    '2026-12-09T05:00:00.000Z'
  );
  assert.equal(steps[0].startedAt, '2026-12-09T05:00:00.000Z');
  assert.equal(steps[1].startedAt, '2026-12-09T04:00:00.000Z');
  assert.equal(steps[1].finishedAt, '2026-12-09T05:00:00.000Z');
  assert.equal(steps[2].startedAt, undefined);
});

// ---------------------------------------------------------------- log parsing

test('parseClockSeconds handles tqdm / Keras formats', () => {
  assert.equal(signalMod.parseClockSeconds('05:12'), 312);
  assert.equal(signalMod.parseClockSeconds('1:02:03'), 3723);
  assert.equal(signalMod.parseClockSeconds('80:00'), 4800);
  assert.equal(signalMod.parseClockSeconds('1d, 02:03:04'), 93784);
  assert.equal(signalMod.parseClockSeconds('45s'), 45);
  assert.equal(signalMod.parseClockSeconds('?'), undefined);
});

test('ProgressSignalTracker: single tqdm bar, \\r updates, ANSI, unknown remaining', () => {
  const now = Date.now();
  const tr = new signalMod.ProgressSignalTracker();
  tr.feed('Train:  42%|████▏     | 1234/2900 [05:12<17:40,  3.95it/s]', now);
  assert.deepEqual(tr.snapshot(now), { progress: 43, remainingSec: 1060, source: 'tqdm' });

  const tr2 = new signalMod.ProgressSignalTracker();
  tr2.feed('\r\x1b[32m 10%|█         | 10/100 [00:10<01:30]\x1b[0m\r 20%|██        | 20/100 [00:20<01:20]', now);
  assert.deepEqual(tr2.snapshot(now), { progress: 20, remainingSec: 80, source: 'tqdm' });

  const tr3 = new signalMod.ProgressSignalTracker();
  tr3.feed('  0%|          | 0/100 [00:00<?, ?it/s]', now);
  assert.deepEqual(tr3.snapshot(now), { progress: 0, source: 'tqdm' });

  // Stale bars are ignored
  assert.equal(tr.snapshot(now + 4 * MIN), null);
  // Unit-scaled counts
  const tr4 = new signalMod.ProgressSignalTracker();
  tr4.feed('Downloading:  50%|█████     | 1.50G/3.00G [01:00<01:00, 25.0MB/s]', now);
  assert.equal(tr4.snapshot(now).progress, 50);
});

test('ProgressSignalTracker: nested bars use outermost; epoch hints combine resetting bars', () => {
  const now = Date.now();
  const nested = new signalMod.ProgressSignalTracker();
  nested.feed(
    'Epochs:  20%|██        | 2/10 [20:00<80:00, 600.00s/it]\nBatch:  50%|█████     | 50/100 [05:00<05:00,  6.00s/it]',
    now
  );
  assert.deepEqual(nested.snapshot(now), { progress: 20, remainingSec: 4800, source: 'tqdm' });

  const epochs = new signalMod.ProgressSignalTracker();
  epochs.feed('Epoch 1/4\n 50%|█████     | 50/100 [05:00<05:00]', now);
  epochs.feed('Epoch 2/4\n 10%|█         | 10/100 [01:00<09:00]', now);
  // overall (1 + 0.1)/4 = 27.5%; remaining 540 + 2 * 600
  assert.deepEqual(epochs.snapshot(now), { progress: 28, remainingSec: 1740, source: 'tqdm' });

  const noHints = new signalMod.ProgressSignalTracker();
  noHints.feed(' 50%|█████     | 50/100 [05:00<05:00]', now);
  noHints.feed(' 10%|█         | 10/100 [01:00<09:00]', now);
  assert.equal(noHints.snapshot(now), null, 'resetting bar without epoch hints is not trusted');

  const keras = new signalMod.ProgressSignalTracker();
  keras.feed('Epoch 3/10\n1234/2900 [=====>........................] - ETA: 1:02 - loss: 0.31', now);
  const ks = keras.snapshot(now);
  assert.equal(ks.progress, 24);
  assert.ok(Math.abs(ks.remainingSec - 817) <= 2, `keras remaining ${ks.remainingSec}`);
});

test('ProgressSignalTracker: explicit AGY_PROGRESS marker takes priority', () => {
  const now = Date.now();
  const tr = new signalMod.ProgressSignalTracker();
  tr.feed(' 10%|█         | 10/100 [00:10<01:30]\nAGY_PROGRESS 42 ETA 10m', now);
  assert.deepEqual(tr.snapshot(now), { progress: 42, remainingSec: 600, source: 'log' });
  tr.feed('AGY_PROGRESS=60', now);
  assert.deepEqual(tr.snapshot(now), { progress: 60, source: 'log' });
  tr.feed('[agy] AGY_PROGRESS: 70% ETA=90', now);
  assert.deepEqual(tr.snapshot(now + 30_000), { progress: 70, remainingSec: 60, source: 'log' });
});

// ---------------------------------------------------------------- store integration

test('PluginStore auto ETA: progress rate, tqdm signal, Agent revision precedence, internal state hidden', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-eta-'));
  const clock = installClock();
  try {
    const store = new storeMod.PluginStore(tmpData);
    await store.ensureInitialized();

    const created = await store.upsertTask({
      id: 'eta-1',
      title: 'LoRA 训练',
      status: 'running',
      progress: 10,
      estimatedMinutes: 60,
    });
    const t0 = Date.parse(created.startedAt);
    assert.equal(created.etaTrack, undefined, 'internal tracking must never be returned');
    assert.equal(created.autoEta, undefined, 'no evidence yet -> Agent ETA only');

    clock.advance(5 * MIN);
    await store.updateTask('eta-1', { progress: 20 });
    clock.advance(5 * MIN);
    const p30 = await store.updateTask('eta-1', { progress: 30 });
    assert.equal(p30.autoEta.source, 'progress');
    // observed finish ~t0+45m, Agent prior t0+60m, weight 2/3 -> ~t0+50m
    approxMinutes(Date.parse(p30.autoEta.finishAt), t0 + 50 * MIN);
    assert.equal(p30.estimatedFinishAt, created.estimatedFinishAt, 'Agent ETA field stays untouched');
    assert.equal(storeMod.effectiveFinishAt(p30), p30.autoEta.finishAt);

    // Internal state persisted on disk but stripped from public reads
    const raw = JSON.parse(fs.readFileSync(path.join(tmpData, 'tasks.json'), 'utf8'));
    assert.ok(raw[0].etaTrack && raw[0].etaTrack.samples.length >= 3);
    assert.equal((await store.getTask('eta-1')).etaTrack, undefined);
    assert.equal((await store.listTasks())[0].etaTrack, undefined);

    // Zero-token log signal (as pushed by colab-run logs --follow --task-id)
    clock.advance(MIN);
    const sig = await store.updateTask('eta-1', {
      progress: 40,
      etaSignal: { source: 'tqdm', remainingSec: 300 },
    });
    assert.equal(sig.autoEta.source, 'tqdm');
    approxMinutes(Date.parse(sig.autoEta.finishAt), Date.now() + 5 * MIN);

    // Explicit Agent revision wins until fresh evidence arrives after it
    clock.advance(MIN);
    const revised = await store.updateTask('eta-1', { estimatedMinutes: 90 });
    assert.equal(revised.autoEta, undefined);
    assert.equal(revised.estimatedMinutes, 90);
    clock.advance(MIN);
    const after = await store.updateTask('eta-1', {
      progress: 45,
      etaSignal: { source: 'tqdm', remainingSec: 1200 },
    });
    assert.equal(after.autoEta.source, 'tqdm');
    assert.equal(after.autoEta.remainingMinutes, 20);

    // Finished tasks drop auto ETA & tracking
    const done = await store.updateTask('eta-1', { status: 'done' });
    assert.equal(done.autoEta, undefined);
    const rawDone = JSON.parse(fs.readFileSync(path.join(tmpData, 'tasks.json'), 'utf8'));
    assert.equal(rawDone[0].etaTrack, undefined);
  } finally {
    clock.restore();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('PluginStore auto ETA: step timings calibrate remaining steps', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-eta-steps-'));
  const clock = installClock();
  try {
    const store = new storeMod.PluginStore(tmpData);
    await store.ensureInitialized();
    await store.upsertTask({
      id: 'steps-1',
      title: '三段流水线',
      estimatedMinutes: 30,
      steps: [
        { id: 's1', name: '预处理', status: 'running', estMinutes: 10 },
        { id: 's2', name: '训练', status: 'pending', estMinutes: 10 },
        { id: 's3', name: '导出', status: 'pending', estMinutes: 10 },
      ],
    });
    clock.advance(20 * MIN);
    const t = await store.updateTask('steps-1', {
      stepUpdates: [
        { id: 's1', status: 'done' },
        { id: 's2', status: 'running' },
      ],
    });
    assert.ok(t.steps[0].startedAt && t.steps[0].finishedAt, 'step timings are stamped');
    assert.ok(t.steps[1].startedAt);
    assert.equal(t.autoEta.source, 'steps');
    // k = 2 -> s2 20m + s3 20m
    assert.equal(t.autoEta.remainingMinutes, 40);
  } finally {
    clock.restore();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('PluginStore auto ETA: completed tasks build per-agent history calibration', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-eta-hist-'));
  const clock = installClock();
  try {
    const store = new storeMod.PluginStore(tmpData);
    await store.ensureInitialized();
    for (let i = 0; i < 3; i += 1) {
      await store.upsertTask({
        id: `hist-${i}`,
        title: `渲染 ${i}`,
        sourceAgent: 'Render Agent',
        status: 'running',
        estimatedMinutes: 10,
      });
      clock.advance(20 * MIN);
      await store.updateTask(`hist-${i}`, { status: 'done' });
    }
    const calib = JSON.parse(fs.readFileSync(path.join(tmpData, 'eta-calibration.json'), 'utf8'));
    assert.equal(calib['render agent'].length, 3);
    assert.ok(calib['render agent'].every((r) => Math.abs(r - 2) < 0.05));

    const fresh = await store.upsertTask({
      id: 'hist-next',
      title: '渲染 next',
      sourceAgent: 'Render Agent',
      status: 'running',
      estimatedMinutes: 10,
    });
    assert.equal(fresh.autoEta.source, 'history');
    assert.ok(Math.abs(fresh.autoEta.remainingMinutes - 20) <= 1);

    // Failed tasks never pollute calibration
    await store.updateTask('hist-next', { status: 'failed' });
    const calib2 = JSON.parse(fs.readFileSync(path.join(tmpData, 'eta-calibration.json'), 'utf8'));
    assert.equal(calib2['render agent'].length, 3);
  } finally {
    clock.restore();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
