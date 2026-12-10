import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let sharedTmpDir = '';
let sharedMods = null;

async function loadModules() {
  if (sharedMods) {
    return sharedMods;
  }
  sharedTmpDir = fs.mkdtempSync(path.join(__dirname, '.tmp-ui-idle-build-'));
  const entries = {
    idleMod: path.join(repoRoot, 'src', 'ui', 'lib', 'idle-policy.ts'),
    mcpClientMod: path.join(repoRoot, 'src', 'ui', 'lib', 'mcp-client.ts'),
  };

  const outFiles = {};
  for (const [key, entry] of Object.entries(entries)) {
    const outfile = path.join(sharedTmpDir, `${key}.mjs`);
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
  if (sharedTmpDir) {
    fs.rmSync(sharedTmpDir, { recursive: true, force: true });
    sharedTmpDir = '';
  }
});

test('idle-policy constants match specification', async () => {
  const { idleMod } = await loadModules();
  assert.equal(idleMod.PANEL_IDLE_SLEEP_MS, 5 * 60 * 1000);
  assert.equal(idleMod.ACTIVE_WAKE_STALE_MS, 15 * 1000);
  assert.equal(idleMod.FOCUS_WAKE_STALE_MS, 60 * 1000);
  assert.equal(idleMod.DEFAULT_POLL_INTERVAL_SEC, 30);
  assert.equal(idleMod.MAX_POLL_BACKOFF_SEC, 180);
});

test('resolvePanelPollState enters idle_empty immediately for healthy empty pool', async () => {
  const { idleMod } = await loadModules();
  const baseNow = 1_700_000_000_000;

  // Freshly opened empty pool -> silent immediately (0s inactive)
  const freshEmpty = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 0,
    activeTaskCount: 0,
    runningRaceCount: 0,
    hasErrorOrStale: false,
    nowMs: baseNow,
    lastInteractionAtMs: baseNow,
    documentHidden: false,
  });
  assert.equal(freshEmpty.mode, 'idle_empty');
  assert.equal(freshEmpty.shouldPoll, false);
  assert.equal(freshEmpty.idleRemainingMs, null);

  // Empty pool after 10 minutes of inactivity still reports idle_empty
  const longEmpty = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 0,
    activeTaskCount: 0,
    runningRaceCount: 0,
    hasErrorOrStale: false,
    nowMs: baseNow + 10 * 60 * 1000,
    lastInteractionAtMs: baseNow,
    documentHidden: false,
  });
  assert.equal(longEmpty.mode, 'idle_empty');
  assert.equal(longEmpty.shouldPoll, false);
  assert.equal(longEmpty.idleRemainingMs, null);
});

test('resolvePanelPollState polls active pool and transitions to idle_sleep after 5m inactivity', async () => {
  const { idleMod } = await loadModules();
  const t0 = 1_700_000_000_000;

  // Active GPU, recently active user -> active polling
  const active = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 1,
    activeTaskCount: 0,
    runningRaceCount: 0,
    hasErrorOrStale: false,
    nowMs: t0 + 60_000,
    lastInteractionAtMs: t0,
    documentHidden: false,
  });
  assert.equal(active.mode, 'active');
  assert.equal(active.shouldPoll, true);
  assert.equal(active.baseIntervalSec, 30);
  assert.equal(active.idleRemainingMs, 4 * 60 * 1000);

  // Active task with 0 GPUs is still non-empty -> active polling
  const activeTaskOnly = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 0,
    activeTaskCount: 1,
    runningRaceCount: 0,
    hasErrorOrStale: false,
    nowMs: t0 + 10_000,
    lastInteractionAtMs: t0,
    documentHidden: false,
  });
  assert.equal(activeTaskOnly.mode, 'active');
  assert.equal(activeTaskOnly.shouldPoll, true);

  // Hidden document pauses polling while staying in active mode
  const hiddenActive = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 1,
    activeTaskCount: 0,
    runningRaceCount: 0,
    hasErrorOrStale: false,
    nowMs: t0 + 60_000,
    lastInteractionAtMs: t0,
    documentHidden: true,
  });
  assert.equal(hiddenActive.mode, 'active');
  assert.equal(hiddenActive.shouldPoll, false);

  // 1ms before 5m threshold -> still active
  const almostAsleep = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 1,
    activeTaskCount: 0,
    runningRaceCount: 0,
    hasErrorOrStale: false,
    nowMs: t0 + idleMod.PANEL_IDLE_SLEEP_MS - 1,
    lastInteractionAtMs: t0,
    documentHidden: false,
  });
  assert.equal(almostAsleep.mode, 'active');
  assert.equal(almostAsleep.shouldPoll, true);
  assert.equal(almostAsleep.idleRemainingMs, 1);

  // At exact 5m threshold -> idle_sleep, stop polling
  const asleepAtBoundary = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 1,
    activeTaskCount: 0,
    runningRaceCount: 0,
    hasErrorOrStale: false,
    nowMs: t0 + idleMod.PANEL_IDLE_SLEEP_MS,
    lastInteractionAtMs: t0,
    documentHidden: false,
  });
  assert.equal(asleepAtBoundary.mode, 'idle_sleep');
  assert.equal(asleepAtBoundary.shouldPoll, false);
  assert.equal(asleepAtBoundary.idleRemainingMs, 0);

  // Active task without GPU also sleeps after 5m inactivity
  const taskAsleep = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 0,
    activeTaskCount: 2,
    runningRaceCount: 0,
    hasErrorOrStale: false,
    nowMs: t0 + idleMod.PANEL_IDLE_SLEEP_MS + 60_000,
    lastInteractionAtMs: t0,
    documentHidden: false,
  });
  assert.equal(taskAsleep.mode, 'idle_sleep');
  assert.equal(taskAsleep.shouldPoll, false);
});

