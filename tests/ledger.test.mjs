import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

async function loadBalanceLedgerModule() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ledger-test-'));
  const outfile = path.join(tmpDir, 'balance-ledger.mjs');
  esbuild.buildSync({
    entryPoints: [path.join(repoRoot, 'src', 'server', 'state', 'balance-ledger.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
  });
  const mod = await import(pathToFileURL(outfile).href);
  return { mod, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

test('FIFO 90-day balance ledger tracks refills, burns, pruning, and clamps accurately', async () => {
  const { mod, cleanup } = await loadBalanceLedgerModule();
  try {
    const {
      applyBalanceObservation,
      summarizeExpiringBatch,
      BATCH_TTL_MS,
    } = mod;

    const dayMs = 86_400_000;
    const t0 = Date.parse('2026-10-01T00:00:00.000Z');

    // 1. First observation produces batches: [] and null summary (no fabricated batch)
    const obs1 = applyBalanceObservation(undefined, 500, t0);
    assert.equal(obs1.changed, true);
    assert.equal(obs1.next.lastBalance, 500);
    assert.deepEqual(obs1.next.batches, []);
    assert.equal(summarizeExpiringBatch(obs1.next, t0), null);

    // 2. Small positive jitter (< 20 CU) does not create a batch
    const tJitter = t0 + dayMs;
    const obsJitter = applyBalanceObservation(obs1.next, 510, tJitter);
    assert.equal(obsJitter.next.batches.length, 0);
    assert.equal(summarizeExpiringBatch(obsJitter.next, tJitter), null);

    // 3. Positive jump >= 20 CU creates a 90-day batch
    const tRefill1 = t0 + 10 * dayMs;
    const obsRefill1 = applyBalanceObservation(obsJitter.next, 710, tRefill1); // +200 CU
    assert.equal(obsRefill1.changed, true);
    assert.equal(obsRefill1.next.batches.length, 1);
    assert.equal(obsRefill1.next.batches[0].initialCu, 200);
    assert.equal(obsRefill1.next.batches[0].remainingCu, 200);
    assert.equal(Date.parse(obsRefill1.next.batches[0].expiresAt) - tRefill1, BATCH_TTL_MS);

    // Second refill 20 days later
    const tRefill2 = t0 + 30 * dayMs;
    const obsRefill2 = applyBalanceObservation(obsRefill1.next, 1010, tRefill2); // +300 CU
    assert.equal(obsRefill2.next.batches.length, 2);

    const sumBeforeBurn = summarizeExpiringBatch(obsRefill2.next, tRefill2);
    assert.ok(sumBeforeBurn);
    assert.equal(sumBeforeBurn.remainingCu, 200);
    assert.equal(sumBeforeBurn.trackedBatchCount, 2);
    assert.equal(sumBeforeBurn.daysLeft, 70);

    // 4. Subsequent burn deducts FIFO from oldest batch first and removes depleted batches
    const tBurn1 = t0 + 40 * dayMs;
    const obsBurn1 = applyBalanceObservation(obsRefill2.next, 860, tBurn1); // -150 CU
    assert.equal(obsBurn1.next.batches.length, 2);
    assert.equal(obsBurn1.next.batches[0].remainingCu, 50);
    assert.equal(obsBurn1.next.batches[1].remainingCu, 300);

    // Burn remaining 50 from batch 1 + 40 from batch 2
    const tBurn2 = t0 + 45 * dayMs;
    const obsBurn2 = applyBalanceObservation(obsBurn1.next, 770, tBurn2); // -90 CU
    assert.equal(obsBurn2.next.batches.length, 1);
    assert.equal(obsBurn2.next.batches[0].remainingCu, 260);
    const sumAfterDeplete = summarizeExpiringBatch(obsBurn2.next, tBurn2);
    assert.ok(sumAfterDeplete);
    assert.equal(sumAfterDeplete.trackedBatchCount, 1);
    assert.equal(sumAfterDeplete.remainingCu, 260);

    // 5. Untracked drop clamping: if balance drops to 100 CU (below batch total 260), clamp tracked remainingCu FIFO to <= balance
    const tClamp = t0 + 50 * dayMs;
    const obsClamp = applyBalanceObservation(
      { ...obsBurn2.next, lastBalance: 100 }, // simulate mismatch where tracked sum > bal even without delta
      100,
      tClamp
    );
    assert.equal(obsClamp.next.batches.length, 1);
    assert.equal(obsClamp.next.batches[0].remainingCu, 100);

    // 6. Batches past 90 days are pruned
    const tExpired = tRefill2 + BATCH_TTL_MS + 1000;
    assert.equal(summarizeExpiringBatch(obsClamp.next, tExpired), null);
    const obsExpired = applyBalanceObservation(obsClamp.next, 100, tExpired);
    assert.equal(obsExpired.next.batches.length, 0);
  } finally {
    cleanup();
  }
});
