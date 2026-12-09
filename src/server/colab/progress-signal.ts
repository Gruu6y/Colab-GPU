/**
 * Zero-token progress signal extraction from Colab background job logs.
 *
 * Fed by `colab-run logs --follow --task-id <id>` (a local process; no LLM involved). Recognizes:
 *   - tqdm bars:   `Train:  42%|████▏     | 1234/2900 [05:12<17:40,  3.95it/s]`
 *   - Keras bars:  `1234/2900 [=====>......] - ETA: 1:02`  (+ `Epoch 3/10` lines)
 *   - Explicit:    `AGY_PROGRESS 42`  /  `AGY_PROGRESS 42 ETA 600`  /  `AGY_PROGRESS=42 ETA=10m`
 *
 * Nested bars: the outermost active bar (largest elapsed) is used, since its remaining time already
 * covers the whole job. Per-epoch bars that reset are combined with `Epoch e/E` hints when available;
 * without such hints a resetting bar is not trusted for overall ETA.
 */

export interface ProgressSnapshot {
  /** Overall progress 0..99 (never reports 100 while the job is still running). */
  progress: number;
  remainingSec?: number;
  source: 'tqdm' | 'log';
}

interface BarState {
  pct: number;
  total: number;
  elapsedSec?: number;
  remainingSec?: number;
  seenAtMs: number;
  resets: number;
}

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const TQDM_RE =
  /(\d{1,3})%\|[^|\n]*\|\s*([\d.]+[kMGTP]?)\/([\d.]+[kMGTP]?)\s*\[([^<\]]*)<([^,\]]*)[,\]]/;