test('resolvePanelPollState never sleeps while a race is running', async () => {
  const { idleMod } = await loadModules();
  const t0 = 1_700_000_000_000;

  const racingLongInactive = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 0,
    activeTaskCount: 0,
    runningRaceCount: 1,
    hasErrorOrStale: false,
    nowMs: t0 + 30 * 60 * 1000,
    lastInteractionAtMs: t0,
    documentHidden: false,
  });
  assert.equal(racingLongInactive.mode, 'active');
  assert.equal(racingLongInactive.shouldPoll, true);
  assert.equal(racingLongInactive.idleRemainingMs, null);

  const racingWithError = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 1,
    activeTaskCount: 0,
    runningRaceCount: 2,
    hasErrorOrStale: true,
    nowMs: t0 + 30 * 60 * 1000,
    lastInteractionAtMs: t0,
    documentHidden: false,
  });
  assert.equal(racingWithError.mode, 'retrying');
  assert.equal(racingWithError.shouldPoll, true);
  assert.equal(racingWithError.idleRemainingMs, null);
});

test('resolvePanelPollState respects manual mode and retrying mode with inactivity cap', async () => {
  const { idleMod } = await loadModules();
  const t0 = 1_700_000_000_000;

  // Manual mode overrides active GPUs, races, and errors
  const manual = idleMod.resolvePanelPollState({
    pollIntervalSec: 0,
    runtimeCount: 2,
    activeTaskCount: 1,
    runningRaceCount: 1,
    hasErrorOrStale: true,
    nowMs: t0,
    lastInteractionAtMs: t0,
    documentHidden: false,
  });
  assert.equal(manual.mode, 'manual');
  assert.equal(manual.shouldPoll, false);
  assert.equal(manual.baseIntervalSec, 0);
  assert.equal(manual.idleRemainingMs, null);

  // Transient error/stale in empty pool retries while user is active
  const retryEmptyActive = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 0,
    activeTaskCount: 0,
    runningRaceCount: 0,
    hasErrorOrStale: true,
    nowMs: t0 + 30_000,
    lastInteractionAtMs: t0,
    documentHidden: false,
  });
  assert.equal(retryEmptyActive.mode, 'retrying');
  assert.equal(retryEmptyActive.shouldPoll, true);
  assert.equal(retryEmptyActive.idleRemainingMs, idleMod.PANEL_IDLE_SLEEP_MS - 30_000);

  // Hidden document suppresses background retries
  const retryHidden = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 0,
    activeTaskCount: 0,
    runningRaceCount: 0,
    hasErrorOrStale: true,
    nowMs: t0 + 30_000,
    lastInteractionAtMs: t0,
    documentHidden: true,
  });
  assert.equal(retryHidden.mode, 'retrying');
  assert.equal(retryHidden.shouldPoll, false);

  // After 5m inactivity in empty pool with error/stale -> stops polling in idle_sleep
  const retryExpired = idleMod.resolvePanelPollState({
    pollIntervalSec: 30,
    runtimeCount: 0,
    activeTaskCount: 0,
    runningRaceCount: 0,
    hasErrorOrStale: true,
    nowMs: t0 + idleMod.PANEL_IDLE_SLEEP_MS,
    lastInteractionAtMs: t0,
    documentHidden: false,
  });
  assert.equal(retryExpired.mode, 'idle_sleep');
  assert.equal(retryExpired.shouldPoll, false);
});

