import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface FileLockOptions {
  staleMs?: number;
  timeoutMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  emptyGraceMs?: number;
  nowFn?: () => number;
  isPidAliveFn?: (pid: number) => boolean;
}

interface LockPayload {
  pid: number;
  token: string;
  domain: string;
  acquiredAt: string;
  expiresAt: number;
}

const DEFAULT_STALE_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_RETRY_MIN_MS = 15;
const DEFAULT_RETRY_MAX_MS = 35;
const DEFAULT_EMPTY_GRACE_MS = 2_000;
const RETRYABLE_WIN_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const ensuredParentDirs = new Set<string>();
const inProcessLockQueues = new Map<string, Promise<void>>();

function normalizePathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Ensure the parent directory of `targetPath` exists, memoizing created directories
 * per process to avoid redundant `mkdirSync(..., { recursive: true })` syscalls.
 * Pass `force = true` after an `ENOENT` if the directory may have been removed externally.
 */
export function ensureParentDirSync(targetPath: string, force = false): void {
  const dir = path.dirname(path.resolve(targetPath));
  const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
  if (!force && ensuredParentDirs.has(key)) {
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  ensuredParentDirs.add(key);
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ESRCH') {
      return false;
    }
    if (code === 'EPERM') {
      return true;
    }
    return false;
  }
}

export function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // fallback busy wait when SharedArrayBuffer is unavailable
    }
  }
}

function sleepAsyncMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jitteredRetryMs(minMs: number, maxMs: number): number {
  const lo = Math.max(1, Math.round(minMs));
  const hi = Math.max(lo, Math.round(maxMs));
  if (hi === lo) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function safeUnlink(filePath: string): boolean {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return true;
      }
      if (code && RETRYABLE_WIN_FS_CODES.has(code) && attempt < 4) {
        sleepSyncMs(10 * (attempt + 1));
        continue;
      }
      return false;
    }
  }
  return false;
}

function readLockFileInfo(
  lockPath: string
): { missing: true } | { missing: false; raw: string; mtimeMs: number; payload: LockPayload | null } {
  let raw = '';
  let mtimeMs = 0;
  try {
    const stat = fs.statSync(lockPath);
    mtimeMs = stat.mtimeMs;
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { missing: true };
    }
    return { missing: false, raw: '', mtimeMs: Date.now(), payload: null };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return { missing: false, raw, mtimeMs, payload: null };
  }

  try {
    const parsed = JSON.parse(trimmed) as Partial<LockPayload>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.pid === 'number' &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed.expiresAt === 'number'
    ) {
      return {
        missing: false,
        raw,
        mtimeMs,
        payload: {
          pid: parsed.pid,
          token: parsed.token,
          domain: typeof parsed.domain === 'string' ? parsed.domain : '',
          acquiredAt: typeof parsed.acquiredAt === 'string' ? parsed.acquiredAt : '',
          expiresAt: parsed.expiresAt,
        },
      };
    }
  } catch {
    // invalid JSON handled by caller via emptyGraceMs
  }
  return { missing: false, raw, mtimeMs, payload: null };
}

function tryAcquireLockFile(
  lockPath: string,
  domain: string,
  opts: Required<FileLockOptions>
): { token: string } | null {
  ensureParentDirSync(lockPath);

  for (let innerRetry = 0; innerRetry < 3; innerRetry += 1) {
    const now = opts.nowFn();
    const token = crypto.randomUUID();
    const payload: LockPayload = {
      pid: process.pid,
      token,
      domain,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: now + opts.staleMs,
    };

    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify(payload) + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { token };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        ensureParentDirSync(lockPath, true);
        continue;
      }
      if (code && RETRYABLE_WIN_FS_CODES.has(code)) {
        return null;
      }
      if (code !== 'EEXIST') {
        throw err;
      }

      const info = readLockFileInfo(lockPath);
      if (info.missing) {
        continue;
      }

      const inspectNow = opts.nowFn();
      if (!info.payload) {
        if (inspectNow - info.mtimeMs < opts.emptyGraceMs) {
          return null;
        }
        // Corrupt or truncated lock past grace window -> reclaim
        if (safeUnlink(lockPath)) {
          continue;
        }
        return null;
      }

      const isExpired = inspectNow > info.payload.expiresAt;
      const alive = opts.isPidAliveFn(info.payload.pid);
      if (isExpired || !alive) {
        if (safeUnlink(lockPath)) {
          continue;
        }
      }
      return null;
    }
  }

  return null;
}

function releaseLockFile(lockPath: string, token: string): void {
  const info = readLockFileInfo(lockPath);
  if (info.missing) return;
  if (info.payload && info.payload.token !== token) {
    return;
  }
  if (!info.payload && info.raw.trim().length > 0) {
    return;
  }
  safeUnlink(lockPath);
}

function resolveOptions(opts?: FileLockOptions): Required<FileLockOptions> {
  return {
    staleMs: Math.max(100, opts?.staleMs ?? DEFAULT_STALE_MS),
    timeoutMs: Math.max(50, opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    retryMinMs: Math.max(1, opts?.retryMinMs ?? DEFAULT_RETRY_MIN_MS),
    retryMaxMs: Math.max(1, opts?.retryMaxMs ?? DEFAULT_RETRY_MAX_MS),
    emptyGraceMs: Math.max(50, opts?.emptyGraceMs ?? DEFAULT_EMPTY_GRACE_MS),
    nowFn: opts?.nowFn ?? (() => Date.now()),
    isPidAliveFn: opts?.isPidAliveFn ?? isPidAlive,
  };
}

export async function withFileLock<T>(
  lockPath: string,
  domain: string,
  fn: () => Promise<T>,
  opts?: FileLockOptions
): Promise<T> {
  const key = normalizePathKey(lockPath);
  const prev = inProcessLockQueues.get(key) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = prev.then(() => gate, () => gate);
  inProcessLockQueues.set(key, tail);

  await prev;
  try {
    const resolved = resolveOptions(opts);
    const deadline = resolved.nowFn() + resolved.timeoutMs;
    let token: string | null = null;

    while (true) {
      const acquired = tryAcquireLockFile(lockPath, domain, resolved);
      if (acquired) {
        token = acquired.token;
        break;
      }
      if (resolved.nowFn() >= deadline) {
        throw new Error(`等待跨进程文件锁超时 (${domain})`);
      }
      await sleepAsyncMs(jitteredRetryMs(resolved.retryMinMs, resolved.retryMaxMs));
    }

    try {
      return await fn();
    } finally {
      if (token) {
        releaseLockFile(lockPath, token);
      }
    }
  } finally {
    releaseQueue();
    if (inProcessLockQueues.get(key) === tail) {
      inProcessLockQueues.delete(key);
    }
  }
}

export function withFileLockSync<T>(
  lockPath: string,
  domain: string,
  fn: () => T,
  opts?: FileLockOptions
): T {
  const resolved = resolveOptions(opts);
  const deadline = resolved.nowFn() + resolved.timeoutMs;
  let token: string | null = null;

  while (true) {
    const acquired = tryAcquireLockFile(lockPath, domain, resolved);
    if (acquired) {
      token = acquired.token;
      break;
    }
    if (resolved.nowFn() >= deadline) {
      throw new Error(`等待跨进程文件锁超时 (${domain})`);
    }
    sleepSyncMs(jitteredRetryMs(resolved.retryMinMs, resolved.retryMaxMs));
  }

  try {
    return fn();
  } finally {
    if (token) {
      releaseLockFile(lockPath, token);
    }
  }
}
