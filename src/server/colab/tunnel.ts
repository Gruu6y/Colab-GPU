import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { getGlobalDispatcher, WebSocket as UndiciWebSocket, type Dispatcher } from 'undici';
import { selectProxyDispatcher } from '../net/http.js';
import { scrubSecretsFromText } from '../net/proxy-pool.js';
import { isPidAlive } from '../state/file-lock.js';
import {
  probeTcpPort,
  type PersistedTunnelDaemonInfo,
  type PersistedTunnelEndpointState,
  type PersistedTunnelState,
  type PluginStore,
  type TunnelEndpointStatus,
  type TunnelPortMapping,
} from '../state/store.js';
import type { RuntimeExecutor } from './runtime-exec.js';

export const TUNNEL_DAEMON_STALE_MS = 45_000;
export const DEFAULT_TUNNEL_TICK_MS = 500;
export const DEFAULT_TUNNEL_IDLE_EXIT_TICKS = 6;
export const SSH_PROXY_SLOT_BUSY_EXIT_CODE = 29;
export const MAX_PORTS_PER_ENDPOINT = 16;

const COLAB_CLIENT_AGENT = 'colab-cli';
const SPAWN_PLACEHOLDER_PREFIX = 'spawning-';
const PROBE_MARKER_RE = /__AGY_TUNNEL_PROBE__:([A-Za-z0-9+/=]+)/;

const KNOWN_PORT_LABELS: Record<number, string> = {
  3000: 'Web',
  5000: 'App',
  6006: 'TensorBoard',
  7860: 'Gradio',
  8000: 'vLLM / API',
  8080: 'HTTP',
  8188: 'ComfyUI',
  8501: 'Streamlit',
  8888: 'Jupyter',
  11434: 'Ollama',
};

export type TunnelPortInput =
  | number
  | string
  | {
      remotePort: number;
      localPort?: number;
      label?: string;
    };

export interface TunnelPortPublicView {
  remotePort: number;
  localPort: number;
  label?: string;
  url: string;
  remoteListening?: boolean;
}

