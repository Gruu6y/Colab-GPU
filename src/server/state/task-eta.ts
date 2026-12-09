/**
 * Zero-token automatic ETA engine for the Colab Task Pool.
 *
 * The Agent reports one rough `estimatedMinutes` when it creates a task. Everything here runs locally
 * inside `PluginStore` writes (no LLM turns) and continuously corrects that guess from real signals:
 *
 *   1. `tqdm` / `log`  — remaining time parsed from job logs by `colab-run logs --follow --task-id`
 *   2. `steps`         — remaining step estimates scaled by measured actual/estimated ratio of finished steps
 *   3. `progress`      — smoothed progress-rate extrapolation blended with the Agent's prior
 *   4. `history`       — per-agent calibration of past initial estimates vs actual durations
 *
 * Explicit Agent revisions (`--eta` / `estimatedFinishAt`) win until fresh evidence arrives after them.
 */

export type AutoEtaSource = 'tqdm' | 'log' | 'steps' | 'progress' | 'history';
export type EtaSignalSource = 'tqdm' | 'log';
type EtaTaskStatus = 'queued' | 'running' | 'done' | 'failed';
type EtaStepStatus = 'pending' | 'running' | 'done' | 'failed';

export interface TaskAutoEta {
  finishAt: string;
  remainingMinutes: number;
  lowMinutes: number;
  highMinutes: number;
  source: AutoEtaSource;
  /** 0..1 */
  confidence: number;
  computedAt: string;
}

export interface EtaSignal {
  source: EtaSignalSource;
  remainingSec: number;
  atMs: number;
}

/** Internal per-task tracking state persisted in tasks.json but stripped from every public view. */
export interface TaskEtaTrack {
  /** [epochMs, progressPct] samples of the current running phase. */
  samples: Array<[number, number]>;
  signal?: EtaSignal;
  /** Agent's estimatedMinutes when the task started running (used for history calibration). */
  baselineMinutes?: number;
  /** Set when the Agent explicitly revised the ETA while running. */
  agentRevisedAtMs?: number;
}

export interface EtaStepLike {
  id?: string;
  status: EtaStepStatus;
  estMinutes?: number;
  startedAt?: string;
  finishedAt?: string;
}

export interface HistoryFactor {
  factor: number;
  samples: number;
}

export interface AutoEtaInput {
  nowMs: number;
  status: EtaTaskStatus;
  progress: number;
  startedAtMs?: number;
  agentFinishMs?: number;
  track: TaskEtaTrack;
  steps: EtaStepLike[];
  historyFactor?: HistoryFactor | null;
}

const MINUTE_MS = 60_000;
const MAX_SAMPLES = 24;
const SIGNAL_FRESH_MS = 5 * MINUTE_MS;
const RECENT_WINDOW_MS = 10 * MINUTE_MS;
const MIN_PROGRESS_SPAN_MS = 90_000;
const MIN_PROGRESS_DELTA = 3;
const FULL_TRUST_PROGRESS_DELTA = 30;
const MIN_STEP_DURATION_MS = 30_000;
export const HISTORY_MIN_SAMPLES = 3;
const HISTORY_KEY_MAX = 20;
const HISTORY_ALL_MAX = 50;
export const HISTORY_ALL_KEY = '_all';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function parseMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function spreadFor(confidence: number): number {
  return 0.1 + (1 - clamp(confidence, 0, 1)) * 0.6;
}

function buildEta(
  nowMs: number,
  finishMs: number,
  confidence: number,
  source: AutoEtaSource,
  spread = spreadFor(confidence)
): TaskAutoEta | undefined {
  if (!Number.isFinite(finishMs)) return undefined;
  const remaining = Math.max(0, (finishMs - nowMs) / MINUTE_MS);
  return {
    finishAt: new Date(Math.round(finishMs)).toISOString(),
    remainingMinutes: Math.round(remaining),
    lowMinutes: Math.max(0, Math.floor(remaining * (1 - spread))),
    highMinutes: Math.ceil(remaining * (1 + spread)),
    source,
    confidence: Math.round(clamp(confidence, 0, 1) * 100) / 100,
    computedAt: new Date(nowMs).toISOString(),
  };
}

