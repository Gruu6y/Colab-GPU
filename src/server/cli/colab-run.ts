#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ColabApiClient, sanitizeDriveAuthRedirectUri } from '../colab/api.js';
import { AuthManager } from '../colab/auth.js';
import {
  ensureKeepAliveDaemon,
  getKeepAliveDaemonStatus,
  resolvePluginVersionOnDisk,
  runKeepAliveDaemonLoop,
  runKeepAliveOnce,
  stopKeepAliveDaemon,
} from '../colab/keepalive-daemon.js';
import { RuntimeExecutor, normalizeRemoteLinuxPath } from '../colab/runtime-exec.js';
import {
  closeTunnelPorts,
  listTunnels,
  openTunnelPorts,
  runSshProxyBridge,
  runTunnelDaemonLoop,
  stopTunnelDaemon,
} from '../colab/tunnel.js';
import { ProgressSignalTracker, type ProgressSnapshot } from '../colab/progress-signal.js';
import { scrubSecretsFromText } from '../net/proxy-pool.js';
import { PluginStore, resolveDataDir } from '../state/store.js';
import {
  ensureLoopbackUiConsole,
  getLoopbackUiStatus,
  stopLoopbackUiDaemon,
  tryOpenSystemBrowser,
} from '../ui/loopback-client.js';
import type { RunLoopbackUiServerLoopOptions } from '../ui/loopback-server.js';

const CLI_SCRIPT_PATH = fileURLToPath(import.meta.url);
const CLI_PLUGIN_ROOT = path.resolve(path.dirname(CLI_SCRIPT_PATH), '..');

async function ensureKeepAliveIfEligible(store: PluginStore, endpoint: string): Promise<void> {
  try {
    const [config, leases] = await Promise.all([store.getConfig(), store.getLeases()]);
    if (!config.persistentKeepAlive) return;
    const lease = leases[endpoint.trim()];
    const hasLocalLease = Boolean(lease && (lease.state || lease.sessionName || lease.owner));
    const enabled =
      typeof lease?.keepAliveEnabled === 'boolean'
        ? lease.keepAliveEnabled
        : hasLocalLease && config.defaultKeepAlive;
    if (!enabled) return;
    await ensureKeepAliveDaemon({
      store,
      colabRunScriptPath: CLI_SCRIPT_PATH,
      pluginVersion: resolvePluginVersionOnDisk(CLI_PLUGIN_ROOT),
    });
  } catch {
    // non-fatal best-effort daemon assurance
  }
}

function printHelp(): void {
  const lines = [
    'agy-colab-run — Zero-token Colab GPU data-plane CLI (v1.3.3)',
    '',
    'Usage:',
    '  node colab-run.mjs <subcommand> [options]',
    '',
    'Subcommands:',
    '  exec        --endpoint <ep> (--py <code> | --shell <cmd> | --file <path>)',
    '              [--bg] [--job <id>] [--cwd <dir>] [--timeout <sec>] [--hf-profile <sel>] [--no-hf] [--task-id <id>] [--json]',
    '  logs        --endpoint <ep> --job <id> [--tail <n>] [--offset <bytes>] [--wait <sec>] [--follow] [--task-id <id>] [--json]',
    '              (--follow --task-id auto-feeds Task Pool progress & ETA from tqdm / Keras bars or',
    '               "AGY_PROGRESS <pct> [ETA <sec|Nm|Nh>]" log lines at zero LLM token cost)',
    '  kill        --endpoint <ep> --job <id> [--json]',
    '  upload      --endpoint <ep> --local <path> --remote <path> [--tar] [--json]',
    '  download    --endpoint <ep> --remote <path> --local <path> [--json]',
    '  ls          --endpoint <ep> [--remote </content>] [--json]',
    '  kernel      --endpoint <ep> <list|interrupt|restart|sync-hf> [--target python|shell|all] [--hf-profile <sel>] [--json]',
    '  hf-pull     --endpoint <ep> --repo <org/model> [--local-dir </content/models/...>] [--revision <rev>]',
    '              [--allow <glob>] [--ignore <glob>] [--hf-profile <sel>] [--bg] [--job <id>] [--task-id <id>] [--json]',
    '  drive-mount --endpoint <ep> [--path </content/drive>] [--force] [--timeout <sec>] [--no-open] [--no-wait] [--task-id <id>] [--json]',
    '  tunnel      <open|close|list|stop> [--endpoint <ep>] [--port <port|local:remote>] [--force] [--json]',
    '  ssh-proxy   --endpoint <ep>  (internal OpenSSH ProxyCommand over /colab/ssh WebSocket)',
    '  keepalive   [--status | --start | --stop | --once | --daemon] [--force] [--json]',
    '  ui          [--port <port>] [--daemon] [--foreground] [--stop] [--status] [--no-open] [--idle-timeout <sec>] [--json]',
    '',
    'Global Options:',
    '  --data-dir <dir>   Override plugin data directory (default ~/.gemini/config/plugin_data/agy-colab)',
    '  --json             Print compact machine-readable JSON output',
    '  --help             Show help message',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function tryOpenBrowserUrl(rawUrl: string): boolean {
  const safeUrl = sanitizeDriveAuthRedirectUri(rawUrl);
  if (!safeUrl) return false;
  try {
    let command: string;
    let args: string[];
    if (process.platform === 'win32') {
      command = 'rundll32.exe';
      args = ['url.dll,FileProtocolHandler', safeUrl];
    } else if (process.platform === 'darwin') {
      command = 'open';
      args = [safeUrl];
    } else {
      command = 'xdg-open';
      args = [safeUrl];
    }
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function promptLine(promptText: string): Promise<string | null> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    let done = false;
    const finish = (val: string | null) => {
      if (done) return;
      done = true;
      rl.close();
      resolve(val);
    };
    rl.once('close', () => finish(null));
    rl.question(promptText, (answer) => finish(answer));
  });
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
  multi: Map<string, string[]>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  const multi = new Map<string, string[]>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h') {
      flags.set('help', true);
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    let key: string;
    let val: string | boolean;
    if (eqIdx !== -1) {
      key = arg.slice(2, eqIdx);
      val = arg.slice(eqIdx + 1);
    } else {
      key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        val = next;
        i += 1;
      } else {
        val = true;
      }
    }
    flags.set(key, val);
    if (typeof val === 'string') {
      const list = multi.get(key) ?? [];
      list.push(val);
      multi.set(key, list);
    }
  }

  return { positionals, flags, multi };
}