test('normalizePollIntervalSec and computePollDelayMs enforce floor and exponential backoff cap', async () => {
  const { idleMod } = await loadModules();
  assert.equal(idleMod.normalizePollIntervalSec(0), 0);
  assert.equal(idleMod.normalizePollIntervalSec(-5), 0);
  assert.equal(idleMod.normalizePollIntervalSec(10), 30);
  assert.equal(idleMod.normalizePollIntervalSec(5), 15);
  assert.equal(idleMod.normalizePollIntervalSec(undefined), 30);
  assert.equal(idleMod.normalizePollIntervalSec(60), 60);

  assert.equal(idleMod.computePollDelayMs(30, 0), 30_000);
  assert.equal(idleMod.computePollDelayMs(30, 1), 60_000);
  assert.equal(idleMod.computePollDelayMs(30, 2), 120_000);
  assert.equal(idleMod.computePollDelayMs(30, 3), 180_000);
  assert.equal(idleMod.computePollDelayMs(30, 5), 180_000);
});

test('shouldSyncOnWake applies 15s threshold for idle_sleep and 60s threshold for idle_empty focus/visibility', async () => {
  const { idleMod } = await loadModules();
  const now = 1_700_000_500_000;

  assert.equal(idleMod.getWakeStaleThresholdMs('idle_sleep'), 15_000);
  assert.equal(idleMod.getWakeStaleThresholdMs('idle_empty'), 60_000);
  assert.equal(idleMod.getWakeStaleThresholdMs('manual'), Infinity);

  // Waking from idle_sleep: sync iff stale > 15s across interaction, focus, visibility
  for (const trigger of ['interaction', 'focus', 'visibility']) {
    assert.equal(
      idleMod.shouldSyncOnWake({
        mode: 'idle_sleep',
        lastFetchedAtMs: now - 15_000,
        nowMs: now,
        trigger,
      }),
      false,
      `idle_sleep should not sync at exact 15s for ${trigger}`
    );
    assert.equal(
      idleMod.shouldSyncOnWake({
        mode: 'idle_sleep',
        lastFetchedAtMs: now - 15_001,
        nowMs: now,
        trigger,
      }),
      true,
      `idle_sleep should sync above 15s for ${trigger}`
    );
  }

  // Waking from idle_empty: sync iff stale > 60s ONLY on focus/visibility, never on plain interaction
  for (const trigger of ['focus', 'visibility']) {
    assert.equal(
      idleMod.shouldSyncOnWake({
        mode: 'idle_empty',
        lastFetchedAtMs: now - 60_000,
        nowMs: now,
        trigger,
      }),
      false,
      `idle_empty should not sync at exact 60s for ${trigger}`
    );
    assert.equal(
      idleMod.shouldSyncOnWake({
        mode: 'idle_empty',
        lastFetchedAtMs: now - 60_001,
        nowMs: now,
        trigger,
      }),
      true,
      `idle_empty should sync above 60s for ${trigger}`
    );
  }
  assert.equal(
    idleMod.shouldSyncOnWake({
      mode: 'idle_empty',
      lastFetchedAtMs: now - 10 * 60 * 1000,
      nowMs: now,
      trigger: 'interaction',
    }),
    false
  );

  // Active mode: only visibility return triggers immediate resync (> 15s), not focus/interaction
  assert.equal(
    idleMod.shouldSyncOnWake({
      mode: 'active',
      lastFetchedAtMs: now - 20_000,
      nowMs: now,
      trigger: 'visibility',
    }),
    true
  );
  assert.equal(
    idleMod.shouldSyncOnWake({
      mode: 'active',
      lastFetchedAtMs: now - 20_000,
      nowMs: now,
      trigger: 'focus',
    }),
    false
  );
  assert.equal(
    idleMod.shouldSyncOnWake({
      mode: 'active',
      lastFetchedAtMs: now - 20_000,
      nowMs: now,
      trigger: 'interaction',
    }),
    false
  );

  // Manual mode never auto-syncs on wake
  for (const trigger of ['interaction', 'focus', 'visibility']) {
    assert.equal(
      idleMod.shouldSyncOnWake({
        mode: 'manual',
        lastFetchedAtMs: null,
        nowMs: now,
        trigger,
      }),
      false
    );
  }
});