function usableHistory(h?: HistoryFactor | null): h is HistoryFactor {
  return Boolean(h && h.samples >= HISTORY_MIN_SAMPLES && Number.isFinite(h.factor) && h.factor > 0);
}

function priorFinishMs(input: AutoEtaInput): number | undefined {
  const { track, startedAtMs, historyFactor } = input;
  if (
    usableHistory(historyFactor) &&
    track.agentRevisedAtMs === undefined &&
    track.baselineMinutes !== undefined &&
    startedAtMs !== undefined
  ) {
    return startedAtMs + historyFactor.factor * track.baselineMinutes * MINUTE_MS;
  }
  return input.agentFinishMs;
}

function estimateFromSignal(input: AutoEtaInput): TaskAutoEta | undefined {
  const sig = input.track.signal;
  if (!sig || !Number.isFinite(sig.remainingSec) || sig.remainingSec < 0) return undefined;
  if (input.nowMs - sig.atMs > SIGNAL_FRESH_MS) return undefined;
  if (input.track.agentRevisedAtMs !== undefined && sig.atMs < input.track.agentRevisedAtMs) return undefined;
  return buildEta(input.nowMs, sig.atMs + sig.remainingSec * 1000, 0.9, sig.source, 0.1);
}

function estimateFromSteps(input: AutoEtaInput): TaskAutoEta | undefined {
  const { steps, nowMs } = input;
  if (steps.length === 0) return undefined;

  let openCount = 0;
  let totalEst = 0;
  let actualMin = 0;
  let calibratedEst = 0;
  let latestFinish = 0;
  let prevFinish: number | undefined;
  const runningOpen: Array<{ estMinutes: number; startedMs: number | undefined }> = [];
  let pendingEstSum = 0;

  for (const s of steps) {
    const hasEst = typeof s.estMinutes === 'number' && s.estMinutes > 0;
    const est = hasEst ? (s.estMinutes as number) : 0;
    if (hasEst) totalEst += est;

    if (s.status === 'pending' || s.status === 'running') {
      if (!hasEst) return undefined;
      openCount += 1;
      if (s.status === 'running') {
        runningOpen.push({ estMinutes: est, startedMs: parseMs(s.startedAt) });
      } else {
        pendingEstSum += est;
      }
      continue;
    }

    if (s.status === 'done') {
      const fin = parseMs(s.finishedAt);
      if (fin !== undefined) {
        if (hasEst) {
          const start = parseMs(s.startedAt) ?? prevFinish ?? input.startedAtMs;
          if (start !== undefined && fin - start >= MIN_STEP_DURATION_MS) {
            actualMin += (fin - start) / MINUTE_MS;
            calibratedEst += est;
            latestFinish = Math.max(latestFinish, fin);
          }
        }
        prevFinish = fin;
      }
    }
  }

  if (openCount === 0 || calibratedEst <= 0) return undefined;
  const revisedAt = input.track.agentRevisedAtMs;
  if (revisedAt !== undefined && latestFinish < revisedAt) return undefined;

  const k = clamp(actualMin / calibratedEst, 0.2, 5);
  let runningRemaining = 0;
  for (const s of runningOpen) {
    const expected = k * s.estMinutes;
    const elapsed = s.startedMs !== undefined ? Math.max(0, (nowMs - s.startedMs) / MINUTE_MS) : 0;
    // Concurrently running steps (multi-GPU shards) overlap: take the slowest.
    runningRemaining = Math.max(runningRemaining, Math.max(expected - elapsed, expected * 0.1));
  }
  const pendingRemaining = k * pendingEstSum;
  const doneFrac = totalEst > 0 ? clamp(calibratedEst / totalEst, 0, 1) : 0;
  const confidence = Math.min(0.85, 0.4 + 0.45 * doneFrac);
  return buildEta(nowMs, nowMs + (runningRemaining + pendingRemaining) * MINUTE_MS, confidence, 'steps');
}