export interface TunnelEndpointPublicView {
  endpoint: string;
  accountId: string;
  status: TunnelEndpointStatus;
  ports: TunnelPortPublicView[];
  sshPid: number | null;
  reconnectCount: number;
  lastConnectedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface TunnelDaemonStatus {
  running: boolean;
  stale: boolean;
  stopRequested: boolean;
  pid: number | null;
  instanceId: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  pluginVersion: string | null;
  platform: NodeJS.Platform | null;
  endpointCount: number;
  portCount: number;
  endpoints: TunnelEndpointPublicView[];
}

export interface EnsureTunnelDaemonResult {
  started: boolean;
  alreadyRunning: boolean;
  pid: number | null;
  reason:
    | 'spawned'
    | 'already_running'
    | 'disabled_by_env'
    | 'script_missing'
    | 'spawn_failed';
  error?: string;
}

export interface StopTunnelDaemonResult {
  stopped: boolean;
  alreadyStopped: boolean;
  previousPid: number | null;
  terminatedSshPids: number[];
}

export interface TunnelRemoteProbeResult {
  keyAuthorized: boolean;
  sshdListening: boolean;
  forceClearedCount: number;
  listening: Record<number, boolean>;
}

export interface TunnelOperationResult {
  ok: boolean;
  action: 'open' | 'close' | 'list' | 'stop_daemon';
  endpoint?: string;
  status?: TunnelEndpointStatus;
  ports?: TunnelPortPublicView[];
  endpoints?: TunnelEndpointPublicView[];
  daemonRunning: boolean;
  daemonPid: number | null;
  sshdListening?: boolean;
  forceClearedCount?: number;
  message: string;
  error?: string;
}

export function inferTunnelPortLabel(remotePort: number): string | undefined {
  return KNOWN_PORT_LABELS[remotePort];
}

function assertValidTcpPort(port: number, fieldName: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效端口号 (${fieldName}): ${port}（必须为 1–65535 的整数）`);
  }
  return port;
}

export function parseTunnelPortSpecs(inputs: readonly TunnelPortInput[]): TunnelPortMapping[] {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error('至少需要指定一个转发端口（例如 8000 或 { remotePort: 8000, localPort: 18000 }）');
  }
  const results: TunnelPortMapping[] = [];
  const seenLocal = new Set<number>();
  const seenRemote = new Set<number>();

  for (const raw of inputs) {
    let remotePort: number;
    let localPort: number;
    let label: string | undefined;

    if (typeof raw === 'number') {
      remotePort = localPort = assertValidTcpPort(raw, 'remotePort');
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const [rawPortPart, rawLabelPart = ''] = trimmed.split('@');
      const labelPart = rawLabelPart.trim().slice(0, 40);
      if (labelPart) label = labelPart;
      const parts = rawPortPart.trim().split(':').map((s) => s.trim());
      if (parts.length === 1 && /^\d+$/.test(parts[0])) {
        remotePort = localPort = assertValidTcpPort(Number(parts[0]), 'port');
      } else if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
        localPort = assertValidTcpPort(Number(parts[0]), 'localPort');
        remotePort = assertValidTcpPort(Number(parts[1]), 'remotePort');
      } else {
        throw new Error(`无效端口格式 "${trimmed}"（支持 8000 或 localPort:remotePort）`);
      }
    } else if (raw && typeof raw === 'object') {
      remotePort = assertValidTcpPort(Number(raw.remotePort), 'remotePort');
      localPort = raw.localPort !== undefined ? assertValidTcpPort(Number(raw.localPort), 'localPort') : remotePort;
      const cleanLabel = typeof raw.label === 'string' ? raw.label.trim().slice(0, 40) : '';
      if (cleanLabel) label = cleanLabel;
    } else {
      throw new Error('端口参数格式无效');
    }

    if (seenLocal.has(localPort)) throw new Error(`本机端口 127.0.0.1:${localPort} 重复冲突`);
    if (seenRemote.has(remotePort)) throw new Error(`容器端口 ${remotePort} 重复指定`);
    seenLocal.add(localPort);
    seenRemote.add(remotePort);
    const resolvedLabel = label || inferTunnelPortLabel(remotePort);
    results.push({ remotePort, localPort, ...(resolvedLabel ? { label: resolvedLabel } : {}) });
  }

  if (results.length === 0) throw new Error('至少需要指定一个有效转发端口');
  if (results.length > MAX_PORTS_PER_ENDPOINT) {
    throw new Error(`单张卡最多同时转发 ${MAX_PORTS_PER_ENDPOINT} 个端口`);
  }
  return results;
}

export function buildColabSshWsUrl(proxyUrl: string): string {
  const trimmed = (proxyUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Runtime proxyUrl 为空，无法建立 /colab/ssh WebSocket 隧道');
  }
  const urlObj = new URL(trimmed);
  if (urlObj.protocol === 'https:') {
    urlObj.protocol = 'wss:';
  } else if (urlObj.protocol === 'http:') {
    urlObj.protocol = 'ws:';
  } else if (urlObj.protocol !== 'wss:' && urlObj.protocol !== 'ws:') {
    throw new Error(`不支持的 runtime proxyUrl 协议: ${urlObj.protocol}`);
  }
  const basePath = urlObj.pathname.replace(/\/+$/, '');
  urlObj.pathname = `${basePath}/colab/ssh`;
  urlObj.search = '';
  urlObj.hash = '';
  return urlObj.toString();
}

export function buildControlSocketPath(
  endpoint: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform === 'win32') return null;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const dir = path.join(os.tmpdir(), `agy-ssh-${uid}`);
  const epHash = crypto.createHash('sha256').update(endpoint.trim()).digest('hex').slice(0, 12);
  return path.join(dir, `${epHash}.sock`);
}

function quotePosixShellArg(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function quoteWindowsArg(arg: string): string {
  if (!arg) return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  let out = '"';
  let bs = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      bs += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(bs * 2 + 1) + '"';
      bs = 0;
    } else {
      if (bs > 0) {
        out += '\\'.repeat(bs);
        bs = 0;
      }
      out += ch;
    }
  }
  return `${out}${'\\'.repeat(bs * 2)}"`;
}

export function buildSshProxyCommand(opts: {
  nodePath: string;
  colabRunScriptPath: string;
  endpoint: string;
  dataDir: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = opts.platform ?? process.platform;
  const argv = [
    opts.nodePath,
    opts.colabRunScriptPath,
    'ssh-proxy',
    '--endpoint',
    opts.endpoint.trim(),
    '--data-dir',
    opts.dataDir,
  ];
  if (platform === 'win32') {
    return argv.map(quoteWindowsArg).join(' ');
  }
  return argv.map(quotePosixShellArg).join(' ');
}

export function buildSshForwardArgs(opts: {
  keyPath: string;
  proxyCommand: string;
  ports: readonly TunnelPortMapping[];
  controlSocketPath?: string | null;
  platform?: NodeJS.Platform;
}): string[] {
  const platform = opts.platform ?? process.platform;
  const sshOpts = [
    'IdentitiesOnly=yes',
    'BatchMode=yes',
    'StrictHostKeyChecking=no',
    `UserKnownHostsFile=${platform === 'win32' ? 'NUL' : '/dev/null'}`,
    'GatewayPorts=no',
    'ExitOnForwardFailure=yes',
    'ServerAliveInterval=20',
    'ServerAliveCountMax=3',
    'ConnectTimeout=20',
    'LogLevel=ERROR',
    `ProxyCommand=${opts.proxyCommand}`,
    ...(platform !== 'win32' && opts.controlSocketPath
      ? ['ControlMaster=yes', `ControlPath=${opts.controlSocketPath}`, 'ControlPersist=no']
      : []),
  ];
  const args = ['-N', '-T', '-i', opts.keyPath];
  for (const o of sshOpts) args.push('-o', o);
  for (const m of opts.ports) args.push('-L', `127.0.0.1:${m.localPort}:127.0.0.1:${m.remotePort}`);
  args.push('root@colab');
  return args;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveSshBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const exeName = platform === 'win32' ? 'ssh.exe' : 'ssh';
  const dirs = (env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':');
  const candidates: string[] = [];
  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (dir) candidates.push(path.join(dir, exeName));
  }
  candidates.push(
    ...(platform === 'win32'
      ? [path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')]
      : ['/usr/bin/ssh', '/usr/local/bin/ssh', '/opt/homebrew/bin/ssh'])
  );
  return candidates.find(isExistingFile) ?? null;
}

// ---- Isolated Ed25519 Keypair (OpenSSH format, zero ~/.ssh mutation) ----

function sshWriteUint32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function sshWriteBytes(buf: Buffer): Buffer {
  return Buffer.concat([sshWriteUint32(buf.length), buf]);
}

function sshWriteString(str: string): Buffer {
  return sshWriteBytes(Buffer.from(str, 'utf8'));
}

export function generateOpenSshEd25519Keypair(comment = 'agy-colab-tunnel'): {
  privateKeyPem: string;
  publicKeyLine: string;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const pkcs8Der = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  // RFC 8410 DER layouts: raw 32-byte Ed25519 pubkey and 32-byte seed are the trailing 32 bytes
  const pub32 = spkiDer.subarray(spkiDer.length - 32);
  const seed32 = pkcs8Der.subarray(pkcs8Der.length - 32);

  const pubBlob = Buffer.concat([sshWriteString('ssh-ed25519'), sshWriteBytes(pub32)]);
  const publicKeyLine = `ssh-ed25519 ${pubBlob.toString('base64')} ${comment}`;

  const checkInt = crypto.randomBytes(4).readUInt32BE(0);
  const privParts: Buffer[] = [
    sshWriteUint32(checkInt),
    sshWriteUint32(checkInt),
    sshWriteString('ssh-ed25519'),
    sshWriteBytes(pub32),
    sshWriteBytes(Buffer.concat([seed32, pub32])),
    sshWriteString(comment),
  ];
  let privSection = Buffer.concat(privParts);
  const padLen = (8 - (privSection.length % 8)) % 8;
  if (padLen > 0) {
    const pad = Buffer.alloc(padLen);
    for (let i = 0; i < padLen; i += 1) pad[i] = i + 1;
    privSection = Buffer.concat([privSection, pad]);
  }

  const fullKey = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'ascii'),
    sshWriteString('none'), // ciphername
    sshWriteString('none'), // kdfname
    sshWriteBytes(Buffer.alloc(0)), // kdfoptions
    sshWriteUint32(1), // number of keys
    sshWriteBytes(pubBlob),
    sshWriteBytes(privSection),
  ]);

  const b64 = fullKey.toString('base64');
  const wrapped = b64.match(/.{1,70}/g)?.join('\n') || b64;
  const privateKeyPem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapped}\n-----END OPENSSH PRIVATE KEY-----\n`;

  return { privateKeyPem, publicKeyLine };
}

function hardenPrivateKeyAcl(privPath: string, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') {
    try {
      fs.chmodSync(privPath, 0o600);
    } catch {
      // ignore chmod failures on exotic filesystems
    }
    return;
  }
  // Windows OpenSSH rejects keys with inherited NTFS ACLs ("UNPROTECTED PRIVATE KEY FILE")
  try {
    const user = os.userInfo().username;
    if (user && !/[\r\n\0]/.test(user)) {
      execFileSync('icacls', [privPath, '/inheritance:r', '/grant:r', `${user}:(F)`], {
        stdio: 'ignore',
        timeout: 5000,
      });
    }
  } catch {
    // non-fatal best-effort ACL tightening
  }
}

export function ensureIsolatedSshKeypair(
  dataDir: string,
  options?: { platform?: NodeJS.Platform; skipAcl?: boolean }
): { privateKeyPath: string; publicKeyPath: string; publicKeyLine: string } {
  const platform = options?.platform ?? process.platform;
  const sshDir = path.join(dataDir, 'ssh');
  const privateKeyPath = path.join(sshDir, 'id_ed25519');
  const publicKeyPath = path.join(sshDir, 'id_ed25519.pub');

  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    try {
      fs.chmodSync(sshDir, 0o700);
    } catch {
      // ignore
    }
  }

  if (fs.existsSync(privateKeyPath) && fs.existsSync(publicKeyPath)) {
    const pubLine = fs.readFileSync(publicKeyPath, 'utf8').trim();
    if (pubLine.startsWith('ssh-ed25519 ')) {
      if (!options?.skipAcl) {
        hardenPrivateKeyAcl(privateKeyPath, platform);
      }
      return { privateKeyPath, publicKeyPath, publicKeyLine: pubLine };
    }
  }

  const { privateKeyPem, publicKeyLine } = generateOpenSshEd25519Keypair('agy-colab-tunnel');
  fs.writeFileSync(privateKeyPath, privateKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(publicKeyPath, `${publicKeyLine}\n`, { encoding: 'utf8', mode: 0o644 });
  if (!options?.skipAcl) {
    hardenPrivateKeyAcl(privateKeyPath, platform);
  }
  return { privateKeyPath, publicKeyPath, publicKeyLine };
}

// ---- Remote Container Key Injection, Force 429 Recovery & Port Probing ----

export function buildRemoteTunnelProbePython(params: {
  publicKeyLine: string;
  remotePorts: readonly number[];
  force?: boolean;
}): string {
  const payloadB64 = Buffer.from(
    JSON.stringify({
      pubKey: params.publicKeyLine.trim(),
      ports: params.remotePorts,
      force: Boolean(params.force),
    }),
    'utf8'
  ).toString('base64');

  return [
    'import base64,json,os,signal,socket',
    `c=json.loads(base64.b64decode("${payloadB64}").decode())`,
    'k=c["pubKey"].strip()',
    'd=os.path.expanduser("~/.ssh")',
    'os.makedirs(d,mode=0o700,exist_ok=True)',
    'try: os.chmod(d,0o700)',
    'except Exception: pass',
    'ap=os.path.join(d,"authorized_keys")',
    'ex=open(ap,"r",encoding="utf-8",errors="ignore").read() if os.path.exists(ap) else ""',
    'if k and k not in [x.strip() for x in ex.splitlines() if x.strip()]:',
    ' s="" if (not ex or ex.endswith("\\n")) else "\\n"',
    ' open(ap,"a",encoding="utf-8").write(s+k+"\\n")',
    'try: os.chmod(ap,0o600)',
    'except Exception: pass',
    'cl=0',
    'if c.get("force"):',
    ' ps=[]',
    ' for e in os.listdir("/proc"):',
    '  if not e.isdigit(): continue',
    '  p=int(e)',
    '  try:',
    '   cm=open(f"/proc/{p}/comm","r",errors="ignore").read().strip()',
    '   if cm!="sshd" and not cm.startswith("sshd-"): continue',
    '   st=open(f"/proc/{p}/stat","r",errors="ignore").read()',
    '   rp=st.rfind(")")',
    '   ps.append((p,int(st[rp+2:].split()[1]) if rp>=0 else 0,cm))',
    '  except Exception: pass',
    ' if ps:',
    '  apids={x[0] for x in ps}',
    '  mp={p for p,pp,cm in ps if cm=="sshd" and pp not in apids} or {min(apids)}',
    '  for p,_,_ in ps:',
    '   if p not in mp:',
    '    try: os.kill(p,signal.SIGTERM); cl+=1',
    '    except Exception: pass',
    'def pr(p):',
    ' try:',
    '  with socket.create_connection(("127.0.0.1",int(p)),timeout=0.6): return True',
    ' except Exception: return False',
    'r={"keyAuthorized":True,"sshdListening":pr(2222),"forceClearedCount":cl,"listening":{str(p):pr(p) for p in c.get("ports",[])}}',
    'print("__AGY_TUNNEL_PROBE__:"+base64.b64encode(json.dumps(r).encode()).decode())',
  ].join('\n');
}

export async function authorizeTunnelKeyAndProbePorts(
  executor: Pick<RuntimeExecutor, 'exec'>,
  endpoint: string,
  publicKeyLine: string,
  remotePorts: readonly number[],
  options?: { force?: boolean }
): Promise<TunnelRemoteProbeResult> {
  const pyCode = buildRemoteTunnelProbePython({
    publicKeyLine,
    remotePorts,
    force: options?.force,
  });
  const pyB64 = Buffer.from(pyCode, 'utf8').toString('base64');
  // Execute on isolated companion shell kernel so user's main Python kernel is never blocked
  const shellCmd = `python3 -c 'import base64; exec(base64.b64decode("${pyB64}").decode("utf-8"))'`;

  const execRes = await executor.exec({
    endpoint,
    mode: 'shell',
    code: shellCmd,
    timeoutSec: 25,
    injectHf: false,
  });

  const combined = `${execRes.stdout || ''}\n${execRes.stderr || ''}`;
  const match = combined.match(PROBE_MARKER_RE);
  if (!match) {
    const errHint = scrubSecretsFromText(
      execRes.stderr || execRes.errorValue || execRes.stdout || 'unknown probe failure'
    ).slice(0, 240);
    throw new Error(`容器 SSH 隧道公钥注入/端口探测失败: ${errHint}`);
  }

  const parsed = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) as {
    keyAuthorized?: boolean;
    sshdListening?: boolean;
    forceClearedCount?: number;
    listening?: Record<string, boolean>;
  };

  const listening: Record<number, boolean> = {};
  for (const port of remotePorts) {
    listening[port] = Boolean(parsed.listening?.[String(port)]);
  }

  return {
    keyAuthorized: Boolean(parsed.keyAuthorized),
    sshdListening: Boolean(parsed.sshdListening),
    forceClearedCount:
      typeof parsed.forceClearedCount === 'number' && Number.isFinite(parsed.forceClearedCount)
        ? parsed.forceClearedCount
        : 0,
    listening,
  };
}

// ---- WebSocket /colab/ssh ProxyCommand Bridge (stdin/stdout <-> WSS) ----

export interface RunSshProxyBridgeOptions {
  store: PluginStore;
  executor: Pick<RuntimeExecutor, 'resolveRuntimeTarget'>;
  endpoint: string;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  webSocketCtor?: typeof UndiciWebSocket;
  connectTimeoutMs?: number;
}

function extractErrorText(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    return cause ? `${err.message} (${extractErrorText(cause)})` : err.message;
  }
  if (typeof err === 'object') {
    const o = err as Record<string, unknown>;
    if (o.error) return extractErrorText(o.error);
    if (typeof o.message === 'string') return o.message;
  }
  return String(err);
}

async function wsPayloadToBuffer(data: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data && typeof (data as Blob).arrayBuffer === 'function') return Buffer.from(await (data as Blob).arrayBuffer());
  return Buffer.alloc(0);
}

function createHandshakeStatusSpyDispatcher(
  base: Dispatcher,
  onStatus: (statusCode: number) => void,
  onErrorBodyChunk: (text: string) => void
): Dispatcher {
  const b = base as unknown as Record<string, (...a: unknown[]) => Promise<void>>;
  return {
    dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
      let sc = 0;
      const w = Object.create(handler) as Dispatcher.DispatchHandler & {
        onHeaders?: (code: number, h: Buffer[] | null, r: () => void, st: string) => boolean;
        onData?: (chunk: Buffer) => boolean;
      };
      const origH = typeof w.onHeaders === 'function' ? w.onHeaders.bind(handler) : null;
      const origD = typeof w.onData === 'function' ? w.onData.bind(handler) : null;
      w.onHeaders = (code, h, r, st) => {
        sc = code;
        onStatus(code);
        return origH ? origH(code, h, r, st) : true;
      };
      w.onData = (chunk) => {
        if (sc >= 400 && chunk) onErrorBodyChunk(Buffer.from(chunk).toString('utf8'));
        return origD ? origD(chunk) : true;
      };
      return base.dispatch(opts, w);
    },
    close: (...a: unknown[]) => b.close?.(...a) ?? Promise.resolve(),
    destroy: (...a: unknown[]) => b.destroy?.(...a) ?? Promise.resolve(),
  } as unknown as Dispatcher;
}

export async function runSshProxyBridge(options: RunSshProxyBridgeOptions): Promise<number> {
  const { store, executor } = options;
  const endpoint = options.endpoint.trim();
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const WsCtor = options.webSocketCtor ?? UndiciWebSocket;
  const connectTimeoutMs = Math.max(2_000, options.connectTimeoutMs ?? 20_000);

  const secrets: string[] = [];
  const pendingChunks: Buffer[] = [];
  const logErr = (msg: string) => {
    try {
      stderr.write(`[ssh-proxy] ${scrubSecretsFromText(msg, secrets)}\n`);
    } catch {
      // ignore stderr write failures
    }
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const target = await executor.resolveRuntimeTarget(endpoint, { forceRefresh: attempt > 0 });
    if (target.proxyToken) secrets.push(target.proxyToken);
    const proxyConfig = await store.getConfig();
    const proxySel = selectProxyDispatcher(proxyConfig, target.accountId);
    const wsUrl = buildColabSshWsUrl(target.proxyUrl);

    const attemptRes = await new Promise<{ exitCode: number; retryAuth: boolean }>((resolve) => {
      let opened = false;
      let settled = false;
      let retryAuth = false;
      let slotBusy = false;
      let handshakeStatus = 0;
      let handshakeBody = '';
      let ws: UndiciWebSocket | null = null;
      let connectTimer: ReturnType<typeof setTimeout> | null = null;

      const baseDispatcher = proxySel?.dispatcher ?? getGlobalDispatcher();
      const spyDispatcher = createHandshakeStatusSpyDispatcher(
        baseDispatcher,
        (sc) => {
          handshakeStatus = sc;
        },
        (chunk) => {
          if (handshakeBody.length < 512) {
            handshakeBody = (handshakeBody + chunk).slice(0, 512);
          }
        }
      );

      const cleanupListeners = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        stdin.off('data', onStdinData);
        stdin.off('end', onStdinEnd);
        stdin.off('close', onStdinEnd);
        stdin.off('error', onStdinEnd);
      };

      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        try {
          if (ws && (ws.readyState === UndiciWebSocket.OPEN || ws.readyState === UndiciWebSocket.CONNECTING)) {
            ws.close(1000, 'eof');
          }
        } catch {
          // ignore
        }
        resolve({ exitCode, retryAuth });
      };

      const onStdinData = (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length === 0) return;
        if (!opened || !ws || ws.readyState !== UndiciWebSocket.OPEN) {
          pendingChunks.push(buf);
          return;
        }
        try {
          ws.send(buf);
        } catch (err) {
          logErr(`ws send: ${extractErrorText(err)}`);
          finish(1);
        }
      };

      const onStdinEnd = () => {
        finish(0);
      };

      stdin.on('data', onStdinData);
      stdin.once('end', onStdinEnd);
      stdin.once('close', onStdinEnd);
      stdin.once('error', onStdinEnd);

      // Explicitly omit Origin header — Colab's websocket_to_ssh.js rejects Origin headers
      const headers: Record<string, string> = {
        'X-Colab-Runtime-Proxy-Token': target.proxyToken,
        'X-Colab-Client-Agent': COLAB_CLIENT_AGENT,
      };

      try {
        ws = new WsCtor(wsUrl, {
          headers,
          dispatcher: spyDispatcher,
        });
        ws.binaryType = 'arraybuffer';
      } catch (err) {
        logErr(`WS init: ${extractErrorText(err)}`);
        finish(1);
        return;
      }

      connectTimer = setTimeout(() => {
        if (!opened) {
          logErr(`WS timeout (${connectTimeoutMs}ms) ${endpoint}`);
          finish(1);
        }
      }, connectTimeoutMs);

      ws.addEventListener('open', () => {
        opened = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        while (pendingChunks.length > 0 && ws && ws.readyState === UndiciWebSocket.OPEN) {
          const next = pendingChunks.shift()!;
          try {
            ws.send(next);
          } catch (err) {
            logErr(`flush send: ${extractErrorText(err)}`);
            finish(1);
            return;
          }
        }
      });

      ws.addEventListener('message', (event) => {
        void wsPayloadToBuffer((event as { data?: unknown }).data)
          .then((buf) => {
            if (settled || buf.length === 0) return;
            try {
              stdout.write(buf);
            } catch {
              finish(0);
            }
          })
          .catch(() => {
            // ignore malformed binary frames
          });
      });

      const handlePreOpenFailure = (kind: string, detail: string, closeCode?: number) => {
        if (
          !opened &&
          attempt === 0 &&
          (handshakeStatus === 401 ||
            handshakeStatus === 403 ||
            /\b(?:401|403)\b|unauthorized|forbidden/i.test(detail))
        ) {
          retryAuth = true;
          finish(1);
          return;
        }
        if (handshakeStatus === 429 || /\b429\b|already-active-session/i.test(detail)) {
          slotBusy = true;
          logErr(`HTTP 429 already-active-session on ${endpoint}; retry with force=true`);
          finish(SSH_PROXY_SLOT_BUSY_EXIT_CODE);
          return;
        }
        const st = handshakeStatus >= 400 ? `HTTP ${handshakeStatus} ` : '';
        const codeTag = closeCode !== undefined ? `code=${closeCode} ` : '';
        logErr(`WS ${kind} (${endpoint}): ${st}${codeTag}${detail || 'failed'}`);
        finish(1);
      };

      ws.addEventListener('error', (event) => {
        handlePreOpenFailure('error', `${extractErrorText(event)} ${handshakeBody}`.trim());
      });

      ws.addEventListener('close', (event) => {
        const code = typeof (event as { code?: number }).code === 'number' ? (event as { code: number }).code : 1000;
        const reason = typeof (event as { reason?: string }).reason === 'string' ? (event as { reason: string }).reason : '';
        if (slotBusy) {
          finish(SSH_PROXY_SLOT_BUSY_EXIT_CODE);
          return;
        }
        if (!opened) {
          handlePreOpenFailure('closed', `${reason} ${handshakeBody}`.trim(), code);
          return;
        }
        finish(code === 1000 || code === 1001 ? 0 : 1);
      });
    });

    if (attemptRes.retryAuth && attempt === 0) {
      continue;
    }
    return attemptRes.exitCode;
  }

  return 1;
}

// ---- Public Formatting Helpers ----

export function formatEndpointTunnelView(ep: PersistedTunnelEndpointState): TunnelEndpointPublicView {
  return {
    endpoint: ep.endpoint,
    accountId: ep.accountId,
    status: ep.status,
    ports: ep.ports.map((p) => ({
      remotePort: p.remotePort,
      localPort: p.localPort,
      ...(p.label ? { label: p.label } : {}),
      url: `http://127.0.0.1:${p.localPort}`,
      ...(ep.remoteListening && String(p.remotePort) in ep.remoteListening
        ? { remoteListening: ep.remoteListening[String(p.remotePort)] }
        : {}),
    })),
    sshPid: ep.sshPid,
    reconnectCount: ep.reconnectCount,
    lastConnectedAt: ep.lastConnectedAt,
    lastError: ep.lastError,
    updatedAt: ep.updatedAt,
  };
}

