import { spawn, type ChildProcess } from 'node:child_process';

const SYNTHETIC_INIT_ID = '__agy_supervisor_init__';
const DRAIN_TIMEOUT_MS = 10_000;
const STOP_KILL_TIMEOUT_MS = 4_000;
const INIT_REPLAY_TIMEOUT_MS = 10_000;
const CRASH_WINDOW_MS = 10_000;
const MAX_CRASHES_IN_WINDOW = 4;
const MAX_LINE_BUFFER_BYTES = 16 * 1024 * 1024;

function createLineReader(onLine: (line: string) => void) {
  let buf: Buffer | null = null;
  return {
    append(chunk: Buffer | string) {
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (!incoming.length) return;
      if ((buf?.length ?? 0) + incoming.length > MAX_LINE_BUFFER_BYTES) {
        buf = null;
        return;
      }
      buf = buf ? Buffer.concat([buf, incoming]) : incoming;
      while (buf && buf.length > 0) {
        const nl: number = buf.indexOf(0x0a);
        if (nl === -1) break;
        const line = buf.toString('utf8', 0, nl).replace(/\r$/, '');
        buf = nl + 1 < buf.length ? buf.subarray(nl + 1) : null;
        onLine(line);
      }
    },
    clear() {
      buf = null;
    },
  };
}

function parseJsonSafe(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function rpcObjects(parsed: unknown): Record<string, unknown>[] {
  if (Array.isArray(parsed)) {
    return parsed.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x));
  }
  return parsed && typeof parsed === 'object' ? [parsed as Record<string, unknown>] : [];
}

const isRpcId = (v: unknown): v is string | number => typeof v === 'string' || typeof v === 'number';
const isAlive = (w: ChildProcess): boolean => w.exitCode === null && w.signalCode === null;
const killQuiet = (w: ChildProcess): void => {
  try {
    if (isAlive(w)) w.kill('SIGKILL');
  } catch {
    // ignore
  }
};
const writeStdin = (w: ChildProcess, data: string): boolean => {
  if (!w.stdin || w.stdin.destroyed || !w.stdin.writable) return false;
  try {
    w.stdin.write(data);
    return true;
  } catch {
    return false;
  }
};