function estimateFromProgress(input: AutoEtaInput): TaskAutoEta | undefined {
  const samples = input.track.samples;
  if (samples.length < 2) return undefined;
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (last[1] >= 100) return undefined;
  const span = last[0] - first[0];
  const dp = last[1] - first[1];
  if (span < MIN_PROGRESS_SPAN_MS || dp < MIN_PROGRESS_DELTA) return undefined;

  const overallRate = dp / span;
  let rate = overallRate;
  const ref = samples.find((s) => s[0] >= last[0] - RECENT_WINDOW_MS);
  if (ref && ref !== last) {
    const rs = last[0] - ref[0];
    const rp = last[1] - ref[1];
    if (rs >= 60_000 && rp > 0) {
      rate = 0.6 * (rp / rs) + 0.4 * overallRate;
    }
  }
  const observedFinish = last[0] + (100 - last[1]) / rate;
  let weight = clamp(dp / FULL_TRUST_PROGRESS_DELTA, 0, 1);
  const prior = priorFinishMs(input);
  let finish = observedFinish;
  if (prior !== undefined && prior > input.nowMs && weight < 1) {
    finish = weight * observedFinish + (1 - weight) * prior;
  } else {
    // No usable prior (missing or already overdue): rely on observation, keep confidence modest.
    weight = Math.max(weight, 0.4);
  }
  return buildEta(input.nowMs, finish, 0.3 + 0.5 * weight, 'progress');
}

function estimateFromHistory(input: AutoEtaInput): TaskAutoEta | undefined {
  const { historyFactor, track, startedAtMs } = input;
  if (!usableHistory(historyFactor)) return undefined;
  if (track.agentRevisedAtMs !== undefined || track.baselineMinutes === undefined || startedAtMs === undefined) {
    return undefined;
  }
  if (Math.abs(historyFactor.factor - 1) < 0.1) return undefined;
  return buildEta(
    input.nowMs,
    startedAtMs + historyFactor.factor * track.baselineMinutes * MINUTE_MS,
    0.35,
    'history'
  );
}

/** Compute the automatic ETA for a running task, or undefined when no better signal than the Agent's own exists. */
export function computeAutoEta(input: AutoEtaInput): TaskAutoEta | undefined {
  if (input.status !== 'running') return undefined;
  return (
    estimateFromSignal(input) ??
    estimateFromSteps(input) ??
    estimateFromProgress(input) ??
    estimateFromHistory(input)
  );
}

/** Advance the internal tracking state for one task write. Pure; returns a fresh object. */
export function nextEtaTrack(params: {
  prev?: TaskEtaTrack;
  prevStatus?: EtaTaskStatus;
  nextStatus: EtaTaskStatus;
  nextProgress: number;
  nowMs: number;
  agentEtaProvided: boolean;
  baselineMinutes?: number;
  signal?: { source: EtaSignalSource; remainingSec: number };
}): TaskEtaTrack {
  const prev = params.prev;
  const track: TaskEtaTrack = {
    samples: Array.isArray(prev?.samples) ? prev!.samples.map((s) => [s[0], s[1]] as [number, number]) : [],
    ...(prev?.signal ? { signal: { ...prev.signal } } : {}),
    ...(prev?.baselineMinutes !== undefined ? { baselineMinutes: prev.baselineMinutes } : {}),
    ...(prev?.agentRevisedAtMs !== undefined ? { agentRevisedAtMs: prev.agentRevisedAtMs } : {}),
  };

  if (params.nextStatus !== 'running') {
    track.samples = [];
    delete track.signal;
    if (params.nextStatus === 'queued') {
      delete track.baselineMinutes;
      delete track.agentRevisedAtMs;
    }
    return track;
  }

  const restarted = params.prevStatus !== 'running';
  if (restarted) {
    track.samples = [];
    delete track.signal;
    delete track.agentRevisedAtMs;
  } else if (params.agentEtaProvided) {
    track.agentRevisedAtMs = params.nowMs;
    track.samples = [];
    delete track.signal;
  }
  if (track.baselineMinutes === undefined && params.baselineMinutes !== undefined && params.baselineMinutes > 0) {
    track.baselineMinutes = params.baselineMinutes;
  }

  const pct = clamp(Math.round(params.nextProgress), 0, 100);
  const last = track.samples[track.samples.length - 1];
  if (last && pct < last[1]) {
    // Progress regressed (re-run / new phase): restart the observation window.
    track.samples = [];
  }
  const tail = track.samples[track.samples.length - 1];
  if (!tail || tail[1] !== pct) {
    track.samples.push([params.nowMs, pct]);
  }
  if (track.samples.length > MAX_SAMPLES) {
    track.samples = [track.samples[0], ...track.samples.slice(-(MAX_SAMPLES - 1))];
  }

  if (
    params.signal &&
    Number.isFinite(params.signal.remainingSec) &&
    params.signal.remainingSec >= 0 &&
    (params.signal.source === 'tqdm' || params.signal.source === 'log')
  ) {
    track.signal = {
      source: params.signal.source,
      remainingSec: Math.round(params.signal.remainingSec),
      atMs: params.nowMs,
    };
  }
  return track;
}

