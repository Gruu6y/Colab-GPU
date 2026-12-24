import { httpRequest, stripXssi, type HttpOptions } from '../net/http.js';

export interface RuntimeProbeOptions {
  signal?: AbortSignal;
  accountId?: string;
  fetchFn?: HttpOptions['fetchFn'];
}

export interface RuntimeResourcesSnapshot {
  gpuName: string | null;
  vramUsedGb: number | null;
  vramTotalGb: number | null;
  gpuUtilPct: number | null;
  ramUsedGb: number | null;
  ramTotalGb: number | null;
  diskUsedGb: number | null;
  diskTotalGb: number | null;
  fetchedAt: string;
  stale?: boolean;
}

export interface RuntimeKernelSummary {
  kernelCount: number;
  busyKernelCount: number;
  lastActivityAt: string | null;
}

const BYTES_PER_GB = 1024 * 1024 * 1024;
const TRAILING_SLASHES_RE = /\/+$/;
const COLAB_REGION_HOST_RE = /\.([a-z]+-[a-z0-9-]+)\.prod\.r\.colab\.dev$/i;

function toNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function bytesToGb(bytes: unknown): number | null {
  const n = toNum(bytes);
  if (n === null) return null;
  return Math.round((n / BYTES_PER_GB) * 10) / 10;
}

/**
 * Normalize GPU utilization reported by Colab `/api/colab/resources` into an integer percentage [0, 100].
 *
 * Official Google Colab (`google/colab/_serverextension/_resource_monitor.py`) computes
 * `gpuUtilization = int(nvidia_smi_util) / 100`, emitting a `[0.0, 1.0]` fraction where
 * `1.0` (JSON `1`) represents 100% load and `0.01` represents 1% load.
 * Values strictly greater than 1 are treated as already-scaled percentages and clamped to 100.
 */
export function normalizeGpuUtilPct(
  raw: unknown,
  opts?: { unit?: 'fraction' | 'percent' | 'auto' }
): number | null {
  const n = toNum(raw);
  if (n === null || n < 0) return null;
  const unit = opts?.unit ?? 'auto';
  if (unit === 'percent') {
    return Math.min(100, Math.round(n));
  }
  if (unit === 'fraction') {
    return Math.min(100, Math.round(n * 100));
  }
  if (n <= 1) {
    return Math.min(100, Math.round(n * 100));
  }
  return Math.min(100, Math.round(n));
}

function readGpuUtilPct(gpu: Record<string, unknown>): number | null {
  const fractionalRaw = gpu.gpuUtilization ?? gpu.utilization ?? gpu.gpuUtil ?? gpu.utilizationGpu;
  if (fractionalRaw !== undefined && fractionalRaw !== null) {
    return normalizeGpuUtilPct(fractionalRaw, { unit: 'auto' });
  }
  const percentRaw = gpu.gpuUtilizationPercent ?? gpu.utilizationPercent;
  if (percentRaw !== undefined && percentRaw !== null) {
    return normalizeGpuUtilPct(percentRaw, { unit: 'percent' });
  }
  return null;
}

