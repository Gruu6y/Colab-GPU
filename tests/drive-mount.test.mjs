import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import * as esbuild from 'esbuild';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const colabRunEntry = path.join(repoRoot, 'dist', 'colab-run.mjs');

let buildDir = '';
let storeMod = null;
let apiMod = null;
let execMod = null;

test.before(async () => {
  buildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-drive-mount-'));
  const bundle = (entry, outName) => {
    const outfile = path.join(buildDir, outName);
    esbuild.buildSync({
      entryPoints: [path.join(repoRoot, entry)],
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile,
    });
    return pathToFileURL(outfile).href;
  };
  const [storeUrl, apiUrl, execUrl] = [
    bundle('src/server/state/store.ts', 'store.mjs'),
    bundle('src/server/colab/api.ts', 'api.mjs'),
    bundle('src/server/colab/runtime-exec.ts', 'runtime-exec.mjs'),
  ];
  storeMod = await import(storeUrl);
  apiMod = await import(apiUrl);
  execMod = await import(execUrl);
});

test.after(() => {
  if (buildDir) {
    fs.rmSync(buildDir, { recursive: true, force: true });
  }
});

// ---- Minimal Zero-Dependency RFC 6455 WebSocket Codec ----

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function tryDecodeWsClientFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < offset + 2) return null;
    len = buf.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buf.length < offset + 8) return null;
    len = Number(buf.readBigUInt64BE(offset));
    offset += 8;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) return null;
  const mask = masked ? buf.subarray(offset, offset + 4) : null;
  offset += maskLen;
  const rawPayload = Buffer.from(buf.subarray(offset, offset + len));
  if (mask) {
    for (let i = 0; i < rawPayload.length; i += 1) {
      rawPayload[i] ^= mask[i % 4];
    }
  }
  return {
    opcode,
    payload: rawPayload,
    consumed: offset + len,
  };
}

// ---- Local Mock Colab Propagation Server ----

function createMockColabServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const reqInfo = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      };
      calls.push(reqInfo);
      const reply = handler(reqInfo, calls.length);
      res.writeHead(reply.status ?? 200, {
        'Content-Type': reply.contentType ?? 'application/json',
      });
      res.end(reply.body ?? '');
    });
  });

  return {
    calls,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// ---- Local Mock Jupyter Runtime Server (HTTP + WebSocket colab_request) ----

function createMockDriveJupyterServer(options = {}) {
  const state = {
    validToken: options.validToken || 'proxy-tok-drive-secret-999',
    mode: options.mode || 'already_mounted', // 'already_mounted' | 'needs_colab_request'
    entries: options.entries || ['datasets', 'checkpoints'],
    colabMsgId: options.colabMsgId || 'colab-msg-dfs-001',
    kernels: new Map([['k-shell-1', { id: 'k-shell-1', name: 'python3', execution_state: 'idle' }]]),
    receivedInputReplies: [],
    interruptCount: 0,
    executeRequests: [],
  };

  const sendFrame = (socket, obj) => {
    if (!socket.destroyed && socket.writable) {
      try {
        socket.write(encodeWsTextFrame(JSON.stringify(obj)));
      } catch {
        // ignore close race
      }
    }
  };

  const finishMountExec = (socket, execMsgId, mountPath, alreadyMounted) => {
    const payload = {
      mounted: true,
      mountPath,
      alreadyMounted,
      myDriveExists: true,
      sampleEntries: state.entries,
    };
    const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    sendFrame(socket, {
      channel: 'iopub',
      msg_type: 'stream',
      parent_header: { msg_id: execMsgId },
      header: { msg_id: crypto.randomUUID(), msg_type: 'stream' },
      content: {
        name: 'stdout',
        text: `Mounted at ${mountPath}\n__AGY_DRIVE_JSON__:${b64}\n`,
      },
    });
    sendFrame(socket, {
      channel: 'shell',
      msg_type: 'execute_reply',
      parent_header: { msg_id: execMsgId },
      header: { msg_id: crypto.randomUUID(), msg_type: 'execute_reply' },
      content: { status: 'ok', execution_count: 1 },
    });
    sendFrame(socket, {
      channel: 'iopub',
      msg_type: 'status',
      parent_header: { msg_id: execMsgId },
      header: { msg_id: crypto.randomUUID(), msg_type: 'status' },
      content: { execution_state: 'idle' },
    });
  };

  const server = http.createServer((req, res) => {
    const token = req.headers['x-colab-runtime-proxy-token'];
    if (token !== state.validToken) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/api/kernels') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.from(state.kernels.values())));
      return;
    }
    if (req.method === 'POST' && pathname === '/api/kernels') {
      const id = `k-shell-${state.kernels.size + 1}`;
      const k = { id, name: 'python3', execution_state: 'idle' };
      state.kernels.set(id, k);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(k));
      return;
    }
    const interruptMatch = pathname.match(/^\/api\/kernels\/([^/]+)\/interrupt$/);
    if (req.method === 'POST' && interruptMatch) {
      state.interruptCount += 1;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const token = req.headers['x-colab-runtime-proxy-token'];
    if (token !== state.validToken) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let recvBuf = Buffer.alloc(0);
    let activeExecMsgId = null;
    let activeMountPath = '/content/drive';

    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (true) {
        const frame = tryDecodeWsClientFrame(recvBuf);
        if (!frame) break;
        recvBuf = recvBuf.subarray(frame.consumed);
        if (frame.opcode === 0x8) {
          socket.end();
          return;
        }
        if (frame.opcode !== 0x1) continue;
        const msg = JSON.parse(frame.payload.toString('utf8'));
        const msgType = msg.msg_type || msg.header?.msg_type;

        if (msgType === 'execute_request') {
          activeExecMsgId = msg.header.msg_id;
          activeMountPath = '/content/drive';
          const codeStr = String(msg.content?.code || '');
          const b64Match = codeStr.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
          if (b64Match) {
            try {
              const decodedCfg = JSON.parse(Buffer.from(b64Match[1], 'base64').toString('utf8'));
              if (decodedCfg && typeof decodedCfg.mountPath === 'string') {
                activeMountPath = decodedCfg.mountPath;
              }
            } catch {
              // keep default
            }
          }
          state.executeRequests.push(msg);

          if (state.mode === 'already_mounted') {
            finishMountExec(socket, activeExecMsgId, activeMountPath, true);
          } else {
            // Emit Colab dfs_ephemeral request matching real google.colab.drive.mount
            sendFrame(socket, {
              channel: 'stdin',
              msg_type: 'colab_request',
              parent_header: { msg_id: activeExecMsgId },
              header: {
                msg_id: 'req-header-dfs-1',
                msg_type: 'colab_request',
                session: msg.header.session,
              },
              metadata: {
                colab_msg_id: state.colabMsgId,
              },
              content: {
                request: {
                  authType: 'dfs_ephemeral',
                },
              },
            });
          }
        } else if (msgType === 'input_reply') {
          state.receivedInputReplies.push(msg);
          if (activeExecMsgId) {
            finishMountExec(socket, activeExecMsgId, activeMountPath, false);
          }
        }
      }
    });
  });

  return {
    state,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function seedStoreWithRuntime({ dataDir, endpoint, proxyUrl, proxyToken, accountEmail }) {
  const store = new storeMod.PluginStore(dataDir);
  await store.ensureInitialized();
  await store.saveAccount(
    {
      id: 'acct-drive-1',
      label: 'DriveOwner',
      email: accountEmail,
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    {
      client_id: 'fake-client-id',
      client_secret: 'fake-client-secret-do-not-leak',
      refresh_token: 'fake-refresh-token-do-not-leak',
    }
  );
  await store.upsertRuntimeSession(endpoint, {
    accountId: 'acct-drive-1',
    sessionName: 'drive-test-gpu',
    accelerator: 'A100',
    machineShape: 'High-RAM',
    proxyUrl,
    proxyToken,
    tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    shellKernelId: 'k-shell-1',
  });
  return store;
}

const fakeAuth = {
  async getAccessToken() {
    return 'fake-oauth-access-token-do-not-leak';
  },
  invalidateToken() {},
};

// ---- Tests ----

test('Unit: Drive path validation, redirect URI sanitization, multipart builder, and JSON parser', () => {
  // validateDriveMountPath
  assert.equal(execMod.validateDriveMountPath(undefined), '/content/drive');
  assert.equal(execMod.validateDriveMountPath('/content/drive/'), '/content/drive');
  assert.equal(execMod.validateDriveMountPath('/content/my_drive'), '/content/my_drive');
  assert.throws(() => execMod.validateDriveMountPath('/'), /不能为根目录/);
  assert.throws(() => execMod.validateDriveMountPath('/content/../etc'), /路径穿越段/);
  assert.throws(() => execMod.validateDriveMountPath('/content/drive\nrm -rf'), /控制字符/);

  // sanitizeDriveAuthRedirectUri
  const withHint = apiMod.sanitizeDriveAuthRedirectUri(
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&scope=drive',
    'owner@example.com'
  );
  assert.ok(withHint);
  assert.equal(new URL(withHint).searchParams.get('login_hint'), 'owner@example.com');

  // Does not overwrite existing login_hint
  const keepHint = apiMod.sanitizeDriveAuthRedirectUri(
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&login_hint=existing%40example.com',
    'other@example.com'
  );
  assert.equal(new URL(keepHint).searchParams.get('login_hint'), 'existing@example.com');

  // Rejects untrusted host or non-https
  assert.equal(apiMod.sanitizeDriveAuthRedirectUri('https://evil.example.com/oauth'), null);
  assert.equal(apiMod.sanitizeDriveAuthRedirectUri('http://accounts.google.com/o/oauth2/v2/auth'), null);
  assert.equal(apiMod.sanitizeDriveAuthRedirectUri('javascript:alert(1)'), null);

  // parsePropagationResponseJson handles Google XSSI prefix
  const parsed = apiMod.parsePropagationResponseJson(`)]}'\n{"success":true,"token":"abc"}`);
  assert.equal(parsed.success, true);
  assert.equal(parsed.token, 'abc');
  assert.deepEqual(apiMod.parsePropagationResponseJson('<html>Error 400</html>'), {});

  // buildMultipartFileIdBody
  const mp = apiMod.buildMultipartFileIdBody('empty.ipynb');
  assert.ok(mp.contentType.startsWith('multipart/form-data; boundary='));
  assert.ok(mp.body.includes('name="file_id"'));
  assert.ok(mp.body.includes('empty.ipynb'));
});

test('Scenario A: Already-mounted fast-path skips credentials-propagation and persists driveMounted', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-a-'));
  const colabMock = createMockColabServer(() => ({ status: 500, body: 'should not be called' }));
  const jupyterMock = createMockDriveJupyterServer({
    mode: 'already_mounted',
    entries: ['datasets', 'lora-ckpts'],
  });

  const colabDomain = await colabMock.start();
  const proxyUrl = await jupyterMock.start();
  try {
    const store = await seedStoreWithRuntime({
      dataDir,
      endpoint: 'm-s-drive-fast',
      proxyUrl,
      proxyToken: jupyterMock.state.validToken,
      accountEmail: 'fast-owner@example.com',
    });
    const api = new apiMod.ColabApiClient(store, fakeAuth, { colabDomain });
    const executor = new execMod.RuntimeExecutor(store, api);

    const res = await executor.startDriveMount('m-s-drive-fast');
    executor.dispose();

    assert.equal(res.ok, true);
    assert.equal(res.status, 'mounted');
    assert.equal(res.alreadyMounted, true);
    assert.equal(res.mountPath, '/content/drive');
    assert.deepEqual(res.sampleEntries, ['datasets', 'lora-ckpts']);
    assert.equal(colabMock.calls.length, 0, 'Already-mounted fast-path must make zero propagation HTTP calls');

    const persisted = await store.getRuntimeSession('m-s-drive-fast');
    assert.equal(persisted.driveMounted, true);
    assert.equal(persisted.driveMountPath, '/content/drive');
    assert.ok(persisted.driveMountedAt);
  } finally {
    await Promise.all([colabMock.close(), jupyterMock.close()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scenario B: Silent auto-mount when dryrun=true succeeds (zero popup, XSRF & token scrubbed)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-b-'));
  const secretXsrf = 'xsrf-secret-token-silent-777';
  const colabMock = createMockColabServer((req) => {
    if (req.method === 'GET') {
      return { status: 200, body: `)]}'\n{"token":"${secretXsrf}"}` };
    }
    if (req.method === 'POST' && req.url.includes('dryrun=true')) {
      assert.equal(req.headers['x-goog-colab-token'], secretXsrf);
      assert.ok(req.body.includes('empty.ipynb'));
      return { status: 200, body: `)]}'\n{"success":true}` };
    }
    if (req.method === 'POST' && req.url.includes('dryrun=false')) {
      assert.equal(req.headers['x-goog-colab-token'], secretXsrf);
      assert.ok(req.body.includes('empty.ipynb'));
      return { status: 200, body: `)]}'\n{"success":true}` };
    }
    return { status: 404, body: '{}' };
  });
  const jupyterMock = createMockDriveJupyterServer({
    mode: 'needs_colab_request',
    entries: ['MyProject', 'weights.safetensors'],
    colabMsgId: 'colab-msg-silent-42',
  });

  const colabDomain = await colabMock.start();
  const proxyUrl = await jupyterMock.start();
  try {
    const store = await seedStoreWithRuntime({
      dataDir,
      endpoint: 'm-s-drive-silent',
      proxyUrl,
      proxyToken: jupyterMock.state.validToken,
      accountEmail: 'silent-owner@example.com',
    });
    const api = new apiMod.ColabApiClient(store, fakeAuth, { colabDomain });
    const executor = new execMod.RuntimeExecutor(store, api);

    const res = await executor.startDriveMount('m-s-drive-silent');
    executor.dispose();

    assert.equal(res.ok, true);
    assert.equal(res.status, 'mounted');
    assert.equal(res.alreadyMounted, false);
    assert.equal(res.accountEmail, 'silent-owner@example.com');
    assert.deepEqual(res.sampleEntries, ['MyProject', 'weights.safetensors']);

    // Verify exact Colab propagation call sequence: GET -> POST dryrun=true -> POST dryrun=false
    assert.equal(colabMock.calls.length, 3);
    assert.equal(colabMock.calls[0].method, 'GET');
    assert.ok(colabMock.calls[1].url.includes('dryrun=true'));
    assert.ok(colabMock.calls[2].url.includes('dryrun=false'));

    // Verify Jupyter stdin colab_reply
    assert.equal(jupyterMock.state.receivedInputReplies.length, 1);
    assert.deepEqual(jupyterMock.state.receivedInputReplies[0].content, {
      value: { type: 'colab_reply', colab_msg_id: 'colab-msg-silent-42' },
    });

    // Verify zero secrets leaked in returned DriveMountResult
    const serialized = JSON.stringify(res);
    assert.ok(!serialized.includes(secretXsrf), 'xsrfToken must never appear in DriveMountResult');
    assert.ok(!serialized.includes(jupyterMock.state.validToken), 'proxyToken must never appear in DriveMountResult');

    // Persisted session check
    const persisted = await store.getRuntimeSession('m-s-drive-silent');
    assert.equal(persisted.driveMounted, true);
    assert.equal(persisted.driveMountPath, '/content/drive');
  } finally {
    await Promise.all([colabMock.close(), jupyterMock.close()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scenario C: Interactive two-phase mount injects login_hint, keeps WS alive on retryable 400 HTML, and mounts on 2nd confirm', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-c-'));
  let applyAttempt = 0;
  const secretXsrf = 'xsrf-interactive-secret-888';

  const colabMock = createMockColabServer((req) => {
    if (req.method === 'GET') {
      return { status: 200, body: `)]}'\n{"token":"${secretXsrf}"}` };
    }
    if (req.method === 'POST' && req.url.includes('dryrun=true')) {
      return {
        status: 200,
        body: `)]}'\n{"success":false,"unauthorized_redirect_uri":"https://accounts.google.com/o/oauth2/v2/auth?client_id=colab-dfs&scope=drive"}`,
      };
    }
    if (req.method === 'POST' && req.url.includes('dryrun=false')) {
      applyAttempt += 1;
      if (applyAttempt === 1) {
        return {
          status: 400,
          contentType: 'text/html',
          body: '<!DOCTYPE html><html><title>Error 400 (Bad Request)</title><body>Unauthorized user</body></html>',
        };
      }
      return { status: 200, body: `)]}'\n{"success":true}` };
    }
    return { status: 404, body: '{}' };
  });

  const jupyterMock = createMockDriveJupyterServer({
    mode: 'needs_colab_request',
    entries: ['fine-tune-data'],
    colabMsgId: 'colab-msg-interactive-99',
  });

  const colabDomain = await colabMock.start();
  const proxyUrl = await jupyterMock.start();
  let executor = null;
  try {
    const store = await seedStoreWithRuntime({
      dataDir,
      endpoint: 'm-s-drive-interactive',
      proxyUrl,
      proxyToken: jupyterMock.state.validToken,
      accountEmail: 'gpu-owner@example.com',
    });
    const api = new apiMod.ColabApiClient(store, fakeAuth, { colabDomain });
    executor = new execMod.RuntimeExecutor(store, api);

    // Phase 1: start -> auth_required with login_hint injected
    const step1 = await executor.startDriveMount('m-s-drive-interactive', {
      mountPath: '/content/my_drive',
    });
    assert.equal(step1.ok, true);
    assert.equal(step1.status, 'auth_required');
    assert.ok(step1.authSessionId);
    assert.equal(step1.accountEmail, 'gpu-owner@example.com');
    assert.equal(step1.mountPath, '/content/my_drive');
    assert.equal(new URL(step1.authUrl).searchParams.get('login_hint'), 'gpu-owner@example.com');
    assert.ok(!JSON.stringify(step1).includes(secretXsrf));

    // Phase 2a: confirm fails with HTTP 400 HTML -> retryable=true, WS kept alive, zero raw HTML echoed
    const step2a = await executor.confirmDriveMount(step1.authSessionId);
    assert.equal(step2a.ok, false);
    assert.equal(step2a.status, 'auth_required');
    assert.equal(step2a.retryable, true);
    assert.equal(step2a.authSessionId, step1.authSessionId);
    assert.ok(!/<html|<!DOCTYPE/i.test(step2a.error || ''), 'Raw HTML must not leak into error');
    assert.ok((step2a.error || '').includes('gpu-owner@example.com'), 'Error should remind user of target email');
    assert.equal(jupyterMock.state.receivedInputReplies.length, 0, 'Must not unblock kernel before propagation succeeds');

    // Phase 2b: user switches to right account & clicks confirm again -> succeeds on same WS
    const step2b = await executor.confirmDriveMount(step1.authSessionId);

    assert.equal(step2b.ok, true);
    assert.equal(step2b.status, 'mounted');
    assert.equal(step2b.mountPath, '/content/my_drive');
    assert.deepEqual(step2b.sampleEntries, ['fine-tune-data']);
    assert.equal(jupyterMock.state.receivedInputReplies.length, 1);

    const persisted = await store.getRuntimeSession('m-s-drive-interactive');
    assert.equal(persisted.driveMounted, true);
    assert.equal(persisted.driveMountPath, '/content/my_drive');
  } finally {
    executor?.dispose();
    await Promise.all([colabMock.close(), jupyterMock.close()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scenario D: cancelDriveMount cleans up pending session and unblocks remote kernel', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-d-'));
  const colabMock = createMockColabServer((req) => {
    if (req.method === 'GET') return { status: 200, body: `)]}'\n{"token":"xsrf-cancel-1"}` };
    return {
      status: 200,
      body: `)]}'\n{"success":false,"unauthorized_redirect_uri":"https://accounts.google.com/o/oauth2/v2/auth?client_id=abc"}`,
    };
  });
  const jupyterMock = createMockDriveJupyterServer({ mode: 'needs_colab_request' });

  const colabDomain = await colabMock.start();
  const proxyUrl = await jupyterMock.start();
  try {
    const store = await seedStoreWithRuntime({
      dataDir,
      endpoint: 'm-s-drive-cancel',
      proxyUrl,
      proxyToken: jupyterMock.state.validToken,
      accountEmail: 'cancel-owner@example.com',
    });
    const api = new apiMod.ColabApiClient(store, fakeAuth, { colabDomain });
    const executor = new execMod.RuntimeExecutor(store, api);

    const step1 = await executor.startDriveMount('m-s-drive-cancel');
    assert.equal(step1.status, 'auth_required');
    assert.ok(step1.authSessionId);

    const cancelled = await executor.cancelDriveMount(step1.authSessionId);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.status, 'cancelled');

    // Subsequent confirm must report session expired/missing
    const afterCancel = await executor.confirmDriveMount(step1.authSessionId);
    executor.dispose();

    assert.equal(afterCancel.ok, false);
    assert.equal(afterCancel.status, 'failed');
  } finally {
    await Promise.all([colabMock.close(), jupyterMock.close()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scenario E: Untrusted unauthorized_redirect_uri host is rejected safely', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-e-'));
  const colabMock = createMockColabServer((req) => {
    if (req.method === 'GET') return { status: 200, body: `)]}'\n{"token":"xsrf-evil-1"}` };
    return {
      status: 200,
      body: `)]}'\n{"success":false,"unauthorized_redirect_uri":"https://evil.example.com/steal"}`,
    };
  });
  const jupyterMock = createMockDriveJupyterServer({ mode: 'needs_colab_request' });

  const colabDomain = await colabMock.start();
  const proxyUrl = await jupyterMock.start();
  try {
    const store = await seedStoreWithRuntime({
      dataDir,
      endpoint: 'm-s-drive-evil',
      proxyUrl,
      proxyToken: jupyterMock.state.validToken,
      accountEmail: 'evil-test@example.com',
    });
    const api = new apiMod.ColabApiClient(store, fakeAuth, { colabDomain });
    const executor = new execMod.RuntimeExecutor(store, api);

    const res = await executor.startDriveMount('m-s-drive-evil');
    executor.dispose();

    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.equal(res.authUrl, undefined);
    assert.equal(res.error, 'Google 返回了不受信任的 Drive 授权跳转地址，已拒绝打开。');
    assert.ok(!/https?:\/\//i.test(JSON.stringify(res)), 'Untrusted redirect URL must not be echoed');
  } finally {
    await Promise.all([colabMock.close(), jupyterMock.close()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scenario F: Built CLI dist/colab-run.mjs drive-mount --json works end-to-end', async () => {
  assert.ok(fs.existsSync(colabRunEntry), 'dist/colab-run.mjs must exist (run npm run build first)');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-cli-'));
  const jupyterMock = createMockDriveJupyterServer({
    mode: 'already_mounted',
    entries: ['cli-dataset'],
  });
  const proxyUrl = await jupyterMock.start();
  try {
    await seedStoreWithRuntime({
      dataDir,
      endpoint: 'm-s-drive-cli',
      proxyUrl,
      proxyToken: jupyterMock.state.validToken,
      accountEmail: 'cli-owner@example.com',
    });

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        colabRunEntry,
        'drive-mount',
        '--endpoint',
        'm-s-drive-cli',
        '--data-dir',
        dataDir,
        '--json',
      ],
      { timeout: 15_000 }
    );
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, 'mounted');
    assert.equal(parsed.alreadyMounted, true);
    assert.equal(parsed.sampleEntries[0], 'cli-dataset');
    assert.ok(!stdout.includes(jupyterMock.state.validToken), 'CLI output must not leak proxyToken');
  } finally {
    await jupyterMock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scenario G: applyDriveCredentialPropagation retries once with fresh XSRF token on 403', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-g-'));
  let postCount = 0;
  const colabMock = createMockColabServer((req) => {
    if (req.method === 'GET') {
      return { status: 200, body: `)]}'\n{"token":"xsrf-fresh-2"}` };
    }
    postCount += 1;
    if (postCount === 1) {
      assert.equal(req.headers['x-goog-colab-token'], 'xsrf-stale-1');
      return { status: 403, body: 'stale xsrf' };
    }
    assert.equal(req.headers['x-goog-colab-token'], 'xsrf-fresh-2');
    return { status: 200, body: `)]}'\n{"success":true}` };
  });
  const colabDomain = await colabMock.start();
  try {
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();
    const api = new apiMod.ColabApiClient(store, fakeAuth, { colabDomain });
    const res = await api.applyDriveCredentialPropagation('acct-1', 'm-s-retry', {
      xsrfToken: 'xsrf-stale-1',
      accountEmail: 'retry@example.com',
    });
    assert.equal(res.ok, true);
    assert.equal(postCount, 2);
  } finally {
    await colabMock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scenario H: PluginStore.updateAccountMeta persists autoMountDrive toggle cleanly', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-h-'));
  try {
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();
    await store.saveAccount(
      {
        id: 'acct-pref-1',
        label: 'PrefAccount',
        email: 'pref@example.com',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      {
        type: 'authorized_user',
        client_id: 'fake-client-id',
        client_secret: 'fake-secret',
        refresh_token: 'fake-refresh',
      }
    );

    const initial = await store.getAccountMeta('acct-pref-1');
    assert.equal(Boolean(initial.autoMountDrive), false);

    const enabled = await store.updateAccountMeta('acct-pref-1', { autoMountDrive: true });
    assert.equal(enabled.autoMountDrive, true);
    assert.equal((await store.getAccountMeta('acct-pref-1')).autoMountDrive, true);

    // Updating another field must preserve autoMountDrive
    const renamed = await store.updateAccountMeta('acct-pref-1', { label: 'PrefRenamed' });
    assert.equal(renamed.label, 'PrefRenamed');
    assert.equal(renamed.autoMountDrive, true);

    // Explicitly turning off persists false
    const disabled = await store.updateAccountMeta('acct-pref-1', { autoMountDrive: false });
    assert.equal(disabled.autoMountDrive, false);
    assert.equal((await store.getAccountMeta('acct-pref-1')).autoMountDrive, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scenario I: trySilentAutoMountDrive mounts authorized account with single dryrun probe and zero secret leaks', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-i-'));
  const secretXsrf = 'xsrf-auto-mount-secret-555';
  const colabMock = createMockColabServer((req) => {
    if (req.method === 'GET') {
      return { status: 200, body: `)]}'\n{"token":"${secretXsrf}"}` };
    }
    if (req.method === 'POST' && req.url.includes('dryrun=true')) {
      return { status: 200, body: `)]}'\n{"success":true}` };
    }
    if (req.method === 'POST' && req.url.includes('dryrun=false')) {
      return { status: 200, body: `)]}'\n{"success":true}` };
    }
    return { status: 404, body: '{}' };
  });
  const jupyterMock = createMockDriveJupyterServer({
    mode: 'needs_colab_request',
    entries: ['auto-datasets', 'checkpoints'],
    colabMsgId: 'colab-msg-auto-1',
  });

  const colabDomain = await colabMock.start();
  const proxyUrl = await jupyterMock.start();
  try {
    const store = await seedStoreWithRuntime({
      dataDir,
      endpoint: 'm-s-auto-ok',
      proxyUrl,
      proxyToken: jupyterMock.state.validToken,
      accountEmail: 'auto-ok@example.com',
    });
    const api = new apiMod.ColabApiClient(store, fakeAuth, { colabDomain });
    const executor = new execMod.RuntimeExecutor(store, api);

    const res = await executor.trySilentAutoMountDrive('m-s-auto-ok');
    executor.dispose();

    assert.equal(res.ok, true);
    assert.equal(res.status, 'mounted');
    assert.equal(res.mountPath, '/content/drive');
    assert.deepEqual(res.sampleEntries, ['auto-datasets', 'checkpoints']);

    // Pre-check reuses XSRF & dryrun result: exact 3 calls (GET -> dryrun=true -> dryrun=false)
    assert.equal(colabMock.calls.length, 3);
    assert.equal(colabMock.calls[0].method, 'GET');
    assert.ok(colabMock.calls[1].url.includes('dryrun=true'));
    assert.ok(colabMock.calls[2].url.includes('dryrun=false'));

    const serialized = JSON.stringify(res);
    assert.ok(!serialized.includes(secretXsrf), 'xsrfToken must not leak');
    assert.ok(!serialized.includes(jupyterMock.state.validToken), 'proxyToken must not leak');

    const persisted = await store.getRuntimeSession('m-s-auto-ok');
    assert.equal(persisted.driveMounted, true);
    assert.equal(persisted.driveAutoMountStatus, 'mounted');
    assert.equal(persisted.driveAutoMountNote, undefined);
  } finally {
    await Promise.all([colabMock.close(), jupyterMock.close()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scenario J: trySilentAutoMountDrive skips unauthorized account cleanly without touching kernel or creating pending session', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-j-'));
  const colabMock = createMockColabServer((req) => {
    if (req.method === 'GET') {
      return { status: 200, body: `)]}'\n{"token":"xsrf-unauth-1"}` };
    }
    if (req.method === 'POST' && req.url.includes('dryrun=true')) {
      return {
        status: 200,
        body: `)]}'\n{"success":false,"unauthorized_redirect_uri":"https://accounts.google.com/o/oauth2/v2/auth?client_id=colab&scope=drive"}`,
      };
    }
    return { status: 404, body: '{}' };
  });
  const jupyterMock = createMockDriveJupyterServer({
    mode: 'needs_colab_request',
  });

  const colabDomain = await colabMock.start();
  const proxyUrl = await jupyterMock.start();
  let executor = null;
  try {
    const store = await seedStoreWithRuntime({
      dataDir,
      endpoint: 'm-s-auto-unauth',
      proxyUrl,
      proxyToken: jupyterMock.state.validToken,
      accountEmail: 'first-time@example.com',
    });
    const api = new apiMod.ColabApiClient(store, fakeAuth, { colabDomain });
    executor = new execMod.RuntimeExecutor(store, api);

    const silentRes = await executor.trySilentAutoMountDrive('m-s-auto-unauth');
    assert.equal(silentRes.ok, false);
    assert.equal(silentRes.status, 'auth_required');
    assert.equal(silentRes.authSessionId, undefined, 'Silent mode must never create a pending auth session');
    assert.equal(silentRes.authUrl, undefined, 'Silent mode must not surface raw OAuth redirect');
    assert.equal(
      jupyterMock.state.executeRequests.length,
      0,
      'Pre-check must skip unauthorized account without touching the remote kernel'
    );
    assert.equal(colabMock.calls.length, 2, 'Only GET XSRF + POST dryrun=true should run');

    const persisted = await store.getRuntimeSession('m-s-auto-unauth');
    assert.equal(Boolean(persisted.driveMounted), false);
    assert.equal(persisted.driveAutoMountStatus, 'auth_required');
    assert.ok((persisted.driveAutoMountNote || '').includes('first-time@example.com'));
    assert.ok(!/https?:\/\//i.test(persisted.driveAutoMountNote || ''));

    // Subsequent manual interactive startDriveMount must still work normally
    const manualRes = await executor.startDriveMount('m-s-auto-unauth');
    assert.equal(manualRes.ok, true);
    assert.equal(manualRes.status, 'auth_required');
    assert.ok(manualRes.authSessionId);
    assert.equal(jupyterMock.state.executeRequests.length, 1);

    // Calling trySilentAutoMountDrive while manual interactive session is pending must NOT cancel it
    const skippedWhilePending = await executor.trySilentAutoMountDrive('m-s-auto-unauth');
    assert.equal(skippedWhilePending.ok, false);
    assert.equal(skippedWhilePending.status, 'auth_required');

    // Cleanly cancel manual session
    const cancelled = await executor.cancelDriveMount(manualRes.authSessionId);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.status, 'cancelled');
  } finally {
    executor?.dispose();
    await Promise.all([colabMock.close(), jupyterMock.close()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Scenario K: Concurrent manual startDriveMount deduplicates with in-flight trySilentAutoMountDrive', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-drive-k-'));
  const colabMock = createMockColabServer((req) => {
    if (req.method === 'GET') return { status: 200, body: `)]}'\n{"token":"xsrf-dedupe-1"}` };
    return { status: 200, body: `)]}'\n{"success":true}` };
  });
  const jupyterMock = createMockDriveJupyterServer({
    mode: 'needs_colab_request',
    entries: ['shared-mount'],
    colabMsgId: 'colab-msg-dedupe-1',
  });

  const colabDomain = await colabMock.start();
  const proxyUrl = await jupyterMock.start();
  try {
    const store = await seedStoreWithRuntime({
      dataDir,
      endpoint: 'm-s-auto-dedupe',
      proxyUrl,
      proxyToken: jupyterMock.state.validToken,
      accountEmail: 'dedupe@example.com',
    });
    const api = new apiMod.ColabApiClient(store, fakeAuth, { colabDomain });
    const executor = new execMod.RuntimeExecutor(store, api);

    const [silentRes, manualRes] = await Promise.all([
      executor.trySilentAutoMountDrive('m-s-auto-dedupe'),
      executor.startDriveMount('m-s-auto-dedupe'),
    ]);
    executor.dispose();

    assert.equal(silentRes.ok, true);
    assert.equal(silentRes.status, 'mounted');
    assert.equal(manualRes.ok, true);
    assert.equal(manualRes.status, 'mounted');
    assert.equal(
      jupyterMock.state.executeRequests.length,
      1,
      'Concurrent silent + manual mount must execute drive.mount only once'
    );
  } finally {
    await Promise.all([colabMock.close(), jupyterMock.close()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