function parseIsoMs(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function isSpawnPlaceholder(daemon: PersistedTunnelDaemonInfo | null | undefined, pid: number): boolean {
  return Boolean(
    daemon && daemon.pid === pid && daemon.instanceId.startsWith(`${SPAWN_PLACEHOLDER_PREFIX}${pid}-`)
  );
}

function isStopRequestedAfterStart(
  state: PersistedTunnelState,
  daemon: PersistedTunnelDaemonInfo | null
): boolean {
  const stopMs = parseIsoMs(state.stopRequestedAt);
  if (stopMs === null) return false;
  const startedMs = parseIsoMs(daemon?.startedAt);
  return startedMs === null || stopMs >= startedMs;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryKillPid(pid: number, signal: NodeJS.Signals = 'SIGTERM'): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function safeUnlinkSocket(socketPath: string | null | undefined): void {
  if (!socketPath) return;
  try {
    if (fs.existsSync(socketPath)) {
      fs.unlinkSync(socketPath);
    }
  } catch {
    // ignore unlink errors
  }
}

// ---- Singleton Tunnel Daemon Lifecycle ----

export async function getTunnelDaemonStatus(
  store: PluginStore,
  options?: {
    nowFn?: () => number;
    isPidAliveFn?: (pid: number) => boolean;
    staleMs?: number;
  }
): Promise<TunnelDaemonStatus> {
  const nowFn = options?.nowFn ?? (() => Date.now());
  const isPidAliveFn = options?.isPidAliveFn ?? isPidAlive;
  const staleMs = Math.max(10_000, options?.staleMs ?? TUNNEL_DAEMON_STALE_MS);

  const state = await store.readTunnelState();
  const daemon = state.daemon;
  const updatedMs = parseIsoMs(daemon?.updatedAt);
  const nowMs = nowFn();
  const stale = Boolean(daemon && (updatedMs === null || nowMs - updatedMs > staleMs));
  const stopRequested = isStopRequestedAfterStart(state, daemon);
  const alive = Boolean(daemon && isPidAliveFn(daemon.pid));
  const running = Boolean(daemon && alive && !stale && !stopRequested);

  const endpoints = Object.values(state.endpoints)
    .filter((ep) => ep.ports.length > 0)
    .map(formatEndpointTunnelView);
  const portCount = endpoints.reduce((sum, ep) => sum + ep.ports.length, 0);

  return {
    running,
    stale,
    stopRequested,
    pid: daemon?.pid ?? null,
    instanceId: daemon?.instanceId ?? null,
    startedAt: daemon?.startedAt ?? null,
    updatedAt: daemon?.updatedAt ?? null,
    pluginVersion: daemon?.pluginVersion ?? null,
    platform: daemon?.platform ?? null,
    endpointCount: endpoints.length,
    portCount,
    endpoints,
  };
}

export async function stopTunnelDaemon(options: {
  store: PluginStore;
  timeoutMs?: number;
  preserveEndpoints?: boolean;
  nowFn?: () => number;
  isPidAliveFn?: (pid: number) => boolean;
}): Promise<StopTunnelDaemonResult> {
  const { store } = options;
  const timeoutMs = Math.max(500, options.timeoutMs ?? 4_000);
  const preserveEndpoints = Boolean(options.preserveEndpoints);
  const nowFn = options.nowFn ?? (() => Date.now());
  const isPidAliveFn = options.isPidAliveFn ?? isPidAlive;

  const stopIso = new Date(nowFn()).toISOString();
  const snapshot = await store.mutateTunnelState((current) => {
    const prevDaemon = current.daemon;
    const sshPids: number[] = [];
    const sockets: string[] = [];
    for (const ep of Object.values(current.endpoints)) {
      if (ep.sshPid) sshPids.push(ep.sshPid);
      if (ep.controlSocketPath) sockets.push(ep.controlSocketPath);
    }
    const nextEndpoints = preserveEndpoints
      ? Object.fromEntries(
          Object.entries(current.endpoints).map(([k, v]) => [
            k,
            { ...v, sshPid: null, controlSocketPath: null, appliedGeneration: 0, status: 'starting' as const },
          ])
        )
      : {};
    return {
      next: {
        ...current,
        stopRequestedAt: stopIso,
        endpoints: nextEndpoints,
        updatedAt: stopIso,
      },
      result: { prevDaemon, sshPids, sockets },
    };
  });

  const terminatedSshPids: number[] = [];
  for (const spid of snapshot.sshPids) {
    if (isPidAliveFn(spid) && tryKillPid(spid, 'SIGTERM')) {
      terminatedSshPids.push(spid);
    }
  }
  for (const sock of snapshot.sockets) {
    safeUnlinkSocket(sock);
  }

  const clearDaemonPid = async (pid: number | null) => {
    await store.mutateTunnelState((current) => ({
      next: {
        ...current,
        daemon: current.daemon?.pid === pid ? null : current.daemon,
        updatedAt: new Date(nowFn()).toISOString(),
      },
      result: undefined,
    }));
  };

  const daemonPid = snapshot.prevDaemon?.pid ?? null;
  if (!daemonPid || !isPidAliveFn(daemonPid)) {
    await clearDaemonPid(daemonPid);
    return { stopped: true, alreadyStopped: true, previousPid: daemonPid, terminatedSshPids };
  }

  const waitDead = async (ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end && isPidAliveFn(daemonPid)) await sleepMs(100);
  };
  await waitDead(timeoutMs);
  if (isPidAliveFn(daemonPid)) {
    tryKillPid(daemonPid, 'SIGTERM');
    await waitDead(1_200);
  }
  if (isPidAliveFn(daemonPid)) {
    tryKillPid(daemonPid, 'SIGKILL');
    await sleepMs(100);
  }

  const stillAlive = isPidAliveFn(daemonPid);
  if (!stillAlive) await clearDaemonPid(daemonPid);
  return { stopped: !stillAlive, alreadyStopped: false, previousPid: daemonPid, terminatedSshPids };
}

export async function ensureTunnelDaemon(options: {
  store: PluginStore;
  colabRunScriptPath: string;
  pluginVersion?: string;
  force?: boolean;
  nowFn?: () => number;
  isPidAliveFn?: (pid: number) => boolean;
  spawnFn?: typeof spawn;
}): Promise<EnsureTunnelDaemonResult> {
  if (!options.force && process.env.AGY_COLAB_DISABLE_TUNNEL_DAEMON === '1') {
    return { started: false, alreadyRunning: false, pid: null, reason: 'disabled_by_env' };
  }
  const { store, colabRunScriptPath } = options;
  if (!colabRunScriptPath || !fs.existsSync(colabRunScriptPath)) {
    return { started: false, alreadyRunning: false, pid: null, reason: 'script_missing', error: `missing: ${colabRunScriptPath}` };
  }

  const nowFn = options.nowFn ?? (() => Date.now());
  const isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
  const spawnFn = options.spawnFn ?? spawn;

  return store.withTunnelSpawnLock(async () => {
    const status = await getTunnelDaemonStatus(store, { nowFn, isPidAliveFn });
    const verMismatch = Boolean(options.pluginVersion && status.pluginVersion && status.pluginVersion !== options.pluginVersion);
    if (status.running && !verMismatch && !options.force) {
      return { started: false, alreadyRunning: true, pid: status.pid, reason: 'already_running' };
    }
    if (status.pid && isPidAliveFn(status.pid)) {
      await stopTunnelDaemon({ store, timeoutMs: 2_000, preserveEndpoints: true, nowFn, isPidAliveFn }).catch(() => {});
    }
    try {
      const child = spawnFn(
        process.execPath,
        [colabRunScriptPath, 'tunnel', '--daemon', '--data-dir', store.dataDir],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          shell: false,
          env: { ...process.env, AGY_COLAB_DATA_DIR: store.dataDir, AGY_COLAB_TUNNEL_DAEMON: '1' },
        }
      );
      child.unref();
      const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null;
      if (pid) {
        const nowIso = new Date(nowFn()).toISOString();
        await store.mutateTunnelState((current) => ({
          next: {
            ...current,
            stopRequestedAt: null,
            daemon: {
              pid,
              instanceId: `${SPAWN_PLACEHOLDER_PREFIX}${pid}-${Date.now().toString(36)}`,
              startedAt: nowIso,
              updatedAt: nowIso,
              ...(options.pluginVersion ? { pluginVersion: options.pluginVersion } : {}),
              platform: process.platform,
            },
            updatedAt: nowIso,
          },
          result: undefined,
        }));
      }
      return { started: true, alreadyRunning: false, pid, reason: 'spawned' };
    } catch (err) {
      return {
        started: false,
        alreadyRunning: false,
        pid: null,
        reason: 'spawn_failed',
        error: scrubSecretsFromText(err instanceof Error ? err.message : String(err)),
      };
    }
  });
}