export function runStdioSupervisor(serverEntryPath: string): void {
  let activeWorker: ChildProcess | null = null;
  const liveWorkers = new Set<ChildProcess>();
  const plannedStops = new WeakSet<ChildProcess>();

  let generation = 0;
  let workerReady = false;
  let reloadPending = false;
  let swapping = false;
  let parentShuttingDown = false;

  let cachedInitializeParams: unknown;
  let hasCachedInitialize = false;
  let initializedSeen = false;

  const hostInFlightIds = new Set<string | number>();
  const pendingHostLines: string[] = [];
  const crashTimestamps: number[] = [];

  let drainTimer: NodeJS.Timeout | null = null;
  let initTimer: NodeJS.Timeout | null = null;
  let respawnTimer: NodeJS.Timeout | null = null;

  const stopDrainTimer = () => {
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = null;
  };
  const stopInitTimer = () => {
    if (initTimer) clearTimeout(initTimer);
    initTimer = null;
  };
  const stopRespawnTimer = () => {
    if (respawnTimer) clearTimeout(respawnTimer);
    respawnTimer = null;
  };

  const writeHost = (line: string): void => {
    try {
      process.stdout.write(line.endsWith('\n') ? line : `${line}\n`);
    } catch {
      // ignore EPIPE
    }
  };

  const emitRpcErr = (id: string | number, message: string) =>
    writeHost(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message } }));

  const failInFlight = (message: string) => {
    for (const id of hostInFlightIds) emitRpcErr(id, message);
    hostInFlightIds.clear();
  };

  const canForward = (): boolean =>
    Boolean(
      workerReady &&
        !reloadPending &&
        !swapping &&
        !parentShuttingDown &&
        activeWorker &&
        isAlive(activeWorker) &&
        activeWorker.stdin &&
        !activeWorker.stdin.destroyed &&
        activeWorker.stdin.writable
    );

  const forwardLine = (worker: ChildProcess, rawLine: string, parsed?: unknown): boolean => {
    const reqIds: Array<string | number> = [];
    for (const obj of rpcObjects(parsed !== undefined ? parsed : parseJsonSafe(rawLine))) {
      if (isRpcId(obj.id) && typeof obj.method === 'string') reqIds.push(obj.id);
    }
    if (!writeStdin(worker, `${rawLine}\n`)) return false;
    for (const id of reqIds) hostInFlightIds.add(id);
    return true;
  };

  const flushPending = () => {
    while (pendingHostLines.length > 0 && canForward() && activeWorker) {
      const next = pendingHostLines.shift()!;
      if (!forwardLine(activeWorker, next)) {
        pendingHostLines.unshift(next);
        break;
      }
    }
  };

  const stopWorker = (worker: ChildProcess, reason: string): Promise<void> => {
    plannedStops.add(worker);
    if (!isAlive(worker)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        worker.off('exit', done);
        worker.off('close', done);
        resolve();
      };
      const t = setTimeout(() => {
        killQuiet(worker);
        done();
      }, STOP_KILL_TIMEOUT_MS);
      worker.once('exit', done);
      worker.once('close', done);
      try {
        if (worker.connected) worker.send({ type: 'agy-colab:shutdown-for-reload', reason });
      } catch {
        // ignore
      }
      try {
        worker.stdin?.end();
      } catch {
        // ignore
      }
      if (!isAlive(worker)) done();
    });
  };

  const performSwap = async (reason: string): Promise<void> => {
    if (swapping || parentShuttingDown) return;
    swapping = true;
    reloadPending = false;
    workerReady = false;
    stopDrainTimer();
    stopInitTimer();
    if (hostInFlightIds.size > 0) failInFlight('MCP worker restarted during hot-reload; please retry.');
    const oldWorker = activeWorker;
    activeWorker = null;
    if (oldWorker) await stopWorker(oldWorker, reason);
    if (!parentShuttingDown) spawnWorker();
  };

  const scheduleHotReload = (reason: string) => {
    if (parentShuttingDown || swapping || reloadPending) return;
    reloadPending = true;
    if (hostInFlightIds.size === 0) {
      void performSwap(reason);
      return;
    }
    drainTimer = setTimeout(() => {
      drainTimer = null;
      if (reloadPending && !swapping && !parentShuttingDown) void performSwap(reason);
    }, DRAIN_TIMEOUT_MS);
  };

  const spawnWorker = (): void => {
    if (parentShuttingDown) return;
    generation += 1;
    const needsReplay = generation >= 2 && hasCachedInitialize;
    workerReady = !needsReplay;

    const worker = spawn(process.execPath, [serverEntryPath, '--mcp-worker'], {
      stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
      windowsHide: true,
      env: { ...process.env, AGY_COLAB_MCP_WORKER: '1', AGY_COLAB_SUPERVISED: '1' },
    });
    activeWorker = worker;
    liveWorkers.add(worker);
    worker.stdin?.on('error', () => {});
    worker.stdout?.on('error', () => {});

    let awaitingSyntheticInit = needsReplay;
    const stdoutReader = createLineReader((rawLine) => {
      if (worker !== activeWorker || parentShuttingDown) return;
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      const objs = rpcObjects(parseJsonSafe(trimmed));

      if (awaitingSyntheticInit) {
        const initReply = objs.find((o) => o.id === SYNTHETIC_INIT_ID && typeof o.method !== 'string');
        if (initReply) {
          awaitingSyntheticInit = false;
          stopInitTimer();
          if (initReply.error) console.error('[agy-colab] Synthetic initialize replay failed:', initReply.error);
          if (initializedSeen) writeStdin(worker, '{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
          writeHost('{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}');
          writeHost('{"jsonrpc":"2.0","method":"notifications/resources/list_changed"}');
          swapping = false;
          workerReady = true;
          flushPending();
          return;
        }
      }

      for (const obj of objs) {
        if (isRpcId(obj.id) && typeof obj.method !== 'string') hostInFlightIds.delete(obj.id);
      }
      writeHost(rawLine);

      if (reloadPending && !swapping && !parentShuttingDown && hostInFlightIds.size === 0) {
        stopDrainTimer();
        queueMicrotask(() => {
          if (reloadPending && !swapping && !parentShuttingDown && hostInFlightIds.size === 0) {
            void performSwap('drained');
          }
        });
      }
    });

    worker.stdout?.on('data', (chunk: Buffer) => stdoutReader.append(chunk));
    worker.on('message', (msg: unknown) => {
      if (worker !== activeWorker || parentShuttingDown) return;
      if (msg && typeof msg === 'object' && (msg as { type?: unknown }).type === 'agy-colab:hot-reload') {
        const r = (msg as { reason?: unknown }).reason;
        scheduleHotReload(typeof r === 'string' ? r : 'worker_request');
      }
    });

    let closed = false;
    const onClosed = (code: number | null, signal: NodeJS.Signals | null) => {
      if (closed) return;
      closed = true;
      liveWorkers.delete(worker);
      stdoutReader.clear();
      if (plannedStops.has(worker) || parentShuttingDown) return;

      if (worker === activeWorker) {
        activeWorker = null;
        workerReady = false;
        swapping = false;
        reloadPending = false;
        stopDrainTimer();
        stopInitTimer();
      }
      if (hostInFlightIds.size > 0) failInFlight('MCP worker restarted unexpectedly; please retry.');

      const now = Date.now();
      crashTimestamps.push(now);
      while (crashTimestamps.length > 0 && now - crashTimestamps[0] > CRASH_WINDOW_MS) crashTimestamps.shift();
      if (crashTimestamps.length > MAX_CRASHES_IN_WINDOW) {
        console.error(`[agy-colab] Worker crash cap reached (code=${code}, signal=${signal}); exiting.`);
        for (const line of pendingHostLines) {
          for (const o of rpcObjects(parseJsonSafe(line))) {
            if (isRpcId(o.id) && typeof o.method === 'string') emitRpcErr(o.id, 'MCP worker failed repeatedly.');
          }
        }
        pendingHostLines.length = 0;
        process.exit(typeof code === 'number' && code !== 0 ? code : 1);
        return;
      }

      respawnTimer = setTimeout(() => {
        respawnTimer = null;
        if (!parentShuttingDown && !activeWorker) spawnWorker();
      }, Math.min(50 * 2 ** (crashTimestamps.length - 1), 500));
    };

    worker.once('close', onClosed);
    worker.once('error', (err) => {
      console.error('[agy-colab] Failed to spawn MCP worker:', err);
      onClosed(1, null);
    });

    if (needsReplay) {
      initTimer = setTimeout(() => {
        initTimer = null;
        if (awaitingSyntheticInit && worker === activeWorker && !parentShuttingDown) killQuiet(worker);
      }, INIT_REPLAY_TIMEOUT_MS);
      const initMsg = `${JSON.stringify({
        jsonrpc: '2.0',
        id: SYNTHETIC_INIT_ID,
        method: 'initialize',
        params: cachedInitializeParams,
      })}\n`;
      if (!writeStdin(worker, initMsg)) killQuiet(worker);
    } else {
      swapping = false;
      flushPending();
    }
  };

  const shutdownParent = async (reason: string) => {
    if (parentShuttingDown) return;
    parentShuttingDown = true;
    stopDrainTimer();
    stopInitTimer();
    stopRespawnTimer();
    activeWorker = null;
    await Promise.allSettled(Array.from(liveWorkers, (w) => stopWorker(w, reason)));
    process.exit(0);
  };

  const stdinReader = createLineReader((rawLine) => {
    if (parentShuttingDown) return;
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const parsed = parseJsonSafe(trimmed);
    for (const obj of rpcObjects(parsed)) {
      if (obj.method === 'initialize' && obj.id !== undefined) {
        cachedInitializeParams = obj.params ?? {};
        hasCachedInitialize = true;
      } else if (obj.method === 'notifications/initialized') {
        initializedSeen = true;
      }
    }
    if (!canForward() || !activeWorker || !forwardLine(activeWorker, rawLine, parsed)) {
      pendingHostLines.push(rawLine);
    }
  });

  process.stdin.on('data', (chunk: Buffer | string) => stdinReader.append(chunk));
  for (const ev of ['end', 'close', 'error'] as const) {
    process.stdin.once(ev, () => void shutdownParent(`stdin:${ev}`));
  }
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') void shutdownParent('stdout:epipe');
  });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.once(sig, () => void shutdownParent(sig));
  }
  process.once('exit', () => {
    for (const w of liveWorkers) killQuiet(w);
  });

  spawnWorker();
}
