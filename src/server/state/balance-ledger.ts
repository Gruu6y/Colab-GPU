export interface CreditBatch {
  id: string;
  grantedAt: string;
  expiresAt: string;
  initialCu: number;
  remainingCu: number;
}

export interface AccountLedgerRecord {
  lastBalance: number;
  lastSeenAt: string;
  batches: CreditBatch[];
  consecutiveZeroCount?: number;
}

export interface BalanceObservationOptions {
  balanceKnown?: boolean;
}

export interface ExpiringBatchSummary {
  remainingCu: number;
  grantedAt: string;
  expiresAt: string;
  daysLeft: number;
  trackedBatchCount: number;
}

export const BATCH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const REFILL_DELTA_THRESHOLD = 20;

const EPSILON = 0.01;
const DAY_MS = 86_400_000;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function deductFifo(batches: CreditBatch[], amount: number): CreditBatch[] {
  let rem = amount;
  const next: CreditBatch[] = [];
  for (const b of batches) {
    if (rem <= EPSILON) {
      if (b.remainingCu > EPSILON) {
        next.push({ ...b, remainingCu: round2(b.remainingCu) });
      }
      continue;
    }
    if (b.remainingCu <= rem + EPSILON) {
      rem -= b.remainingCu;
    } else {
      const left = round2(b.remainingCu - rem);
      rem = 0;
      if (left > EPSILON) {
        next.push({ ...b, remainingCu: left });
      }
    }
  }
  return next;
}

function getActiveSortedBatches(batches: CreditBatch[] | undefined, nowMs: number): CreditBatch[] {
  if (!Array.isArray(batches) || batches.length === 0) return [];
  const active: Array<{ batch: CreditBatch; grantedMs: number }> = [];
  for (const b of batches) {
    if (b.remainingCu <= EPSILON) continue;
    const expiresMs = Date.parse(b.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) continue;
    active.push({
      batch: { ...b, remainingCu: round2(b.remainingCu) },
      grantedMs: Date.parse(b.grantedAt),
    });
  }
  active.sort((a, b) => a.grantedMs - b.grantedMs);
  return active.map((item) => item.batch);
}

function batchesEqual(a: CreditBatch[], b: CreditBatch[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].grantedAt !== b[i].grantedAt ||
      a[i].expiresAt !== b[i].expiresAt ||
      Math.abs(a[i].remainingCu - b[i].remainingCu) >= EPSILON
    ) {
      return false;
    }
  }
  return true;
}

let manualBatchSeq = 0;

export function applyBalanceObservation(
  prev: AccountLedgerRecord | undefined,
  currentBalance: number,
  nowMs = Date.now(),
  options?: BalanceObservationOptions
): { next: AccountLedgerRecord; changed: boolean } {
  const iso = new Date(nowMs).toISOString();

  if (options?.balanceKnown === false) {
    if (!prev) {
      return {
        next: {
          lastBalance: 0,
          lastSeenAt: iso,
          batches: [],
        },
        changed: false,
      };
    }
    const batches = getActiveSortedBatches(prev.batches, nowMs);
    const prevBatches = Array.isArray(prev.batches) ? prev.batches : [];
    const changed = !batchesEqual(prevBatches, batches);
    return {
      next: {
        lastBalance: prev.lastBalance,
        lastSeenAt: changed ? iso : prev.lastSeenAt,
        batches,
        ...(prev.consecutiveZeroCount ? { consecutiveZeroCount: prev.consecutiveZeroCount } : {}),
      },
      changed,
    };
  }

  const bal = Math.max(0, round2(Number.isFinite(currentBalance) ? currentBalance : 0));

  if (!prev) {
    return {
      next: {
        lastBalance: bal,
        lastSeenAt: iso,
        batches: [],
      },
      changed: true,
    };
  }

  let batches = getActiveSortedBatches(prev.batches, nowMs);
  const prevZeroCount = prev.consecutiveZeroCount ?? 0;

  // Guard against a single API glitch returning 0 CU when the account previously had a high balance:
  // require a second consecutive 0 observation before wiping 90-day batch history.
  if (prev.lastBalance >= REFILL_DELTA_THRESHOLD && bal <= EPSILON && prevZeroCount < 1) {
    return {
      next: {
        lastBalance: prev.lastBalance,
        lastSeenAt: iso,
        batches,
        consecutiveZeroCount: prevZeroCount + 1,
      },
      changed: true,
    };
  }

  const delta = round2(bal - prev.lastBalance);

  if (delta >= REFILL_DELTA_THRESHOLD) {
    batches.push({
      id: `batch-${nowMs}`,
      grantedAt: iso,
      expiresAt: new Date(nowMs + BATCH_TTL_MS).toISOString(),
      initialCu: delta,
      remainingCu: delta,
    });
  } else if (delta < -EPSILON) {
    batches = deductFifo(batches, Math.abs(delta));
  }

  const trackedSum = round2(batches.reduce((sum, b) => sum + b.remainingCu, 0));
  if (trackedSum > bal + EPSILON) {
    batches = deductFifo(batches, round2(trackedSum - bal));
  }

  const prevBatches = Array.isArray(prev.batches) ? prev.batches : [];
  const changed = Math.abs(delta) >= EPSILON || !batchesEqual(prevBatches, batches) || prevZeroCount > 0;

  return {
    next: {
      lastBalance: bal,
      lastSeenAt: iso,
      batches,
    },
    changed,
  };
}