const KERAS_RE = /(?:^|\s)(\d+)\/(\d+)\s*\[[=>.]+\]\s*-\s*(?:ETA:\s*([\d:]+s?|\d+s)|\d+m?s)/;
const EPOCH_RE = /\bepoch\s*[:#]?\s*(\d+)\s*(?:\/|of)\s*(\d+)/i;
const MARKER_RE = /AGY_PROGRESS[\s:=]+(\d+(?:\.\d+)?)%?(?:[\s,;]+ETA[\s:=]+(\d+(?:\.\d+)?)\s*([smh])?)?/i;
const SCALED_NUM_RE = /^([\d.]+)([kMGTP]?)$/;
const SEC_ONLY_RE = /^(\d+(?:\.\d+)?)s$/;
const CLOCK_RE = /^(?:(\d+)\s*d(?:ays?)?,?\s*)?(?:(\d+):)?(\d+):(\d+)$/;
const LINE_SPLIT_RE = /[\r\n]+/;
const TRAILING_COLON_WS_RE = /[:\s]+$/;
const SCALED_MULT: Record<string, number> = { '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15 };

const BAR_STALE_MS = 3 * 60_000;
const MARKER_STALE_MS = 10 * 60_000;

function parseScaled(raw: string): number {
  const m = SCALED_NUM_RE.exec(raw.trim());
  if (!m) return NaN;
  const base = Number(m[1]);
  return base * (SCALED_MULT[m[2]] ?? 1);
}

/** Parse tqdm / Keras clock strings: `05:12`, `1:02:03`, `1d, 02:03:04`, `45s`. `?` -> undefined. */
export function parseClockSeconds(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const s = raw.trim();
  if (!s || s.includes('?')) return undefined;
  const secOnly = SEC_ONLY_RE.exec(s);
  if (secOnly) return Number(secOnly[1]);
  const m = CLOCK_RE.exec(s);
  if (!m) return undefined;
  const days = m[1] ? Number(m[1]) : 0;
  const hours = m[2] ? Number(m[2]) : 0;
  return days * 86_400 + hours * 3_600 + Number(m[3]) * 60 + Number(m[4]);
}

export class ProgressSignalTracker {
  private readonly bars = new Map<string, BarState>();
  private epoch?: { cur: number; total: number };
  private zeroBasedEpoch = false;
  private marker?: { pct: number; remainingSec?: number; atMs: number };

  feed(text: string, nowMs: number): void {
    if (!text) return;
    for (const rawLine of text.split(LINE_SPLIT_RE)) {
      const line = rawLine.replace(ANSI_RE, '');
      if (!line.trim()) continue;

      const mk = MARKER_RE.exec(line);
      if (mk) {
        const pct = Number(mk[1]);
        if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
          let remainingSec: number | undefined;
          if (mk[2] !== undefined) {
            const v = Number(mk[2]);
            const unit = (mk[3] || 's').toLowerCase();
            remainingSec = unit === 'h' ? v * 3600 : unit === 'm' ? v * 60 : v;
          }
          this.marker = { pct, ...(remainingSec !== undefined ? { remainingSec } : {}), atMs: nowMs };
        }
        continue;
      }

      const ep = EPOCH_RE.exec(line);
      if (ep) {
        const cur = Number(ep[1]);
        const total = Number(ep[2]);
        if (total > 0 && cur >= 0 && cur <= total) {
          if (cur === 0) this.zeroBasedEpoch = true;
          this.epoch = { cur, total };
        }
      }

      const tq = TQDM_RE.exec(line);
      if (tq) {
        const desc = line.slice(0, tq.index).replace(TRAILING_COLON_WS_RE, '').trim();
        const n = parseScaled(tq[2]);
        const total = parseScaled(tq[3]);
        if (Number.isFinite(n) && Number.isFinite(total) && total > 0) {
          const pct = Math.min(100, (n / total) * 100);
          this.updateBar(
            `tqdm|${desc.replace(EPOCH_RE, '').trim()}|${tq[3]}`,
            pct,
            total,
            parseClockSeconds(tq[4]),
            parseClockSeconds(tq[5]),
            nowMs
          );
        }
        continue;
      }

      const ks = KERAS_RE.exec(line);
      if (ks) {
        const n = Number(ks[1]);
        const total = Number(ks[2]);
        if (total > 0 && n >= 0) {
          const pct = Math.min(100, (n / total) * 100);
          const remainingSec = ks[3] !== undefined ? parseClockSeconds(ks[3]) : pct >= 100 ? 0 : undefined;
          this.updateBar(`keras|${total}`, pct, total, undefined, remainingSec, nowMs);
        }
      }
    }
  }

  private updateBar(
    key: string,
    pct: number,
    total: number,
    elapsedSec: number | undefined,
    remainingSec: number | undefined,
    nowMs: number
  ): void {
    const prev = this.bars.get(key);
    let resets = prev?.resets ?? 0;
    if (prev) {
      const pctDropped = pct < prev.pct - 0.5;
      const elapsedDropped =
        elapsedSec !== undefined && prev.elapsedSec !== undefined && elapsedSec < prev.elapsedSec - 1;
      if (pctDropped || elapsedDropped) resets += 1;
    }
    this.bars.set(key, {
      pct,
      total,
      ...(elapsedSec !== undefined ? { elapsedSec } : {}),
      ...(remainingSec !== undefined ? { remainingSec } : {}),
      seenAtMs: nowMs,
      resets,
    });
  }

  snapshot(nowMs: number): ProgressSnapshot | null {
    if (this.marker && nowMs - this.marker.atMs <= MARKER_STALE_MS) {
      const drift = (nowMs - this.marker.atMs) / 1000;
      return {
        progress: Math.min(99, Math.round(this.marker.pct)),
        ...(this.marker.remainingSec !== undefined
          ? { remainingSec: Math.max(0, Math.round(this.marker.remainingSec - drift)) }
          : {}),
        source: 'log',
      };
    }

    const active = [...this.bars.values()].filter((b) => nowMs - b.seenAtMs <= BAR_STALE_MS && b.pct < 100);
    if (active.length === 0) return null;
    // Outermost bar: the one running the longest; ties -> fewest resets.
    active.sort(
      (a, b) => (b.elapsedSec ?? 0) - (a.elapsedSec ?? 0) || a.resets - b.resets || a.total - b.total
    );
    const bar = active[0];
    const frac = bar.pct / 100;

    const epoch = this.epoch;
    if (epoch && epoch.total > 1 && bar.total !== epoch.total) {
      const E = epoch.total;
      const e = Math.min(E, Math.max(1, epoch.cur + (this.zeroBasedEpoch ? 1 : 0)));
      const overall = (((e - 1) + frac) / E) * 100;
      let remainingSec: number | undefined;
      if (bar.remainingSec !== undefined) {
        let epochDur: number | undefined;
        if (frac >= 0.05 && frac < 0.999) epochDur = bar.remainingSec / (1 - frac);
        else if (bar.elapsedSec !== undefined) epochDur = bar.elapsedSec + bar.remainingSec;
        if (epochDur !== undefined) remainingSec = Math.round(bar.remainingSec + (E - e) * epochDur);
      }
      return {
        progress: Math.min(99, Math.round(overall)),
        ...(remainingSec !== undefined ? { remainingSec } : {}),
        source: 'tqdm',
      };
    }

    if (bar.resets > 0) {
      // A repeating per-epoch bar without epoch hints cannot tell the overall remaining time.
      return null;
    }
    return {
      progress: Math.min(99, Math.round(bar.pct)),
      ...(bar.remainingSec !== undefined ? { remainingSec: Math.round(bar.remainingSec) } : {}),
      source: 'tqdm',
    };
  }
}