/** Stamp step-level startedAt / finishedAt on status transitions (mutates `nextSteps`). */
export function stampStepTimes<T extends EtaStepLike>(
  prevSteps: ReadonlyArray<EtaStepLike> | undefined,
  nextSteps: T[],
  nowIso: string
): void {
  const prevById = new Map<string, EtaStepLike>();
  for (const s of prevSteps ?? []) {
    if (s.id) prevById.set(s.id, s);
  }
  for (const step of nextSteps) {
    const prev = step.id ? prevById.get(step.id) : undefined;
    if (prev) {
      if (!step.startedAt && prev.startedAt) step.startedAt = prev.startedAt;
      if (!step.finishedAt && prev.finishedAt) step.finishedAt = prev.finishedAt;
    }
    const prevStatus = prev?.status;
    if (step.status === 'pending') {
      delete step.startedAt;
      delete step.finishedAt;
    } else if (step.status === 'running') {
      if (!step.startedAt || (prevStatus !== undefined && prevStatus !== 'running')) {
        step.startedAt = nowIso;
      }
      delete step.finishedAt;
    } else if (!step.finishedAt || (prevStatus !== undefined && prevStatus !== step.status)) {
      step.finishedAt = nowIso;
    }
  }
}

export type EtaCalibrationFile = Record<string, number[]>;

export function calibrationKey(sourceAgent?: string): string {
  const clean = (sourceAgent || '').trim().toLowerCase().slice(0, 64);
  return clean && clean !== HISTORY_ALL_KEY ? clean : '_default';
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function sanitizeRatios(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

/** Median actual/estimated ratio for an agent (falls back to all agents), clamped to [0.33, 3]. */
export function historyFactorFor(file: unknown, sourceAgent?: string): HistoryFactor | null {
  if (!file || typeof file !== 'object') return null;
  const data = file as Record<string, unknown>;
  const own = sanitizeRatios(data[calibrationKey(sourceAgent)]);
  const pool = own.length >= HISTORY_MIN_SAMPLES ? own : sanitizeRatios(data[HISTORY_ALL_KEY]);
  if (pool.length < HISTORY_MIN_SAMPLES) return null;
  return { factor: Math.round(clamp(median(pool), 0.33, 3) * 1000) / 1000, samples: pool.length };
}

/** Return a new calibration file with one more actual/estimated ratio recorded, or null if the sample is unusable. */
export function recordCalibration(
  file: unknown,
  sourceAgent: string | undefined,
  actualMinutes: number,
  baselineMinutes: number
): EtaCalibrationFile | null {
  if (!(actualMinutes >= 1) || !(baselineMinutes > 0)) return null;
  const ratio = actualMinutes / baselineMinutes;
  if (!Number.isFinite(ratio) || ratio < 0.05 || ratio > 20) return null;
  const data: EtaCalibrationFile = {};
  if (file && typeof file === 'object') {
    for (const [k, v] of Object.entries(file as Record<string, unknown>)) {
      const clean = sanitizeRatios(v);
      if (clean.length > 0) data[k] = clean;
    }
  }
  const rounded = Math.round(ratio * 1000) / 1000;
  const key = calibrationKey(sourceAgent);
  data[key] = [...(data[key] ?? []), rounded].slice(-HISTORY_KEY_MAX);
  data[HISTORY_ALL_KEY] = [...(data[HISTORY_ALL_KEY] ?? []), rounded].slice(-HISTORY_ALL_MAX);
  return data;
}

/** The finish time the UI / watchdog should trust: automatic ETA when available, else the Agent's. */
export function effectiveFinishAt(task: { autoEta?: TaskAutoEta; estimatedFinishAt?: string }): string | undefined {
  return task.autoEta?.finishAt || task.estimatedFinishAt;
}