export async function fetchRuntimeResources(
  proxyUrl: string,
  proxyToken: string,
  proxyConfig: HttpOptions['proxyConfig'],
  options?: RuntimeProbeOptions
): Promise<RuntimeResourcesSnapshot | null> {
  if (!proxyUrl || !proxyToken || options?.signal?.aborted) return null;
  const base = proxyUrl.replace(TRAILING_SLASHES_RE, '');

  try {
    const res = await httpRequest(`${base}/api/colab/resources`, {
      method: 'GET',
      timeoutMs: 7000,
      retries: 1,
      signal: options?.signal,
      accountId: options?.accountId,
      proxyConfig,
      ...(options?.fetchFn ? { fetchFn: options.fetchFn } : {}),
      headers: {
        Accept: 'application/json',
        'X-Colab-Runtime-Proxy-Token': proxyToken,
        'X-Colab-Client-Agent': 'colab-cli',
      },
    });

    if (!res.ok) return null;
    const raw = JSON.parse(stripXssi(res.text) || '{}') as Record<string, unknown>;

    const gpus = Array.isArray(raw.gpus) ? (raw.gpus as Array<Record<string, unknown>>) : [];
    const gpu0 = gpus[0] || null;
    const memory = (raw.memory as Record<string, unknown> | undefined) || {};
    const disks = Array.isArray(raw.disks) ? (raw.disks as Array<Record<string, unknown>>) : [];
    const disk0 = disks[0] || (raw.disk as Record<string, unknown> | undefined) || {};
    const filesystem = (disk0.filesystem as Record<string, unknown> | undefined) || disk0;

    const gpuName =
      (gpu0 && typeof gpu0.name === 'string' && gpu0.name) ||
      (typeof raw.gpuName === 'string' && raw.gpuName) ||
      null;

    let vramUsedGb: number | null = null;
    let vramTotalGb: number | null = null;
    let gpuUtilPct: number | null = null;

    if (gpus.length === 1 && gpu0) {
      vramUsedGb = bytesToGb(gpu0.memoryUsedBytes ?? gpu0.usedBytes ?? gpu0.memoryUsed);
      vramTotalGb = bytesToGb(gpu0.memoryTotalBytes ?? gpu0.totalBytes ?? gpu0.memoryTotal);
      gpuUtilPct = readGpuUtilPct(gpu0);
    } else if (gpus.length > 1) {
      let usedBytesSum = 0;
      let usedBytesSeen = false;
      let totalBytesSum = 0;
      let totalBytesSeen = false;
      let maxUtil: number | null = null;
      for (const g of gpus) {
        const used = toNum(g.memoryUsedBytes ?? g.usedBytes ?? g.memoryUsed);
        if (used !== null) {
          usedBytesSum += used;
          usedBytesSeen = true;
        }
        const total = toNum(g.memoryTotalBytes ?? g.totalBytes ?? g.memoryTotal);
        if (total !== null) {
          totalBytesSum += total;
          totalBytesSeen = true;
        }
        const util = readGpuUtilPct(g);
        if (util !== null && (maxUtil === null || util > maxUtil)) {
          maxUtil = util;
        }
      }
      vramUsedGb = usedBytesSeen ? bytesToGb(usedBytesSum) : null;
      vramTotalGb = totalBytesSeen ? bytesToGb(totalBytesSum) : null;
      gpuUtilPct = maxUtil;
    }

    const ramTotalGb = bytesToGb(memory.totalBytes ?? memory.total);
    const ramFreeGb = bytesToGb(memory.freeBytes ?? memory.free);
    const ramUsedDirect = bytesToGb(memory.usedBytes ?? memory.used);
    const ramUsedGb =
      ramUsedDirect !== null
        ? ramUsedDirect
        : ramTotalGb !== null && ramFreeGb !== null
          ? Math.round((ramTotalGb - ramFreeGb) * 10) / 10
          : null;

    const diskTotalGb = bytesToGb(filesystem.totalBytes ?? filesystem.total);
    const diskUsedDirect = bytesToGb(filesystem.usedBytes ?? filesystem.used);
    const diskFreeGb = bytesToGb(filesystem.freeBytes ?? filesystem.free ?? filesystem.availableBytes);
    const diskUsedGb =
      diskUsedDirect !== null
        ? diskUsedDirect
        : diskTotalGb !== null && diskFreeGb !== null
          ? Math.round((diskTotalGb - diskFreeGb) * 10) / 10
          : null;

    return {
      gpuName,
      vramUsedGb,
      vramTotalGb,
      gpuUtilPct,
      ramUsedGb,
      ramTotalGb,
      diskUsedGb,
      diskTotalGb,
      fetchedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export async function fetchRuntimeKernels(
  proxyUrl: string,
  proxyToken: string,
  proxyConfig: HttpOptions['proxyConfig'],
  options?: RuntimeProbeOptions
): Promise<RuntimeKernelSummary | null> {
  if (!proxyUrl || !proxyToken || options?.signal?.aborted) return null;
  const base = proxyUrl.replace(TRAILING_SLASHES_RE, '');

  try {
    const res = await httpRequest(`${base}/api/kernels`, {
      method: 'GET',
      timeoutMs: 4500,
      retries: 0,
      signal: options?.signal,
      accountId: options?.accountId,
      proxyConfig,
      ...(options?.fetchFn ? { fetchFn: options.fetchFn } : {}),
      headers: {
        Accept: 'application/json',
        'X-Colab-Runtime-Proxy-Token': proxyToken,
        'X-Colab-Client-Agent': 'colab-cli',
      },
    });

    if (!res.ok) return null;
    const raw = JSON.parse(stripXssi(res.text) || '[]');
    if (!Array.isArray(raw)) return null;

    let busyKernelCount = 0;
    let maxActivityMs = -1;
    let lastActivityAt: string | null = null;

    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (obj.execution_state === 'busy') {
        busyKernelCount += 1;
      }
      if (typeof obj.last_activity === 'string' && obj.last_activity.trim()) {
        const ts = Date.parse(obj.last_activity);
        if (Number.isFinite(ts) && ts > maxActivityMs) {
          maxActivityMs = ts;
          lastActivityAt = obj.last_activity;
        } else if (lastActivityAt === null) {
          lastActivityAt = obj.last_activity;
        }
      }
    }

    return {
      kernelCount: raw.length,
      busyKernelCount,
      lastActivityAt,
    };
  } catch {
    return null;
  }
}

export function extractRegionFromProxyUrl(url: string): string {
  try {
    const host = new URL(url).hostname;
    const m = host.match(COLAB_REGION_HOST_RE);
    return m ? m[1] : 'colab';
  } catch {
    return 'colab';
  }
}

export function formatShapeLabel(shape: string | number | undefined): 'High-RAM' | 'Standard' {
  if (shape === 1) {
    return 'High-RAM';
  }
  if (typeof shape === 'string') {
    const normalized = shape.trim().toUpperCase();
    if (
      normalized === '1' ||
      normalized === 'HIGH_RAM' ||
      normalized === 'HIGH-RAM' ||
      normalized === 'SHAPE_HIGHMEM'
    ) {
      return 'High-RAM';
    }
  }
  return 'Standard';
}