// ---- Daemon Runtime Loop (Manages Multi-Endpoint OpenSSH Tunnels) ----

interface ManagedEndpointProcess {
  endpoint: string;
  child: ChildProcess | null;
  ports: TunnelPortMapping[];
  appliedGeneration: number;
  controlSocketPath: string | null;
  stderrBuf: string;
  reconnectCount: number;
  nextReconnectAtMs: number;
  permanentError: boolean;
  stopping: boolean;
}

function classifySshExitError(exitCode: number | null, stderrText: string): {
  message: string;
  permanent: boolean;
} {
  const clean = scrubSecretsFromText(stderrText || '').trim();
  if (exitCode === SSH_PROXY_SLOT_BUSY_EXIT_CODE || /\b429\b|already-active-session/i.test(clean)) {
    return { message: 'HTTP 429 already-active-session（Colab SSH 单槽位占用，传 force=true 强制接管）', permanent: true };
  }
  if (/address already in use|could not request local forwarding|bind\s*\[?127\.0\.0\.1/i.test(clean)) {
    return { message: `本机端口占用: ${clean.slice(0, 160)}`, permanent: true };
  }
  if (/permission denied|publickey|unprotected private key/i.test(clean)) {
    return { message: `SSH 密钥认证失败: ${clean.slice(0, 160)}`, permanent: true };
  }
  return { message: clean ? clean.slice(0, 200) : `SSH 退出 (code=${exitCode ?? 'signal'})`, permanent: false };
}

function samePortMapping(a: TunnelPortMapping, b: TunnelPortMapping): boolean {
  return a.localPort === b.localPort && a.remotePort === b.remotePort;
}

export interface RunTunnelDaemonLoopOptions {
  store: PluginStore;
  colabRunScriptPath: string;
  pluginVersion?: string;
  tickIntervalMs?: number;
  idleExitTicks?: number;
  readyTimeoutMs?: number;
  platform?: NodeJS.Platform;
  sshBinary?: string;
  nowFn?: () => number;
  isPidAliveFn?: (pid: number) => boolean;
  spawnFn?: typeof spawn;
  execControlFn?: (sshBin: string, args: string[]) => boolean;
  probeLocalPortFn?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  maxTicks?: number;
}

export async function runTunnelDaemonLoop(options: RunTunnelDaemonLoopOptions): Promise<{
  exitReason: string;
  ticks: number;
}> {
  const { store, colabRunScriptPath } = options;
  const platform = options.platform ?? process.platform;
  const tickIntervalMs = Math.max(50, options.tickIntervalMs ?? DEFAULT_TUNNEL_TICK_MS);
  const idleExitTicks = Math.max(1, options.idleExitTicks ?? DEFAULT_TUNNEL_IDLE_EXIT_TICKS);
  const nowFn = options.nowFn ?? (() => Date.now());
  const isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
  const spawnFn = options.spawnFn ?? spawn;
  const probeLocalPortFn = options.probeLocalPortFn ?? probeTcpPort;
  const execControlFn =
    options.execControlFn ??
    ((bin: string, args: string[]) => {
      try {
        execFileSync(bin, args, { stdio: 'ignore', timeout: 5_000 });
        return true;
      } catch {
        return false;
      }
    });

  const sshBinary = options.sshBinary ?? resolveSshBinary(process.env, platform);
  const instanceId = `tunnel-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const startedIso = new Date(nowFn()).toISOString();

  // Claim singleton daemon ownership
  const claimed = await store.mutateTunnelState((current) => {
    const existing = current.daemon;
    if (
      existing &&
      existing.pid !== process.pid &&
      isPidAliveFn(existing.pid) &&
      !isSpawnPlaceholder(existing, existing.pid) &&
      !isStopRequestedAfterStart(current, existing)
    ) {
      const updMs = parseIsoMs(existing.updatedAt);
      if (updMs !== null && nowFn() - updMs < TUNNEL_DAEMON_STALE_MS) {
        return { next: current, result: false };
      }
    }
    return {
      next: {
        ...current,
        stopRequestedAt: null,
        daemon: {
          pid: process.pid,
          instanceId,
          startedAt: startedIso,
          updatedAt: startedIso,
          ...(options.pluginVersion ? { pluginVersion: options.pluginVersion } : {}),
          platform,
        },
        updatedAt: startedIso,
      },
      result: true,
    };
  });

  if (!claimed) {
    return { exitReason: 'another_daemon_active', ticks: 0 };
  }

  const managed = new Map<string, ManagedEndpointProcess>();
  let stopSignalReason: string | null = null;
  let ticks = 0;
  let idleTicks = 0;
  let lastHeartbeatMs = nowFn();

  const onSigTerm = () => {
    stopSignalReason = 'signal_SIGTERM';
  };
  const onSigInt = () => {
    stopSignalReason = 'signal_SIGINT';
  };
  process.once('SIGTERM', onSigTerm);
  process.once('SIGINT', onSigInt);

  const keypair = ensureIsolatedSshKeypair(store.dataDir, { platform });

  const patchEndpointState = async (
    endpoint: string,
    patch: Partial<PersistedTunnelEndpointState> | null
  ) => {
    const nowIso = new Date(nowFn()).toISOString();
    await store.mutateTunnelState((current) => {
      const existing = current.endpoints[endpoint];
      if (!existing) return { next: current, result: undefined };
      const nextEndpoints = { ...current.endpoints };
      if (patch === null) {
        delete nextEndpoints[endpoint];
      } else {
        nextEndpoints[endpoint] = { ...existing, ...patch, updatedAt: nowIso };
      }
      return {
        next: { ...current, endpoints: nextEndpoints, updatedAt: nowIso },
        result: undefined,
      };
    });
  };

  const stopManagedProcess = (proc: ManagedEndpointProcess) => {
    proc.stopping = true;
    const child = proc.child;
    proc.child = null;
    if (child && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    safeUnlinkSocket(proc.controlSocketPath);
  };

  const spawnEndpointSsh = async (
    endpoint: string,
    desired: PersistedTunnelEndpointState,
    proc: ManagedEndpointProcess
  ) => {
    if (!sshBinary) {
      proc.permanentError = true;
      proc.appliedGeneration = desired.desiredGeneration;
      await patchEndpointState(endpoint, {
        status: 'error',
        sshPid: null,
        appliedGeneration: desired.desiredGeneration,
        lastError: '未找到系统 OpenSSH (ssh) 可执行文件，请先安装 OpenSSH Client',
      });
      return;
    }

    if (proc.child) stopManagedProcess(proc);

    const controlSocketPath = buildControlSocketPath(endpoint, platform);
    if (controlSocketPath) {
      fs.mkdirSync(path.dirname(controlSocketPath), { recursive: true, mode: 0o700 });
      safeUnlinkSocket(controlSocketPath);
    }

    const sshArgs = buildSshForwardArgs({
      keyPath: keypair.privateKeyPath,
      proxyCommand: buildSshProxyCommand({
        nodePath: process.execPath,
        colabRunScriptPath,
        endpoint,
        dataDir: store.dataDir,
        platform,
      }),
      ports: desired.ports,
      controlSocketPath,
      platform,
    });

    proc.stopping = false;
    proc.stderrBuf = '';
    proc.permanentError = false;
    proc.ports = desired.ports.map((p) => ({ ...p }));
    proc.controlSocketPath = controlSocketPath;

    const child = spawnFn(sshBinary, sshArgs, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    proc.child = child;
    const childPid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null;

    child.stderr?.on('data', (chunk: Buffer | string) => {
      proc.stderrBuf = (proc.stderrBuf + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))).slice(-2_000);
    });

    let exitedEarly = false;

    child.once('exit', (code) => {
      if (proc.child !== child) return;
      exitedEarly = true;
      proc.child = null;
      safeUnlinkSocket(proc.controlSocketPath);
      if (proc.stopping) return;
      const classified = classifySshExitError(code, proc.stderrBuf);
      proc.permanentError = classified.permanent;
      if (!classified.permanent) {
        proc.reconnectCount += 1;
        proc.nextReconnectAtMs = nowFn() + Math.min(30_000, 1_000 * 2 ** Math.min(proc.reconnectCount - 1, 5));
      }
      void patchEndpointState(endpoint, {
        status: classified.permanent ? 'error' : 'reconnecting',
        sshPid: null,
        appliedGeneration: desired.desiredGeneration,
        reconnectCount: proc.reconnectCount,
        lastError: classified.message,
      }).catch(() => {});
    });

    child.once('error', (err) => {
      if (proc.child !== child) return;
      exitedEarly = true;
      proc.child = null;
      proc.permanentError = true;
      void patchEndpointState(endpoint, {
        status: 'error',
        sshPid: null,
        appliedGeneration: desired.desiredGeneration,
        lastError: `启动 ssh 进程失败: ${scrubSecretsFromText(err instanceof Error ? err.message : String(err))}`,
      }).catch(() => {});
    });

    await patchEndpointState(endpoint, {
      status: 'starting',
      sshPid: childPid,
      controlSocketPath,
      lastError: null,
    });

    const firstPort = desired.ports[0]?.localPort;
    const readyDeadline = Date.now() + Math.max(100, options.readyTimeoutMs ?? 10_000);
    let boundOk = !firstPort;
    while (!boundOk && Date.now() < readyDeadline && !exitedEarly && proc.child === child && !stopSignalReason) {
      if (await probeLocalPortFn('127.0.0.1', firstPort!, 200).catch(() => false)) {
        boundOk = true;
        break;
      }
      await sleepMs(150);
    }

    proc.appliedGeneration = desired.desiredGeneration;
    if (exitedEarly || proc.child !== child) return;

    if (boundOk) {
      proc.reconnectCount = 0;
      await patchEndpointState(endpoint, {
        status: 'active',
        sshPid: childPid,
        controlSocketPath,
        appliedGeneration: desired.desiredGeneration,
        reconnectCount: 0,
        lastConnectedAt: new Date(nowFn()).toISOString(),
        lastError: null,
      });
    } else {
      const errMsg = scrubSecretsFromText(
        proc.stderrBuf.trim() || `SSH 隧道建立超时（127.0.0.1:${firstPort} 尚未就绪）`
      ).slice(0, 220);
      stopManagedProcess(proc);
      proc.reconnectCount += 1;
      proc.nextReconnectAtMs = nowFn() + Math.min(15_000, 1_000 * 2 ** Math.min(proc.reconnectCount - 1, 4));
      await patchEndpointState(endpoint, {
        status: 'reconnecting',
        sshPid: null,
        appliedGeneration: desired.desiredGeneration,
        reconnectCount: proc.reconnectCount,
        lastError: errMsg,
      });
    }
  };

  const tryHotUpdateControlMaster = async (
    endpoint: string,
    desired: PersistedTunnelEndpointState,
    proc: ManagedEndpointProcess
  ): Promise<boolean> => {
    if (
      platform === 'win32' ||
      !sshBinary ||
      !proc.child ||
      !proc.controlSocketPath ||
      !fs.existsSync(proc.controlSocketPath)
    ) {
      return false;
    }

    const ops: Array<['cancel' | 'forward', TunnelPortMapping[]]> = [
      ['cancel', proc.ports.filter((op) => !desired.ports.some((np) => samePortMapping(op, np)))],
      ['forward', desired.ports.filter((np) => !proc.ports.some((op) => samePortMapping(op, np)))],
    ];
    for (const [op, list] of ops) {
      for (const m of list) {
        if (
          !execControlFn(sshBinary, [
            '-S',
            proc.controlSocketPath,
            '-O',
            op,
            '-L',
            `127.0.0.1:${m.localPort}:127.0.0.1:${m.remotePort}`,
            'root@colab',
          ])
        ) {
          return false;
        }
      }
    }

    proc.ports = desired.ports.map((p) => ({ ...p }));
    proc.appliedGeneration = desired.desiredGeneration;
    await patchEndpointState(endpoint, {
      status: 'active',
      appliedGeneration: desired.desiredGeneration,
      lastError: null,
    });
    return true;
  };

  let exitReason = 'stopped';
  try {
    while (!stopSignalReason) {
      ticks += 1;
      const state = await store.readTunnelState();

      if (isStopRequestedAfterStart(state, state.daemon)) {
        exitReason = 'stop_requested';
        break;
      }
      if (state.daemon && state.daemon.instanceId !== instanceId && state.daemon.pid !== process.pid) {
        exitReason = 'superseded';
        break;
      }

      // 1. Tear down endpoints removed from tunnels.json or emptied
      for (const [ep, proc] of Array.from(managed.entries())) {
        const desired = state.endpoints[ep];
        if (!desired || desired.ports.length === 0) {
          stopManagedProcess(proc);
          managed.delete(ep);
          if (desired && desired.ports.length === 0) {
            await patchEndpointState(ep, null);
          }
        }
      }

      // 2. Reconcile active endpoints
      const desiredEntries = Object.values(state.endpoints).filter((e) => e.ports.length > 0);
      for (const desired of desiredEntries) {
        let proc = managed.get(desired.endpoint);
        if (!proc) {
          proc = {
            endpoint: desired.endpoint,
            child: null,
            ports: [],
            appliedGeneration: -1,
            controlSocketPath: null,
            stderrBuf: '',
            reconnectCount: 0,
            nextReconnectAtMs: 0,
            permanentError: false,
            stopping: false,
          };
          managed.set(desired.endpoint, proc);
        }

        const genChanged = desired.desiredGeneration !== proc.appliedGeneration;
        if (genChanged) {
          proc.permanentError = false;
          proc.nextReconnectAtMs = 0;
          if (proc.child && (await tryHotUpdateControlMaster(desired.endpoint, desired, proc))) {
            continue;
          }
          await spawnEndpointSsh(desired.endpoint, desired, proc);
          continue;
        }

        // Auto-reconnect if SSH dropped unexpectedly
        if (!proc.child && !proc.permanentError && nowFn() >= proc.nextReconnectAtMs) {
          await spawnEndpointSsh(desired.endpoint, desired, proc);
        }
      }

      // 3. Auto-exit cleanly when zero endpoints remain
      if (desiredEntries.length === 0 && managed.size === 0) {
        idleTicks += 1;
        if (idleTicks >= idleExitTicks) {
          exitReason = 'idle_no_tunnels';
          break;
        }
      } else {
        idleTicks = 0;
      }

      // 4. Refresh daemon heartbeat
      const curMs = nowFn();
      if (curMs - lastHeartbeatMs >= 10_000) {
        lastHeartbeatMs = curMs;
        const iso = new Date(curMs).toISOString();
        await store.mutateTunnelState((current) => {
          if (!current.daemon || current.daemon.instanceId !== instanceId) {
            return { next: current, result: undefined };
          }
          return {
            next: {
              ...current,
              daemon: { ...current.daemon, updatedAt: iso },
              updatedAt: iso,
            },
            result: undefined,
          };
        });
      }

      if (typeof options.maxTicks === 'number' && ticks >= options.maxTicks) {
        exitReason = 'max_ticks';
        break;
      }

      await sleepMs(tickIntervalMs);
    }

    if (stopSignalReason) {
      exitReason = stopSignalReason;
    }
  } finally {
    process.removeListener('SIGTERM', onSigTerm);
    process.removeListener('SIGINT', onSigInt);
    for (const proc of managed.values()) {
      stopManagedProcess(proc);
    }
    managed.clear();
    await store
      .mutateTunnelState((current) => {
        if (current.daemon?.instanceId !== instanceId) {
          return { next: current, result: undefined };
        }
        return {
          next: {
            ...current,
            daemon: null,
            updatedAt: new Date(nowFn()).toISOString(),
          },
          result: undefined,
        };
      })
      .catch(() => {});
  }

  return { exitReason, ticks };
}

// ---- High-Level Orchestration APIs (Shared by MCP, App UI & CLI) ----

export interface TunnelActionContext {
  store: PluginStore;
  executor?: Pick<RuntimeExecutor, 'exec' | 'resolveRuntimeTarget'>;
  colabRunScriptPath: string;
  pluginVersion?: string;
  probeLocalPortFn?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  ensureDaemonFn?: typeof ensureTunnelDaemon;
  waitReadyMs?: number;
  skipRemoteProbe?: boolean;
  sshBinaryOverride?: string | null;
}

export async function openTunnelPorts(
  ctx: TunnelActionContext,
  input: {
    endpoint: string;
    ports: readonly TunnelPortInput[];
    force?: boolean;
  }
): Promise<TunnelOperationResult> {
  const endpoint = input.endpoint.trim();
  if (!endpoint) {
    throw new Error('endpoint 不能为空');
  }
  const requested = parseTunnelPortSpecs(input.ports);
  const sshBin =
    ctx.sshBinaryOverride !== undefined ? ctx.sshBinaryOverride : resolveSshBinary();
  if (!sshBin) {
    throw new Error('本机未检测到系统 OpenSSH 客户端 (ssh)，请先安装 OpenSSH Client');
  }

  const probeLocal = ctx.probeLocalPortFn ?? probeTcpPort;
  const currentState = await ctx.store.readTunnelState();
  const existingForEp = currentState.endpoints[endpoint];
  const ownedLocalPorts = new Set((existingForEp?.ports || []).map((p) => p.localPort));

  for (const [otherEp, otherState] of Object.entries(currentState.endpoints)) {
    if (otherEp === endpoint) continue;
    const conflict = requested.find((rp) => otherState.ports.some((op) => op.localPort === rp.localPort));
    if (conflict) {
      throw new Error(`本机端口 127.0.0.1:${conflict.localPort} 已被另一张卡 ${otherEp} 占用`);
    }
  }

  for (const rp of requested) {
    if (ownedLocalPorts.has(rp.localPort)) continue;
    if (await probeLocal('127.0.0.1', rp.localPort, 200).catch(() => false)) {
      throw new Error(`本机端口 127.0.0.1:${rp.localPort} 已被其他本地进程占用，请改用其他 localPort`);
    }
  }

  const keypair = ensureIsolatedSshKeypair(ctx.store.dataDir);
  let accountId = existingForEp?.accountId || '';
  let probeRes: TunnelRemoteProbeResult | null = null;
  if (ctx.executor && !ctx.skipRemoteProbe) {
    const target = await ctx.executor.resolveRuntimeTarget(endpoint);
    accountId = target.accountId;
    probeRes = await authorizeTunnelKeyAndProbePorts(
      ctx.executor,
      endpoint,
      keypair.publicKeyLine,
      requested.map((p) => p.remotePort),
      { force: input.force }
    );
    if (!probeRes.sshdListening) {
      throw new Error(`容器 ${endpoint} 内部 127.0.0.1:2222 (sshd) 未监听`);
    }
  } else if (!accountId) {
    accountId = (await ctx.store.getRuntimeSession(endpoint).catch(() => null))?.accountId || '';
  }

  // Atomically merge desired ports into tunnels.json
  const nowIso = new Date().toISOString();
  const { mergedEntry, desiredGeneration } = await ctx.store.mutateTunnelState((current) => {
    const prev = current.endpoints[endpoint];
    const mergedMap = new Map<number, TunnelPortMapping>();
    for (const p of prev?.ports || []) {
      mergedMap.set(p.remotePort, p);
    }
    for (const req of requested) {
      // Remove any previous mapping using the same localPort for a different remotePort
      for (const [rpKey, val] of mergedMap.entries()) {
        if (val.localPort === req.localPort && rpKey !== req.remotePort) {
          mergedMap.delete(rpKey);
        }
      }
      mergedMap.set(req.remotePort, req);
    }
    const mergedPorts = Array.from(mergedMap.values());
    if (mergedPorts.length > MAX_PORTS_PER_ENDPOINT) {
      throw new Error(`单张卡最多同时转发 ${MAX_PORTS_PER_ENDPOINT} 个端口`);
    }
    const nextGen = (prev?.desiredGeneration ?? 0) + 1;
    const remoteListening: Record<string, boolean> = { ...(prev?.remoteListening || {}) };
    if (probeRes) {
      for (const [k, v] of Object.entries(probeRes.listening)) {
        remoteListening[String(k)] = v;
      }
    }
    const nextEntry: PersistedTunnelEndpointState = {
      endpoint,
      accountId: accountId || prev?.accountId || '',
      ports: mergedPorts,
      status: 'starting',
      sshPid: prev?.sshPid ?? null,
      controlSocketPath: prev?.controlSocketPath ?? null,
      desiredGeneration: nextGen,
      appliedGeneration: prev?.appliedGeneration ?? 0,
      reconnectCount: 0,
      lastConnectedAt: prev?.lastConnectedAt ?? null,
      lastError: null,
      ...(Object.keys(remoteListening).length > 0 ? { remoteListening } : {}),
      updatedAt: nowIso,
    };
    return {
      next: {
        ...current,
        stopRequestedAt: null,
        endpoints: {
          ...current.endpoints,
          [endpoint]: nextEntry,
        },
        updatedAt: nowIso,
      },
      result: { mergedEntry: nextEntry, desiredGeneration: nextGen },
    };
  });

  // Ensure singleton tunnel daemon is running
  const ensureFn = ctx.ensureDaemonFn ?? ensureTunnelDaemon;
  const daemonRes = await ensureFn({
    store: ctx.store,
    colabRunScriptPath: ctx.colabRunScriptPath,
    pluginVersion: ctx.pluginVersion,
  });
  if (!daemonRes.started && !daemonRes.alreadyRunning) {
    throw new Error(`无法拉起后台 SSH 隧道守护进程 (${daemonRes.reason}): ${daemonRes.error || ''}`);
  }

  // Wait for daemon to apply this generation
  const waitMs = Math.max(0, ctx.waitReadyMs ?? 12_000);
  const deadline = Date.now() + waitMs;
  let latestEntry: PersistedTunnelEndpointState = mergedEntry;
  while (Date.now() < deadline) {
    const st = await ctx.store.readTunnelState();
    const cur = st.endpoints[endpoint];
    if (cur) {
      latestEntry = cur;
      if (
        cur.appliedGeneration >= desiredGeneration &&
        (cur.status === 'active' || cur.status === 'error' || cur.status === 'reconnecting')
      ) {
        break;
      }
    }
    await sleepMs(150);
  }

  const daemonStatus = await getTunnelDaemonStatus(ctx.store);
  const view = formatEndpointTunnelView(latestEntry);
  const ok = latestEntry.status === 'active';
  const portSummary = formatPortListText(view.ports);

  return {
    ok,
    action: 'open',
    endpoint,
    status: latestEntry.status,
    ports: view.ports,
    daemonRunning: daemonStatus.running,
    daemonPid: daemonStatus.pid,
    ...(probeRes ? { sshdListening: probeRes.sshdListening, forceClearedCount: probeRes.forceClearedCount } : {}),
    message: ok
      ? `已开启 ${endpoint} 本地端口转发: ${portSummary}`
      : `端口转发 [${latestEntry.status}] (${endpoint}): ${latestEntry.lastError || '连接中，请稍后 list 查看'}`,
    ...(latestEntry.lastError ? { error: latestEntry.lastError } : {}),
  };
}

function formatPortListText(ports: readonly TunnelPortPublicView[]): string {
  return ports
    .map(
      (p) =>
        `${p.url}->:${p.remotePort}${p.label ? ` (${p.label})` : ''}${
          p.remoteListening === false ? ' [远端未监听]' : p.remoteListening === true ? ' [远端就绪]' : ''
        }`
    )
    .join(', ');
}

export async function closeTunnelPorts(
  store: PluginStore,
  input: {
    endpoint: string;
    ports?: readonly TunnelPortInput[];
    waitMs?: number;
  }
): Promise<TunnelOperationResult> {
  const endpoint = input.endpoint.trim();
  if (!endpoint) throw new Error('endpoint 不能为空');

  const removeSet =
    input.ports && input.ports.length > 0
      ? new Set(parseTunnelPortSpecs(input.ports).flatMap((p) => [p.localPort, p.remotePort]))
      : null;

  const nowIso = new Date().toISOString();
  const m = await store.mutateTunnelState((current) => {
    const existing = current.endpoints[endpoint];
    if (!existing) {
      return {
        next: current,
        result: { existed: false, remainingPorts: [] as TunnelPortMapping[], oldSshPid: null as number | null, oldSock: null as string | null, nextGen: 0 },
      };
    }
    const remainingPorts = removeSet
      ? existing.ports.filter((p) => !removeSet.has(p.localPort) && !removeSet.has(p.remotePort))
      : [];
    const nextEndpoints = { ...current.endpoints };
    const nextGen = existing.desiredGeneration + 1;
    if (remainingPorts.length === 0) {
      delete nextEndpoints[endpoint];
    } else {
      nextEndpoints[endpoint] = { ...existing, ports: remainingPorts, desiredGeneration: nextGen, updatedAt: nowIso };
    }
    return {
      next: { ...current, endpoints: nextEndpoints, updatedAt: nowIso },
      result: { existed: true, remainingPorts, oldSshPid: existing.sshPid, oldSock: existing.controlSocketPath, nextGen },
    };
  });

  const daemonStatus = await getTunnelDaemonStatus(store);
  if (!m.existed) {
    return {
      ok: true,
      action: 'close',
      endpoint,
      status: 'stopped',
      ports: [],
      daemonRunning: daemonStatus.running,
      daemonPid: daemonStatus.pid,
      message: `${endpoint} 当前没有活跃端口转发`,
    };
  }

  if (!daemonStatus.running) {
    if (m.remainingPorts.length === 0 && m.oldSshPid) {
      tryKillPid(m.oldSshPid, 'SIGTERM');
      safeUnlinkSocket(m.oldSock);
    }
  } else {
    const deadline = Date.now() + Math.max(0, input.waitMs ?? 2_000);
    while (Date.now() < deadline) {
      const cur = (await store.readTunnelState()).endpoints[endpoint];
      if (m.remainingPorts.length === 0 ? !cur && (!m.oldSshPid || !isPidAlive(m.oldSshPid)) : cur && cur.appliedGeneration >= m.nextGen) {
        break;
      }
      await sleepMs(100);
    }
  }

  const finalEp = (await store.readTunnelState()).endpoints[endpoint];
  const view = finalEp ? formatEndpointTunnelView(finalEp) : null;
  return {
    ok: true,
    action: 'close',
    endpoint,
    status: view ? view.status : 'stopped',
    ports: view ? view.ports : [],
    daemonRunning: daemonStatus.running,
    daemonPid: daemonStatus.pid,
    message:
      m.remainingPorts.length === 0
        ? `已关闭 ${endpoint} 全部端口转发`
        : `已更新 ${endpoint} 端口转发，剩余 ${m.remainingPorts.length} 个`,
  };
}

export async function closeTunnelEndpoint(store: PluginStore, endpoint: string): Promise<void> {
  const cleanEp = endpoint.trim();
  if (!cleanEp) return;
  await closeTunnelPorts(store, { endpoint: cleanEp, waitMs: 1_000 }).catch(() => {});
}

export async function listTunnels(
  store: PluginStore,
  endpoint?: string
): Promise<TunnelOperationResult> {
  const status = await getTunnelDaemonStatus(store);
  const cleanEp = endpoint?.trim();
  const endpoints = cleanEp ? status.endpoints.filter((e) => e.endpoint === cleanEp) : status.endpoints;
  const message =
    endpoints.length === 0
      ? cleanEp
        ? `${cleanEp} 当前无活跃端口转发`
        : '当前无活跃本地端口转发'
      : endpoints
          .map((ep) => `[${ep.endpoint}] (${ep.status}${ep.lastError ? `: ${ep.lastError}` : ''}) ${formatPortListText(ep.ports)}`)
          .join('\n');

  return {
    ok: true,
    action: 'list',
    ...(cleanEp ? { endpoint: cleanEp } : {}),
    ...(cleanEp && endpoints[0] ? { status: endpoints[0].status, ports: endpoints[0].ports } : {}),
    endpoints,
    daemonRunning: status.running,
    daemonPid: status.pid,
    message,
  };
}
