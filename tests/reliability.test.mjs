import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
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
    return { ...sharedMods, cleanup: () => {} };
  }
  sharedTmpDir = fs.mkdtempSync(path.join(__dirname, '.tmp-rel-build-'));
  const entries = {
    cacheMod: path.join(repoRoot, 'src', 'server', 'state', 'dashboard-cache.ts'),
    schedMod: path.join(repoRoot, 'src', 'ui', 'lib', 'scheduler.ts'),
    storeMod: path.join(repoRoot, 'src', 'server', 'state', 'store.ts'),
    authMod: path.join(repoRoot, 'src', 'server', 'colab', 'auth.ts'),
    runtimeMod: path.join(repoRoot, 'src', 'server', 'colab', 'runtime.ts'),
    dashboardMod: path.join(repoRoot, 'src', 'server', 'tools', 'dashboard.ts'),
    appToolsMod: path.join(repoRoot, 'src', 'server', 'tools', 'app-tools.ts'),
    agentToolsMod: path.join(repoRoot, 'src', 'server', 'tools', 'agent-tools.ts'),
    proxyPoolMod: path.join(repoRoot, 'src', 'server', 'net', 'proxy-pool.ts'),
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
  return { ...sharedMods, cleanup: () => {} };
}

test.after(() => {
  if (sharedTmpDir) {
    fs.rmSync(sharedTmpDir, { recursive: true, force: true });
    sharedTmpDir = '';
  }
});

test('DashboardCache preserves stale snapshots across 2 failures, escalates at 3, handles auth/partial errors & debounces idle burn', async () => {
  const { cacheMod, cleanup } = await loadModules();
  try {
    const { DashboardCache } = cacheMod;
    let fakeNow = Date.parse('2026-12-01T12:00:00.000Z');
    const cache = new DashboardCache(() => fakeNow);

    const ccu1 = {
      currentBalance: 880.5,
      consumptionRateHourly: 11.2,
      assignmentsCount: 1,
      eligibleGpus: ['G4', 'H100', 'A100'],
    };
    const rts1 = [{ endpoint: 'gpu-g4-1', accelerator: 'G4' }];

    // Initial fresh sync
    const rFresh = cache.reconcileAccount({
      accountId: 'ashleigh',
      ccuResult: { status: 'fulfilled', value: ccu1 },
      assignmentsResult: { status: 'fulfilled', value: rts1 },
      nowMs: fakeNow,
    });
    assert.equal(rFresh.status, 'ok');
    assert.equal(rFresh.syncState, 'fresh');
    assert.equal(rFresh.ccu.currentBalance, 880.5);
    assert.equal(rFresh.runtimes.length, 1);

    // 1st transient failure -> ok + stale, preserves ccu & runtimes
    fakeNow += 30_000;
    const rFail1 = cache.reconcileAccount({
      accountId: 'ashleigh',
      ccuResult: { status: 'rejected', reason: new Error('请求超时') },
      assignmentsResult: { status: 'rejected', reason: new Error('代理连接抖动已重置') },
      nowMs: fakeNow,
    });
    assert.equal(rFail1.status, 'ok');
    assert.equal(rFail1.syncState, 'stale');
    assert.equal(rFail1.consecutiveFailures, 1);
    assert.equal(rFail1.ccu.currentBalance, 880.5);
    assert.equal(rFail1.runtimes.length, 1);

    // 2nd transient failure -> still ok + stale
    fakeNow += 30_000;
    const rFail2 = cache.reconcileAccount({
      accountId: 'ashleigh',
      ccuResult: { status: 'rejected', reason: new Error('Colab 服务暂时繁忙 (503)') },
      assignmentsResult: { status: 'rejected', reason: new Error('Colab 服务暂时繁忙 (503)') },
      nowMs: fakeNow,
    });
    assert.equal(rFail2.status, 'ok');
    assert.equal(rFail2.syncState, 'stale');
    assert.equal(rFail2.consecutiveFailures, 2);

    // 3rd consecutive failure -> escalates to error, STILL preserves cached balance & runtimes
    fakeNow += 30_000;
    const rFail3 = cache.reconcileAccount({
      accountId: 'ashleigh',
      ccuResult: { status: 'rejected', reason: new Error('请求超时') },
      assignmentsResult: { status: 'rejected', reason: new Error('请求超时') },
      nowMs: fakeNow,
    });
    assert.equal(rFail3.status, 'error');
    assert.equal(rFail3.syncState, 'error');
    assert.equal(rFail3.consecutiveFailures, 3);
    assert.equal(rFail3.ccu.currentBalance, 880.5);
    assert.equal(rFail3.runtimes.length, 1);

    // Partial failure: ccu updated, assignments rejected -> preserves cached runtimes and updates balance
    fakeNow += 30_000;
    const rPartial = cache.reconcileAccount({
      accountId: 'ashleigh',
      ccuResult: {
        status: 'fulfilled',
        value: { ...ccu1, currentBalance: 874.0 },
      },
      assignmentsResult: { status: 'rejected', reason: new Error('请求超时') },
      nowMs: fakeNow,
    });
    assert.equal(rPartial.ccuFresh, true);
    assert.equal(rPartial.assignmentsFresh, false);
    assert.equal(rPartial.ccu.currentBalance, 874.0);
    assert.equal(rPartial.runtimes.length, 1);

    // Full recovery resets streak to 0 and syncState to fresh
    fakeNow += 30_000;
    const rRecover = cache.reconcileAccount({
      accountId: 'ashleigh',
      ccuResult: { status: 'fulfilled', value: { ...ccu1, currentBalance: 870.0 } },
      assignmentsResult: { status: 'fulfilled', value: rts1 },
      nowMs: fakeNow,
    });
    assert.equal(rRecover.status, 'ok');
    assert.equal(rRecover.syncState, 'fresh');
    assert.equal(rRecover.consecutiveFailures, 0);

    // Auth error (invalid_grant) escalates immediately on attempt 1
    fakeNow += 30_000;
    const rAuthErr = cache.reconcileAccount({
      accountId: 'ashleigh',
      ccuResult: {
        status: 'rejected',
        reason: new Error('Google 授权已过期或被撤销 (invalid_grant)，请重新登录'),
      },
      assignmentsResult: {
        status: 'rejected',
        reason: new Error('Google 授权已过期或被撤销 (invalid_grant)，请重新登录'),
      },
      nowMs: fakeNow,
    });
    assert.equal(rAuthErr.status, 'error');
    assert.equal(rAuthErr.syncState, 'error');
    assert.equal(rAuthErr.consecutiveFailures, 1);

    // Runtime telemetry caching + idle-burn debounce (15m threshold)
    const resActive = {
      gpuName: 'NVIDIA RTX PRO 6000',
      vramUsedGb: 10.2,
      vramTotalGb: 95.6,
      gpuUtilPct: 0,
      ramUsedGb: 12.0,
      ramTotalGb: 83.5,
      diskUsedGb: 30.0,
      diskTotalGb: 112.0,
      fetchedAt: new Date(fakeNow).toISOString(),
    };
    const tStart = fakeNow;
    const tel0 = cache.reconcileRuntimeTelemetry('gpu-g4-1', resActive, null, 15, tStart);
    assert.equal(tel0.isSustainedIdle, false);
    assert.equal(tel0.idleMinutes, 0);
    assert.equal(tel0.resources.stale, false);

    // Transient null within 5m TTL preserves cached resources with stale=true; 2m still not sustained idle
    const tel2 = cache.reconcileRuntimeTelemetry('gpu-g4-1', null, null, 15, tStart + 2 * 60_000);
    assert.ok(tel2.resources);
    assert.equal(tel2.resources.stale, true);
    assert.equal(tel2.resources.vramUsedGb, 10.2);
    assert.equal(tel2.idleMinutes, 2);
    assert.equal(tel2.isSustainedIdle, false);

    // Null beyond 5m TTL expires cached resources cleanly without losing idle timer
    const tel8 = cache.reconcileRuntimeTelemetry('gpu-g4-1', null, null, 15, tStart + 8 * 60_000);
    assert.equal(tel8.resources, null);
    assert.equal(tel8.idleMinutes, 8);
    assert.equal(tel8.isSustainedIdle, false);

    // At 14m with 0% util -> still below 15m threshold
    const tel14 = cache.reconcileRuntimeTelemetry('gpu-g4-1', resActive, null, 15, tStart + 14 * 60_000);
    assert.equal(tel14.idleMinutes, 14);
    assert.equal(tel14.isSustainedIdle, false);

    // At 15m -> sustained idle triggers
    const tel15 = cache.reconcileRuntimeTelemetry('gpu-g4-1', resActive, null, 15, tStart + 15 * 60_000);
    assert.equal(tel15.idleMinutes, 15);
    assert.equal(tel15.isSustainedIdle, true);

    // Busy Jupyter kernel clears idle timer immediately
    const telKernelBusy = cache.reconcileRuntimeTelemetry(
      'gpu-g4-1',
      resActive,
      { kernelCount: 1, busyKernelCount: 1, lastActivityAt: new Date(tStart + 16 * 60_000).toISOString() },
      15,
      tStart + 16 * 60_000
    );
    assert.equal(telKernelBusy.kernelBusy, true);
    assert.equal(telKernelBusy.idleMinutes, 0);
    assert.equal(telKernelBusy.isSustainedIdle, false);
  } finally {
    cleanup();
  }
});

test('mergeLiveSnapshotWithGuard shields UI from legacy server transient errors and 1-sample idle dips', async () => {
  const { schedMod, cleanup } = await loadModules();
  try {
    const {
      createClientSyncTracker,
      mergeLiveSnapshotWithGuard,
      normalizeDashboardSnapshot,
    } = schedMod;

    const baseConfig = {
      proxyUrl: 'http://127.0.0.1:7897',
      proxyEnabled: true,
      uiMode: 'live',
      pollIntervalSec: 30,
      idleAlertMinutes: 15,
      defaultStrategy: 'worry_free',
      defaultUrgency: 'normal',
    };

    const tracker = createClientSyncTracker();
    const t0 = Date.parse('2026-12-01T12:00:00.000Z');

    const healthyRaw = {
      mode: 'live',
      config: baseConfig,
      accounts: [
        {
          id: 'ashleigh',
          label: 'ashleigh',
          email: 'ashleighfox18@gmail.com',
          note: '',
          activeGpuCount: 1,
          source: 'imported',
          createdAt: '2026-11-01T00:00:00.000Z',
          hasLegacyLink: true,
          lockedByActiveGpu: true,
          status: 'ok',
          ccu: {
            currentBalance: 883.82,
            consumptionRateHourly: 11.2,
            assignmentsCount: 1,
            eligibleGpus: ['G4', 'H100'],
          },
        },
      ],
      runtimes: [
        {
          endpoint: 'gpu-g4-1',
          sessionName: 'infinitetalk-g4',
          isGhost: false,
          accountId: 'ashleigh',
          accountLabel: 'ashleigh',
          accountEmail: 'ashleighfox18@gmail.com',
          accelerator: 'G4',
          machineShape: 'Standard',
          region: 'us-east5',
          proxyUrl: 'https://8080-gpu-g4-1.us-east5.prod.r.colab.dev',
          tokenExpiresInSeconds: 3000,
          owner: 'session:infinitetalk-g4',
          ownerNote: '',
          lastExecutionAt: null,
          resources: {
            gpuName: 'NVIDIA RTX PRO 6000',
            vramUsedGb: 60.7,
            vramTotalGb: 95.6,
            gpuUtilPct: 97,
            ramUsedGb: 20,
            ramTotalGb: 83.5,
            diskUsedGb: 40,
            diskTotalGb: 112,
            fetchedAt: new Date(t0).toISOString(),
          },
        },
      ],
      alerts: [],
      totals: {
        totalBalance: 883.82,
        totalHourlyBurn: 11.2,
        activeRuntimeCount: 1,
        inUseCount: 1,
        idleBurnCount: 0,
        ghostCount: 0,
      },
      fetchedAt: new Date(t0).toISOString(),
    };

    const s0 = mergeLiveSnapshotWithGuard(
      null,
      normalizeDashboardSnapshot(healthyRaw, baseConfig),
      tracker,
      t0
    );
    assert.equal(s0.totals.totalBalance, 883.82);
    assert.equal(s0.runtimes.length, 1);

    // Pre-restart legacy server suddenly catches error and returns ccu: null, runtimes: [], ACCOUNT_ERROR alert
    const legacyErrRaw = {
      mode: 'live',
      config: baseConfig,
      accounts: [
        {
          id: 'ashleigh',
          label: 'ashleigh',
          email: 'ashleighfox18@gmail.com',
          note: '',
          activeGpuCount: 0,
          source: 'imported',
          createdAt: '2026-11-01T00:00:00.000Z',
          hasLegacyLink: true,
          lockedByActiveGpu: false,
          status: 'error',
          error: 'fetch failed',
          ccu: null,
        },
      ],
      runtimes: [],
      alerts: [
        {
          id: 'acct-err-ashleigh',
          severity: 'warning',
          code: 'ACCOUNT_ERROR',
          title: '账号 ashleigh 查询失败',
          detail: 'fetch failed',
          accountId: 'ashleigh',
        },
      ],
      totals: {
        totalBalance: 0,
        totalHourlyBurn: 0,
        activeRuntimeCount: 0,
        inUseCount: 0,
        idleBurnCount: 0,
        ghostCount: 0,
      },
      fetchedAt: new Date(t0 + 30_000).toISOString(),
    };

    // Failure 1 -> shielded (stale, KPIs intact, alert suppressed)
    const s1 = mergeLiveSnapshotWithGuard(s0, normalizeDashboardSnapshot(legacyErrRaw, baseConfig), tracker, t0 + 30_000);
    assert.equal(s1.accounts[0].status, 'ok');
    assert.equal(s1.accounts[0].syncState, 'stale');
    assert.equal(s1.totals.totalBalance, 883.82);
    assert.equal(s1.runtimes.length, 1);
    assert.equal(s1.runtimes[0].resources.stale, true);
    assert.equal(s1.alerts.length, 0);

    // Failure 2 -> still shielded
    const s2 = mergeLiveSnapshotWithGuard(s1, normalizeDashboardSnapshot(legacyErrRaw, baseConfig), tracker, t0 + 60_000);
    assert.equal(s2.accounts[0].syncState, 'stale');
    assert.equal(s2.alerts.length, 0);

    // Failure 3 -> escalates to error alert, while preserving cached balance
    const s3 = mergeLiveSnapshotWithGuard(s2, normalizeDashboardSnapshot(legacyErrRaw, baseConfig), tracker, t0 + 90_000);
    assert.equal(s3.accounts[0].status, 'error');
    assert.equal(s3.accounts[0].syncState, 'error');
    assert.equal(s3.totals.totalBalance, 883.82);
    assert.equal(s3.alerts.some((a) => a.code === 'ACCOUNT_ERROR'), true);

    // Single-sample gpuUtilPct=0 with IDLE_BURN alert from legacy server without idleMinutes -> suppressed
    const oneDipIdleRaw = {
      ...healthyRaw,
      runtimes: [
        {
          ...healthyRaw.runtimes[0],
          resources: { ...healthyRaw.runtimes[0].resources, gpuUtilPct: 0 },
        },
      ],
      alerts: [
        {
          id: 'idle-gpu-g4-1',
          severity: 'warning',
          code: 'IDLE_BURN',
          title: 'infinitetalk-g4 GPU 利用率极低 (0%)',
          detail: '...',
          accountId: 'ashleigh',
          endpoint: 'gpu-g4-1',
        },
      ],
      fetchedAt: new Date(t0 + 120_000).toISOString(),
    };
    const sDip = mergeLiveSnapshotWithGuard(s3, normalizeDashboardSnapshot(oneDipIdleRaw, baseConfig), tracker, t0 + 120_000);
    assert.equal(sDip.accounts[0].syncState, 'fresh');
    assert.equal(sDip.totals.idleBurnCount, 0);
    assert.equal(sDip.alerts.some((a) => a.code === 'IDLE_BURN'), false);
  } finally {
    cleanup();
  }
});

