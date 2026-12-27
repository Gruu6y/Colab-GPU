import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const colabRunEntry = path.join(repoRoot, 'dist', 'colab-run.mjs');

let sharedBuildDir = '';
let sharedMods = null;

async function loadModules() {
  if (sharedMods) return sharedMods;
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-tunnel-build-'));
  const entries = {
    tunnelMod: path.join(repoRoot, 'src', 'server', 'colab', 'tunnel.ts'),
    storeMod: path.join(repoRoot, 'src', 'server', 'state', 'store.ts'),
    dashboardMod: path.join(repoRoot, 'src', 'server', 'tools', 'dashboard.ts'),
  };

  const outFiles = {};
  for (const [key, entry] of Object.entries(entries)) {
    const outfile = path.join(sharedBuildDir, `${key}.mjs`);
    esbuild.buildSync({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile,
    });
    outFiles[key] = outfile;
  }

  const loaded = {};
  await Promise.all(
    Object.entries(outFiles).map(async ([key, outfile]) => {
      loaded[key] = await import(pathToFileURL(outfile).href);
    })
  );
  sharedMods = loaded;
  return sharedMods;
}

test.after(() => {
  if (sharedBuildDir && fs.existsSync(sharedBuildDir)) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- Minimal RFC 6455 Binary WebSocket Test Server (zero extra deps) ----

function encodeServerWsBinaryFrame(payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (buf.length < 126) {
    header = Buffer.from([0x82, buf.length]);
  } else if (buf.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x82;
    header[1] = 126;
    header.writeUInt16BE(buf.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x82;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(buf.length), 2);
  }
  return Buffer.concat([header, buf]);
}

function encodeServerWsCloseFrame(code = 1000) {
  const buf = Buffer.alloc(4);
  buf[0] = 0x88;
  buf[1] = 2;
  buf.writeUInt16BE(code, 2);
  return buf;
}

function createClientWsFrameParser(onFrame) {
  let acc = Buffer.alloc(0);
  return (chunk) => {
    acc = Buffer.concat([acc, chunk]);
    while (acc.length >= 2) {
      const b0 = acc[0];
      const b1 = acc[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (acc.length < offset + 2) return;
        len = acc.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (acc.length < offset + 8) return;
        len = Number(acc.readBigUInt64BE(offset));
        offset += 8;
      }
      const maskLen = masked ? 4 : 0;
      if (acc.length < offset + maskLen + len) return;
      const maskKey = masked ? acc.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(acc.subarray(offset, offset + len));
      if (maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= maskKey[i % 4];
        }
      }
      acc = acc.subarray(offset + len);
      onFrame(opcode, payload);
    }
  };
}

async function startMockColabSshWsServer(handler) {
  const requests = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    requests.push({
      url: req.url,
      headers: { ...req.headers },
    });
    const decision = handler(req, requests.length);
    if (decision && decision.rejectStatus) {
      const status = decision.rejectStatus;
      const reason = decision.rejectReason || 'Error';
      const body = decision.rejectBody || reason;
      socket.write(
        `HTTP/1.1 ${status} ${reason}\r\n` +
          `Content-Type: text/plain\r\n` +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          `Connection: close\r\n\r\n${body}`
      );
      socket.end();
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const parse = createClientWsFrameParser((opcode, payload) => {
      if (opcode === 0x8) {
        socket.write(encodeServerWsCloseFrame(1000));
        socket.end();
        return;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (decision?.onClientMessage) {
          decision.onClientMessage(payload, (replyBuf) => {
            socket.write(encodeServerWsBinaryFrame(replyBuf));
          });
        } else {
          socket.write(encodeServerWsBinaryFrame(Buffer.concat([Buffer.from('ECHO:'), payload])));
        }
      }
    });
    socket.on('data', parse);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function createFakeSshChild(pid = 42001) {
  const child = new EventEmitter();
  child.pid = pid;
  child.killed = false;
  child.stderr = new PassThrough();
  child.kill = () => {
    if (!child.killed) {
      child.killed = true;
      queueMicrotask(() => child.emit('exit', 0, 'SIGTERM'));
    }
    return true;
  };
  child.unref = () => {};
  return child;
}

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parseTunnelPortSpecs validates numbers, strings, objects, labels, and rejects collisions', async () => {
  const { tunnelMod } = await loadModules();

  const parsed = tunnelMod.parseTunnelPortSpecs([
    8000,
    '18188:8188',
    '6006@MyTB',
    { remotePort: 7860, localPort: 17860, label: 'WebUI' },
  ]);

  assert.deepEqual(parsed, [
    { remotePort: 8000, localPort: 8000, label: 'vLLM / API' },
    { remotePort: 8188, localPort: 18188, label: 'ComfyUI' },
    { remotePort: 6006, localPort: 6006, label: 'MyTB' },
    { remotePort: 7860, localPort: 17860, label: 'WebUI' },
  ]);

  assert.throws(() => tunnelMod.parseTunnelPortSpecs([]), /至少需要指定/);
  assert.throws(() => tunnelMod.parseTunnelPortSpecs([0]), /无效端口号/);
  assert.throws(() => tunnelMod.parseTunnelPortSpecs([70000]), /无效端口号/);
  assert.throws(() => tunnelMod.parseTunnelPortSpecs(['8000:8001:8002']), /无效端口格式/);
  assert.throws(() => tunnelMod.parseTunnelPortSpecs(['18000:8000', '18000:8001']), /本机端口 127\.0\.0\.1:18000 重复冲突/);
  assert.throws(() => tunnelMod.parseTunnelPortSpecs(['18000:8000', '18001:8000']), /容器端口 8000 重复指定/);

  const tooMany = Array.from({ length: 17 }, (_, i) => 9000 + i);
  assert.throws(() => tunnelMod.parseTunnelPortSpecs(tooMany), /最多同时转发 16 个端口/);
});

test('URL, ControlPath, ProxyCommand, and OpenSSH argv builders enforce loopback & cross-platform quoting', async () => {
  const { tunnelMod } = await loadModules();

  assert.equal(
    tunnelMod.buildColabSshWsUrl('https://8080-gpu-a100.prod.colab.dev/'),
    'wss://8080-gpu-a100.prod.colab.dev/colab/ssh'
  );
  assert.equal(
    tunnelMod.buildColabSshWsUrl('http://127.0.0.1:9999?foo=1#bar'),
    'ws://127.0.0.1:9999/colab/ssh'
  );
  assert.throws(() => tunnelMod.buildColabSshWsUrl(''), /proxyUrl 为空/);
  assert.throws(() => tunnelMod.buildColabSshWsUrl('ftp://example.com'), /不支持的/);

  assert.equal(tunnelMod.buildControlSocketPath('m-s-abc', 'win32'), null);
  const posixSock = tunnelMod.buildControlSocketPath('m-s-abc', 'linux');
  assert.ok(posixSock && posixSock.endsWith('.sock'));
  assert.ok(posixSock.length < 104, `POSIX control socket path must fit sun_path (<104): ${posixSock}`);

  const winProxyCmd = tunnelMod.buildSshProxyCommand({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    colabRunScriptPath: 'C:\\Users\\Alice Smith\\plugin\\dist\\colab-run.mjs',
    endpoint: 'm-s-abc123',
    dataDir: 'C:\\Users\\Alice Smith\\.gemini\\plugin_data\\agy-colab\\',
    platform: 'win32',
  });
  assert.ok(winProxyCmd.startsWith('"C:\\Program Files\\nodejs\\node.exe" '));
  assert.ok(winProxyCmd.includes('"C:\\Users\\Alice Smith\\plugin\\dist\\colab-run.mjs" ssh-proxy --endpoint m-s-abc123'));
  assert.ok(
    winProxyCmd.endsWith('"C:\\Users\\Alice Smith\\.gemini\\plugin_data\\agy-colab\\\\"'),
    'Windows CommandLineToArgvW must double trailing backslash before closing quote'
  );

  const posixProxyCmd = tunnelMod.buildSshProxyCommand({
    nodePath: '/usr/local/bin/node',
    colabRunScriptPath: "/home/u/it's/colab-run.mjs",
    endpoint: 'm-s-abc123',
    dataDir: '/home/u/data',
    platform: 'linux',
  });
  assert.ok(posixProxyCmd.includes(`'/home/u/it'\\''s/colab-run.mjs'`));

  const ports = [
    { remotePort: 8000, localPort: 18000 },
    { remotePort: 8188, localPort: 8188 },
  ];

  const linuxArgs = tunnelMod.buildSshForwardArgs({
    keyPath: '/tmp/id_ed25519',
    proxyCommand: posixProxyCmd,
    ports,
    controlSocketPath: posixSock,
    platform: 'linux',
  });
  assert.ok(linuxArgs.includes('GatewayPorts=no'));
  assert.ok(linuxArgs.includes('IdentitiesOnly=yes'));
  assert.ok(linuxArgs.includes('UserKnownHostsFile=/dev/null'));
  assert.ok(linuxArgs.includes('ControlMaster=yes'));
  assert.ok(linuxArgs.includes(`ControlPath=${posixSock}`));
  assert.ok(linuxArgs.includes('127.0.0.1:18000:127.0.0.1:8000'));
  assert.ok(linuxArgs.includes('127.0.0.1:8188:127.0.0.1:8188'));
  assert.equal(linuxArgs[linuxArgs.length - 1], 'root@colab');

  const winArgs = tunnelMod.buildSshForwardArgs({
    keyPath: 'C:\\data\\ssh\\id_ed25519',
    proxyCommand: winProxyCmd,
    ports,
    controlSocketPath: null,
    platform: 'win32',
  });
  assert.ok(winArgs.includes('UserKnownHostsFile=NUL'));
  assert.ok(winArgs.includes('GatewayPorts=no'));
  assert.ok(!winArgs.some((a) => a.startsWith('ControlMaster=')));
});

test('Isolated Ed25519 OpenSSH keypair generator produces real OpenSSH-valid keys and is idempotent', async () => {
  const { tunnelMod } = await loadModules();
  const dataDir = createTempDir('agy-tunnel-key-');
  try {
    const first = tunnelMod.ensureIsolatedSshKeypair(dataDir);
    assert.ok(fs.existsSync(first.privateKeyPath));
    assert.ok(fs.existsSync(first.publicKeyPath));
    assert.ok(first.publicKeyLine.startsWith('ssh-ed25519 '));
    const pem = fs.readFileSync(first.privateKeyPath, 'utf8');
    assert.ok(pem.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----\n'));
    assert.ok(pem.includes('-----END OPENSSH PRIVATE KEY-----'));

    // Second call must reuse the exact same isolated keypair
    const second = tunnelMod.ensureIsolatedSshKeypair(dataDir);
    assert.equal(second.publicKeyLine, first.publicKeyLine);

    // If host has ssh-keygen, cryptographically validate OpenSSH private key parsing
    try {
      const derived = execFileSync('ssh-keygen', ['-y', '-f', first.privateKeyPath], {
        encoding: 'utf8',
        timeout: 5_000,
      }).trim();
      const expectedKeyOnly = first.publicKeyLine.split(/\s+/).slice(0, 2).join(' ');
      assert.equal(derived.split(/\s+/).slice(0, 2).join(' '), expectedKeyOnly);
    } catch (err) {
      // Only skip ssh-keygen check if binary itself is absent
      if (err && err.code !== 'ENOENT') {
        throw err;
      }
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('authorizeTunnelKeyAndProbePorts executes on companion shell kernel and parses probe payload', async () => {
  const { tunnelMod } = await loadModules();
  const calls = [];
  const mockExecutor = {
    async exec(params) {
      calls.push(params);
      const payload = Buffer.from(
        JSON.stringify({
          keyAuthorized: true,
          sshdListening: true,
          forceClearedCount: 2,
          listening: { '8000': true, '8188': false },
        }),
        'utf8'
      ).toString('base64');
      return {
        ok: true,
        stdout: `ok\n__AGY_TUNNEL_PROBE__:${payload}\n`,
        stderr: '',
      };
    },
  };

  const res = await tunnelMod.authorizeTunnelKeyAndProbePorts(
    mockExecutor,
    'm-s-probe-1',
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest agy-colab-tunnel',
    [8000, 8188],
    { force: true }
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].endpoint, 'm-s-probe-1');
  assert.equal(calls[0].mode, 'shell');
  assert.equal(calls[0].injectHf, false);
  assert.equal(res.keyAuthorized, true);
  assert.equal(res.sshdListening, true);
  assert.equal(res.forceClearedCount, 2);
  assert.deepEqual(res.listening, { 8000: true, 8188: false });

  // Verify probe error scrubs embedded proxy tokens/credentials
  const failExecutor = {
    async exec() {
      return {
        ok: false,
        stdout: '',
        stderr: 'failed via http://alice:supersecretpass@proxy.local:8080',
      };
    },
  };
  await assert.rejects(
    () =>
      tunnelMod.authorizeTunnelKeyAndProbePorts(
        failExecutor,
        'm-s-probe-1',
        'ssh-ed25519 AAAA test',
        [8000]
      ),
    (err) => {
      assert.ok(!String(err.message).includes('supersecretpass'));
      return true;
    }
  );
});

test('runSshProxyBridge pipes binary data over /colab/ssh without Origin, auto-retries 401 preserving early bytes, and maps 429 to exit code 29', async () => {
  const { tunnelMod, storeMod } = await loadModules();
  const dataDir = createTempDir('agy-tunnel-ws-');
  const store = new storeMod.PluginStore(dataDir);

  // Case 1: Normal bidirectional binary pipe + header inspection
  const receivedFrames = [];
  const wsServer1 = await startMockColabSshWsServer((_req) => ({
    onClientMessage(payload, send) {
      receivedFrames.push(payload.toString('utf8'));
      send(Buffer.concat([Buffer.from('SRV:'), payload]));
    },
  }));

  try {
    const stdin1 = new PassThrough();
    const stdout1 = new PassThrough();
    const stderr1 = new PassThrough();
    const outChunks = [];
    stdout1.on('data', (c) => outChunks.push(c));

    const bridgePromise = tunnelMod.runSshProxyBridge({
      store,
      executor: {
        async resolveRuntimeTarget() {
          return {
            endpoint: 'm-s-ws-1',
            accountId: 'acct-1',
            proxyUrl: wsServer1.baseUrl,
            proxyToken: 'tok_secret_case1_xyz',
          };
        },
      },
      endpoint: 'm-s-ws-1',
      stdin: stdin1,
      stdout: stdout1,
      stderr: stderr1,
    });

    stdin1.write(Buffer.from('SSH-2.0-OpenSSH_9.5\r\n'));
    await new Promise((resolve) => {
      const check = () => {
        if (Buffer.concat(outChunks).toString('utf8').includes('SRV:SSH-2.0-OpenSSH_9.5')) {
          resolve();
        } else {
          setTimeout(check, 20);
        }
      };
      check();
    });
    stdin1.end();
    const code1 = await bridgePromise;
    assert.equal(code1, 0);
    assert.equal(wsServer1.requests.length, 1);
    assert.equal(wsServer1.requests[0].url, '/colab/ssh');
    assert.equal(wsServer1.requests[0].headers['origin'], undefined, 'Must NOT send Origin header');
    assert.equal(wsServer1.requests[0].headers['x-colab-runtime-proxy-token'], 'tok_secret_case1_xyz');
    assert.equal(wsServer1.requests[0].headers['x-colab-client-agent'], 'colab-cli');
    assert.deepEqual(receivedFrames, ['SSH-2.0-OpenSSH_9.5\r\n']);
  } finally {
    await wsServer1.close();
  }

  // Case 2: 401 on stale token -> retries with forceRefresh: true & preserves buffered early stdin bytes
  const attempt2Frames = [];
  const wsServer2 = await startMockColabSshWsServer((req) => {
    if (req.headers['x-colab-runtime-proxy-token'] !== 'tok_fresh_2') {
      return { rejectStatus: 401, rejectReason: 'Unauthorized' };
    }
    return {
      onClientMessage(payload, send) {
        attempt2Frames.push(payload.toString('utf8'));
        send(Buffer.concat([Buffer.from('OK2:'), payload]));
      },
    };
  });

  try {
    const stdin2 = new PassThrough();
    const stdout2 = new PassThrough();
    const stderr2 = new PassThrough();
    const out2 = [];
    stdout2.on('data', (c) => out2.push(c));
    const resolveCalls = [];

    const bridgePromise = tunnelMod.runSshProxyBridge({
      store,
      executor: {
        async resolveRuntimeTarget(_ep, opts) {
          resolveCalls.push(Boolean(opts?.forceRefresh));
          return {
            endpoint: 'm-s-ws-2',
            accountId: 'acct-1',
            proxyUrl: wsServer2.baseUrl,
            proxyToken: opts?.forceRefresh ? 'tok_fresh_2' : 'tok_stale_1',
          };
        },
      },
      endpoint: 'm-s-ws-2',
      stdin: stdin2,
      stdout: stdout2,
      stderr: stderr2,
    });

    // Immediately write SSH banner before handshake settles
    stdin2.write(Buffer.from('SSH-2.0-Banner-Early\r\n'));

    await new Promise((resolve) => {
      const check = () => {
        if (Buffer.concat(out2).toString('utf8').includes('OK2:SSH-2.0-Banner-Early')) {
          resolve();
        } else {
          setTimeout(check, 20);
        }
      };
      check();
    });
    stdin2.end();
    const code2 = await bridgePromise;
    assert.equal(code2, 0);
    assert.deepEqual(resolveCalls, [false, true]);
    assert.ok(wsServer2.requests.length >= 2);
    assert.equal(wsServer2.requests[0].headers['x-colab-runtime-proxy-token'], 'tok_stale_1');
    assert.equal(
      wsServer2.requests[wsServer2.requests.length - 1].headers['x-colab-runtime-proxy-token'],
      'tok_fresh_2'
    );
    assert.deepEqual(attempt2Frames, ['SSH-2.0-Banner-Early\r\n']);
  } finally {
    await wsServer2.close();
  }

  // Case 3: HTTP 429 single-slot lock -> exit code 29 & scrub secret token
  const wsServer3 = await startMockColabSshWsServer(() => ({
    rejectStatus: 429,
    rejectReason: 'Too Many Requests',
    rejectBody: 'already-active-session',
  }));

  try {
    const stdin3 = new PassThrough();
    const stdout3 = new PassThrough();
    const stderr3 = new PassThrough();
    const errChunks = [];
    stderr3.on('data', (c) => errChunks.push(c));

    const code3 = await tunnelMod.runSshProxyBridge({
      store,
      executor: {
        async resolveRuntimeTarget() {
          return {
            endpoint: 'm-s-ws-3',
            accountId: 'acct-1',
            proxyUrl: wsServer3.baseUrl,
            proxyToken: 'tok_super_secret_429_value',
          };
        },
      },
      endpoint: 'm-s-ws-3',
      stdin: stdin3,
      stdout: stdout3,
      stderr: stderr3,
    });

    assert.equal(code3, tunnelMod.SSH_PROXY_SLOT_BUSY_EXIT_CODE);
    const errText = Buffer.concat(errChunks).toString('utf8');
    assert.match(errText, /429|already-active-session/i);
    assert.ok(!errText.includes('tok_super_secret_429_value'), 'stderr must never leak proxyToken');
  } finally {
    await wsServer3.close();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('openTunnelPorts, closeTunnelPorts, listTunnels enforce collisions, local port checks, and preserve endpoints on daemon version upgrade', async () => {
  const { tunnelMod, storeMod } = await loadModules();
  const dataDir = createTempDir('agy-tunnel-ops-');
  const store = new storeMod.PluginStore(dataDir);

  // Occupy a real ephemeral local port to test fast-fail
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const blockedPort = blocker.address().port;

  try {
    const mockExecutor = {
      async resolveRuntimeTarget(endpoint) {
        return { endpoint, accountId: 'acct-a', proxyUrl: 'https://x.colab.dev', proxyToken: 'tok' };
      },
      async exec() {
        const payload = Buffer.from(
          JSON.stringify({
            keyAuthorized: true,
            sshdListening: true,
            forceClearedCount: 0,
            listening: { '8000': true, '8188': false },
          }),
          'utf8'
        ).toString('base64');
        return { ok: true, stdout: `__AGY_TUNNEL_PROBE__:${payload}`, stderr: '' };
      },
    };

    const baseCtx = {
      store,
      executor: mockExecutor,
      colabRunScriptPath: colabRunEntry,
      sshBinaryOverride: '/usr/bin/ssh',
      waitReadyMs: 0,
      ensureDaemonFn: async () => ({ started: true, alreadyRunning: false, pid: 999999, reason: 'spawned' }),
    };

    // Fast-fail when local port is already bound by another process
    await assert.rejects(
      () =>
        tunnelMod.openTunnelPorts(baseCtx, {
          endpoint: 'm-s-ep1',
          ports: [{ remotePort: 8000, localPort: blockedPort }],
        }),
      new RegExp(`127\\.0\\.0\\.1:${blockedPort}.*已被其他本地进程占用`)
    );

    // Open 8000 on ep1 (using synthetic unused probe)
    const open1 = await tunnelMod.openTunnelPorts(
      { ...baseCtx, probeLocalPortFn: async () => false },
      { endpoint: 'm-s-ep1', ports: [8000] }
    );
    assert.equal(open1.endpoint, 'm-s-ep1');
    assert.equal(open1.ports.length, 1);
    assert.equal(open1.ports[0].url, 'http://127.0.0.1:8000');
    assert.equal(open1.ports[0].remoteListening, true);

    // Cross-endpoint collision on localPort 8000 must fail
    await assert.rejects(
      () =>
        tunnelMod.openTunnelPorts(
          { ...baseCtx, probeLocalPortFn: async () => false },
          { endpoint: 'm-s-ep2', ports: [8000] }
        ),
      /已被另一张卡 m-s-ep1 占用/
    );

    // Adding a second port on ep1 merges cleanly and bumps desiredGeneration
    const open2 = await tunnelMod.openTunnelPorts(
      { ...baseCtx, probeLocalPortFn: async () => false },
      { endpoint: 'm-s-ep1', ports: ['18188:8188'] }
    );
    assert.equal(open2.ports.length, 2);
    const stAfterMerge = await store.readTunnelState();
    assert.equal(stAfterMerge.endpoints['m-s-ep1'].desiredGeneration, 2);

    // Verify ensureTunnelDaemon recycling a version-mismatched old daemon preserves endpoints!
    await store.mutateTunnelState((cur) => ({
      next: {
        ...cur,
        daemon: {
          pid: 555555,
          instanceId: 'old-daemon-1',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          pluginVersion: '1.3.7',
          platform: process.platform,
        },
      },
      result: undefined,
    }));
    let spawnedChild = null;
    const ensureRes = await tunnelMod.ensureTunnelDaemon({
      store,
      colabRunScriptPath: colabRunEntry,
      pluginVersion: '1.3.8',
      isPidAliveFn: (pid) => pid === 555555 && !spawnedChild,
      spawnFn: () => {
        spawnedChild = createFakeSshChild(666666);
        return spawnedChild;
      },
    });
    assert.equal(ensureRes.started, true);
    const stAfterUpgrade = await store.readTunnelState();
    assert.ok(
      stAfterUpgrade.endpoints['m-s-ep1'] && stAfterUpgrade.endpoints['m-s-ep1'].ports.length === 2,
      'Daemon version recycle must preserve desired endpoints!'
    );

    // List tunnels
    const listed = await tunnelMod.listTunnels(store, 'm-s-ep1');
    assert.equal(listed.ok, true);
    assert.equal(listed.ports.length, 2);

    // Partial close removes only 8188
    const close1 = await tunnelMod.closeTunnelPorts(store, { endpoint: 'm-s-ep1', ports: [8188], waitMs: 0 });
    assert.equal(close1.ports.length, 1);
    assert.equal(close1.ports[0].remotePort, 8000);

    // Full close removes endpoint completely
    const closeAll = await tunnelMod.closeTunnelPorts(store, { endpoint: 'm-s-ep1', waitMs: 0 });
    assert.equal(closeAll.status, 'stopped');
    assert.equal(closeAll.ports.length, 0);
    assert.equal((await store.readTunnelState()).endpoints['m-s-ep1'], undefined);
  } finally {
    await new Promise((resolve) => blocker.close(() => resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('runTunnelDaemonLoop handles POSIX ControlMaster hot-plug, 429 permanent error, transient reconnect backoff, and idle auto-exit', async () => {
  const { tunnelMod, storeMod } = await loadModules();
  const dataDir = createTempDir('agy-tunnel-daemon-');
  const store = new storeMod.PluginStore(dataDir);

  let fakeNow = Date.parse('2026-12-27T12:00:00.000Z');
  const spawnedChildren = [];
  const controlCalls = [];
  let probeReady = true;

  try {
    // Seed 1 endpoint with port 8000
    await store.mutateTunnelState((cur) => ({
      next: {
        ...cur,
        endpoints: {
          'm-s-ep-daemon': {
            endpoint: 'm-s-ep-daemon',
            accountId: 'acct-1',
            ports: [{ remotePort: 8000, localPort: 18000, label: 'vLLM / API' }],
            status: 'starting',
            sshPid: null,
            controlSocketPath: null,
            desiredGeneration: 1,
            appliedGeneration: 0,
            reconnectCount: 0,
            lastConnectedAt: null,
            lastError: null,
            updatedAt: new Date(fakeNow).toISOString(),
          },
        },
        updatedAt: new Date(fakeNow).toISOString(),
      },
      result: undefined,
    }));

    // Run daemon loop asynchronously while we drive state transitions
    const loopPromise = tunnelMod.runTunnelDaemonLoop({
      store,
      colabRunScriptPath: colabRunEntry,
      pluginVersion: '1.3.8',
      tickIntervalMs: 50,
      idleExitTicks: 2,
      readyTimeoutMs: 500,
      platform: 'linux',
      sshBinary: '/usr/bin/ssh',
      nowFn: () => fakeNow,
      isPidAliveFn: () => false,
      probeLocalPortFn: async () => probeReady,
      spawnFn: (_bin, args) => {
        const child = createFakeSshChild(70000 + spawnedChildren.length);
        // Simulate OpenSSH creating the ControlPath socket file on POSIX
        const cpArg = args.find((a) => a.startsWith('ControlPath='));
        if (cpArg) {
          const sockPath = cpArg.slice('ControlPath='.length);
          fs.mkdirSync(path.dirname(sockPath), { recursive: true });
          fs.writeFileSync(sockPath, 'mock-sock');
        }
        spawnedChildren.push({ child, args });
        return child;
      },
      execControlFn: (_bin, args) => {
        controlCalls.push(args);
        return true;
      },
    });

    const waitCond = async (fn, label, timeoutMs = 4_000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    // 1. Cold start -> active
    await waitCond(
      async () => (await store.readTunnelState()).endpoints['m-s-ep-daemon']?.status === 'active',
      'initial active status'
    );
    assert.equal(spawnedChildren.length, 1);

    // 2. POSIX ControlMaster hot-plug: replace 8000 with 8000 + 8188 (gen 2) -> NO respawn!
    await store.mutateTunnelState((cur) => {
      const ep = cur.endpoints['m-s-ep-daemon'];
      return {
        next: {
          ...cur,
          endpoints: {
            ...cur.endpoints,
            'm-s-ep-daemon': {
              ...ep,
              ports: [
                { remotePort: 8000, localPort: 18000 },
                { remotePort: 8188, localPort: 18188 },
              ],
              desiredGeneration: 2,
              updatedAt: new Date(fakeNow).toISOString(),
            },
          },
        },
        result: undefined,
      };
    });
    await waitCond(
      async () => (await store.readTunnelState()).endpoints['m-s-ep-daemon']?.appliedGeneration === 2,
      'ControlMaster hot-add gen 2'
    );
    assert.equal(spawnedChildren.length, 1, 'POSIX ControlMaster hot-add must NOT respawn ssh');
    assert.ok(controlCalls.some((a) => a.includes('forward') && a.includes('127.0.0.1:18188:127.0.0.1:8188')));

    // 3. Transient exit -> reconnecting -> advance fakeNow -> auto-respawn
    spawnedChildren[0].child.stderr.write('Connection reset by peer\n');
    spawnedChildren[0].child.emit('exit', 255, null);
    await waitCond(
      async () => (await store.readTunnelState()).endpoints['m-s-ep-daemon']?.status === 'reconnecting',
      'transient exit -> reconnecting'
    );
    fakeNow += 5_000;
    await waitCond(
      async () => spawnedChildren.length === 2 && (await store.readTunnelState()).endpoints['m-s-ep-daemon']?.status === 'active',
      'auto-reconnect respawn'
    );

    // 4. Permanent 429 slot-busy exit (code 29) -> status error, NO infinite respawn
    spawnedChildren[1].child.stderr.write('HTTP 429 already-active-session\n');
    spawnedChildren[1].child.emit('exit', tunnelMod.SSH_PROXY_SLOT_BUSY_EXIT_CODE, null);
    await waitCond(
      async () => (await store.readTunnelState()).endpoints['m-s-ep-daemon']?.status === 'error',
      '429 exit -> permanent error'
    );
    const errState = (await store.readTunnelState()).endpoints['m-s-ep-daemon'];
    assert.match(errState.lastError, /429|force/i);
    fakeNow += 60_000;
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(spawnedChildren.length, 2, 'Permanent 429 error must not spin-reconnect automatically');

    // 5. Remove endpoint -> daemon auto-exits cleanly on idle
    await store.removeTunnelEndpoint('m-s-ep-daemon');
    const loopRes = await loopPromise;
    assert.equal(loopRes.exitReason, 'idle_no_tunnels');
    const finalState = await store.readTunnelState();
    assert.equal(finalState.daemon, null);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('runTunnelDaemonLoop on win32 cleanly respawns ssh with updated -L flags and omits ControlMaster', async () => {
  const { tunnelMod, storeMod } = await loadModules();
  const dataDir = createTempDir('agy-tunnel-win-');
  const store = new storeMod.PluginStore(dataDir);
  const spawned = [];

  try {
    const nowIso = new Date().toISOString();
    await store.mutateTunnelState((cur) => ({
      next: {
        ...cur,
        endpoints: {
          'm-s-win-ep': {
            endpoint: 'm-s-win-ep',
            accountId: 'acct-w',
            ports: [{ remotePort: 8000, localPort: 8000 }],
            status: 'starting',
            sshPid: null,
            controlSocketPath: null,
            desiredGeneration: 1,
            appliedGeneration: 0,
            reconnectCount: 0,
            lastConnectedAt: null,
            lastError: null,
            updatedAt: nowIso,
          },
        },
        updatedAt: nowIso,
      },
      result: undefined,
    }));

    const loopPromise = tunnelMod.runTunnelDaemonLoop({
      store,
      colabRunScriptPath: colabRunEntry,
      tickIntervalMs: 50,
      idleExitTicks: 2,
      readyTimeoutMs: 500,
      platform: 'win32',
      sshBinary: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
      isPidAliveFn: () => false,
      probeLocalPortFn: async () => true,
      spawnFn: (_bin, args) => {
        const child = createFakeSshChild(80000 + spawned.length);
        spawned.push({ child, args });
        return child;
      },
    });

    const waitCond = async (fn, label, timeoutMs = 4_000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    await waitCond(
      async () => (await store.readTunnelState()).endpoints['m-s-win-ep']?.status === 'active',
      'win32 gen 1 active'
    );
    assert.equal(spawned.length, 1);
    assert.ok(!spawned[0].args.some((a) => a.startsWith('ControlMaster=')));
    assert.ok(spawned[0].args.includes('UserKnownHostsFile=NUL'));

    // Bump gen 2 with second port -> must kill old child & respawn with both -L flags
    await store.mutateTunnelState((cur) => ({
      next: {
        ...cur,
        endpoints: {
          ...cur.endpoints,
          'm-s-win-ep': {
            ...cur.endpoints['m-s-win-ep'],
            ports: [
              { remotePort: 8000, localPort: 8000 },
              { remotePort: 8188, localPort: 8188 },
            ],
            desiredGeneration: 2,
            updatedAt: new Date().toISOString(),
          },
        },
      },
      result: undefined,
    }));

    await waitCond(
      async () => (await store.readTunnelState()).endpoints['m-s-win-ep']?.appliedGeneration === 2,
      'win32 gen 2 respawn'
    );
    assert.equal(spawned.length, 2);
    assert.equal(spawned[0].child.killed, true);
    assert.ok(spawned[1].args.includes('127.0.0.1:8000:127.0.0.1:8000'));
    assert.ok(spawned[1].args.includes('127.0.0.1:8188:127.0.0.1:8188'));

    await store.removeTunnelEndpoint('m-s-win-ep');
    const res = await loopPromise;
    assert.equal(res.exitReason, 'idle_no_tunnels');
    assert.equal(spawned[1].child.killed, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Dashboard localOnly overlay surfaces active tunnels and CLI colab-run.mjs tunnel list returns valid JSON', async () => {
  const { storeMod, dashboardMod } = await loadModules();
  const dataDir = createTempDir('agy-tunnel-dash-');
  const store = new storeMod.PluginStore(dataDir);

  try {
    // Register acct-ui in PluginStore so overlayLocalDashboardState retains its runtime
    const nowIso = new Date().toISOString();
    await store.saveAccount(
      {
        id: 'acct-ui',
        label: 'UI Account',
        email: 'ui@example.com',
        source: 'oauth',
        createdAt: nowIso,
      },
      {
        type: 'authorized_user',
        client_id: 'cid',
        client_secret: 'csec',
        refresh_token: 'rtok',
      }
    );
    await store.mutateTunnelState((cur) => ({
      next: {
        ...cur,
        endpoints: {
          'm-s-ui-ep': {
            endpoint: 'm-s-ui-ep',
            accountId: 'acct-ui',
            ports: [{ remotePort: 8000, localPort: 8000, label: 'vLLM / API' }],
            status: 'active',
            sshPid: 12345,
            controlSocketPath: null,
            desiredGeneration: 1,
            appliedGeneration: 1,
            reconnectCount: 0,
            lastConnectedAt: nowIso,
            lastError: null,
            remoteListening: { '8000': true },
            updatedAt: nowIso,
          },
        },
        updatedAt: nowIso,
      },
      result: undefined,
    }));

    const { DashboardCache } = await import(
      pathToFileURL(
        (() => {
          const out = path.join(sharedBuildDir, 'cacheMod.mjs');
          if (!fs.existsSync(out)) {
            esbuild.buildSync({
              entryPoints: [path.join(repoRoot, 'src', 'server', 'state', 'dashboard-cache.ts')],
              bundle: true,
              platform: 'node',
              format: 'esm',
              packages: 'external',
              outfile: out,
            });
          }
          return out;
        })()
      ).href
    );
    const cache = new DashboardCache();
    // Seed cache via runCoalesced (exact same path used by live dashboard polling)
    await cache.runCoalesced(
      { force: true },
      async () => ({
        protocolVersion: 3,
        mode: 'live',
        config: await store.getConfig(),
        accounts: [],
        runtimes: [
          {
            endpoint: 'm-s-ui-ep',
            accountId: 'acct-ui',
            accountLabel: 'UI Account',
            accelerator: 'L4',
            isGhost: false,
            leaseState: 'leased',
            resources: null,
          },
        ],
        tasks: [],
        alerts: [],
        totals: {
          totalBalance: 0,
          totalHourlyBurn: 0,
          activeRuntimeCount: 1,
          inUseCount: 1,
          readyCount: 0,
          idleBurnCount: 0,
          ghostCount: 0,
        },
        fetchedAt: nowIso,
      })
    );

    const snap = await dashboardMod.buildLiveDashboard(store, {}, {}, cache, undefined, {
      localOnly: true,
    });
    assert.equal(snap.runtimes.length, 1);
    assert.ok(snap.runtimes[0].tunnels, 'Dashboard runtime view must include tunnels overlay');
    assert.equal(snap.runtimes[0].tunnels.status, 'active');
    assert.equal(snap.runtimes[0].tunnels.ports[0].url, 'http://127.0.0.1:8000');
    assert.equal(snap.runtimes[0].tunnels.ports[0].remoteListening, true);

    // Verify built CLI colab-run.mjs tunnel list --json
    if (fs.existsSync(colabRunEntry)) {
      const cliOut = execFileSync(
        process.execPath,
        [colabRunEntry, 'tunnel', 'list', '--data-dir', dataDir, '--json'],
        { encoding: 'utf8', timeout: 10_000 }
      );
      const parsed = JSON.parse(cliOut);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.action, 'list');
      assert.equal(parsed.endpoints.length, 1);
      assert.equal(parsed.endpoints[0].endpoint, 'm-s-ui-ep');
      assert.equal(parsed.endpoints[0].ports[0].url, 'http://127.0.0.1:8000');
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