function strFlag(parsed: ParsedArgs, key: string): string | undefined {
  const v = parsed.flags.get(key);
  return typeof v === 'string' ? v : undefined;
}

function boolFlag(parsed: ParsedArgs, key: string): boolean {
  return parsed.flags.get(key) === true || parsed.flags.get(key) === 'true';
}

function intFlag(parsed: ParsedArgs, key: string): number | undefined {
  const s = strFlag(parsed, key);
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function requireFlag(parsed: ParsedArgs, key: string): string {
  const v = strFlag(parsed, key)?.trim();
  if (!v) {
    throw new Error(`缺少必填参数 --${key}`);
  }
  return v;
}

async function updateTaskBestEffort(
  store: PluginStore,
  taskId: string | undefined,
  statusText: string
): Promise<void> {
  if (!taskId?.trim()) return;
  try {
    await store.updateTask(taskId.trim(), { statusText });
  } catch {
    // Non-fatal: task may have been removed or omitted
  }
}

async function pushProgressBestEffort(
  store: PluginStore,
  taskId: string | undefined,
  snap: ProgressSnapshot
): Promise<void> {
  if (!taskId?.trim()) return;
  try {
    await store.updateTask(taskId.trim(), {
      progress: snap.progress,
      ...(snap.remainingSec !== undefined
        ? { etaSignal: { source: snap.source, remainingSec: snap.remainingSec } }
        : {}),
    });
  } catch {
    // Non-fatal: task may have been removed or omitted
  }
}

/** Throttled zero-token Task Pool progress/ETA pusher fed from job log chunks. */
class TaskProgressPusher {
  private readonly tracker = new ProgressSignalTracker();
  private lastPushMs = 0;
  private lastPct = -1;

  constructor(
    private readonly store: PluginStore,
    private readonly taskId: string | undefined
  ) {}

  get enabled(): boolean {
    return Boolean(this.taskId?.trim());
  }

  async feed(text: string, force = false): Promise<void> {
    if (!this.enabled || !text) return;
    const nowMs = Date.now();
    this.tracker.feed(text, nowMs);
    const snap = this.tracker.snapshot(nowMs);
    if (!snap) return;
    const due = force || nowMs - this.lastPushMs >= 15_000 || Math.abs(snap.progress - this.lastPct) >= 5;
    if (!due) return;
    this.lastPushMs = nowMs;
    this.lastPct = snap.progress;
    await pushProgressBestEffort(this.store, this.taskId, snap);
  }
}

async function outputResult(
  jsonMode: boolean,
  secrets: string[],
  text: string,
  payload: unknown
): Promise<void> {
  if (jsonMode) {
    const raw = JSON.stringify(payload);
    process.stdout.write(`${scrubSecretsFromText(raw, secrets)}\n`);
  } else {
    process.stdout.write(`${scrubSecretsFromText(text, secrets)}\n`);
  }
}

function validateCliCommandArgs(cmd: string, parsed: ParsedArgs): void {
  switch (cmd) {
    case 'exec': {
      requireFlag(parsed, 'endpoint');
      const py = strFlag(parsed, 'py');
      const shell = strFlag(parsed, 'shell');
      const filePath = strFlag(parsed, 'file');
      if (!filePath?.trim() && !(py ?? shell ?? '').trim()) {
        throw new Error('请通过 --py、--shell 或 --file 指定要执行的代码');
      }
      return;
    }
    case 'logs':
    case 'kill':
      requireFlag(parsed, 'endpoint');
      requireFlag(parsed, 'job');
      return;
    case 'upload':
      requireFlag(parsed, 'endpoint');
      requireFlag(parsed, 'local');
      normalizeRemoteLinuxPath(requireFlag(parsed, 'remote'));
      return;
    case 'download':
      requireFlag(parsed, 'endpoint');
      requireFlag(parsed, 'remote');
      requireFlag(parsed, 'local');
      return;
    case 'ls':
    case 'drive-mount':
      requireFlag(parsed, 'endpoint');
      return;
    case 'kernel': {
      requireFlag(parsed, 'endpoint');
      const action = parsed.positionals[1];
      if (action !== 'list' && action !== 'interrupt' && action !== 'restart' && action !== 'sync-hf') {
        throw new Error(`未知 kernel 子操作: ${action || '(missing)'}，支持 list|interrupt|restart|sync-hf`);
      }
      return;
    }
    case 'hf-pull':
      requireFlag(parsed, 'endpoint');
      requireFlag(parsed, 'repo');
      return;
    case 'keepalive':
      return;
    case 'ssh-proxy':
      requireFlag(parsed, 'endpoint');
      return;
    case 'tunnel': {
      if (boolFlag(parsed, 'daemon')) return;
      const action = (parsed.positionals[1] || 'list').trim().toLowerCase();
      if (action !== 'open' && action !== 'close' && action !== 'list' && action !== 'stop') {
        throw new Error(`未知 tunnel 子操作: ${action}，支持 open|close|list|stop`);
      }
      if (action === 'open') {
        requireFlag(parsed, 'endpoint');
        const rawPorts = (parsed.multi.get('port') ?? []).flatMap((v) =>
          v.split(',').map((s) => s.trim()).filter(Boolean)
        );
        if (rawPorts.length === 0) {
          throw new Error('tunnel open 需要至少一个 --port 参数（例如 --port 8000 或 --port 18000:8000）');
        }
      } else if (action === 'close') {
        requireFlag(parsed, 'endpoint');
      }
      return;
    }
    case 'ui': {
      const rawPort = strFlag(parsed, 'port');
      if (rawPort !== undefined) {
        const portVal = intFlag(parsed, 'port');
        if (portVal === undefined || portVal < 0 || portVal > 65535) {
          throw new Error(`无效端口号 --port=${rawPort}，必须为 0-65535 之间的整数`);
        }
      }
      const rawIdle = strFlag(parsed, 'idle-timeout');
      if (rawIdle !== undefined) {
        const idleVal = intFlag(parsed, 'idle-timeout');
        if (idleVal === undefined || idleVal < 0) {
          throw new Error(`无效空闲超时 --idle-timeout=${rawIdle}，必须为非负整数（秒）`);
        }
      }
      return;
    }
    default:
      throw new Error(`未知子命令: ${cmd}，使用 --help 查看帮助`);
  }
}

async function run(): Promise<number> {
  const parsed = parseCliArgs(process.argv.slice(2));
  const cmd = parsed.positionals[0];
  const jsonMode = boolFlag(parsed, 'json');

  if (!cmd || cmd === 'help' || boolFlag(parsed, 'help')) {
    printHelp();
    return 0;
  }

  let secrets: string[] = [];
  let executor: RuntimeExecutor | null = null;

  try {
    validateCliCommandArgs(cmd, parsed);

    const dataDir = strFlag(parsed, 'data-dir')?.trim() || resolveDataDir();
    const store = new PluginStore(dataDir);
    await store.ensureInitialized();
    const auth = new AuthManager(store);
    const api = new ColabApiClient(store, auth);
    executor = new RuntimeExecutor(store, api);
    secrets = await store.listHubSecretValues().catch(() => []);
    switch (cmd) {
      case 'exec': {
        const endpoint = requireFlag(parsed, 'endpoint');
        const py = strFlag(parsed, 'py');
        const shell = strFlag(parsed, 'shell');
        const filePath = strFlag(parsed, 'file');
        const background = boolFlag(parsed, 'bg');
        const jobId = strFlag(parsed, 'job');
        const cwd = strFlag(parsed, 'cwd');
        const timeoutSec = intFlag(parsed, 'timeout');
        const hfProfile = strFlag(parsed, 'hf-profile');
        const noHf = boolFlag(parsed, 'no-hf');
        const taskId = strFlag(parsed, 'task-id');

        let mode: 'python' | 'shell' = shell !== undefined ? 'shell' : 'python';
        let code = py ?? shell ?? '';
        if (filePath) {
          const resolved = path.resolve(filePath);
          code = fs.readFileSync(resolved, 'utf8');
          if (resolved.endsWith('.sh')) mode = 'shell';
        }
        if (!code.trim()) {
          throw new Error('请通过 --py、--shell 或 --file 指定要执行的代码');
        }

        const res = await executor.exec({
          endpoint,
          code,
          mode,
          background,
          jobId,
          cwd,
          timeoutSec,
          hfProfile,
          injectHf: noHf ? false : undefined,
        });

        await updateTaskBestEffort(
          store,
          taskId,
          res.background
            ? `已启动后台作业 ${res.jobId} (${res.endpoint})`
            : `远端执行完成 ${res.endpoint}: ${res.ok ? 'OK' : `exit=${res.exitCode ?? 1}`}`
        );
        if (res.ok && res.background) {
          await ensureKeepAliveIfEligible(store, endpoint);
        }

        const lines: string[] = [];
        if (res.background) {
          lines.push(res.stdout);
        } else {
          if (res.stdout) lines.push(res.stdout);
          if (res.resultText) lines.push(res.resultText);
          if (res.stderr) lines.push(res.stderr);
          if (res.errorName || res.errorValue) {
            lines.push(`${res.errorName || 'Error'}: ${res.errorValue || ''}`);
          }
          if (res.traceback && res.traceback.length > 0) {
            lines.push(...res.traceback);
          }
        }
        await outputResult(jsonMode, secrets, lines.join('\n'), res);
        return res.ok ? 0 : 1;
      }

      case 'logs': {
        const endpoint = requireFlag(parsed, 'endpoint');
        const jobId = requireFlag(parsed, 'job');
        const tailLines = intFlag(parsed, 'tail');
        let offsetBytes = intFlag(parsed, 'offset');
        const waitSec = intFlag(parsed, 'wait');
        const follow = boolFlag(parsed, 'follow');
        const taskId = strFlag(parsed, 'task-id');

        if (!follow) {
          const logs = await executor.getJobLogs(endpoint, jobId, {
            tailLines,
            offsetBytes,
            waitSec,
          });
          if (logs.status === 'running') {
            await new TaskProgressPusher(store, taskId).feed(logs.text, true);
          }
          await updateTaskBestEffort(
            store,
            taskId,
            `作业 ${logs.jobId}: ${logs.status}${logs.exitCode != null ? ` (exit=${logs.exitCode})` : ''}`
          );
          await outputResult(
            jsonMode,
            secrets,
            `[${logs.jobId}] status=${logs.status}${logs.exitCode != null ? ` exit=${logs.exitCode}` : ''} (${logs.offsetBytes}..${logs.nextOffsetBytes}/${logs.totalBytes})\n${logs.text}`,
            logs
          );
          return logs.status === 'exited' && logs.exitCode && logs.exitCode !== 0 ? 1 : 0;
        }

        // Follow loop until job finishes; tqdm / Keras / AGY_PROGRESS lines feed zero-token Task Pool ETA.
        const pusher = new TaskProgressPusher(store, taskId);
        let lastExitCode: number | null = null;
        while (true) {
          const logs = await executor.getJobLogs(endpoint, jobId, {
            tailLines,
            offsetBytes,
            waitSec: waitSec ?? 30,
          });
          if (logs.text) {
            process.stdout.write(scrubSecretsFromText(logs.text, secrets));
            if (!logs.text.endsWith('\n')) process.stdout.write('\n');
            if (logs.status === 'running') {
              await pusher.feed(logs.text);
            }
          }
          offsetBytes = logs.nextOffsetBytes;
          if (logs.status !== 'running') {
            lastExitCode = logs.exitCode ?? null;
            await updateTaskBestEffort(
              store,
              taskId,
              `作业 ${logs.jobId} 结束: ${logs.status}${lastExitCode != null ? ` (exit=${lastExitCode})` : ''}`
            );
            if (jsonMode) {
              await outputResult(true, secrets, '', logs);
            }
            break;
          }
        }
        return lastExitCode && lastExitCode !== 0 ? 1 : 0;
      }

      case 'kill': {
        const endpoint = requireFlag(parsed, 'endpoint');
        const jobId = requireFlag(parsed, 'job');
        const res = await executor.killJob(endpoint, jobId);
        await outputResult(jsonMode, secrets, `[${res.jobId}] ${res.message}`, res);
        return res.ok ? 0 : 1;
      }

      case 'upload': {
        const endpoint = requireFlag(parsed, 'endpoint');
        const localPath = requireFlag(parsed, 'local');
        const remotePath = normalizeRemoteLinuxPath(requireFlag(parsed, 'remote'));
        const useTar = boolFlag(parsed, 'tar');
        const resolvedLocal = path.resolve(localPath);

        if (!useTar) {
          const res = await executor.uploadLocalFile(endpoint, resolvedLocal, remotePath);
          await outputResult(
            jsonMode,
            secrets,
            `Uploaded ${res.localPath} -> ${res.remotePath} (${res.bytes} B, ${res.chunks} chunks)`,
            res
          );
          return 0;
        }

        const stat = fs.statSync(resolvedLocal);
        const tmpTar = path.join(os.tmpdir(), `agy-colab-upload-${process.pid}-${Date.now()}.tar.gz`);
        const remoteTar = `/tmp/_agy_upload_${process.pid}_${Date.now()}.tar.gz`;
        const winSystemTar =
          process.platform === 'win32'
            ? path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'tar.exe')
            : '';
        const tarBin = winSystemTar && fs.existsSync(winSystemTar) ? winSystemTar : 'tar';
        try {
          if (stat.isDirectory()) {
            execFileSync(tarBin, ['-czf', tmpTar, '-C', resolvedLocal, '.'], { stdio: 'pipe' });
          } else {
            execFileSync(tarBin, ['-czf', tmpTar, '-C', path.dirname(resolvedLocal), path.basename(resolvedLocal)], {
              stdio: 'pipe',
            });
          }
          const uploadRes = await executor.uploadLocalFile(endpoint, tmpTar, remoteTar);
          const qRemoteDir = `'${remotePath.replace(/'/g, "'\\''")}'`;
          const qRemoteTar = `'${remoteTar.replace(/'/g, "'\\''")}'`;
          const extractRes = await executor.exec({
            endpoint,
            mode: 'shell',
            code: `mkdir -p ${qRemoteDir} && tar -xzf ${qRemoteTar} -C ${qRemoteDir} && rm -f ${qRemoteTar}`,
            injectHf: false,
            timeoutSec: 120,
          });
          if (!extractRes.ok) {
            throw new Error(`远端解压失败: ${extractRes.stderr || extractRes.stdout}`);
          }
          const payload = {
            localPath: resolvedLocal,
            remotePath,
            tarBytes: uploadRes.bytes,
            chunks: uploadRes.chunks,
            extracted: true,
          };
          await outputResult(
            jsonMode,
            secrets,
            `Uploaded & extracted ${resolvedLocal} -> ${remotePath} (${uploadRes.bytes} B compressed)`,
            payload
          );
          return 0;
        } finally {
          try {
            if (fs.existsSync(tmpTar)) fs.unlinkSync(tmpTar);
          } catch {
            // ignore tmp cleanup failure
          }
        }
      }

      case 'download': {
        const endpoint = requireFlag(parsed, 'endpoint');
        const remotePath = requireFlag(parsed, 'remote');
        const localPath = requireFlag(parsed, 'local');
        const res = await executor.downloadToLocalFile(endpoint, remotePath, localPath);
        await outputResult(
          jsonMode,
          secrets,
          `Downloaded ${res.remotePath} -> ${res.localPath} (${res.bytes} B)`,
          res
        );
        return 0;
      }

      case 'ls': {
        const endpoint = requireFlag(parsed, 'endpoint');
        const remotePath = strFlag(parsed, 'remote') || '/content';
        const entries = await executor.listDir(endpoint, remotePath);
        const lines = entries.map(
          (e) => `${e.type === 'directory' ? '[DIR] ' : '[FILE]'} ${e.path}${e.size != null ? ` (${e.size} B)` : ''}`
        );
        await outputResult(jsonMode, secrets, lines.join('\n') || `${remotePath}: (empty)`, {
          remotePath,
          entries,
        });
        return 0;
      }

      case 'kernel': {
        const endpoint = requireFlag(parsed, 'endpoint');
        const action = parsed.positionals[1];
        const targetRaw = strFlag(parsed, 'target');
        const target: 'python' | 'shell' | 'all' =
          targetRaw === 'shell' || targetRaw === 'all' ? targetRaw : 'python';
        const hfProfile = strFlag(parsed, 'hf-profile');

        switch (action) {
          case 'list': {
            const kernels = await executor.listKernels(endpoint);
            const lines = kernels.map(
              (k) => `- ${k.id} (${k.name}) | role=${k.role} | state=${k.executionState || 'unknown'}`
            );
            await outputResult(jsonMode, secrets, lines.join('\n') || 'No active kernels', { kernels });
            return 0;
          }
          case 'interrupt': {
            const ids = await executor.interruptKernel(endpoint, target);
            await outputResult(jsonMode, secrets, `Interrupted: ${ids.join(', ') || 'none'}`, { ids });
            return 0;
          }
          case 'restart': {
            const ids = await executor.restartKernel(endpoint, target);
            await outputResult(jsonMode, secrets, `Restarted: ${ids.join(', ') || 'none'}`, { ids });
            return 0;
          }
          case 'sync-hf': {
            const res = await executor.syncHfToRuntime(endpoint, { hfProfile, force: true });
            await outputResult(
              jsonMode,
              secrets,
              res.ok
                ? `Synced HF token "${res.tokenLabel}" -> ${res.hfHome}`
                : `Sync failed: ${res.error}`,
              res
            );
            return res.ok ? 0 : 1;
          }
          default:
            throw new Error(`未知 kernel 子操作: ${action || '(missing)'}，支持 list|interrupt|restart|sync-hf`);
        }
      }

      case 'hf-pull': {
        const endpoint = requireFlag(parsed, 'endpoint');
        const repo = requireFlag(parsed, 'repo');
        const localDir = strFlag(parsed, 'local-dir');
        const revision = strFlag(parsed, 'revision');
        const allowPatterns = parsed.multi.get('allow') ?? [];
        const ignorePatterns = parsed.multi.get('ignore') ?? [];
        const hfProfile = strFlag(parsed, 'hf-profile');
        const background = boolFlag(parsed, 'bg');
        const jobId = strFlag(parsed, 'job');
        const taskId = strFlag(parsed, 'task-id');

        const pullConfig = {
          repo,
          ...(localDir ? { localDir: normalizeRemoteLinuxPath(localDir) } : {}),
          ...(revision ? { revision } : {}),
          ...(allowPatterns.length > 0 ? { allowPatterns } : {}),
          ...(ignorePatterns.length > 0 ? { ignorePatterns } : {}),
        };
        const b64 = Buffer.from(JSON.stringify(pullConfig), 'utf8').toString('base64');
        const pyCode = [
          'import base64, json, os, subprocess, sys',
          `cfg = json.loads(base64.b64decode(${JSON.stringify(b64)}).decode('utf-8'))`,
          'try:',
          '    from huggingface_hub import snapshot_download',
          'except ImportError:',
          '    subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "huggingface_hub"])',
          '    from huggingface_hub import snapshot_download',
          'kwargs = {"repo_id": cfg["repo"]}',
          'tok = os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_HUB_TOKEN")',
          'if tok:',
          '    kwargs["token"] = tok',
          'if cfg.get("localDir"):',
          '    os.makedirs(cfg["localDir"], exist_ok=True)',
          '    kwargs["local_dir"] = cfg["localDir"]',
          'if cfg.get("revision"):',
          '    kwargs["revision"] = cfg["revision"]',
          'if cfg.get("allowPatterns"):',
          '    kwargs["allow_patterns"] = cfg["allowPatterns"]',
          'if cfg.get("ignorePatterns"):',
          '    kwargs["ignore_patterns"] = cfg["ignorePatterns"]',
          'dest = snapshot_download(**kwargs)',
          'print(f"HF_PULL_DONE: {dest}")',
        ].join('\n');

        const res = await executor.exec({
          endpoint,
          code: pyCode,
          mode: 'python',
          background,
          jobId,
          timeoutSec: 300,
          injectHf: true,
          hfProfile,
        });
        await updateTaskBestEffort(
          store,
          taskId,
          res.background
            ? `已启动权重拉取 ${repo} (job=${res.jobId})`
            : `权重拉取 ${repo}: ${res.ok ? '完成' : '失败'}`
        );
        if (res.ok && res.background) {
          await ensureKeepAliveIfEligible(store, endpoint);
        }
        await outputResult(
          jsonMode,
          secrets,
          res.background ? res.stdout : `${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`,
          res
        );
        return res.ok ? 0 : 1;
      }

      case 'drive-mount': {
        const endpoint = requireFlag(parsed, 'endpoint');
        const mountPath = strFlag(parsed, 'path');
        const forceRemount = boolFlag(parsed, 'force');
        const timeoutSec = intFlag(parsed, 'timeout');
        const noOpen = boolFlag(parsed, 'no-open');
        const noWait = boolFlag(parsed, 'no-wait');
        const taskId = strFlag(parsed, 'task-id');

        let res = await executor.startDriveMount(endpoint, {
          mountPath,
          forceRemount,
          timeoutSec,
        });

        if (res.status === 'auth_required' && res.authSessionId) {
          if (noWait || jsonMode || !process.stdin.isTTY) {
            // CLI exits immediately, so release the remote kernel stdin wait cleanly.
            await executor.cancelDriveMount(res.authSessionId).catch(() => undefined);
            const nonInteractivePayload = {
              ...res,
              cancelledOnExit: true,
              message:
                `${res.message}（当前为非交互模式，已释放远端内核等待；请去掉 --no-wait/--json 在交互终端重试，或在 Sidecar 面板显卡卡片上点击「📁 挂载 Drive」完成授权。）`,
            };
            await updateTaskBestEffort(
              store,
              taskId,
              `Google Drive 首次挂载需要浏览器授权 (${res.endpoint})`
            );
            const lines = [
              `[${res.endpoint}] 首次挂载 Google Drive (${res.mountPath}) 需要浏览器授权。`,
              ...(res.accountEmail
                ? [`⚠️ 请使用该实例所属账号「${res.accountEmail}」完成授权。`]
                : []),
              ...(res.authUrl ? [`授权链接: ${res.authUrl}`] : []),
              '当前为非交互模式（--no-wait / --json / 非 TTY），已释放远端内核等待；请交互运行或通过 Sidecar 面板点击「📁 挂载 Drive」完成挂载。',
            ];
            await outputResult(jsonMode, secrets, lines.join('\n'), nonInteractivePayload);
            return 2;
          }

          let activeSessionId: string | null = res.authSessionId;
          const onSigInt = () => {
            const sid = activeSessionId;
            activeSessionId = null;
            if (sid && executor) {
              void executor.cancelDriveMount(sid).finally(() => process.exit(130));
            } else {
              process.exit(130);
            }
          };
          process.once('SIGINT', onSigInt);

          try {
            process.stderr.write(
              `\n[${res.endpoint}] 首次挂载 Google Drive (${res.mountPath}) 需要浏览器授权。\n`
            );
            if (res.accountEmail) {
              process.stderr.write(
                `⚠️ 请务必使用该实例所属的 Google 账号「${res.accountEmail}」打开链接并允许访问！\n`
              );
            }
            if (res.authUrl) {
              process.stderr.write(`授权链接: ${res.authUrl}\n`);
              if (!noOpen) {
                const opened = tryOpenBrowserUrl(res.authUrl);
                if (opened) {
                  process.stderr.write('已尝试自动打开浏览器；若未弹出请手动复制上方链接。\n');
                }
              }
            }

            while (res.status === 'auth_required' && res.authSessionId) {
              activeSessionId = res.authSessionId;
              const answer = await promptLine(
                '在浏览器点击「允许」后按 Enter 继续挂载（输入 q 回车取消）: '
              );
              if (
                answer === null ||
                ['q', 'quit', 'cancel', 'exit'].includes(answer.trim().toLowerCase())
              ) {
                const sid = res.authSessionId;
                activeSessionId = null;
                res = await executor.cancelDriveMount(sid);
                await outputResult(jsonMode, secrets, res.message, res);
                return 130;
              }
              res = await executor.confirmDriveMount(res.authSessionId, { timeoutSec });
              if (res.status === 'auth_required' && res.retryable) {
                process.stderr.write(
                  `⚠️ ${scrubSecretsFromText(res.error || res.message, secrets)}\n`
                );
              }
            }
            activeSessionId = null;
          } finally {
            process.removeListener('SIGINT', onSigInt);
          }
        }

        if (res.status === 'mounted') {
          await updateTaskBestEffort(
            store,
            taskId,
            `Google Drive 已挂载至 ${res.mountPath} (${res.endpoint})`
          );
          const lines = [
            `[${res.endpoint}] Google Drive 已挂载至 ${res.mountPath}${res.alreadyMounted ? ' (已挂载复用)' : ''}${res.accountEmail ? ` (账号: ${res.accountEmail})` : ''}`,
            ...(res.sampleEntries && res.sampleEntries.length > 0
              ? [`MyDrive 目录预览: ${res.sampleEntries.join(', ')}`]
              : []),
          ];
          await outputResult(jsonMode, secrets, lines.join('\n'), res);
          return 0;
        }

        await updateTaskBestEffort(
          store,
          taskId,
          `Google Drive 挂载${res.status === 'cancelled' ? '已取消' : '失败'} (${res.endpoint})`
        );
        await outputResult(
          jsonMode,
          secrets,
          `[${res.endpoint || endpoint}] ${res.error || res.message}`,
          res
        );
        return 1;
      }

      case 'ssh-proxy':
        return await runSshProxyBridge({ store, executor, endpoint: requireFlag(parsed, 'endpoint') });

      case 'tunnel': {
        if (boolFlag(parsed, 'daemon')) {
          const res = await runTunnelDaemonLoop({
            store,
            colabRunScriptPath: CLI_SCRIPT_PATH,
            pluginVersion: resolvePluginVersionOnDisk(CLI_PLUGIN_ROOT),
          });
          await outputResult(jsonMode, secrets, `Tunnel daemon exited (${res.exitReason}, ticks=${res.ticks})`, res);
          return 0;
        }
        const action = (parsed.positionals[1] || 'list').trim().toLowerCase();
        const rawPorts = (parsed.multi.get('port') ?? []).flatMap((v) => v.split(',').map((s) => s.trim()).filter(Boolean));
        if (action === 'open') {
          const res = await openTunnelPorts(
            { store, executor, colabRunScriptPath: CLI_SCRIPT_PATH, pluginVersion: resolvePluginVersionOnDisk(CLI_PLUGIN_ROOT) },
            { endpoint: requireFlag(parsed, 'endpoint'), ports: rawPorts, force: boolFlag(parsed, 'force') }
          );
          await outputResult(jsonMode, secrets, res.message, res);
          return res.ok ? 0 : 1;
        }
        if (action === 'close' || (action === 'stop' && strFlag(parsed, 'endpoint')?.trim())) {
          const res = await closeTunnelPorts(store, {
            endpoint: requireFlag(parsed, 'endpoint'),
            ...(action === 'close' && rawPorts.length > 0 ? { ports: rawPorts } : {}),
          });
          await outputResult(jsonMode, secrets, res.message, res);
          return res.ok ? 0 : 1;
        }
        if (action === 'stop') {
          const stopRes = await stopTunnelDaemon({ store });
          await outputResult(
            jsonMode,
            secrets,
            stopRes.alreadyStopped ? 'Tunnel daemon is not running.' : `Stopped tunnel daemon (pid=${stopRes.previousPid ?? 'unknown'}).`,
            stopRes
          );
          return stopRes.stopped ? 0 : 1;
        }
        const res = await listTunnels(store, strFlag(parsed, 'endpoint')?.trim());
        await outputResult(jsonMode, secrets, res.message, res);
        return 0;
      }

      case 'keepalive': {
        const modeDaemon = boolFlag(parsed, 'daemon');
        const modeStart = boolFlag(parsed, 'start');
        const modeStop = boolFlag(parsed, 'stop');
        const modeOnce = boolFlag(parsed, 'once');

        if (modeDaemon) {
          const res = await runKeepAliveDaemonLoop({
            store,
            api,
            executor,
            pluginRoot: CLI_PLUGIN_ROOT,
            pluginVersion: resolvePluginVersionOnDisk(CLI_PLUGIN_ROOT),
          });
          await outputResult(
            jsonMode,
            secrets,
            `KeepAlive daemon exited (${res.exitReason}, ticks=${res.ticks})`,
            res
          );
          return 0;
        }

        if (modeStop) {
          const res = await stopKeepAliveDaemon({ store });
          await outputResult(
            jsonMode,
            secrets,
            res.alreadyStopped
              ? 'KeepAlive background daemon is not running.'
              : `Stopped KeepAlive background daemon (pid=${res.previousPid ?? 'unknown'}).`,
            res
          );
          return res.stopped ? 0 : 1;
        }

        if (modeStart) {
          const res = await ensureKeepAliveDaemon({
            store,
            colabRunScriptPath: CLI_SCRIPT_PATH,
            pluginVersion: resolvePluginVersionOnDisk(CLI_PLUGIN_ROOT),
            force: boolFlag(parsed, 'force'),
          });
          await outputResult(
            jsonMode,
            secrets,
            res.started
              ? `Started KeepAlive background daemon (pid=${res.pid}).`
              : res.alreadyRunning
                ? `KeepAlive background daemon already running (pid=${res.pid}).`
                : `KeepAlive daemon not started: ${res.reason}${res.error ? ` (${res.error})` : ''}`,
            res
          );
          return res.reason === 'spawn_failed' || res.reason === 'script_missing' ? 1 : 0;
        }

        if (modeOnce) {
          const res = await runKeepAliveOnce({ store, api, executor });
          await outputResult(
            jsonMode,
            secrets,
            `KeepAlive sweep complete: tracked=${res.endpointCount}, enabled=${res.status.enabledCount}`,
            res
          );
          return 0;
        }

        const status = await getKeepAliveDaemonStatus(store);
        await outputResult(
          jsonMode,
          secrets,
          `KeepAlive daemon ${status.running ? `RUNNING (pid=${status.pid})` : 'STOPPED'} | tracked=${status.endpointCount} enabled=${status.enabledCount}`,
          status
        );
        return 0;
      }

      case 'ui': {
        const port = intFlag(parsed, 'port');
        const modeDaemon = boolFlag(parsed, 'daemon');
        const modeForeground = boolFlag(parsed, 'foreground');
        const modeStop = boolFlag(parsed, 'stop');
        const modeStatus = boolFlag(parsed, 'status');
        const noOpen = boolFlag(parsed, 'no-open');
        const idleTimeoutSec = intFlag(parsed, 'idle-timeout');
        const pluginVersion = resolvePluginVersionOnDisk(CLI_PLUGIN_ROOT) || '1.3.4';

        if (modeDaemon || modeForeground) {
          executor?.dispose();
          executor = null;
          const siblingServerPath = path.join(path.dirname(CLI_SCRIPT_PATH), 'server.mjs');
          if (!fs.existsSync(siblingServerPath)) {
            throw new Error(`未找到服务端入口 ${siblingServerPath}，请先执行 npm run build`);
          }
          const serverModuleUrl = pathToFileURL(siblingServerPath).href;
          const serverMod = (await import(serverModuleUrl)) as {
            runLoopbackUiServerLoop?: (
              opts: RunLoopbackUiServerLoopOptions
            ) => Promise<{ exitReason: string; port: number; pid: number }>;
          };
          if (typeof serverMod.runLoopbackUiServerLoop !== 'function') {
            throw new Error(`服务端入口 ${siblingServerPath} 未导出 runLoopbackUiServerLoop`);
          }
          const res = await serverMod.runLoopbackUiServerLoop({
            store,
            port: port ?? 0,
            daemon: modeDaemon,
            ...(idleTimeoutSec !== undefined ? { idleTimeoutSec } : {}),
            pluginRoot: CLI_PLUGIN_ROOT,
            pluginVersion,
            colabRunScriptPath: CLI_SCRIPT_PATH,
            onReady: modeForeground
              ? (handle) => {
                  const nonce = handle.mintNonce();
                  const bootstrapUrl = handle.buildBootstrapUrl(nonce);
                  const openedBrowser =
                    noOpen || process.env.AGY_COLAB_NO_BROWSER === '1'
                      ? false
                      : tryOpenSystemBrowser(bootstrapUrl);
                  if (jsonMode) {
                    process.stdout.write(
                      `${JSON.stringify({
                        ok: true,
                        mode: 'foreground',
                        port: handle.port,
                        pid: handle.pid,
                        baseUrl: handle.baseUrl,
                        url: bootstrapUrl,
                        openedBrowser,
                        pluginVersion: handle.pluginVersion,
                      })}\n`
                    );
                  } else {
                    process.stdout.write(
                      `Colab GPU Web Console running on ${handle.baseUrl} (pid=${handle.pid})\n` +
                        `${bootstrapUrl}\n` +
                        (openedBrowser
                          ? '已尝试自动在系统浏览器中打开控制台；若未弹出请复制上方完整链接（Ctrl+C 停止）。\n'
                          : '请复制上方完整链接到浏览器打开（Ctrl+C 停止）。\n')
                    );
                  }
                }
              : undefined,
          });
          if (modeDaemon) {
            await outputResult(
              jsonMode,
              secrets,
              `Colab GPU Web Console daemon exited (${res.exitReason}, port=${res.port})`,
              res
            );
          }
          return 0;
        }

        if (modeStop) {
          const res = await stopLoopbackUiDaemon({ store });
          await outputResult(
            jsonMode,
            secrets,
            res.alreadyStopped
              ? 'Colab GPU Web Console daemon is not running.'
              : `Stopped Colab GPU Web Console daemon (pid=${res.previousPid ?? 'unknown'}, port=${res.previousPort ?? 'unknown'}).`,
            res
          );
          return res.stopped ? 0 : 1;
        }

        if (modeStatus) {
          const status = await getLoopbackUiStatus(store);
          await outputResult(
            jsonMode,
            secrets,
            status.running
              ? `Colab GPU Web Console RUNNING (pid=${status.pid}, url=${status.baseUrl}, version=${status.pluginVersion || 'unknown'})`
              : 'Colab GPU Web Console STOPPED',
            status
          );
          return 0;
        }

        const ensured = await ensureLoopbackUiConsole({
          store,
          colabRunScriptPath: CLI_SCRIPT_PATH,
          pluginRoot: CLI_PLUGIN_ROOT,
          pluginVersion,
          ...(port !== undefined ? { port } : {}),
          ...(idleTimeoutSec !== undefined ? { idleTimeoutSec } : {}),
        });
        const bootstrapUrl = `http://127.0.0.1:${ensured.port}/#bootstrap=${ensured.nonce}`;
        const openedBrowser =
          noOpen || process.env.AGY_COLAB_NO_BROWSER === '1'
            ? false
            : tryOpenSystemBrowser(bootstrapUrl);
        const payload = {
          ok: true,
          port: ensured.port,
          pid: ensured.pid,
          baseUrl: ensured.baseUrl,
          url: bootstrapUrl,
          reused: ensured.reused,
          started: ensured.started,
          openedBrowser,
          pluginVersion: ensured.pluginVersion,
        };
        const lines = [
          `Colab GPU Web Console ${ensured.reused ? 'READY (reused daemon)' : 'STARTED'} on ${ensured.baseUrl} (pid=${ensured.pid})`,
          bootstrapUrl,
          ...(openedBrowser
            ? ['已尝试自动在系统浏览器中打开控制台；若未弹出请手动复制上方完整链接（单次有效，60 秒过期）。']
            : ['请复制上方完整链接到浏览器打开（单次有效，60 秒过期；远程环境请配合 SSH 本地端口转发）。']),
        ];
        await outputResult(jsonMode, secrets, lines.join('\n'), payload);
        return 0;
      }

      default:
        throw new Error(`未知子命令: ${cmd}，使用 --help 查看帮助`);
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = scrubSecretsFromText(rawMsg, secrets);
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: cleanMsg })}\n`);
    } else {
      process.stderr.write(`Error: ${cleanMsg}\n`);
    }
    return 1;
  } finally {
    executor?.dispose();
  }
}

run().then(
  (code) => {
    process.exitCode = code;
    const exitTimer = setTimeout(() => process.exit(code), 60);
    exitTimer.unref();
  },
  (err) => {
    const msg = scrubSecretsFromText(err instanceof Error ? err.message : String(err));
    process.stderr.write(`Fatal: ${msg}\n`);
    process.exitCode = 1;
    const exitTimer = setTimeout(() => process.exit(1), 60);
    exitTimer.unref();
  }
);