export function addManualCreditBatch(
  prev: AccountLedgerRecord | undefined,
  amountCu: number,
  grantedAtIso?: string,
  nowMs = Date.now()
): { next: AccountLedgerRecord; batch: CreditBatch } {
  const amount = round2(Number.isFinite(amountCu) ? amountCu : NaN);
  if (!Number.isFinite(amount) || amount <= EPSILON) {
    throw new Error('手动录入的额度必须大于 0 CU');
  }

  let grantedMs = nowMs;
  if (grantedAtIso !== undefined && grantedAtIso.trim() !== '') {
    const parsed = Date.parse(grantedAtIso.trim());
    if (!Number.isFinite(parsed)) {
      throw new Error('grantedAt 格式无效，请提供合法 ISO 8601 时间');
    }
    grantedMs = parsed;
  }

  const expiresMs = grantedMs + BATCH_TTL_MS;
  if (expiresMs <= nowMs) {
    throw new Error('该额度批次已超过 90 天有效期，无需录入');
  }

  const batch: CreditBatch = {
    id: `manual-${grantedMs}-${++manualBatchSeq}`,
    grantedAt: new Date(grantedMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString(),
    initialCu: amount,
    remainingCu: amount,
  };

  const batches = getActiveSortedBatches([...(prev?.batches ?? []), batch], nowMs);
  const trackedSum = round2(batches.reduce((sum, b) => sum + b.remainingCu, 0));
  const lastBalance = prev ? Math.max(prev.lastBalance, trackedSum) : amount;

  return {
    next: {
      lastBalance,
      lastSeenAt: new Date(nowMs).toISOString(),
      batches,
    },
    batch,
  };
}

export function summarizeExpiringBatch(
  record: AccountLedgerRecord | undefined,
  nowMs = Date.now()
): ExpiringBatchSummary | null {
  if (!record || !Array.isArray(record.batches) || record.batches.length === 0) return null;
  let trackedBatchCount = 0;
  let oldest: CreditBatch | null = null;
  let oldestExpiresMs = Infinity;

  for (const b of record.batches) {
    if (b.remainingCu <= EPSILON) continue;
    const expiresMs = Date.parse(b.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) continue;
    trackedBatchCount += 1;
    if (expiresMs < oldestExpiresMs) {
      oldestExpiresMs = expiresMs;
      oldest = b;
    }
  }

  if (!oldest) return null;
  const daysLeft = Math.max(0, Math.ceil((oldestExpiresMs - nowMs) / DAY_MS));

  return {
    remainingCu: round2(oldest.remainingCu),
    grantedAt: oldest.grantedAt,
    expiresAt: oldest.expiresAt,
    daysLeft,
    trackedBatchCount,
  };
}