test('hasProxyConfigChanged distinguishes proxy routing changes from local UI preference edits', async () => {
  const { idleMod } = await loadModules();
  const baseCfg = {
    proxyEnabled: true,
    proxyUrl: 'http://127.0.0.1:7897',
    proxyPoolStrategy: 'per_account',
    proxyPool: [
      { id: 'p1', name: 'Node 1', url: 'http://127.0.0.1:7897', enabled: true },
    ],
    pollIntervalSec: 30,
    idleAlertMinutes: 15,
    defaultKeepAlive: true,
    persistentKeepAlive: true,
    kernelKeepAlive: true,
    raceNotifyDesktop: true,
    raceNotifySound: true,
  };

  // Non-proxy preference edits -> false
  assert.equal(
    idleMod.hasProxyConfigChanged(baseCfg, {
      ...baseCfg,
      pollIntervalSec: 60,
      idleAlertMinutes: 30,
      defaultKeepAlive: false,
      persistentKeepAlive: false,
      kernelKeepAlive: false,
      raceNotifyDesktop: false,
      raceNotifySound: false,
    }),
    false
  );

  // Undefined vs empty proxyPool -> false
  assert.equal(
    idleMod.hasProxyConfigChanged(
      { proxyEnabled: false, proxyUrl: '', proxyPoolStrategy: 'per_account' },
      { proxyEnabled: false, proxyUrl: '', proxyPoolStrategy: 'per_account', proxyPool: [] }
    ),
    false
  );

  // Proxy routing edits -> true
  assert.equal(idleMod.hasProxyConfigChanged(baseCfg, { ...baseCfg, proxyEnabled: false }), true);
  assert.equal(
    idleMod.hasProxyConfigChanged(baseCfg, { ...baseCfg, proxyUrl: 'http://127.0.0.1:7898' }),
    true
  );
  assert.equal(
    idleMod.hasProxyConfigChanged(baseCfg, { ...baseCfg, proxyPoolStrategy: 'fastest' }),
    true
  );
  assert.equal(
    idleMod.hasProxyConfigChanged(baseCfg, {
      ...baseCfg,
      proxyPool: [{ id: 'p1', name: 'Node 1', url: 'http://127.0.0.1:7897', enabled: false }],
    }),
    true
  );
  assert.equal(
    idleMod.hasProxyConfigChanged(baseCfg, {
      ...baseCfg,
      proxyPool: [
        ...baseCfg.proxyPool,
        { id: 'p2', name: 'Node 2', url: 'http://127.0.0.1:7899', enabled: true },
      ],
    }),
    true
  );
});

test('mcpClient.getDashboard passes localOnly/background flags and isolates localOnly & interactive calls from background coalescing', async () => {
  const { mcpClientMod } = await loadModules();
  const client = mcpClientMod.mcpClient;
  const origCallTool = client.callTool.bind(client);

  const calls = [];
  const resolvers = [];
  client.callTool = (name, args = {}) => {
    calls.push({ name, args });
    return new Promise((resolve) => {
      resolvers.push(resolve);
    });
  };

  try {
    // 1. Start a background remote poll
    const bg1 = client.getDashboard({ background: true });
    // 2. Second concurrent background poll coalesces onto bg1 (no extra callTool invocation)
    const bg2 = client.getDashboard({ background: true });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { name: 'app_get_dashboard', args: { background: true } });

    // 3. localOnly call MUST NOT coalesce onto in-flight remote call and MUST pass { localOnly: true }
    const localCall = client.getDashboard({ localOnly: true });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { name: 'app_get_dashboard', args: { localOnly: true } });

    // 4. Interactive call MUST NOT be swallowed by in-flight background call
    const interactive1 = client.getDashboard();
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], { name: 'app_get_dashboard', args: {} });

    // 5. Concurrent background call coalesces onto in-flight interactive call (no duplicate remote call)
    const bgOnInteractive = client.getDashboard({ background: true });
    assert.equal(calls.length, 3);

    // 6. bypassInFlight forces a fresh call even while interactive call is in flight
    const bypassCall = client.getDashboard({ bypassInFlight: true });
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[3], { name: 'app_get_dashboard', args: {} });

    // Resolve all pending promises cleanly
    resolvers.forEach((resolve, idx) => resolve({ fetchedAt: `snap-${idx}` }));
    const results = await Promise.all([bg1, bg2, localCall, interactive1, bgOnInteractive, bypassCall]);
    assert.equal(results[0], results[1]);
    assert.equal(results[0].fetchedAt, 'snap-0');
    assert.equal(results[2].fetchedAt, 'snap-1');
    assert.equal(results[3], results[4]);
    assert.equal(results[3].fetchedAt, 'snap-2');
    assert.equal(results[5].fetchedAt, 'snap-3');
  } finally {
    client.callTool = origCallTool;
  }
});
