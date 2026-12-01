import { httpRequest, stripXssi, type HttpOptions } from '../net/http.js';

export interface RuntimeProbeOptions {
  signal?: AbortSignal;
  accountId?: string;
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

export async function fetchRuntimeResources(
  proxyUrl: string,
  proxyToken: string,
  proxyConfig: HttpOptions['proxyConfig'],
  options?: RuntimeProbeOptions
): Promise<RuntimeResourcesSnapshot | null> {
  if (!proxyUrl || !proxyToken || options?.signal?.aborted) return null;
  const base = proxyUrl.replace(/\/+$/, '');

  try {
    const res = await httpRequest(`${base}/api/colab/resources`, {
      method: 'GET',
      timeoutMs: 7000,
      retries: 1,
      signal: options?.signal,
      accountId: options?.accountId,
      proxyConfig,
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

    const vramUsedGb = gpu0
      ? bytesToGb(gpu0.memoryUsedBytes ?? gpu0.usedBytes ?? gpu0.memoryUsed)
      : null;
    const vramTotalGb = gpu0
      ? bytesToGb(gpu0.memoryTotalBytes ?? gpu0.totalBytes ?? gpu0.memoryTotal)
      : null;

    let gpuUtilPct = gpu0
      ? toNum(gpu0.gpuUtilization ?? gpu0.utilization ?? gpu0.gpuUtil ?? gpu0.utilizationGpu)
      : null;
    if (gpuUtilPct !== null && gpuUtilPct > 0 && gpuUtilPct < 1) {
      gpuUtilPct = Math.round(gpuUtilPct * 100);
    } else if (gpuUtilPct !== null) {
      gpuUtilPct = Math.round(gpuUtilPct);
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
  const base = proxyUrl.replace(/\/+$/, '');

  try {
    const res = await httpRequest(`${base}/api/kernels`, {
      method: 'GET',
      timeoutMs: 4500,
      retries: 0,
      signal: options?.signal,
      accountId: options?.accountId,
      proxyConfig,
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
    const m = host.match(/\.([a-z]+-[a-z0-9-]+)\.prod\.r\.colab\.dev$/i);
    return m ? m[1] : 'colab';
  } catch {
    return 'colab';
  }
}

export function formatShapeLabel(shape: string | number | undefined): 'High-RAM' | 'Standard' {
  if (shape === 1 || shape === '1' || shape === 'HIGH_RAM' || shape === 'High-RAM') {
    return 'High-RAM';
  }
  return 'Standard';
}