test('Multi-signal idle detection handles missing gpuUtil, disk/ram/vram motion, keepalive sleep loops, cold starts, task heartbeats & snooze expiry', async () => {
  const { cacheMod, schedMod, storeMod, cleanup } = await loadModules();
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-snooze-test-'));
  try {
    const { DashboardCache } = cacheMod;
    const { classifyRuntimeUsage, mergeLiveSnapshotWithGuard, createClientSyncTracker, normalizeDashboardSnapshot } = schedMod;
    const { PluginStore } = storeMod;

    let now = Date.parse('2026-12-01T14:00:00.000Z');
    const cache = new DashboardCache(() => now);

    // 1. gpuUtilPct === null with static bare VRAM triggers bare_idle after 10m
    const bareNullUtil = {
      gpuName: 'NVIDIA L4',
      vramUsedGb: 0.4,
      vramTotalGb: 23.0,
      gpuUtilPct: null,
      ramUsedGb: 6.0,
      ramTotalGb: 53.0,
      diskUsedGb: 20.0,
      diskTotalGb: 112.0,
      fetchedAt: new Date(now).toISOString(),
    };
    const b0 = cache.reconcileRuntimeTelemetry('ep-null-util', bareNullUtil, null, 15, now);
    assert.equal(b0.idleThresholdMinutes, 10);
    assert.equal(b0.isSustainedIdle, false);

    // Disk download growth (+1.2 GB) resets idle timer even with gpuUtilPct === null
    now += 8 * 60_000;
    const bDl = cache.reconcileRuntimeTelemetry(
      'ep-null-util',
      { ...bareNullUtil, diskUsedGb: 21.2, fetchedAt: new Date(now).toISOString() },
      null,
      15,
      now
    );
    assert.equal(bDl.idleMinutes, 0);
    assert.equal(bDl.isSustainedIdle, false);

    // Static sample after download finishes starts idle timer at 0m, then +10m triggers bare_idle
    now += 60_000;
    const bIdleStart = cache.reconcileRuntimeTelemetry(
      'ep-null-util',
      { ...bareNullUtil, diskUsedGb: 21.2, fetchedAt: new Date(now).toISOString() },
      null,
      15,
      now
    );
    assert.equal(bIdleStart.idleMinutes, 0);
    assert.equal(bIdleStart.isSustainedIdle, false);

    now += 10 * 60_000;
    const bIdle = cache.reconcileRuntimeTelemetry(
      'ep-null-util',
      { ...bareNullUtil, diskUsedGb: 21.2, fetchedAt: new Date(now).toISOString() },
      null,
      15,
      now
    );
    assert.equal(bIdle.idleMinutes, 10);
    assert.equal(bIdle.isSustainedIdle, true);
    assert.equal(bIdle.idleReason, 'bare_idle');

    // 2. keepalive script holding kernelBusy=true on bare GPU triggers keepalive_idle after 20m
    const kaRes = { ...bareNullUtil, gpuUtilPct: 0, fetchedAt: new Date(now).toISOString() };
    const kaBusy = { kernelCount: 1, busyKernelCount: 1, lastActivityAt: new Date(now).toISOString() };
    const k0 = cache.reconcileRuntimeTelemetry('ep-keepalive', kaRes, kaBusy, 15, now);
    assert.equal(k0.idleThresholdMinutes, 20);
    assert.equal(k0.isSustainedIdle, false);

    const k20 = cache.reconcileRuntimeTelemetry('ep-keepalive', kaRes, kaBusy, 15, now + 20 * 60_000);
    assert.equal(k20.isSustainedIdle, true);
    assert.equal(k20.idleReason, 'keepalive_idle');

    // Whereas busy kernel with loaded VRAM (14 GB) clears idle timer
    const kLoaded = cache.reconcileRuntimeTelemetry(
      'ep-keepalive',
      { ...kaRes, vramUsedGb: 14.0 },
      kaBusy,
      15,
      now + 21 * 60_000
    );
    assert.equal(kLoaded.idleMinutes, 0);
    assert.equal(kLoaded.isSustainedIdle, false);

    // 3. Cold-start backfill for bare idle GPU & high-cost ready_timeout card
    const c0 = cache.reconcileRuntimeTelemetry(
      'ep-cold-bare',
      kaRes,
      { kernelCount: 1, busyKernelCount: 0, lastActivityAt: new Date(now - 25 * 60_000).toISOString() },
      15,
      now
    );
    assert.equal(c0.idleMinutes, 25);
    assert.equal(c0.isSustainedIdle, true);
    assert.equal(c0.idleReason, 'bare_idle');

    const readyTimedOut = cache.reconcileRuntimeTelemetry(
      'ep-ready-g4',
      kaRes,
      null,
      15,
      now,
      {
        leaseState: 'ready',
        leaseCreatedAt: new Date(now - 25 * 60_000).toISOString(),
        accelerator: 'G4',
        machineShape: 'Standard',
      }
    );
    assert.equal(readyTimedOut.idleThresholdMinutes, 20);
    assert.equal(readyTimedOut.isSustainedIdle, true);
    assert.equal(readyTimedOut.idleReason, 'ready_timeout');

    // Frontend classifyRuntimeUsage aligns with backend ready_timeout (no green/yellow split)
    assert.equal(
      classifyRuntimeUsage(
        {
          endpoint: 'ep-ready-g4',
          sessionName: 'ready-g4',
          isGhost: false,
          accountId: 'a1',
          accountLabel: 'a1',
          accountEmail: 'a1@example.com',
          accelerator: 'G4',
          machineShape: 'Standard',
          region: 'us-east5',
          proxyUrl: '',
          tokenExpiresInSeconds: 3600,
          leaseState: 'ready',
          owner: '待用 · 等待 Agent 认领',
          ownerNote: '',
          lastExecutionAt: null,
          resources: kaRes,
          idleMinutes: readyTimedOut.idleMinutes,
          idleReason: readyTimedOut.idleReason,
        },
        15
      ),
      'idle_burn'
    );

    // 4. Active Task Pool heartbeat suppresses idle timer; stale task heartbeat (>10m) does not
    const tTaskFresh = cache.reconcileRuntimeTelemetry('ep-task-bound', kaRes, null, 15, now, {
      activeTaskUpdatedAt: new Date(now - 2 * 60_000).toISOString(),
    });
    assert.equal(tTaskFresh.idleMinutes, 0);
    assert.equal(tTaskFresh.isSustainedIdle, false);

    const tTaskStale0 = cache.reconcileRuntimeTelemetry('ep-task-stale', kaRes, null, 15, now, {
      activeTaskUpdatedAt: new Date(now - 15 * 60_000).toISOString(),
    });
    assert.equal(tTaskStale0.idleMinutes, 0);
    const tTaskStale10 = cache.reconcileRuntimeTelemetry('ep-task-stale', kaRes, null, 15, now + 10 * 60_000, {
      activeTaskUpdatedAt: new Date(now - 25 * 60_000).toISOString(),
    });
    assert.equal(tTaskStale10.isSustainedIdle, true);

    // 5. PluginStore.setLeaseSnooze persistence + mergeLiveSnapshotWithGuard snooze expiry
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    const snoozed = await store.setLeaseSnooze('ep-snooze', 60, { sessionName: 's1', accountId: 'a1' });
    assert.ok(snoozed.snoozeUntil);
    const leasesAfterSet = await store.getLeases();
    assert.equal(leasesAfterSet['ep-snooze'].snoozeUntil, snoozed.snoozeUntil);

    const cleared = await store.setLeaseSnooze('ep-snooze', 0);
    assert.equal(cleared.snoozeUntil, null);
    const leasesAfterClear = await store.getLeases();
    assert.equal(leasesAfterClear['ep-snooze'].snoozeUntil, undefined);

    const tracker = createClientSyncTracker();
    const baseCfg = {
      proxyUrl: 'http://127.0.0.1:7897',
      proxyEnabled: true,
      uiMode: 'live',
      pollIntervalSec: 30,
      idleAlertMinutes: 15,
      defaultStrategy: 'worry_free',
      defaultUrgency: 'normal',
    };
    const makeSnap = (snoozeIso) =>
      normalizeDashboardSnapshot(
        {
          mode: 'live',
          config: baseCfg,
          accounts: [
            {
              id: 'a1',
              label: 'a1',
              email: 'a1@example.com',
              note: '',
              activeGpuCount: 1,
              source: 'imported',
              createdAt: new Date(now).toISOString(),
              hasLegacyLink: true,
              lockedByActiveGpu: true,
              status: 'ok',
              syncState: 'fresh',
              ccu: { currentBalance: 500, consumptionRateHourly: 2.33, assignmentsCount: 1 },
            },
          ],
          runtimes: [
            {
              endpoint: 'ep-snooze',
              sessionName: 's1',
              isGhost: false,
              accountId: 'a1',
              accountLabel: 'a1',
              accountEmail: 'a1@example.com',
              accelerator: 'L4',
              machineShape: 'Standard',
              region: 'us-central1',
              proxyUrl: '',
              tokenExpiresInSeconds: 3000,
              owner: 'test',
              ownerNote: '',
              lastExecutionAt: null,
              resources: kaRes,
              idleMinutes: 25,
              idleReason: 'bare_idle',
              snoozeUntil: snoozeIso,
              keepConfirmed: Boolean(snoozeIso && Date.parse(snoozeIso) > now),
            },
          ],
          tasks: [],
          alerts: [
            {
              id: 'idle-ep-snooze',
              severity: 'warning',
              code: 'IDLE_BURN',
              title: 'idle',
              detail: 'idle',
              accountId: 'a1',
              endpoint: 'ep-snooze',
            },
          ],
          fetchedAt: new Date(now).toISOString(),
        },
        baseCfg
      );

    // Active snooze suppresses alert & idleBurnCount
    const futureSnooze = new Date(now + 30 * 60_000).toISOString();
    const sSnoozed = mergeLiveSnapshotWithGuard(null, makeSnap(futureSnooze), tracker, now);
    assert.equal(sSnoozed.runtimes[0].keepConfirmed, true);
    assert.equal(sSnoozed.totals.idleBurnCount, 0);
    assert.equal(sSnoozed.alerts.some((a) => a.code === 'IDLE_BURN'), false);

    // Expired snooze wakes alert back up automatically even when prev had keepConfirmed=true
    const sExpired = mergeLiveSnapshotWithGuard(sSnoozed, makeSnap(futureSnooze), tracker, now + 35 * 60_000);
    assert.equal(sExpired.runtimes[0].keepConfirmed, false);
    assert.equal(sExpired.totals.idleBurnCount, 1);
    assert.equal(sExpired.alerts.some((a) => a.code === 'IDLE_BURN'), true);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
    cleanup();
  }
});

test('fetchRuntimeResources scales Colab [0,1] gpuUtilization (including 1.0 -> 100%), handles percents, and honors AbortSignal', async () => {
  const { runtimeMod, cacheMod } = await loadModules();
  const { fetchRuntimeResources, fetchRuntimeKernels, normalizeGpuUtilPct } = runtimeMod;
  const { DashboardCache } = cacheMod;

  let currentUtil = 1;
  let usePercentField = false;
  let requestCount = 0;

  const server = http.createServer((req, res) => {
    requestCount += 1;
    if (req.url === '/api/colab/resources') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const gpuPayload = usePercentField
        ? {
            name: 'NVIDIA A100-SXM4-80GB',
            memoryUsedBytes: 10 * 1024 ** 3,
            memoryTotalBytes: 80 * 1024 ** 3,
            gpuUtilizationPercent: currentUtil,
          }
        : {
            name: 'NVIDIA A100-SXM4-80GB',
            memoryUsedBytes: 10 * 1024 ** 3,
            memoryTotalBytes: 80 * 1024 ** 3,
            gpuUtilization: currentUtil,
          };
      res.end(
        JSON.stringify({
          gpus: [gpuPayload],
          memory: {
            totalBytes: 80 * 1024 ** 3,
            freeBytes: 60 * 1024 ** 3,
          },
          disks: [
            {
              filesystem: {
                totalBytes: 100 * 1024 ** 3,
                usedBytes: 25 * 1024 ** 3,
              },
            },
          ],
        })
      );
      return;
    }
    if (req.url === '/api/kernels') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { execution_state: 'busy', last_activity: '2026-12-01T15:00:00.000Z' },
          { execution_state: 'idle', last_activity: '2026-12-01T14:50:00.000Z' },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const directProxyCfg = { proxyEnabled: false, proxyUrl: '', proxyPool: [], proxyPoolStrategy: 'per_account' };

  try {
    // Official Google Colab _resource_monitor.py reports int(util)/100 in [0.0, 1.0]:
    // 1.0 (JSON 1) represents 100% load, 0.01 represents 1% load.
    currentUtil = 1;
    usePercentField = false;
    const rFull = await fetchRuntimeResources(baseUrl, 'tok-1', directProxyCfg);
    assert.ok(rFull);
    assert.equal(rFull.gpuUtilPct, 100, 'Colab gpuUtilization=1 (1.0) must normalize to 100%');
    assert.equal(rFull.vramUsedGb, 10);
    assert.equal(rFull.vramTotalGb, 80);
    assert.equal(rFull.ramUsedGb, 20);
    assert.equal(rFull.diskUsedGb, 25);

    // 100%-loaded GPU must NEVER trigger idle-burn even with static VRAM and idle kernel
    let fakeNow = Date.parse('2026-12-02T01:00:00.000Z');
    const idleCache = new DashboardCache(() => fakeNow);
    const t0 = idleCache.reconcileRuntimeTelemetry('m-full-load', rFull, null, 15);
    assert.equal(t0.idleReason, null);
    fakeNow += 30 * 60_000;
    const t1 = idleCache.reconcileRuntimeTelemetry('m-full-load', rFull, null, 15);
    assert.equal(t1.idleReason, null, '100% GPU load must not trigger false idle-burn alert');
    assert.equal(t1.idleMinutes, 0);

    // Fractional 0.01 -> 1%
    currentUtil = 0.01;
    const rOnePct = await fetchRuntimeResources(baseUrl, 'tok-1', directProxyCfg);
    assert.equal(rOnePct?.gpuUtilPct, 1, 'Colab gpuUtilization=0.01 must normalize to 1%');

    // Fractional 0.42 -> 42%
    currentUtil = 0.42;
    const rFrac = await fetchRuntimeResources(baseUrl, 'tok-1', directProxyCfg);
    assert.equal(rFrac?.gpuUtilPct, 42);

    // Zero -> 0%
    currentUtil = 0;
    const rZero = await fetchRuntimeResources(baseUrl, 'tok-1', directProxyCfg);
    assert.equal(rZero?.gpuUtilPct, 0);

    // Already-scaled percentage > 1 (e.g. 98 -> 98%, 150 -> clamped to 100%)
    currentUtil = 98;
    const rHigh = await fetchRuntimeResources(baseUrl, 'tok-1', directProxyCfg);
    assert.equal(rHigh?.gpuUtilPct, 98);

    currentUtil = 150;
    const rOver = await fetchRuntimeResources(baseUrl, 'tok-1', directProxyCfg);
    assert.equal(rOver?.gpuUtilPct, 100);

    // Negative / invalid -> null
    currentUtil = -0.1;
    const rNeg = await fetchRuntimeResources(baseUrl, 'tok-1', directProxyCfg);
    assert.equal(rNeg?.gpuUtilPct, null);

    // Explicit percent field keeps 1 as 1%
    usePercentField = true;
    currentUtil = 1;
    const rExplicitPct = await fetchRuntimeResources(baseUrl, 'tok-1', directProxyCfg);
    assert.equal(rExplicitPct?.gpuUtilPct, 1);

    // Direct normalizeGpuUtilPct unit checks
    assert.equal(normalizeGpuUtilPct('1'), 100);
    assert.equal(normalizeGpuUtilPct('0.01'), 1);
    assert.equal(normalizeGpuUtilPct(0.996), 100);
    assert.equal(normalizeGpuUtilPct(1, { unit: 'percent' }), 1);
    assert.equal(normalizeGpuUtilPct(Number.NaN), null);
    assert.equal(normalizeGpuUtilPct(null), null);

    // Kernels probe works against local mock
    const kernels = await fetchRuntimeKernels(baseUrl, 'tok-1', directProxyCfg);
    assert.deepEqual(kernels, {
      kernelCount: 2,
      busyKernelCount: 1,
      lastActivityAt: '2026-12-01T15:00:00.000Z',
    });

    // Pre-aborted AbortSignal returns null without issuing HTTP request
    const countBeforeAbort = requestCount;
    const ac = new AbortController();
    ac.abort();
    const rAborted = await fetchRuntimeResources(baseUrl, 'tok-1', directProxyCfg, { signal: ac.signal });
    const kAborted = await fetchRuntimeKernels(baseUrl, 'tok-1', directProxyCfg, { signal: ac.signal });
    assert.equal(rAborted, null);
    assert.equal(kAborted, null);
    assert.equal(requestCount, countBeforeAbort, 'pre-aborted probes must not issue any HTTP requests');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('DashboardCache probe-failure blindspot never reports vram_resident while ready_timeout honors leaseReadySince', async () => {
  const { cacheMod } = await loadModules();
  const { DashboardCache } = cacheMod;

  let now = Date.parse('2026-12-01T16:00:00.000Z');
  const cache = new DashboardCache(() => now);

  // Case 1: Loaded VRAM sample followed by prolonged probe failures (resources === null) past 5m TTL and 15m threshold
  const loadedRes = {
    gpuName: 'NVIDIA A100',
    vramUsedGb: 32.0,
    vramTotalGb: 80.0,
    gpuUtilPct: 0,
    ramUsedGb: 18.0,
    ramTotalGb: 83.5,
    diskUsedGb: 30.0,
    diskTotalGb: 112.0,
    fetchedAt: new Date(now).toISOString(),
  };
  const s0 = cache.reconcileRuntimeTelemetry('ep-blind-1', loadedRes, null, 15, now);
  assert.equal(s0.isSustainedIdle, false);

  // Beyond 5m stale TTL (+8m) and beyond 15m threshold (+25m) with resources === null -> MUST NOT report vram_resident!
  const s8 = cache.reconcileRuntimeTelemetry('ep-blind-1', null, null, 15, now + 8 * 60_000);
  assert.equal(s8.resources, null);
  assert.equal(s8.isSustainedIdle, false);
  assert.equal(s8.idleReason, null);

  const s25 = cache.reconcileRuntimeTelemetry('ep-blind-1', null, null, 15, now + 25 * 60_000);
  assert.equal(s25.resources, null);
  assert.equal(s25.isSustainedIdle, false, 'probe-failure blindspot must never flag sustained idle');
  assert.equal(s25.idleReason, null, 'probe-failure blindspot must never report vram_resident');

  // Case 2: Never had resources (null from start) for 30m -> never flags idle
  const n0 = cache.reconcileRuntimeTelemetry('ep-blind-init', null, null, 15, now);
  assert.equal(n0.isSustainedIdle, false);
  const n30 = cache.reconcileRuntimeTelemetry('ep-blind-init', null, null, 15, now + 30 * 60_000);
  assert.equal(n30.isSustainedIdle, false);
  assert.equal(n30.idleReason, null);

  // Case 3: READY card with resources === null STILL triggers ready_timeout based on leaseReadySince (not leaseCreatedAt)
  const readyAged = cache.reconcileRuntimeTelemetry('ep-ready-blind', null, null, 15, now, {
    leaseState: 'ready',
    leaseReadySince: new Date(now - 25 * 60_000).toISOString(),
    leaseCreatedAt: new Date(now - 2 * 60_000).toISOString(),
    accelerator: 'G4',
    machineShape: 'Standard',
  });
  assert.equal(readyAged.isSustainedIdle, true);
  assert.equal(readyAged.idleReason, 'ready_timeout');
  assert.equal(readyAged.idleThresholdMinutes, 20);

  // Case 4: READY card recently released to ready (5m ago) does NOT timeout even if leaseCreatedAt is 60m old
  const readyFresh = cache.reconcileRuntimeTelemetry('ep-ready-fresh', null, null, 15, now, {
    leaseState: 'ready',
    leaseReadySince: new Date(now - 5 * 60_000).toISOString(),
    leaseCreatedAt: new Date(now - 60 * 60_000).toISOString(),
    accelerator: 'G4',
    machineShape: 'Standard',
  });
  assert.equal(readyFresh.isSustainedIdle, false);
  assert.equal(readyFresh.idleReason, null);
});

test('buildLiveDashboard detects pure OAuth ghost GPUs, separates readyCount/inUseCount, prunes stale leases only when fresh, and honors force refresh', async () => {
  const { cacheMod, storeMod, dashboardMod } = await loadModules();
  const { DashboardCache } = cacheMod;
  const { PluginStore } = storeMod;
  const { buildLiveDashboard, PROTOCOL_VERSION } = dashboardMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-dash-test-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
    await store.saveAccount(
      {
        id: 'oauth-1',
        label: 'OAuth Pro+',
        email: 'oauth1@example.com',
        note: 'primary',
        tierTag: 'Pro+',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      { refreshToken: 'rt-oauth-1', clientId: 'cid', clientSecret: 'csec' }
    );

    // Seed a stale lease for a stopped GPU to test assignmentsFresh pruning
    await store.registerReadyCard({
      endpoint: 'ep-stopped-stale',
      accountId: 'oauth-1',
      sessionName: 'old-session',
      accelerator: 'L4',
      machineShape: 'Standard',
    });

    let ccuCalls = 0;
    let assignmentsFail = false;
    let activeAssignments = [
      {
        endpoint: 'ep-ghost-oauth',
        accelerator: 'G4',
        shape: 0,
        runtimeProxyInfo: { url: '', token: '', tokenExpiresInSeconds: 3600 },
      },
      {
        endpoint: 'ep-ready-1',
        accelerator: 'L4',
        shape: 0,
        runtimeProxyInfo: { url: '', token: '', tokenExpiresInSeconds: 3600 },
      },
    ];

    await store.registerReadyCard({
      endpoint: 'ep-ready-1',
      accountId: 'oauth-1',
      sessionName: 'standby-l4',
      accelerator: 'L4',
      machineShape: 'Standard',
    });

    const mockApi = {
      async getCcuInfo() {
        ccuCalls += 1;
        return {
          currentBalance: 420.5,
          consumptionRateHourly: 13.53,
          assignmentsCount: activeAssignments.length,
          eligibleGpus: ['G4', 'L4'],
        };
      },
      async listAssignments() {
        if (assignmentsFail) throw new Error('proxy timeout');
        return activeAssignments;
      },
    };
    const mockAuth = {};
    const mockRacer = {
      getRateLimitedAccounts: () => new Map([['oauth-1', { until: Date.now() + 60_000 }]]),
      getSnapshot: () => null,
    };
    const cache = new DashboardCache();

    // 1. Pure OAuth account with active GPU lacking lease & task -> isGhost === true
    const snap1 = await buildLiveDashboard(store, mockAuth, mockApi, cache, mockRacer, {
      serverBuildId: 'build-v3-test',
    });
    assert.equal(snap1.protocolVersion, PROTOCOL_VERSION);
    assert.equal(snap1.protocolVersion, 3);
    assert.equal(snap1.serverBuildId, 'build-v3-test');
    assert.ok(snap1.proxyPoolStatus);
    assert.equal(snap1.accounts[0].tierTag, undefined, 'AccountDashboardView must not emit legacy tierTag');
    assert.equal('tierTag' in snap1.accounts[0], false);
    assert.equal(snap1.accounts[0].rateLimited412, true);

    const ghostRt = snap1.runtimes.find((r) => r.endpoint === 'ep-ghost-oauth');
    const readyRt = snap1.runtimes.find((r) => r.endpoint === 'ep-ready-1');
    assert.equal(ghostRt?.isGhost, true, 'pure OAuth GPU without lease or bound task must be flagged as ghost');
    assert.equal(readyRt?.isGhost, false);
    assert.equal(readyRt?.leaseState, 'ready');
    assert.equal(snap1.totals.ghostCount, 1);
    assert.equal(snap1.totals.readyCount, 1);
    assert.equal(snap1.totals.inUseCount, 0);
    assert.equal(snap1.totals.activeRuntimeCount, 2);
    assert.ok(snap1.alerts.some((a) => a.code === 'GHOST_GPU' && a.endpoint === 'ep-ghost-oauth'));

    // Stale lease for ep-stopped-stale must have been pruned because assignmentsFresh === true
    const leasesAfterFresh = await store.getLeases();
    assert.equal(leasesAfterFresh['ep-stopped-stale'], undefined);
    assert.ok(leasesAfterFresh['ep-ready-1']);

    // 2. Cooldown cache returns cached result within 3s without re-calling api.getCcuInfo
    const callsBeforeCached = ccuCalls;
    await buildLiveDashboard(store, mockAuth, mockApi, cache, mockRacer, { serverBuildId: 'build-v3-test' });
    assert.equal(ccuCalls, callsBeforeCached, 'normal call within 3s must hit snapshot cache');

    // 3. Binding a running task to ep-ghost-oauth clears isGhost and moves it to inUseCount; force: true bypasses 3s cache
    await store.upsertTask({
      id: 'task-bind-oauth',
      title: 'Bound OAuth Job',
      status: 'running',
      assignedEndpoint: 'ep-ghost-oauth',
      estimatedMinutes: 30,
    });
    const snap2 = await buildLiveDashboard(store, mockAuth, mockApi, cache, mockRacer, {
      force: true,
      serverBuildId: 'build-v3-test',
    });
    assert.equal(ccuCalls, callsBeforeCached + 1, 'force: true must bypass 3s snapshot cache');
    const boundRt = snap2.runtimes.find((r) => r.endpoint === 'ep-ghost-oauth');
    assert.equal(boundRt?.isGhost, false, 'GPU bound to a running task must NOT be flagged as ghost');
    assert.equal(snap2.totals.ghostCount, 0);
    assert.equal(snap2.totals.readyCount, 1);
    assert.equal(snap2.totals.inUseCount, 1);

    // 4. When listAssignments fails (assignmentsFresh === false), leases MUST NOT be pruned
    await store.claimCard('ep-keep-during-outage', 'agent', '', {
      accountId: 'oauth-1',
      sessionName: 'outage-guard',
      accelerator: 'L4',
      machineShape: 'Standard',
    });
    assignmentsFail = true;
    await buildLiveDashboard(store, mockAuth, mockApi, cache, mockRacer, {
      force: true,
      serverBuildId: 'build-v3-test',
    });
    const leasesDuringOutage = await store.getLeases();
    assert.ok(
      leasesDuringOutage['ep-keep-during-outage'],
      'leases must NOT be pruned when listAssignments failed (assignmentsFresh=false)'
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('In-process tool handlers: colab_refresh_card_token, app_account_remove fail-closed, colab_status filtering, and app_test_proxy_pool draft clearing', async () => {
  const { cacheMod, storeMod, appToolsMod, agentToolsMod } = await loadModules();
  const { DashboardCache } = cacheMod;
  const { PluginStore } = storeMod;
  const { registerAppOnlyTools } = appToolsMod;
  const { registerAgentTools } = agentToolsMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-tools-test-'));

  // Two local TCP proxy stubs that immediately answer HTTP 407 (ZERO outbound internet traffic!)
  let hitsLegacy = 0;
  let hitsSaved = 0;
  const makeStubProxy = (onHit) =>
    net.createServer((socket) => {
      onHit();
      socket.once('data', () => {
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n');
      });
      socket.on('error', () => {});
    });

  const legacyProxySrv = makeStubProxy(() => {
    hitsLegacy += 1;
  });
  const savedProxySrv = makeStubProxy(() => {
    hitsSaved += 1;
  });
  await Promise.all([
    new Promise((resolve) => legacyProxySrv.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => savedProxySrv.listen(0, '127.0.0.1', resolve)),
  ]);
  const legacyUrl = `http://127.0.0.1:${legacyProxySrv.address().port}`;
  const savedUrl = `http://127.0.0.1:${savedProxySrv.address().port}`;

  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.updateConfig({
      proxyEnabled: false,
      proxyUrl: '',
      proxyPool: [],
      proxyPoolStrategy: 'per_account',
    });

    await store.saveAccount(
      {
        id: 'acct-a',
        label: 'Alpha',
        email: 'a@example.com',
        note: '',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      { refreshToken: 'rt-a', clientId: 'cid', clientSecret: 'csec' }
    );
    await store.saveAccount(
      {
        id: 'acct-b',
        label: 'Beta',
        email: 'b@example.com',
        note: '',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      { refreshToken: 'rt-b', clientId: 'cid', clientSecret: 'csec' }
    );
    await store.registerReadyCard({
      endpoint: 'ep-a1',
      accountId: 'acct-a',
      sessionName: 'ready-a',
      accelerator: 'L4',
      machineShape: 'Standard',
    });

    let removeListMode = 'error'; // 'error' | 'active' | 'empty'
    const invalidatedTokens = [];
    const mockAuth = {
      invalidateToken: (id) => invalidatedTokens.push(id),
    };
    const mockApi = {
      async getCcuInfo(accountId) {
        return {
          currentBalance: accountId === 'acct-a' ? 300 : 700,
          consumptionRateHourly: accountId === 'acct-a' ? 2.33 : 11.2,
          assignmentsCount: 1,
          eligibleGpus: ['G4', 'L4'],
        };
      },
      async listAssignments(accountId) {
        if (accountId === 'acct-remove-test') {
          if (removeListMode === 'error') throw new Error('network unreachable');
          if (removeListMode === 'active') {
            return [{ endpoint: 'ep-busy', accelerator: 'G4', shape: 0 }];
          }
          return [];
        }
        if (accountId === 'acct-a') {
          return [{ endpoint: 'ep-a1', accelerator: 'L4', shape: 0, runtimeProxyInfo: { url: '', token: '', tokenExpiresInSeconds: 3600 } }];
        }
        if (accountId === 'acct-b') {
          return [{ endpoint: 'ep-b-ghost', accelerator: 'G4', shape: 0, runtimeProxyInfo: { url: '', token: '', tokenExpiresInSeconds: 3600 } }];
        }
        return [];
      },
      async refreshRuntimeProxyToken(accountId, endpoint) {
        if (accountId === 'acct-a' && endpoint === 'ep-a1') {
          return {
            endpoint,
            accountId,
            proxyUrl: 'https://8080-ep-a1.prod.r.colab.dev',
            proxyToken: 'fresh-tok-a1',
            tokenExpiresInSeconds: 3599,
            refreshedAt: '2026-12-01T17:00:00.000Z',
          };
        }
        if (accountId === 'acct-b' && endpoint === 'ep-b-ghost') {
          return {
            endpoint,
            accountId,
            proxyUrl: 'https://8080-ep-b.prod.r.colab.dev',
            proxyToken: 'fresh-tok-b',
            tokenExpiresInSeconds: 3500,
            refreshedAt: '2026-12-01T17:00:01.000Z',
          };
        }
        return null;
      },
    };

    const tools = new Map();
    const mockServer = {
      registerTool(name, cfg, handler) {
        tools.set(name, { cfg, handler });
      },
    };
    const cache = new DashboardCache();
    registerAgentTools(mockServer, 'ui://agy-colab/panel.html', store, mockAuth, mockApi, cache, undefined, 'build-inproc');
    registerAppOnlyTools(mockServer, 'ui://agy-colab/panel.html', store, mockAuth, mockApi, cache, undefined, 'build-inproc');

    // 1. colab_refresh_card_token: explicit accountId, via lease, via account scan, and missing error
    const refreshHandler = tools.get('colab_refresh_card_token').handler;
    const rExplicit = await refreshHandler({ endpoint: 'ep-a1', accountId: 'acct-a' });
    assert.equal(rExplicit.structuredContent.proxyToken, 'fresh-tok-a1');
    assert.equal(rExplicit.structuredContent.accountId, 'acct-a');

    const rViaLease = await refreshHandler({ endpoint: 'ep-a1' });
    assert.equal(rViaLease.structuredContent.proxyToken, 'fresh-tok-a1');

    const rViaScan = await refreshHandler({ endpoint: 'ep-b-ghost' });
    assert.equal(rViaScan.structuredContent.proxyToken, 'fresh-tok-b');
    assert.equal(rViaScan.structuredContent.accountId, 'acct-b');

    await assert.rejects(() => refreshHandler({ endpoint: 'ep-nonexistent' }), /未在任何账号下找到活跃显卡/);

    // 2. colab_status: accountId filtering scopes alerts & totals and avoids "undefined/undefined GB"
    const statusHandler = tools.get('colab_status').handler;
    const stAll = await statusHandler({});
    assert.equal(stAll.structuredContent.accounts.length, 2);
    assert.equal(stAll.structuredContent.totals.ghostCount, 1);
    assert.ok(stAll.structuredContent.alerts.some((a) => a.accountId === 'acct-b' && a.code === 'GHOST_GPU'));
    assert.ok(!stAll.content[0].text.includes('undefined'), 'status text must never contain undefined');

    const stFiltered = await statusHandler({ accountId: 'acct-a' });
    assert.equal(stFiltered.structuredContent.accounts.length, 1);
    assert.equal(stFiltered.structuredContent.accounts[0].id, 'acct-a');
    assert.equal(stFiltered.structuredContent.runtimes.length, 1);
    assert.equal(stFiltered.structuredContent.alerts.length, 0, 'filtered colab_status must not leak alerts from other accounts');
    assert.equal(stFiltered.structuredContent.totals.totalBalance, 300);
    assert.equal(stFiltered.structuredContent.totals.readyCount, 1);
    assert.equal(stFiltered.structuredContent.totals.ghostCount, 0);

    // 3. app_account_remove: fail-closed when listAssignments throws, allowed with force:true, still refused if active GPU
    await store.saveAccount(
      {
        id: 'acct-remove-test',
        label: 'Removable',
        email: 'rm@example.com',
        note: '',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      { refreshToken: 'rt-rm', clientId: 'cid', clientSecret: 'csec' }
    );
    const removeHandler = tools.get('app_account_remove').handler;

    removeListMode = 'error';
    await assert.rejects(
      () => removeHandler({ accountId: 'acct-remove-test' }),
      /无法核验该账号是否有在跑 GPU/
    );
    assert.ok(await store.getAccountMeta('acct-remove-test'), 'fail-closed error must preserve account in store');

    // Active GPU must ALWAYS refuse removal, even with force: true
    removeListMode = 'active';
    await assert.rejects(
      () => removeHandler({ accountId: 'acct-remove-test', force: true }),
      /活跃 GPU 运行中/
    );
    assert.ok(await store.getAccountMeta('acct-remove-test'), 'active GPU must block removal even with force=true');

    // Network error + force: true removes account cleanly and invalidates token
    removeListMode = 'error';
    const rmForced = await removeHandler({ accountId: 'acct-remove-test', force: true });
    assert.equal(rmForced.structuredContent.removed, true);
    assert.equal(await store.getAccountMeta('acct-remove-test'), null);
    assert.ok(invalidatedTokens.includes('acct-remove-test'));

    // 4. app_test_proxy_pool (#21 regression): clearing draft proxyPool: [] with unchanged proxyUrl probes legacyUrl, NOT stale savedUrl
    await store.updateConfig({
      proxyEnabled: true,
      proxyUrl: legacyUrl,
      proxyPool: [{ id: 'saved-1', name: 'Saved Node', url: savedUrl, enabled: true }],
      proxyPoolStrategy: 'per_account',
    });
    const testPoolHandler = tools.get('app_test_proxy_pool').handler;
    const probeRes = await testPoolHandler({
      proxyEnabled: true,
      proxyUrl: legacyUrl,
      proxyPool: [],
    });
    assert.equal(probeRes.structuredContent.nodes.length, 1);
    assert.equal(probeRes.structuredContent.nodes[0].id, 'legacy-default');
    assert.ok(hitsLegacy >= 1, 'draft empty proxyPool with unchanged proxyUrl must probe legacyUrl');
    assert.equal(hitsSaved, 0, 'must NOT probe stale saved proxyPool node when draft proxyPool is cleared');
  } finally {
    legacyProxySrv.close();
    savedProxySrv.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Credential freeze & delete lifecycle: AuthManager guard, buildLiveDashboard skip, app_account_set_frozen, colab_status, and UI guard', async () => {
  const { authMod, cacheMod, dashboardMod, schedMod, storeMod, appToolsMod, agentToolsMod } =
    await loadModules();
  const { AuthManager } = authMod;
  const { DashboardCache } = cacheMod;
  const { buildLiveDashboard } = dashboardMod;
  const {
    createClientSyncTracker,
    isLiveCheckForceableError,
    mergeLiveSnapshotWithGuard,
    normalizeDashboardSnapshot,
  } = schedMod;
  const { PluginStore } = storeMod;
  const { registerAppOnlyTools } = appToolsMod;
  const { registerAgentTools } = agentToolsMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-freeze-e2e-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });

    await store.saveAccount(
      {
        id: 'acct-active',
        label: 'Active Acct',
        email: 'active@example.com',
        source: 'oauth',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        type: 'authorized_user',
        client_id: 'cid',
        client_secret: 'csec',
        refresh_token: 'rt-active',
      }
    );
    await store.saveAccount(
      {
        id: 'acct-frozen',
        label: 'Frozen Acct',
        email: 'frozen@example.com',
        tierTag: 'Pro',
        frozen: true,
        frozenAt: '2026-12-01T10:00:00.000Z',
        source: 'oauth',
        createdAt: '2026-12-01T00:01:00.000Z',
      },
      {
        type: 'authorized_user',
        client_id: 'cid',
        client_secret: 'csec',
        refresh_token: 'rt-frozen',
      }
    );

    // 1. AuthManager.getAccessToken refuses frozen accounts without making network calls
    const auth = new AuthManager(store);
    await assert.rejects(() => auth.getAccessToken('acct-frozen'), /凭据已冻结/);

    // Track API calls per account
    const apiCalls = [];
    let listMode = 'empty'; // 'empty' | 'error' | 'active'
    let raceRunning = false;
    const clearedRateLimits = [];

    const mockApi = {
      async getCcuInfo(accountId) {
        apiCalls.push(`ccu:${accountId}`);
        return {
          currentBalance: accountId === 'acct-active' ? 500 : 999,
          consumptionRateHourly: 0,
          assignmentsCount: 0,
          eligibleGpus: ['G4', 'L4'],
        };
      },
      async listAssignments(accountId) {
        apiCalls.push(`list:${accountId}`);
        if (accountId === 'acct-active') {
          if (listMode === 'error') throw new Error('proxy timeout');
          if (listMode === 'active') {
            return [{ endpoint: 'ep-running', accelerator: 'G4', shape: 0 }];
          }
        }
        return [];
      },
      async refreshRuntimeProxyToken(accountId, endpoint) {
        apiCalls.push(`refresh:${accountId}:${endpoint}`);
        return null;
      },
    };
    const mockRacer = {
      isRunning: () => raceRunning,
      getRateLimitedAccounts: () => new Map([['acct-active', Date.now() + 60_000]]),
      clearRateLimitedAccount: (id) => clearedRateLimits.push(id),
      getSnapshot: () => null,
    };

    const cache = new DashboardCache();

    // 2. buildLiveDashboard skips API calls completely for frozen account and reports syncState === 'frozen'
    const dash1 = await buildLiveDashboard(store, auth, mockApi, cache, mockRacer, {
      force: true,
      serverBuildId: 'build-freeze-test',
    });
    assert.ok(apiCalls.includes('ccu:acct-active'));
    assert.ok(!apiCalls.some((c) => c.endsWith(':acct-frozen')), 'frozen account must trigger zero API calls');
    assert.equal(dash1.totals.totalBalance, 500, 'frozen account must not affect active CU balance');
    assert.equal(dash1.alerts.length, 0, 'frozen account must never emit ACCOUNT_ERROR alert');
    assert.equal(dash1.syncSummary?.frozenCount, 1);

    const frozenView = dash1.accounts.find((a) => a.id === 'acct-frozen');
    assert.equal(frozenView?.frozen, true);
    assert.equal(frozenView?.syncState, 'frozen');
    assert.equal(frozenView?.status, 'ok');
    assert.equal(frozenView?.ccu, null);

    // 3. Tool handlers: colab_status, colab_refresh_card_token, app_account_set_frozen, app_account_remove
    const tools = new Map();
    const mockServer = {
      registerTool(name, cfg, handler) {
        tools.set(name, { cfg, handler });
      },
    };
    registerAgentTools(mockServer, 'ui://agy-colab/panel.html', store, auth, mockApi, cache, mockRacer, 'build-freeze-test');
    registerAppOnlyTools(mockServer, 'ui://agy-colab/panel.html', store, auth, mockApi, cache, mockRacer, 'build-freeze-test');

    const statusRes = await tools.get('colab_status').handler({});
    assert.doesNotMatch(statusRes.content[0].text, /Frozen Acct|frozen@example\.com|FROZEN/);
    assert.equal(
      statusRes.structuredContent.accounts.some((a) => a.id === 'acct-frozen'),
      false,
      'colab_status must hide frozen accounts from Agent structuredContent'
    );
    assert.equal(statusRes.structuredContent.accounts.length, 1);
    assert.equal(statusRes.structuredContent.accounts[0].id, 'acct-active');
    assert.match(statusRes.content[0].text, /eligible=G4\/L4/);
    assert.match(statusRes.content[0].text, /\[412-cooldown\]/);

    // Explicit query for a frozen accountId must not expose frozen account details to Agent
    const frozenFilterRes = await tools.get('colab_status').handler({ accountId: 'acct-frozen' });
    assert.equal(frozenFilterRes.structuredContent.accounts.length, 0);
    assert.doesNotMatch(frozenFilterRes.content[0].text, /Frozen Acct|frozen@example\.com|FROZEN/);

    // UI-only app_get_dashboard still exposes frozen accounts for user management
    const uiDashRes = await tools.get('app_get_dashboard').handler({ localOnly: true });
    assert.equal(
      uiDashRes.structuredContent.accounts.some((a) => a.id === 'acct-frozen' && a.frozen === true),
      true,
      'UI dashboard must continue showing frozen accounts'
    );

    // colab_refresh_card_token rejects explicit frozen account and skips frozen account in scan
    const refreshTok = tools.get('colab_refresh_card_token').handler;
    await assert.rejects(() => refreshTok({ endpoint: 'ep-x', accountId: 'acct-frozen' }), /凭据已冻结/);
    apiCalls.length = 0;
    await assert.rejects(() => refreshTok({ endpoint: 'ep-nonexistent' }), /未在任何账号下找到活跃显卡/);
    assert.ok(
      !apiCalls.some((c) => c.startsWith('refresh:acct-frozen:')),
      'scan must skip frozen accounts'
    );

    const setFrozen = tools.get('app_account_set_frozen').handler;
    const removeAcct = tools.get('app_account_remove').handler;

    // Active race blocks freeze
    raceRunning = true;
    await assert.rejects(
      () => setFrozen({ accountId: 'acct-active', frozen: true }),
      /抢卡任务运行中/
    );
    raceRunning = false;

    // Fail-closed when listAssignments errors -> force=true succeeds
    listMode = 'error';
    let caughtErrMsg = '';
    await assert.rejects(
      () => setFrozen({ accountId: 'acct-active', frozen: true }),
      (err) => {
        caughtErrMsg = err.message;
        assert.match(caughtErrMsg, /无法核验该账号是否有在跑 GPU/);
        return true;
      }
    );
    assert.equal(isLiveCheckForceableError(caughtErrMsg), true);

    // Active GPU blocks freeze even when force=true
    listMode = 'active';
    let activeErrMsg = '';
    await assert.rejects(
      () => setFrozen({ accountId: 'acct-active', frozen: true, force: true }),
      (err) => {
        activeErrMsg = err.message;
        assert.match(activeErrMsg, /活跃 GPU 运行中/);
        return true;
      }
    );
    assert.equal(isLiveCheckForceableError(activeErrMsg), false);

    // Seed lease for acct-active, then force-freeze during network outage -> prunes lease & clears 412 rate limit
    await store.registerReadyCard({
      endpoint: 'ep-stale-before-freeze',
      sessionName: 'stale-s',
      accountId: 'acct-active',
      accelerator: 'L4',
      machineShape: 'Standard',
    });
    listMode = 'error';
    const freezeRes = await setFrozen({ accountId: 'acct-active', frozen: true, force: true });
    assert.equal(freezeRes.structuredContent.account.frozen, true);
    assert.ok(clearedRateLimits.includes('acct-active'));
    assert.equal((await store.getLeases())['ep-stale-before-freeze'], undefined);

    // Deleting an already-frozen account skips live API check and deletes cleanly even when listMode='error'
    apiCalls.length = 0;
    const rmFrozen = await removeAcct({ accountId: 'acct-active' });
    assert.equal(rmFrozen.structuredContent.removed, true);
    assert.equal(await store.getAccountMeta('acct-active'), null);
    assert.equal(
      apiCalls.some((c) => c === 'list:acct-active'),
      false,
      'removing a frozen account must not call listAssignments'
    );

    // Unfreezing acct-frozen restores live polling
    const unfreezeRes = await setFrozen({ accountId: 'acct-frozen', frozen: false });
    assert.equal(unfreezeRes.structuredContent.account.frozen, undefined);

    // 4. UI scheduler mergeLiveSnapshotWithGuard resets errors/runtimes cleanly when transitioning error -> frozen
    const baseCfg = {
      proxyUrl: '',
      proxyEnabled: false,
      uiMode: 'live',
      pollIntervalSec: 30,
      idleAlertMinutes: 15,
      defaultStrategy: 'worry_free',
      defaultUrgency: 'normal',
    };
    const tracker = createClientSyncTracker();
    const errSnap = normalizeDashboardSnapshot(
      {
        mode: 'live',
        config: baseCfg,
        accounts: [
          {
            id: 'acct-ui',
            label: 'UI Acct',
            email: 'ui@example.com',
            note: '',
            activeGpuCount: 0,
            source: 'oauth',
            createdAt: '2026-12-01T00:00:00.000Z',
            hasLegacyLink: false,
            lockedByActiveGpu: false,
            status: 'error',
            syncState: 'error',
            consecutiveFailures: 3,
            error: 'invalid_grant',
            ccu: { currentBalance: 250, consumptionRateHourly: 0, assignmentsCount: 0 },
          },
        ],
        runtimes: [],
        alerts: [
          {
            id: 'acct-err-acct-ui',
            severity: 'warning',
            code: 'ACCOUNT_ERROR',
            title: 'sync err',
            detail: 'invalid_grant',
            accountId: 'acct-ui',
          },
        ],
        totals: { totalBalance: 250, totalHourlyBurn: 0, activeRuntimeCount: 0, inUseCount: 0, idleBurnCount: 0, ghostCount: 0 },
        fetchedAt: '2026-12-01T12:00:00.000Z',
      },
      baseCfg
    );
    const sErr = mergeLiveSnapshotWithGuard(null, errSnap, tracker);
    assert.equal(sErr.alerts.length, 1);
    assert.equal(tracker.failureStreaks['acct-ui'], 3);

    const frozenSnap = normalizeDashboardSnapshot(
      {
        ...errSnap,
        accounts: [{ ...errSnap.accounts[0], frozen: true, status: 'ok', syncState: 'frozen', ccu: null, error: undefined }],
        alerts: [],
      },
      baseCfg
    );
    const sFrozen = mergeLiveSnapshotWithGuard(sErr, frozenSnap, tracker);
    assert.equal(sFrozen.accounts[0].frozen, true);
    assert.equal(sFrozen.accounts[0].syncState, 'frozen');
    assert.equal(sFrozen.accounts[0].ccu, null);
    assert.equal(sFrozen.totals.totalBalance, 0);
    assert.equal(sFrozen.alerts.length, 0);
    assert.equal(sFrozen.syncSummary?.frozenCount, 1);
    assert.equal(tracker.failureStreaks['acct-ui'], 0);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Bug regressions: mid-poll registerReadyCard survival, DashboardCache mutationEpoch, colab_release_card adopt-ready, and app_update_lease state=ready', async () => {
  const { cacheMod, storeMod, dashboardMod, appToolsMod, agentToolsMod } = await loadModules();
  const { DashboardCache } = cacheMod;
  const { PluginStore } = storeMod;
  const { buildLiveDashboard } = dashboardMod;
  const { registerAppOnlyTools } = appToolsMod;
  const { registerAgentTools } = agentToolsMod;

  // 1. DashboardCache mutationEpoch prevents stale pre-invalidation inFlight from serving or poisoning post-mutation calls
  const cache = new DashboardCache();
  let resolveSlow;
  const slowPromise = new Promise((r) => {
    resolveSlow = r;
  });
  const pStale = cache.runCoalesced(false, () => slowPromise);
  await new Promise((r) => setTimeout(r, 5));
  cache.invalidateAll();
  let freshCalls = 0;
  const pFresh = cache.runCoalesced(false, async () => {
    freshCalls += 1;
    return { tag: 'fresh', seq: freshCalls };
  });
  const freshRes = await pFresh;
  assert.deepEqual(freshRes, { tag: 'fresh', seq: 1 });
  resolveSlow({ tag: 'stale', seq: 0 });
  const staleRes = await pStale;
  assert.deepEqual(staleRes, { tag: 'stale', seq: 0 });
  const cachedAfterBoth = await cache.runCoalesced(false, async () => {
    freshCalls += 1;
    return { tag: 'should-not-run', seq: freshCalls };
  });
  assert.deepEqual(cachedAfterBoth, { tag: 'fresh', seq: 1 }, 'stale inFlight resolution must NOT overwrite post-mutation cache');

  // 2. Mid-poll registerReadyCard during listAssignments must NOT be pruned by buildLiveDashboard
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-reg-fix-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.saveAccount(
      {
        id: 'acct-poll',
        label: 'PollAcct',
        email: 'poll@example.com',
        note: '',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      { refreshToken: 'rt-poll', clientId: 'cid', clientSecret: 'csec' }
    );

    let simulateMidPollWin = true;
    const activeEndpoints = [];
    const mockAuth = { invalidateToken() {} };
    const mockApi = {
      async getCcuInfo() {
        return { currentBalance: 200, consumptionRateHourly: 0, assignmentsCount: activeEndpoints.length, eligibleGpus: ['A100'] };
      },
      async listAssignments(accountId) {
        if (simulateMidPollWin && accountId === 'acct-poll') {
          simulateMidPollWin = false;
          await new Promise((r) => setTimeout(r, 10));
          await store.registerReadyCard({
            endpoint: 'ep-mid-poll-win',
            accountId: 'acct-poll',
            sessionName: 'ready-a100-midpoll',
            accelerator: 'A100',
            machineShape: 'High-RAM',
            vramGb: 80,
          });
          // Return stale empty list captured before registerReadyCard ran
          return [];
        }
        return activeEndpoints.map((ep) => ({
          endpoint: ep,
          accelerator: ep === 'ep-adopt-live' ? 'A100' : 'L4',
          shape: ep === 'ep-adopt-live' ? 1 : 0,
          runtimeProxyInfo: { url: `https://${ep}.colab.example.com`, token: `tok-${ep}`, tokenExpiresInSeconds: 3600 },
        }));
      },
      async refreshRuntimeProxyToken(accountId, endpoint) {
        return {
          endpoint,
          accountId,
          proxyUrl: `https://${endpoint}.colab.example.com`,
          proxyToken: `fresh-${endpoint}`,
          tokenExpiresInSeconds: 3600,
          refreshedAt: new Date().toISOString(),
        };
      },
    };

    const pollCache = new DashboardCache();
    await buildLiveDashboard(store, mockAuth, mockApi, pollCache, undefined, { force: true });
    const leasesAfterMidPoll = await store.getLeases();
    assert.ok(
      leasesAfterMidPoll['ep-mid-poll-win'],
      'READY lease registered while listAssignments was in flight must survive pruneMissingLeases'
    );
    assert.equal(leasesAfterMidPoll['ep-mid-poll-win'].state, 'ready');

    // 3. colab_release_card(..., action='ready') adopts live unleased runtime & makes it discoverable/claimable
    activeEndpoints.push('ep-adopt-live');
    const tools = new Map();
    const mockServer = {
      registerTool(name, cfg, handler) {
        tools.set(name, { cfg, handler });
      },
    };
    const toolCache = new DashboardCache();
    registerAgentTools(mockServer, 'ui://agy-colab/panel.html', store, mockAuth, mockApi, toolCache, undefined, 'build-fix-test');
    registerAppOnlyTools(mockServer, 'ui://agy-colab/panel.html', store, mockAuth, mockApi, toolCache, undefined, 'build-fix-test');

    const releaseRes = await tools.get('colab_release_card').handler({
      endpoint: 'ep-adopt-live',
      action: 'ready',
    });
    assert.equal(releaseRes.structuredContent.endpoint, 'ep-adopt-live');
    assert.equal(releaseRes.structuredContent.lease.state, 'ready');

    const discoverRes = await tools.get('colab_discover_ready_cards').handler({});
    assert.ok(
      discoverRes.structuredContent.readyCards.some((c) => c.endpoint === 'ep-adopt-live'),
      'Adopted card must be discoverable via colab_discover_ready_cards'
    );

    const claimRes = await tools.get('colab_claim_card').handler({
      endpoint: 'ep-adopt-live',
      owner: 'task-claim-1',
    });
    assert.equal(claimRes.structuredContent.card.endpoint, 'ep-adopt-live');
    assert.equal(claimRes.structuredContent.card.owner, 'task-claim-1');

    // 4. app_update_lease(..., state='ready') transitions claimed card or adopts unleased card back to READY
    const appReadyRes = await tools.get('app_update_lease').handler({
      endpoint: 'ep-adopt-live',
      state: 'ready',
      owner: '',
    });
    assert.equal(appReadyRes.structuredContent.lease.state, 'ready');
    const discoverAfterApp = await tools.get('colab_discover_ready_cards').handler({});
    assert.ok(
      discoverAfterApp.structuredContent.readyCards.some((c) => c.endpoint === 'ep-adopt-live'),
      'app_update_lease(state=ready) must make card discoverable for agent claim'
    );

    const appAdoptExt = await tools.get('app_update_lease').handler({
      endpoint: 'ep-ext-manual',
      owner: '',
      state: 'ready',
      accountId: 'acct-poll',
      sessionName: 'ext-ready-session',
      accelerator: 'L4',
      machineShape: 'Standard',
    });
    assert.equal(appAdoptExt.structuredContent.lease.state, 'ready');
    assert.equal(appAdoptExt.structuredContent.lease.sessionName, 'ext-ready-session');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('buildLiveDashboard protects multiple endpoints bound by a single running task (assignedEndpoints + running step assignedEndpoint) and unprotects released shards', async () => {
  const { cacheMod, storeMod, dashboardMod } = await loadModules();
  const { DashboardCache } = cacheMod;
  const { PluginStore } = storeMod;
  const { buildLiveDashboard } = dashboardMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-multicard-dash-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
    await store.saveAccount(
      {
        id: 'oauth-multi',
        label: 'Multi OAuth',
        email: 'multi@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      { refreshToken: 'rt-multi', clientId: 'cid', clientSecret: 'csec' }
    );

    const activeAssignments = [
      { endpoint: 'ep-shard-a', accelerator: 'A100', shape: 1, runtimeProxyInfo: { url: '', token: '', tokenExpiresInSeconds: 3600 } },
      { endpoint: 'ep-shard-b', accelerator: 'A100', shape: 1, runtimeProxyInfo: { url: '', token: '', tokenExpiresInSeconds: 3600 } },
      { endpoint: 'ep-shard-c', accelerator: 'A100', shape: 1, runtimeProxyInfo: { url: '', token: '', tokenExpiresInSeconds: 3600 } },
    ];
    const mockApi = {
      async getCcuInfo() {
        return { currentBalance: 300, consumptionRateHourly: 20, assignmentsCount: activeAssignments.length, eligibleGpus: ['A100'] };
      },
      async listAssignments() {
        return activeAssignments;
      },
    };
    const mockRacer = { getRateLimitedAccounts: () => new Map(), getSnapshot: () => null };
    const cache = new DashboardCache();

    // Bind ep-shard-a & ep-shard-b via assignedEndpoints and ep-shard-c via a running step's assignedEndpoint
    await store.upsertTask({
      id: 'multi-gpu-task',
      title: 'Three-Shard Job',
      status: 'running',
      assignedEndpoints: ['ep-shard-a', 'ep-shard-b'],
      estimatedMinutes: 30,
      steps: [
        { id: 'sa', name: 'Shard A', status: 'running', assignedEndpoint: 'ep-shard-a' },
        { id: 'sb', name: 'Shard B', status: 'running', assignedEndpoint: 'ep-shard-b' },
        { id: 'sc', name: 'Shard C', status: 'running', assignedEndpoint: 'ep-shard-c' },
      ],
    });

    const snapBound = await buildLiveDashboard(store, {}, mockApi, cache, mockRacer, {
      force: true,
      serverBuildId: 'build-multi-test',
    });
    for (const ep of ['ep-shard-a', 'ep-shard-b', 'ep-shard-c']) {
      const rt = snapBound.runtimes.find((r) => r.endpoint === ep);
      assert.equal(rt?.isGhost, false, `${ep} must be protected by multi-card running task`);
      assert.equal(rt?.idleReason, null, `${ep} must not be marked IDLE_BURN while multi-card task is active`);
    }
    assert.equal(snapBound.totals.ghostCount, 0);
    assert.equal(snapBound.totals.inUseCount, 3);

    // Unbind ep-shard-a and complete step sc -> ep-shard-a and ep-shard-c lose protection while ep-shard-b stays protected
    await store.updateTask('multi-gpu-task', {
      assignedEndpoints: ['ep-shard-b'],
      stepUpdates: [
        { id: 'sa', status: 'done' },
        { id: 'sc', status: 'done' },
      ],
    });

    const snapPartial = await buildLiveDashboard(store, {}, mockApi, cache, mockRacer, {
      force: true,
      serverBuildId: 'build-multi-test',
    });
    assert.equal(snapPartial.runtimes.find((r) => r.endpoint === 'ep-shard-a')?.isGhost, true, 'unbound ep-shard-a must no longer be task-protected');
    assert.equal(snapPartial.runtimes.find((r) => r.endpoint === 'ep-shard-c')?.isGhost, true, 'completed step ep-shard-c must no longer be task-protected');
    assert.equal(snapPartial.runtimes.find((r) => r.endpoint === 'ep-shard-b')?.isGhost, false, 'ep-shard-b must remain protected');
    assert.equal(snapPartial.totals.ghostCount, 2);
    assert.equal(snapPartial.totals.inUseCount, 1);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('ETA-aware idle watchdog protects busy kernels & extends vram_resident grace while keeping bare_idle strict', async () => {
  const { cacheMod } = await loadModules();
  const { DashboardCache } = cacheMod;
  const cache = new DashboardCache();

  let now = Date.UTC(2026, 11, 2, 14, 0, 0);
  const etaIso = new Date(now + 45 * 60_000).toISOString();
  const bareRes = {
    vramUsedGb: 0.2,
    vramTotalGb: 24,
    ramUsedGb: 8,
    ramTotalGb: 51,
    diskUsedGb: 20,
    diskTotalGb: 200,
    gpuUtilPct: 0,
    fetchedAt: new Date(now).toISOString(),
  };
  const loadedRes = { ...bareRes, vramUsedGb: 18.5 };
  const busyKernel = { kernelCount: 1, busyKernelCount: 1, lastActivityAt: new Date(now).toISOString() };
  const idleKernel = { kernelCount: 1, busyKernelCount: 0, lastActivityAt: new Date(now).toISOString() };

  // 1. kernelBusy + bare VRAM + within task ETA (task updated 25m ago) -> no keepalive_idle!
  const k0 = cache.reconcileRuntimeTelemetry('ep-eta-busy', bareRes, busyKernel, 15, now, {
    leaseState: 'in_use',
    activeTaskUpdatedAt: new Date(now - 25 * 60_000).toISOString(),
    activeTaskEstimatedFinishAt: etaIso,
  });
  assert.equal(k0.isSustainedIdle, false);
  assert.equal(k0.idleReason, null);

  now += 25 * 60_000;
  const k25 = cache.reconcileRuntimeTelemetry(
    'ep-eta-busy',
    { ...bareRes, fetchedAt: new Date(now).toISOString() },
    busyKernel,
    15,
    now,
    {
      leaseState: 'in_use',
      activeTaskUpdatedAt: new Date(now - 50 * 60_000).toISOString(),
      activeTaskEstimatedFinishAt: etaIso,
    }
  );
  assert.equal(k25.isSustainedIdle, false);
  assert.equal(k25.idleReason, null, 'busy kernel within task ETA must not trigger keepalive_idle');

  // 2. Loaded VRAM (gpuUtil=0) + within task ETA -> vram_resident grace extended from 15m to >=30m
  const v0 = cache.reconcileRuntimeTelemetry(
    'ep-eta-vram',
    { ...loadedRes, fetchedAt: new Date(now).toISOString() },
    idleKernel,
    15,
    now,
    {
      leaseState: 'in_use',
      activeTaskUpdatedAt: new Date(now - 20 * 60_000).toISOString(),
      activeTaskEstimatedFinishAt: new Date(now + 60 * 60_000).toISOString(),
    }
  );
  assert.equal(v0.idleThresholdMinutes, 30);
  const v20 = cache.reconcileRuntimeTelemetry(
    'ep-eta-vram',
    { ...loadedRes, fetchedAt: new Date(now + 20 * 60_000).toISOString() },
    idleKernel,
    15,
    now + 20 * 60_000,
    {
      leaseState: 'in_use',
      activeTaskUpdatedAt: new Date(now - 20 * 60_000).toISOString(),
      activeTaskEstimatedFinishAt: new Date(now + 60 * 60_000).toISOString(),
    }
  );
  assert.equal(v20.isSustainedIdle, false, 'vram_resident must stay silent at 20m when ETA grace is 30m');
  const v30 = cache.reconcileRuntimeTelemetry(
    'ep-eta-vram',
    { ...loadedRes, fetchedAt: new Date(now + 30 * 60_000).toISOString() },
    idleKernel,
    15,
    now + 30 * 60_000,
    {
      leaseState: 'in_use',
      activeTaskUpdatedAt: new Date(now - 20 * 60_000).toISOString(),
      activeTaskEstimatedFinishAt: new Date(now + 60 * 60_000).toISOString(),
    }
  );
  assert.equal(v30.isSustainedIdle, true);
  assert.equal(v30.idleReason, 'vram_resident');

  // 3. Safety invariant: dead/idle kernel (!kernelBusy) with bare VRAM STILL fires bare_idle at 10m even with future ETA
  cache.reconcileRuntimeTelemetry(
    'ep-eta-dead',
    { ...bareRes, fetchedAt: new Date(now).toISOString() },
    idleKernel,
    15,
    now,
    {
      leaseState: 'in_use',
      activeTaskUpdatedAt: new Date(now - 12 * 60_000).toISOString(),
      activeTaskEstimatedFinishAt: new Date(now + 60 * 60_000).toISOString(),
    }
  );
  const dead10 = cache.reconcileRuntimeTelemetry(
    'ep-eta-dead',
    { ...bareRes, fetchedAt: new Date(now + 10 * 60_000).toISOString() },
    idleKernel,
    15,
    now + 10 * 60_000,
    {
      leaseState: 'in_use',
      activeTaskUpdatedAt: new Date(now - 22 * 60_000).toISOString(),
      activeTaskEstimatedFinishAt: new Date(now + 60 * 60_000).toISOString(),
    }
  );
  assert.equal(dead10.isSustainedIdle, true);
  assert.equal(dead10.idleReason, 'bare_idle');
});

test('colab_refresh_card_token syncs sessions.json preserving kernel state and notifies KeepAliveManager', async () => {
  const { storeMod, cacheMod, agentToolsMod } = await loadModules();
  const { PluginStore } = storeMod;
  const { DashboardCache } = cacheMod;
  const { registerAgentTools } = agentToolsMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-refresh-sync-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    const sessionsDir = path.join(tmpData, 'legacy-acct');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const sessionsPath = path.join(sessionsDir, 'sessions.json');
    fs.writeFileSync(
      sessionsPath,
      JSON.stringify(
        {
          'sess-ref': {
            name: 'sess-ref',
            endpoint: 'ep-refresh-sync',
            token: 'old-tok',
            url: 'https://old.example',
            token_expires_at: '2026-01-01T00:00:00.000Z',
            kernel_id: 'kernel-keep-me',
            session_id: 'session-keep-me',
            running: true,
            last_execution: ['2026-12-02', 'ok', '14:00:00'],
          },
        },
        null,
        2
      ),
      'utf8'
    );

    await store.saveAccount(
      {
        id: 'acct-ref',
        label: 'Refresh Acct',
        email: 'ref@example.com',
        source: 'imported',
        legacySessionsPath: sessionsPath,
        createdAt: new Date().toISOString(),
      },
      { refreshToken: 'rt-ref', clientId: 'cid', clientSecret: 'csec' }
    );
    await store.registerReadyCard({
      endpoint: 'ep-refresh-sync',
      sessionName: 'sess-ref',
      accountId: 'acct-ref',
      accelerator: 'L4',
      machineShape: 'High-RAM',
      vramGb: 24,
    });
    await store.claimReadyCard('ep-refresh-sync', 'agent-ref');

    const freshnessCalls = [];
    const mockKeepAlive = {
      recordTokenFreshness(endpoint, ttl) {
        freshnessCalls.push({ endpoint, ttl });
      },
    };
    const mockApi = {
      async refreshRuntimeProxyToken(_accountId, endpoint) {
        return {
          endpoint,
          accountId: 'acct-ref',
          accelerator: 'L4',
          machineShape: 1,
          proxyUrl: 'https://8080-new.us-central1.prod.r.colab.dev',
          proxyToken: 'fresh-proxy-token-123',
          tokenExpiresInSeconds: 3550,
          refreshedAt: new Date().toISOString(),
        };
      },
    };

    const tools = new Map();
    const mockServer = {
      registerTool(name, _cfg, handler) {
        tools.set(name, handler);
      },
    };
    registerAgentTools(
      mockServer,
      'ui://agy-colab/panel.html',
      store,
      { invalidateToken() {} },
      mockApi,
      new DashboardCache(),
      undefined,
      'build-ref',
      undefined,
      mockKeepAlive
    );

    const res = await tools.get('colab_refresh_card_token')({ endpoint: 'ep-refresh-sync' });
    assert.equal(res.structuredContent.proxyToken, 'fresh-proxy-token-123');
    assert.equal(res.structuredContent.legacySynced, true);
    assert.deepEqual(freshnessCalls, [{ endpoint: 'ep-refresh-sync', ttl: 3550 }]);

    const updatedSessions = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
    assert.equal(updatedSessions['sess-ref'].token, 'fresh-proxy-token-123');
    assert.equal(updatedSessions['sess-ref'].url, 'https://8080-new.us-central1.prod.r.colab.dev');
    assert.equal(updatedSessions['sess-ref'].kernel_id, 'kernel-keep-me');
    assert.equal(updatedSessions['sess-ref'].session_id, 'session-keep-me');
    assert.equal(updatedSessions['sess-ref'].running, true);
    assert.deepEqual(updatedSessions['sess-ref'].last_execution, ['2026-12-02', 'ok', '14:00:00']);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('colab_release_card supports action="ready", legacy alias "release_to_ready", and "stop", aligned with SKILL.md', async () => {
  const { storeMod, cacheMod, agentToolsMod } = await loadModules();
  const { PluginStore } = storeMod;
  const { DashboardCache } = cacheMod;
  const { registerAgentTools } = agentToolsMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-release-action-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    const sessionsDir = path.join(tmpData, 'legacy-release');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const sessionsPath = path.join(sessionsDir, 'sessions.json');
    const endpoint = 'ep-release-action';
    fs.writeFileSync(
      sessionsPath,
      JSON.stringify(
        {
          'sess-rel': {
            name: 'sess-rel',
            endpoint,
            token: 'tok-rel',
            url: 'https://rel.example',
          },
        },
        null,
        2
      ),
      'utf8'
    );

    await store.saveAccount(
      {
        id: 'acct-rel',
        label: 'Release Acct',
        email: 'rel@example.com',
        source: 'imported',
        legacySessionsPath: sessionsPath,
        createdAt: new Date().toISOString(),
      },
      { refreshToken: 'rt-rel', clientId: 'cid', clientSecret: 'csec' }
    );
    await store.registerReadyCard({
      endpoint,
      sessionName: 'sess-rel',
      accountId: 'acct-rel',
      accelerator: 'A100',
      machineShape: 'High-RAM',
      vramGb: 80,
    });
    await store.claimReadyCard(endpoint, 'agent-ready');

    const stopCalls = [];
    const leaseUpdatedCalls = [];
    const untrackCalls = [];
    const mockApi = {
      async stopAndVerify(accountId, ep) {
        stopCalls.push({ accountId, endpoint: ep });
        return { endpoint: ep, accountId, stopped: true, remainingCount: 0 };
      },
    };
    const mockKeepAlive = {
      async onLeaseUpdated(info) {
        leaseUpdatedCalls.push(info);
      },
      untrackEndpoint(ep) {
        untrackCalls.push(ep);
      },
    };

    const tools = new Map();
    const mockServer = {
      registerTool(name, cfg, handler) {
        tools.set(name, { cfg, handler });
      },
    };
    registerAgentTools(
      mockServer,
      'ui://agy-colab/panel.html',
      store,
      { invalidateToken() {} },
      mockApi,
      new DashboardCache(),
      undefined,
      'build-rel',
      undefined,
      mockKeepAlive
    );

    const releaseTool = tools.get('colab_release_card');
    assert.ok(releaseTool, 'colab_release_card must be registered');
    const actionSchema = releaseTool.cfg.inputSchema.action;
    assert.equal(actionSchema.safeParse('ready').success, true);
    assert.equal(actionSchema.safeParse('release_to_ready').success, true);
    assert.equal(actionSchema.safeParse('stop').success, true);
    assert.equal(actionSchema.safeParse(undefined).success, true);
    assert.equal(actionSchema.safeParse('invalid_action').success, false);

    // 1. action: "ready"
    const readyRes = await releaseTool.handler({ endpoint, action: 'ready' });
    assert.equal(readyRes.structuredContent.lease.state, 'ready');
    let leases = await store.getLeases();
    assert.equal(leases[endpoint]?.state, 'ready');
    assert.equal(leases[endpoint]?.owner, '待用 · 等待 Agent 认领');
    assert.equal(leaseUpdatedCalls.length, 1);

    // 2. action: "release_to_ready" (legacy alias)
    await store.claimReadyCard(endpoint, 'agent-legacy');
    const legacyRes = await releaseTool.handler({ endpoint, action: 'release_to_ready' });
    assert.equal(legacyRes.structuredContent.lease.state, 'ready');
    leases = await store.getLeases();
    assert.equal(leases[endpoint]?.state, 'ready');
    assert.equal(leases[endpoint]?.owner, '待用 · 等待 Agent 认领');
    assert.equal(leaseUpdatedCalls.length, 2);

    // 3. action: "stop"
    await store.claimReadyCard(endpoint, 'agent-stop');
    const stopRes = await releaseTool.handler({ endpoint, action: 'stop' });
    assert.equal(stopRes.structuredContent.stopped, true);
    assert.deepEqual(stopCalls, [{ accountId: 'acct-rel', endpoint }]);
    assert.deepEqual(untrackCalls, [endpoint]);
    leases = await store.getLeases();
    assert.equal(leases[endpoint], undefined);
    const sessionsAfterStop = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
    assert.equal(sessionsAfterStop['sess-rel'], undefined);

    // 4. SKILL.md alignment
    const skillContent = fs.readFileSync(
      path.join(repoRoot, 'skills', 'colab-agent-workflow', 'SKILL.md'),
      'utf8'
    );
    assert.ok(skillContent.includes('`action: "ready"`'), 'SKILL.md must document action: "ready"');
    assert.ok(skillContent.includes('`action: "stop"`'), 'SKILL.md must document action: "stop"');
    assert.ok(!skillContent.includes('release_to_ready'), 'SKILL.md must not reference release_to_ready');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Zero-outbound localOnly overlay, 3s cooldown overlay, and selective cache invalidation on local vs proxy mutations', async () => {
  const { cacheMod, storeMod, appToolsMod } = await loadModules();
  const { DashboardCache } = cacheMod;
  const { PluginStore } = storeMod;
  const { registerAppOnlyTools } = appToolsMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-local-overlay-'));
  let resourceHits = 0;
  let kernelHits = 0;
  const runtimeSrv = http.createServer((req, res) => {
    if (req.url === '/api/colab/resources') {
      resourceHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          gpus: [
            {
              name: 'NVIDIA L4',
              memoryUsedBytes: 12 * 1024 ** 3,
              memoryTotalBytes: 24 * 1024 ** 3,
              gpuUtilization: 0,
            },
          ],
          memory: { totalBytes: 53 * 1024 ** 3, freeBytes: 40 * 1024 ** 3 },
          disks: [{ filesystem: { totalBytes: 112 * 1024 ** 3, usedBytes: 25 * 1024 ** 3 } }],
        })
      );
      return;
    }
    if (req.url === '/api/kernels') {
      kernelHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ execution_state: 'idle', last_activity: '2026-12-10T10:00:00.000Z' }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => runtimeSrv.listen(0, '127.0.0.1', resolve));
  const runtimeBaseUrl = `http://127.0.0.1:${runtimeSrv.address().port}`;

  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.updateConfig({
      proxyEnabled: false,
      proxyUrl: '',
      proxyPool: [],
      proxyPoolStrategy: 'per_account',
      idleAlertMinutes: 15,
      defaultKeepAlive: true,
    });

    await store.saveAccount(
      {
        id: 'acct-local',
        label: 'Initial Label',
        email: 'local@example.com',
        note: 'initial-note',
        tierTag: 'Pro',
        autoMountDrive: false,
        source: 'oauth',
        createdAt: '2026-12-10T00:00:00.000Z',
      },
      { refreshToken: 'rt-local', clientId: 'cid', clientSecret: 'csec' }
    );
    await store.saveAccount(
      {
        id: 'acct-secondary',
        label: 'Secondary',
        email: 'secondary@example.com',
        note: '',
        source: 'oauth',
        createdAt: '2026-12-10T00:01:00.000Z',
      },
      { refreshToken: 'rt-sec', clientId: 'cid', clientSecret: 'csec' }
    );

    await store.claimCard('ep-local-1', 'owner-initial', 'note-initial', {
      accountId: 'acct-local',
      sessionName: 'sess-local-1',
      accelerator: 'L4',
      machineShape: 'Standard',
    });

    let ccuCalls = 0;
    let listCalls = 0;
    const mockAuth = { invalidateToken() {} };
    const mockApi = {
      async getCcuInfo(accountId) {
        ccuCalls += 1;
        return {
          currentBalance: accountId === 'acct-local' ? 512.5 : 200,
          consumptionRateHourly: accountId === 'acct-local' ? 2.33 : 0,
          assignmentsCount: accountId === 'acct-local' ? 1 : 0,
          eligibleGpus: ['L4', 'A100'],
        };
      },
      async listAssignments(accountId) {
        listCalls += 1;
        if (accountId === 'acct-local') {
          return [
            {
              endpoint: 'ep-local-1',
              accelerator: 'L4',
              shape: 0,
              runtimeProxyInfo: { url: runtimeBaseUrl, token: 'tok-local', tokenExpiresInSeconds: 3600 },
            },
          ];
        }
        return [];
      },
    };

    const keepAliveState = new Map([
      [
        'ep-local-1',
        {
          enabled: true,
          leaseKeepAlive: undefined,
          lastHeartbeatAt: '2026-12-10T11:59:30.000Z',
          lastHeartbeatSecAgo: 30,
          lastError: null,
          consecutiveFailures: 0,
          lastKernelPingAt: '2026-12-10T11:58:00.000Z',
          kernelActionReason: 'vram_active',
          kernelPausedIdle: false,
          daemonActive: true,
          daemonPid: 4242,
        },
      ],
    ]);
    const mockKeepAlive = {
      applyConfig(cfg) {
        for (const st of keepAliveState.values()) {
          if (typeof cfg.defaultKeepAlive === 'boolean' && typeof st.leaseKeepAlive !== 'boolean') {
            st.enabled = cfg.defaultKeepAlive;
          }
        }
      },
      setEndpointEnabled(endpoint, _accountId, enabled) {
        const cur = keepAliveState.get(endpoint) || {
          enabled,
          leaseKeepAlive: enabled,
          lastHeartbeatAt: null,
          lastHeartbeatSecAgo: null,
          lastError: null,
          consecutiveFailures: 0,
        };
        keepAliveState.set(endpoint, { ...cur, enabled, leaseKeepAlive: enabled });
      },
      async onLeaseUpdated(info) {
        const cur = keepAliveState.get(info.endpoint);
        if (cur && typeof info.leaseKeepAlive === 'boolean') {
          cur.leaseKeepAlive = info.leaseKeepAlive;
          cur.enabled = info.leaseKeepAlive;
        }
      },
      async persistStateToStore() {},
      syncAccountRuntimes() {},
      untrackAccount() {},
      untrackEndpoint() {},
      getStatus(endpoint) {
        return keepAliveState.get(endpoint) ?? null;
      },
    };

    let fakeNow = Date.parse('2026-12-10T12:00:00.000Z');
    const cache = new DashboardCache(() => fakeNow);

    const tools = new Map();
    const mockServer = {
      registerTool(name, cfg, handler) {
        tools.set(name, { cfg, handler });
      },
    };
    registerAppOnlyTools(
      mockServer,
      'ui://agy-colab/panel.html',
      store,
      mockAuth,
      mockApi,
      cache,
      undefined,
      'build-local-test',
      undefined,
      mockKeepAlive
    );

    const getDashTool = tools.get('app_get_dashboard');
    assert.ok(getDashTool, 'app_get_dashboard must be registered');
    assert.deepEqual(getDashTool.cfg._meta?.ui?.visibility, ['app'], 'app_get_dashboard must stay app-only');
    assert.equal(getDashTool.cfg.inputSchema.localOnly.safeParse(undefined).success, true);
    assert.equal(getDashTool.cfg.inputSchema.localOnly.safeParse(true).success, true);
    assert.equal(getDashTool.cfg.inputSchema.background.safeParse(undefined).success, true);
    assert.equal(getDashTool.cfg.inputSchema.background.safeParse(true).success, true);

    // 1. Cold-start app_get_dashboard({ localOnly: true }) gracefully falls back to live fetch
    const coldRes = await getDashTool.handler({ localOnly: true });
    assert.equal(ccuCalls, 2, 'cold start localOnly must fall back to live fetch for both accounts');
    assert.equal(listCalls, 2);
    assert.equal(resourceHits, 1);
    assert.equal(kernelHits, 1);
    assert.equal(coldRes.structuredContent.accounts.length, 2);
    assert.equal(coldRes.structuredContent.runtimes[0].idleMinutes, 0);

    // Advance 18 minutes and do one live fetch so ep-local-1 enters sustained vram_resident idle (18m >= 15m)
    fakeNow += 18 * 60_000;
    const liveIdleRes = await tools.get('app_refresh_dashboard').handler({});
    assert.equal(liveIdleRes.structuredContent.runtimes[0].idleMinutes, 18);
    assert.equal(liveIdleRes.structuredContent.runtimes[0].idleReason, 'vram_resident');
    assert.equal(liveIdleRes.structuredContent.totals.idleBurnCount, 1);
    assert.equal(liveIdleRes.structuredContent.alerts.some((a) => a.code === 'IDLE_BURN'), true);

    const ccuBaseline = ccuCalls;
    const listBaseline = listCalls;
    const resBaseline = resourceHits;
    const kernBaseline = kernelHits;

    // Advance past 3s cooldown (60s) so only localOnly avoids remote fetches
    fakeNow += 60_000;

    // 2. Local-only mutations must NOT invalidate remote cache and must appear via localOnly: true with ZERO API calls
    await tools.get('app_account_update').handler({
      accountId: 'acct-local',
      label: 'Renamed Pro+',
      note: 'updated-local-note',
      tierTag: 'Pro+',
      autoMountDrive: true,
    });
    await tools.get('app_add_balance_batch').handler({
      accountId: 'acct-local',
      amountCu: 250,
    });
    await tools.get('app_snooze_idle').handler({
      endpoint: 'ep-local-1',
      snoozeMinutes: 60,
    });
    await tools.get('app_set_keepalive').handler({
      endpoint: 'ep-local-1',
      enabled: false,
      accountId: 'acct-local',
    });
    await tools.get('app_update_lease').handler({
      endpoint: 'ep-local-1',
      owner: 'owner-updated',
      note: 'lease-note-updated',
    });
    await tools.get('app_set_config').handler({
      pollIntervalSec: 45,
      idleAlertMinutes: 25,
      raceNotifySound: false,
    });

    const localSnap = (await getDashTool.handler({ localOnly: true })).structuredContent;
    assert.equal(ccuCalls, ccuBaseline, 'localOnly must make ZERO getCcuInfo calls');
    assert.equal(listCalls, listBaseline, 'localOnly must make ZERO listAssignments calls');
    assert.equal(resourceHits, resBaseline, 'localOnly must make ZERO /api/colab/resources calls');
    assert.equal(kernelHits, kernBaseline, 'localOnly must make ZERO /api/kernels calls');

    const localAcct = localSnap.accounts.find((a) => a.id === 'acct-local');
    assert.equal(localAcct.label, 'Renamed Pro+');
    assert.equal(localAcct.note, 'updated-local-note');
    assert.equal(localAcct.tierTag, undefined, 'localOnly overlay must not emit legacy tierTag');
    assert.equal('tierTag' in localAcct, false);
    assert.equal(localAcct.autoMountDrive, true);
    assert.equal(localAcct.ccu.currentBalance, 512.5, 'cached remote CCU must be preserved');
    assert.ok(localAcct.expiringBatch, 'fresh balance batch must appear on localOnly overlay');
    assert.equal(localAcct.expiringBatch.remainingCu, 250);

    const localRt = localSnap.runtimes[0];
    assert.equal(localRt.accountLabel, 'Renamed Pro+');
    assert.equal(localRt.owner, 'owner-updated');
    assert.equal(localRt.ownerNote, 'lease-note-updated');
    assert.equal(localRt.keepAliveEnabled, false);
    assert.equal(localRt.daemonActive, true);
    assert.equal(localRt.daemonPid, 4242);
    assert.equal(localRt.kernelActionReason, 'vram_active');
    assert.ok(localRt.snoozeUntil, 'snoozeUntil must reflect app_snooze_idle');
    assert.equal(localRt.keepConfirmed, true);
    assert.equal(localRt.idleThresholdMinutes, 25, 'idle threshold must recalculate from fresh config.idleAlertMinutes');
    assert.equal(localRt.idleReason, null, '19m < 25m threshold must clear idleReason on localOnly overlay');
    assert.equal(localSnap.totals.idleBurnCount, 0);
    assert.equal(localSnap.alerts.some((a) => a.code === 'IDLE_BURN'), false);
    assert.equal(localSnap.config.pollIntervalSec, 45);
    assert.equal(localSnap.config.idleAlertMinutes, 25);
    assert.equal(localSnap.config.raceNotifySound, false);

    // Lower idleAlertMinutes back to 10 (19m >= 10m) and clear snooze -> IDLE_BURN alert immediately returns with ZERO API calls
    await tools.get('app_set_config').handler({ idleAlertMinutes: 10 });
    await tools.get('app_snooze_idle').handler({ endpoint: 'ep-local-1', snoozeMinutes: 0 });
    const wokenSnap = (await getDashTool.handler({ localOnly: true })).structuredContent;
    assert.equal(ccuCalls, ccuBaseline);
    assert.equal(listCalls, listBaseline);
    assert.equal(wokenSnap.runtimes[0].keepConfirmed, false);
    assert.equal(wokenSnap.runtimes[0].idleReason, 'vram_resident');
    assert.equal(wokenSnap.totals.idleBurnCount, 1);
    assert.equal(wokenSnap.alerts.some((a) => a.code === 'IDLE_BURN'), true);

    // app_update_lease({ state: 'ready' }) must NOT wipe cache and must immediately flip runtime to ready on localOnly
    await tools.get('app_update_lease').handler({
      endpoint: 'ep-local-1',
      owner: '',
      state: 'ready',
      accountId: 'acct-local',
    });
    const readySnap = (await getDashTool.handler({ localOnly: true })).structuredContent;
    assert.equal(ccuCalls, ccuBaseline);
    assert.equal(listCalls, listBaseline);
    assert.equal(readySnap.runtimes[0].leaseState, 'ready');
    assert.equal(readySnap.totals.readyCount, 1);
    assert.equal(readySnap.totals.idleBurnCount, 0);

    // External account freeze & removal reflected on localOnly with ZERO API calls
    await store.setAccountFrozen('acct-secondary', true);
    const frozenOverlay = (await getDashTool.handler({ localOnly: true })).structuredContent;
    const secView = frozenOverlay.accounts.find((a) => a.id === 'acct-secondary');
    assert.equal(secView.frozen, true);
    assert.equal(secView.syncState, 'frozen');
    assert.equal(secView.status, 'ok');
    assert.equal(secView.ccu, null);
    assert.equal(frozenOverlay.syncSummary.frozenCount, 1);
    assert.equal(ccuCalls, ccuBaseline);

    await store.removeAccount('acct-secondary');
    const removedOverlay = (await getDashTool.handler({ localOnly: true })).structuredContent;
    assert.equal(removedOverlay.accounts.length, 1);
    assert.equal(ccuCalls, ccuBaseline);

    // 3. 3-second cooldown reuse path ALSO applies full local overlay immediately
    await tools.get('app_refresh_dashboard').handler({});
    const ccuAfterRefresh = ccuCalls;
    const listAfterRefresh = listCalls;
    fakeNow += 500; // within 3s MIN_COOLDOWN_MS
    await tools.get('app_account_update').handler({
      accountId: 'acct-local',
      note: 'within-3s-cooldown-note',
    });
    const cooldownSnap = (await getDashTool.handler({})).structuredContent;
    assert.equal(ccuCalls, ccuAfterRefresh, 'normal poll within 3s cooldown must reuse cache');
    assert.equal(listCalls, listAfterRefresh);
    assert.equal(
      cooldownSnap.accounts[0].note,
      'within-3s-cooldown-note',
      '3s cooldown reuse path must overlay fresh local account note'
    );

    // 4. Proxy routing change in app_set_config MUST invalidate remote cache
    await tools.get('app_set_config').handler({
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7890',
    });
    assert.equal(cache.getLastCompleted(), null, 'proxy config change must invalidate cached dashboard snapshot');
    const afterProxyChangeSnap = (await getDashTool.handler({})).structuredContent;
    assert.equal(ccuCalls, ccuAfterRefresh + 1, 'poll after proxy config change must re-fetch remote CCU');
    assert.equal(listCalls, listAfterRefresh + 1);
    assert.equal(afterProxyChangeSnap.config.proxyEnabled, true);
  } finally {
    await new Promise((resolve) => runtimeSrv.close(resolve));
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Idle 0-GPU account getCcuInfo 5-minute TTL cache skips CCU on idle polls, refreshes on GPU appearance, TTL expiry, and force=true', async () => {
  const { cacheMod, storeMod, dashboardMod } = await loadModules();
  const { DashboardCache, IDLE_ACCOUNT_CCU_CACHE_MS } = cacheMod;
  const { PluginStore } = storeMod;
  const { buildLiveDashboard } = dashboardMod;

  assert.equal(IDLE_ACCOUNT_CCU_CACHE_MS, 5 * 60 * 1000);

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-idle-ccu-ttl-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });

    await store.saveAccount(
      {
        id: 'acct-idle',
        label: 'Idle Acct',
        email: 'idle@example.com',
        source: 'oauth',
        createdAt: '2026-12-10T00:00:00.000Z',
      },
      { refreshToken: 'rt-idle', clientId: 'cid', clientSecret: 'csec' }
    );
    await store.saveAccount(
      {
        id: 'acct-active',
        label: 'Active Acct',
        email: 'active@example.com',
        source: 'oauth',
        createdAt: '2026-12-10T00:01:00.000Z',
      },
      { refreshToken: 'rt-active', clientId: 'cid', clientSecret: 'csec' }
    );

    const calls = { ccu: { 'acct-idle': 0, 'acct-active': 0 }, list: { 'acct-idle': 0, 'acct-active': 0 } };
    let idleHasGpu = false;
    let idleBalance = 350;

    const mockApi = {
      async getCcuInfo(accountId) {
        calls.ccu[accountId] += 1;
        if (accountId === 'acct-idle') {
          return {
            currentBalance: idleBalance,
            consumptionRateHourly: idleHasGpu ? 2.33 : 0,
            assignmentsCount: idleHasGpu ? 1 : 0,
            eligibleGpus: ['L4'],
          };
        }
        return {
          currentBalance: 700,
          consumptionRateHourly: 11.2,
          assignmentsCount: 1,
          eligibleGpus: ['G4'],
        };
      },
      async listAssignments(accountId) {
        calls.list[accountId] += 1;
        if (accountId === 'acct-idle') {
          return idleHasGpu
            ? [{ endpoint: 'ep-new-idle', accelerator: 'L4', shape: 0, runtimeProxyInfo: { url: '', token: '', tokenExpiresInSeconds: 3600 } }]
            : [];
        }
        return [{ endpoint: 'ep-busy', accelerator: 'G4', shape: 0, runtimeProxyInfo: { url: '', token: '', tokenExpiresInSeconds: 3600 } }];
      },
    };

    let fakeNow = Date.parse('2026-12-10T14:00:00.000Z');
    const cache = new DashboardCache(() => fakeNow);

    // 1. Initial sync (t = 0): both accounts fetch getCcuInfo + listAssignments
    const s1 = await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(calls.ccu['acct-idle'], 1);
    assert.equal(calls.list['acct-idle'], 1);
    assert.equal(calls.ccu['acct-active'], 1);
    assert.equal(calls.list['acct-active'], 1);
    assert.equal(s1.accounts.find((a) => a.id === 'acct-idle')?.ccu?.currentBalance, 350);

    // 2. Non-forced sync at t = 30s (< 5m TTL): idle 0-GPU account skips getCcuInfo while active account fetches both
    fakeNow += 30_000;
    const s2 = await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(calls.list['acct-idle'], 2);
    assert.equal(calls.ccu['acct-idle'], 1, 'idle 0-GPU account must skip getCcuInfo within 5m TTL');
    assert.equal(calls.list['acct-active'], 2);
    assert.equal(calls.ccu['acct-active'], 2, 'active GPU account must still fetch fresh getCcuInfo');
    assert.equal(s2.accounts.find((a) => a.id === 'acct-idle')?.syncState, 'fresh');
    assert.equal(s2.accounts.find((a) => a.id === 'acct-idle')?.ccu?.currentBalance, 350);

    // 3. Still within 5m TTL at t = 4m 30s: still skips getCcuInfo (reusing cache must not reset TTL clock)
    fakeNow += 4 * 60_000;
    await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(calls.list['acct-idle'], 3);
    assert.equal(calls.ccu['acct-idle'], 1);

    // 4. Past 5m TTL at t = 5m 05s: fetches fresh getCcuInfo automatically
    fakeNow += 35_000;
    idleBalance = 345;
    const s4 = await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(calls.list['acct-idle'], 4);
    assert.equal(calls.ccu['acct-idle'], 2, 'idle account must refresh getCcuInfo once 5m TTL expires');
    assert.equal(s4.accounts.find((a) => a.id === 'acct-idle')?.ccu?.currentBalance, 345);

    // 5. Within fresh 5m TTL (t = 5m 35s), a GPU suddenly appears on acct-idle -> immediately calls getCcuInfo!
    fakeNow += 30_000;
    idleHasGpu = true;
    idleBalance = 342.5;
    const s5 = await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(calls.list['acct-idle'], 5);
    assert.equal(calls.ccu['acct-idle'], 3, 'newly appeared GPU must trigger immediate getCcuInfo fetch');
    assert.equal(s5.accounts.find((a) => a.id === 'acct-idle')?.ccu?.currentBalance, 342.5);
    assert.equal(s5.accounts.find((a) => a.id === 'acct-idle')?.activeGpuCount, 1);

    // 6. GPU stops -> sync back to 0-GPU idle baseline, then force=true within 5m TTL MUST still fetch getCcuInfo
    fakeNow += 30_000;
    idleHasGpu = false;
    await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(calls.ccu['acct-idle'], 4, 'first sync after GPU stops fetches both because previous count > 0');

    fakeNow += 30_000;
    await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: false });
    assert.equal(calls.ccu['acct-idle'], 4, 'subsequent idle sync within 5m TTL skips getCcuInfo again');

    fakeNow += 30_000;
    await buildLiveDashboard(store, {}, mockApi, cache, undefined, { force: true });
    assert.equal(calls.ccu['acct-idle'], 5, 'force=true must always fetch getCcuInfo even for idle 0-GPU accounts');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Web-UI / external GPU adoption via app_update_lease and colab_release_card persists proxy session, syncs legacy sessions.json, arms keep-alive with token TTL, and clears GHOST_GPU on localOnly', async () => {
  const { cacheMod, storeMod, appToolsMod, agentToolsMod } = await loadModules();
  const { DashboardCache } = cacheMod;
  const { PluginStore } = storeMod;
  const { registerAppOnlyTools } = appToolsMod;
  const { registerAgentTools } = agentToolsMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-web-adopt-'));
  const sessionsPath = path.join(tmpData, 'legacy-sessions.json');
  fs.writeFileSync(sessionsPath, JSON.stringify({}), 'utf8');

  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.updateConfig({
      proxyEnabled: false,
      proxyUrl: '',
      proxyPool: [],
      defaultKeepAlive: true,
    });
    await store.saveAccount(
      {
        id: 'acct-web',
        label: 'WebAcct',
        email: 'webacct@example.com',
        source: 'imported',
        legacySessionsPath: sessionsPath,
        createdAt: new Date().toISOString(),
      },
      { refreshToken: 'rt-web', clientId: 'cid', clientSecret: 'csec' }
    );

    const epUiAdopt = 'gpu-t4-s-usc1b0-abcdef123456';
    const epAgentAdopt = 'gpu-l4-s-usw1a0-fedcba654321';
    const liveAssignments = [
      {
        endpoint: epUiAdopt,
        accelerator: 'T4',
        machineShape: 0,
        runtimeProxyInfo: {
          url: 'https://8080-m-s-ui-adopt.us-central1.prod.r.colab.dev',
          token: 'proxy-tok-ui-adopt',
          tokenExpiresInSeconds: 3600,
        },
      },
      {
        endpoint: epAgentAdopt,
        accelerator: 'L4',
        machineShape: 1,
        runtimeProxyInfo: {
          url: 'https://8080-m-s-agent-adopt.us-west1.prod.r.colab.dev',
          token: 'proxy-tok-agent-adopt',
          tokenExpiresInSeconds: 3500,
        },
      },
    ];

    const mockApi = {
      async getCcuInfo() {
        return {
          currentBalance: 400,
          consumptionRateHourly: 3.5,
          assignmentsCount: liveAssignments.length,
          eligibleGpus: ['T4', 'L4', 'A100'],
        };
      },
      async listAssignments(accountId) {
        return accountId === 'acct-web' ? liveAssignments : [];
      },
    };

    const keepAliveUpdates = [];
    const mockKeepAlive = {
      syncAccountRuntimes() {},
      untrackAccount() {},
      untrackEndpoint() {},
      getStatus() {
        return null;
      },
      async onLeaseUpdated(info) {
        keepAliveUpdates.push(info);
      },
    };

    const cache = new DashboardCache();
    const tools = new Map();
    const mockServer = {
      registerTool(name, cfg, handler) {
        tools.set(name, { cfg, handler });
      },
    };
    registerAppOnlyTools(
      mockServer,
      'ui://agy-colab/panel.html',
      store,
      { invalidateToken() {} },
      mockApi,
      cache,
      undefined,
      'build-adopt-test',
      undefined,
      mockKeepAlive
    );
    registerAgentTools(
      mockServer,
      'ui://agy-colab/panel.html',
      store,
      { invalidateToken() {} },
      mockApi,
      cache,
      undefined,
      'build-adopt-test',
      undefined,
      mockKeepAlive
    );

    // 1. Initial status sees both Web-UI cards as [GHOST] and hints adoption via colab_release_card
    const statusBefore = await tools.get('colab_status').handler({});
    const statusText = statusBefore.content[0].text;
    assert.ok(statusText.includes('[GHOST]'), 'Unregistered Web-UI GPUs should initially be flagged [GHOST]');
    assert.ok(
      statusText.includes('colab_release_card({ endpoint, action: "ready" })'),
      'colab_status must guide Agent to adopt [GHOST]/Web-UI cards via colab_release_card'
    );
    assert.equal(statusBefore.structuredContent.totals.ghostCount, 2);

    // 2. UI one-click adoption via app_update_lease({ state: 'ready' })
    const uiAdoptRes = await tools.get('app_update_lease').handler({
      endpoint: epUiAdopt,
      owner: '',
      state: 'ready',
      accountId: 'acct-web',
      accelerator: 'T4',
      machineShape: 'Standard',
    });
    assert.equal(uiAdoptRes.structuredContent.adopted, true);
    assert.equal(uiAdoptRes.structuredContent.sessionPersisted, true);
    assert.equal(uiAdoptRes.structuredContent.lease.state, 'ready');
    assert.equal(uiAdoptRes.structuredContent.lease.sessionName, 'web-t4-123456');

    const uiSession = await store.getRuntimeSession(epUiAdopt);
    assert.ok(uiSession, 'UI adoption must persist runtime-sessions.json entry');
    assert.equal(uiSession.proxyUrl, 'https://8080-m-s-ui-adopt.us-central1.prod.r.colab.dev');
    assert.equal(uiSession.proxyToken, 'proxy-tok-ui-adopt');
    assert.ok(uiSession.tokenExpiresAt, 'UI adoption must persist tokenExpiresAt');
    assert.equal(uiSession.sessionName, 'web-t4-123456');

    const kaUi = keepAliveUpdates.find((k) => k.endpoint === epUiAdopt);
    assert.ok(kaUi, 'UI adoption must notify KeepAliveManager');
    assert.equal(kaUi.isGhost, false);
    assert.equal(kaUi.leaseState, 'ready');
    assert.equal(kaUi.tokenExpiresInSeconds, 3600);

    // Local-only dashboard overlay immediately clears GHOST_GPU alert for the adopted card
    const localAfterUi = (await tools.get('app_get_dashboard').handler({ localOnly: true })).structuredContent;
    const uiRt = localAfterUi.runtimes.find((r) => r.endpoint === epUiAdopt);
    assert.equal(uiRt.isGhost, false);
    assert.equal(uiRt.leaseState, 'ready');
    assert.equal(uiRt.sessionName, 'web-t4-123456');
    assert.equal(uiRt.keepAliveEnabled, true);
    assert.equal(localAfterUi.alerts.some((a) => a.code === 'GHOST_GPU' && a.endpoint === epUiAdopt), false);
    assert.equal(localAfterUi.totals.ghostCount, 1);
    assert.equal(localAfterUi.totals.readyCount, 1);

    // 3. Agent adoption via colab_release_card({ endpoint, action: 'ready' })
    const agentAdoptRes = await tools.get('colab_release_card').handler({
      endpoint: epAgentAdopt,
      action: 'ready',
    });
    assert.equal(agentAdoptRes.structuredContent.adopted, true);
    assert.equal(agentAdoptRes.structuredContent.sessionPersisted, true);
    assert.equal(agentAdoptRes.structuredContent.lease.state, 'ready');
    assert.equal(agentAdoptRes.structuredContent.lease.sessionName, 'web-l4-654321');
    assert.equal(agentAdoptRes.structuredContent.lease.machineShape, 'High-RAM');
    assert.ok(agentAdoptRes.content[0].text.includes('已接管网页/外部显卡'));

    const agentSession = await store.getRuntimeSession(epAgentAdopt);
    assert.ok(agentSession, 'Agent adoption must persist runtime-sessions.json entry');
    assert.equal(agentSession.proxyUrl, 'https://8080-m-s-agent-adopt.us-west1.prod.r.colab.dev');
    assert.equal(agentSession.proxyToken, 'proxy-tok-agent-adopt');
    assert.ok(agentSession.tokenExpiresAt);

    const legacyFile = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
    assert.ok(legacyFile['web-t4-123456'], 'UI adoption must sync legacy sessions.json');
    assert.ok(legacyFile['web-l4-654321'], 'Agent adoption must sync legacy sessions.json');

    const kaAgent = keepAliveUpdates.find((k) => k.endpoint === epAgentAdopt);
    assert.ok(kaAgent, 'Agent adoption must notify KeepAliveManager');
    assert.equal(kaAgent.isGhost, false);
    assert.equal(kaAgent.leaseState, 'ready');
    assert.equal(kaAgent.tokenExpiresInSeconds, 3500);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('v1.3.8 Public API dashboard: detectedTier & eligibleGpus fallback, scheduler preservation, and colab_status activeGpuCount accuracy', async () => {
  const { cacheMod, schedMod, storeMod, dashboardMod, agentToolsMod } = await loadModules();
  const { DashboardCache } = cacheMod;
  const { createClientSyncTracker, mergeLiveSnapshotWithGuard } = schedMod;
  const { PluginStore } = storeMod;
  const { buildLiveDashboard } = dashboardMod;
  const { registerAgentTools } = agentToolsMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-v138-dash-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
    await store.saveAccount(
      {
        id: 'acct-sub',
        label: 'SubAcct',
        email: 'sub@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      {
        type: 'authorized_user',
        client_id: 'cid',
        client_secret: 'csec',
        refresh_token: 'rt-sub',
        quota_project_id: 'agy-colab-api-sub00001',
        colab_api_enabled: true,
      }
    );

    let subCalls = 0;
    let specsCalls = 0;
    const mockApi = {
      async getCcuInfo() {
        // Simulate stale CCU assignmentsCount=0 while runtime is active, and empty eligibleGpus
        return {
          currentBalance: 450,
          balanceKnown: true,
          consumptionRateHourly: 5.5,
          assignmentsCount: 0,
          eligibleGpus: [],
          eligibleTpus: [],
        };
      },
      async listAssignments() {
        return [
          {
            endpoint: 'gpu-a100-hm-dash1',
            runtimeName: 'runtimes/r-dash-1',
            accelerator: 'A100',
            machineShape: 'High-RAM',
            runtimeProxyInfo: {
              url: 'https://8080-gpu-a100-hm-dash1-a.us-east5.prod.r.colab.dev',
              token: 'tok-dash-1',
              tokenExpiresInSeconds: 3600,
            },
          },
        ];
      },
      async getSubscription() {
        subCalls += 1;
        return { tier: 'SUBSCRIPTION_TIER_PRO_PLUS', detectedTier: 'Pro+' };
      },
      async listRuntimeSpecs() {
        specsCalls += 1;
        return [
          { eligible: true, variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
          { eligible: true, variant: 'VARIANT_GPU', accelerator: 'G4', shape: 'SHAPE_STANDARD' },
          { eligible: false, variant: 'VARIANT_GPU', accelerator: 'H100', shape: 'SHAPE_STANDARD' },
          { eligible: true, variant: 'VARIANT_TPU', accelerator: 'V2_8', shape: 'SHAPE_STANDARD' },
        ];
      },
    };

    const cache = new DashboardCache();
    const fakeAuth = { invalidateToken() {} };
    const snap1 = await buildLiveDashboard(store, fakeAuth, mockApi, cache);
    const acct1 = snap1.accounts.find((a) => a.id === 'acct-sub');
    assert.ok(acct1);
    assert.equal(acct1.detectedTier, 'Pro+');
    assert.equal(acct1.activeGpuCount, 1);
    assert.ok(acct1.eligibleGpus.includes('A100'));
    assert.ok(acct1.eligibleGpus.includes('G4'));
    assert.equal(acct1.eligibleGpus.includes('H100'), false);
    assert.ok(acct1.eligibleTpus.includes('V2_8'));
    assert.equal(subCalls, 1);
    assert.equal(specsCalls, 1);

    // localOnly must NOT trigger extra remote getSubscription/listRuntimeSpecs calls
    const snapLocal = await buildLiveDashboard(store, fakeAuth, mockApi, cache, undefined, { localOnly: true });
    assert.equal(subCalls, 1);
    assert.equal(specsCalls, 1);
    assert.equal(snapLocal.accounts[0].detectedTier, 'Pro+');

    // colab_status reflects activeGpuCount (1) even when ccu.assignmentsCount is 0
    const tools = new Map();
    const mockServer = {
      registerTool(name, cfg, handler) {
        tools.set(name, { cfg, handler });
      },
    };
    registerAgentTools(
      mockServer,
      'ui://agy-colab/panel.html',
      store,
      fakeAuth,
      mockApi,
      cache
    );
    const statusRes = await tools.get('colab_status').handler({});
    assert.ok(!statusRes.isError);
    assert.equal(statusRes.structuredContent.accounts[0].activeGpuCount, 1);
    assert.ok(
      statusRes.content[0].text.includes('active=1'),
      `colab_status text should show active=1 from activeGpuCount, got: ${statusRes.content[0].text}`
    );
    assert.ok(
      statusRes.content[0].text.includes('eligible=A100/G4'),
      `colab_status text should show eligible=A100/G4 from listRuntimeSpecs fallback, got: ${statusRes.content[0].text}`
    );

    // UI scheduler preserves detectedTier across transient error / overlay snapshots lacking detectedTier
    const tracker = createClientSyncTracker();
    const t0 = Date.parse('2026-12-24T12:00:00.000Z');
    const firstMerged = mergeLiveSnapshotWithGuard(null, snap1, tracker, t0);
    assert.equal(firstMerged.accounts[0].detectedTier, 'Pro+');

    const degradedNext = {
      ...snap1,
      fetchedAt: new Date(t0 + 30_000).toISOString(),
      accounts: [
        {
          ...snap1.accounts[0],
          detectedTier: undefined,
          status: 'error',
          error: '请求超时',
        },
      ],
    };
    const mergedDegraded = mergeLiveSnapshotWithGuard(firstMerged, degradedNext, tracker, t0 + 30_000);
    assert.equal(
      mergedDegraded.accounts[0].detectedTier,
      'Pro+',
      'mergeLiveSnapshotWithGuard must preserve detectedTier across transient errors'
    );
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
