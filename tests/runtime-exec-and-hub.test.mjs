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
let hubMod = null;
let execMod = null;

test.before(async () => {
  buildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-runtime-exec-'));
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
  const [storeUrl, hubUrl, execUrl] = [
    bundle('src/server/state/store.ts', 'store.mjs'),
    bundle('src/server/colab/hub.ts', 'hub.mjs'),
    bundle('src/server/colab/runtime-exec.ts', 'runtime-exec.mjs'),
  ];
  storeMod = await import(storeUrl);
  hubMod = await import(hubUrl);
  execMod = await import(execUrl);
});

test.after(() => {
  if (buildDir) {
    fs.rmSync(buildDir, { recursive: true, force: true });
  }
});

// ---- Minimal Zero-Dependency RFC 6455 WebSocket Frame Codec ----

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

function createMockRuntimeServer() {
  const fsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mock-jupyter-'));
  fs.mkdirSync(path.join(fsRoot, 'content'), { recursive: true });

  const state = {
    validToken: 'proxy-tok-v1',
    kernels: new Map([['k-py-1', { id: 'k-py-1', name: 'python3', execution_state: 'idle' }]]),
    kernelSeq: 2,
    execCalls: [],
    hfEnv: {},
    chunkBuffers: new Map(),
    jobs: new Map(),
    lastLogPollCalls: 0,
  };

  const resolveDiskPath = (urlPath) => {
    const cleanRel = decodeURIComponent(urlPath).replace(/^\/+/, '');
    const target = path.resolve(fsRoot, cleanRel);
    if (!target.startsWith(fsRoot)) throw new Error('path traversal');
    return target;
  };

  const sendJupyterReply = (socket, parentMsg, msgId, stdoutText = '', stderrText = '') => {
    const sendFrame = (obj) => {
      if (!socket.destroyed && socket.writable) {
        try {
          socket.write(encodeWsTextFrame(JSON.stringify(obj)));
        } catch {
          // Ignore write errors during client teardown
        }
      }
    };
    if (stdoutText) {
      sendFrame({
        channel: 'iopub',
        msg_type: 'stream',
        parent_header: { msg_id: msgId },
        header: { msg_id: crypto.randomUUID(), msg_type: 'stream' },
        content: { name: 'stdout', text: stdoutText },
      });
    }
    if (stderrText) {
      sendFrame({
        channel: 'iopub',
        msg_type: 'stream',
        parent_header: { msg_id: msgId },
        header: { msg_id: crypto.randomUUID(), msg_type: 'stream' },
        content: { name: 'stderr', text: stderrText },
      });
    }
    sendFrame({
      channel: 'shell',
      msg_type: 'execute_reply',
      parent_header: { msg_id: msgId },
      header: { msg_id: crypto.randomUUID(), msg_type: 'execute_reply' },
      content: { status: 'ok', execution_count: 1 },
    });
    sendFrame({
      channel: 'iopub',
      msg_type: 'status',
      parent_header: { msg_id: msgId },
      header: { msg_id: crypto.randomUUID(), msg_type: 'status' },
      content: { execution_state: 'idle' },
    });
  };

  const handleExecuteCode = (kernelId, code) => {
    state.execCalls.push({ kernelId, code });

    // 1. Silent HF injection snippet
    if (code.includes("hfHomeDir") && code.includes("HF_TOKEN")) {
      const m = code.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
      if (m) {
        const cfg = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
        state.hfEnv = { ...cfg };
      }
      return { stdout: '', stderr: '' };
    }

    // 2. Shell command wrapper
    if (code.includes('__AGY_SH_JSON__:') && code.includes("b64decode(")) {
      const m = code.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
      const req = m ? JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) : { code: '' };
      let out = '';
      if (req.code.includes('echo_hf_token')) {
        out = `LEAK_TEST=${state.hfEnv.token || ''}\n`;
      } else if (req.code.includes('uname')) {
        out = 'Linux mock-colab\n';
      } else {
        out = `sh:${req.code}\n`;
      }
      const b64 = Buffer.from(
        JSON.stringify({ exitCode: 0, timedOut: false, stdout: out, stderr: '' }),
        'utf8'
      ).toString('base64');
      return { stdout: `__AGY_SH_JSON__:${b64}\n`, stderr: '' };
    }

    // 3. Background job launcher
    if (code.includes('__AGY_BG_JSON__:') && code.includes('b64decode(')) {
      const m = code.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
      const cfg = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
      const pid = 42000 + state.jobs.size;
      state.jobs.set(cfg.jobId, {
        jobId: cfg.jobId,
        pid,
        status: 'running',
        log: `started:${cfg.jobId}:hf=${Boolean(cfg.env?.HF_TOKEN)}\n`,
        pollCount: 0,
      });
      const b64 = Buffer.from(
        JSON.stringify({ jobId: cfg.jobId, pid, logPath: `/tmp/agy_jobs/${cfg.jobId}/output.log` }),
        'utf8'
      ).toString('base64');
      return { stdout: `__AGY_BG_JSON__:${b64}\n`, stderr: '' };
    }

    // 4. Background log inspector
    if (code.includes('__AGY_LOGS_JSON__:') && code.includes('b64decode(')) {
      const m = code.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
      const req = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
      const job = state.jobs.get(req.jobId);
      state.lastLogPollCalls += 1;
      let payload;
      if (!job) {
        payload = {
          jobId: req.jobId,
          status: 'not_found',
          totalBytes: 0,
          offsetBytes: 0,
          nextOffsetBytes: 0,
          text: '',
          truncated: false,
        };
      } else {
        job.pollCount += 1;
        if (job.status === 'running' && job.pollCount >= 2 && req.waitSec > 0) {
          job.log += 'step 2 complete\n';
          job.status = 'exited';
          job.exitCode = 0;
        }
        const totalBytes = Buffer.byteLength(job.log, 'utf8');
        const off = req.offsetBytes !== null ? Math.min(req.offsetBytes, totalBytes) : 0;
        const text = Buffer.from(job.log, 'utf8').subarray(off).toString('utf8');
        payload = {
          jobId: job.jobId,
          status: job.status,
          pid: job.pid,
          exitCode: job.exitCode ?? null,
          totalBytes,
          offsetBytes: off,
          nextOffsetBytes: off + Buffer.byteLength(text, 'utf8'),
          text,
          truncated: false,
        };
      }
      const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
      return { stdout: `__AGY_LOGS_JSON__:${b64}\n`, stderr: '' };
    }

    // 5. Kill job
    if (code.includes('__AGY_KILL_JSON__:')) {
      const m = code.match(/'\/'\s*\+\s*"([^"]+)"/);
      const jobId = m ? m[1] : '';
      const job = state.jobs.get(jobId);
      if (job) job.status = 'killed';
      const b64 = Buffer.from(
        JSON.stringify(
          job
            ? { ok: true, status: 'killed', pid: job.pid, message: '已终止后台任务' }
            : { ok: false, status: 'not_found', message: '未找到' }
        ),
        'utf8'
      ).toString('base64');
      return { stdout: `__AGY_KILL_JSON__:${b64}\n`, stderr: '' };
    }

    // 6. Regular Python exec
    if (code.includes('print_secret')) {
      return { stdout: `SECRET=${state.hfEnv.token || 'none'}\n`, stderr: '' };
    }
    return { stdout: `py-ok:${code.trim()}\n`, stderr: '' };
  };

  const activeSockets = new Set();

  const server = http.createServer((req, res) => {
    const token = req.headers['x-colab-runtime-proxy-token'];
    if (token !== state.validToken) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid proxy token' }));
      return;
    }

    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const p = urlObj.pathname;

    // Kernels endpoints
    if (p === '/api/kernels' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.from(state.kernels.values())));
      return;
    }
    if (p === '/api/kernels' && req.method === 'POST') {
      const id = `k-new-${state.kernelSeq++}`;
      const k = { id, name: 'python3', execution_state: 'idle' };
      state.kernels.set(id, k);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(k));
      return;
    }
    const km = p.match(/^\/api\/kernels\/([^/]+)(\/(interrupt|restart))?$/);
    if (km) {
      const kid = decodeURIComponent(km[1]);
      if (!state.kernels.has(kid)) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (!km[2] && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state.kernels.get(kid)));
        return;
      }
      if (km[3] === 'interrupt' && req.method === 'POST') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (km[3] === 'restart' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state.kernels.get(kid)));
        return;
      }
    }

    // Raw binary download /files/*
    if (p.startsWith('/files/')) {
      const diskPath = resolveDiskPath(p.slice('/files/'.length));
      if (!fs.existsSync(diskPath) || fs.statSync(diskPath).isDirectory()) {
        res.writeHead(404);
        res.end();
        return;
      }
      const data = fs.readFileSync(diskPath);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
      res.end(data);
      return;
    }

    // Contents API
    if (p === '/api/contents' || p.startsWith('/api/contents/')) {
      const rel = p === '/api/contents' ? '/' : p.slice('/api/contents/'.length);
      const diskPath = resolveDiskPath(rel);

      if (req.method === 'GET') {
        if (!fs.existsSync(diskPath)) {
          res.writeHead(404);
          res.end(JSON.stringify({ message: 'Not found' }));
          return;
        }
        const st = fs.statSync(diskPath);
        if (st.isDirectory()) {
          const items = fs.readdirSync(diskPath).map((name) => {
            const child = path.join(diskPath, name);
            const cst = fs.statSync(child);
            const childRel = path.relative(fsRoot, child).replace(/\\/g, '/');
            return {
              name,
              path: childRel,
              type: cst.isDirectory() ? 'directory' : 'file',
              size: cst.isDirectory() ? null : cst.size,
              last_modified: cst.mtime.toISOString(),
            };
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              name: path.basename(diskPath),
              path: path.relative(fsRoot, diskPath).replace(/\\/g, '/'),
              type: 'directory',
              content: items,
            })
          );
          return;
        }

        const format = urlObj.searchParams.get('format') === 'base64' ? 'base64' : 'text';
        const buf = fs.readFileSync(diskPath);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            name: path.basename(diskPath),
            path: path.relative(fsRoot, diskPath).replace(/\\/g, '/'),
            type: 'file',
            format,
            size: buf.length,
            content: buf.toString(format === 'base64' ? 'base64' : 'utf8'),
          })
        );
        return;
      }

      if (req.method === 'PUT') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (body.type === 'directory') {
            fs.mkdirSync(diskPath, { recursive: true });
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 'directory' }));
            return;
          }
          fs.mkdirSync(path.dirname(diskPath), { recursive: true });
          const rawBuf =
            body.format === 'base64'
              ? Buffer.from(body.content || '', 'base64')
              : Buffer.from(body.content || '', 'utf8');
          if (body.chunk !== undefined) {
            const list = state.chunkBuffers.get(diskPath) ?? [];
            list.push(rawBuf);
            state.chunkBuffers.set(diskPath, list);
            if (body.chunk === -1) {
              const full = Buffer.concat(list);
              state.chunkBuffers.delete(diskPath);
              fs.writeFileSync(diskPath, full);
            }
          } else {
            fs.writeFileSync(diskPath, rawBuf);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'file' }));
        });
        return;
      }

      if (req.method === 'DELETE') {
        if (!fs.existsSync(diskPath)) {
          res.writeHead(404);
          res.end();
          return;
        }
        fs.rmSync(diskPath, { recursive: true, force: true });
        res.writeHead(204);
        res.end();
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  server.on('connection', (sock) => {
    activeSockets.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => activeSockets.delete(sock));
  });

  server.on('clientError', (_err, sock) => {
    try {
      sock.destroy();
    } catch {
      // ignore
    }
  });

  server.on('upgrade', (req, socket) => {
    activeSockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => activeSockets.delete(socket));

    const token = req.headers['x-colab-runtime-proxy-token'];
    if (token !== state.validToken) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const km = urlObj.pathname.match(/^\/api\/kernels\/([^/]+)\/channels$/);
    const key = req.headers['sec-websocket-key'];
    if (!km || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const kernelId = decodeURIComponent(km[1]);
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n')
    );

    let recvBuf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (true) {
        const frame = tryDecodeWsClientFrame(recvBuf);
        if (!frame) break;
        recvBuf = recvBuf.subarray(frame.consumed);
        if (frame.opcode === 0x8) {
          if (!socket.destroyed && socket.writable) {
            try {
              socket.write(Buffer.from([0x88, 0x00]));
            } catch {
              // ignore
            }
          }
          socket.end();
          break;
        }
        if (frame.opcode === 0x9) {
          // Pong
          if (!socket.destroyed && socket.writable) {
            try {
              socket.write(Buffer.from([0x8a, 0x00]));
            } catch {
              // ignore
            }
          }
          continue;
        }
        if (frame.opcode === 0x1) {
          const msg = JSON.parse(frame.payload.toString('utf8'));
          if (msg?.header?.msg_type === 'execute_request') {
            const out = handleExecuteCode(kernelId, String(msg.content?.code || ''));
            sendJupyterReply(socket, msg, msg.header.msg_id, out.stdout, out.stderr);
          }
        }
      }
    });
  });

  return {
    state,
    fsRoot,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      for (const sock of activeSockets) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(fsRoot, { recursive: true, force: true });
    },
  };
}

test('ModelHub multi-token vault CRUD, verifyHfToken, and default promotion', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hub-test-'));
  const validSecret = 'hf_' + 'AlphaSecret'.repeat(3);
  const secondSecret = 'hf_' + 'BetaSecret'.repeat(3);

  const hfServer = http.createServer((req, res) => {
    if (req.url === '/api/whoami-v2') {
      if (req.headers.authorization === `Bearer ${validSecret}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'alice_ml',
            fullname: 'Alice ML',
            auth: { accessToken: { role: 'fineGrained' } },
          })
        );
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid username or password.' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => hfServer.listen(0, '127.0.0.1', resolve));
  const hfUrl = `http://127.0.0.1:${hfServer.address().port}`;

  try {
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();

    const t1 = await store.saveHfToken({
      label: 'Primary Read',
      token: validSecret,
      note: 'for gated models',
    });
    assert.equal(t1.isDefault, true);
    assert.ok(!t1.maskedToken.includes(validSecret));

    const t2 = await store.saveHfToken({
      label: 'Org Mirror',
      token: secondSecret,
      isDefault: false,
    });
    assert.equal(t2.isDefault, false);

    // Public state MUST strip raw token values
    const pub = await store.getHubPublicState();
    assert.equal(pub.tokens.length, 2);
    assert.equal('token' in pub.tokens[0], false);
    assert.equal(pub.summary.defaultTokenId, t1.id);

    // Verify valid token via mock HuggingFace endpoint
    const vOk = await hubMod.verifyHfToken(t1.token, { proxyEnabled: false, proxyUrl: '' }, { mirrorEndpoint: hfUrl });
    assert.equal(vOk.ok, true);
    assert.equal(vOk.username, 'alice_ml');
    assert.equal(vOk.fullname, 'Alice ML');
    assert.equal(vOk.tokenType, 'fine-grained');

    await store.updateHfTokenVerification(t1.id, {
      ok: vOk.ok,
      username: vOk.username,
      fullname: vOk.fullname,
      tokenType: vOk.tokenType,
      checkedAt: vOk.checkedAt,
    });

    // Verify invalid token returns scrubbed error
    const vFail = await hubMod.verifyHfToken(
      t2.token,
      { proxyEnabled: false, proxyUrl: '' },
      { mirrorEndpoint: hfUrl }
    );
    assert.equal(vFail.ok, false);
    assert.ok(!vFail.error.includes(secondSecret));

    // Edit label without touching token preserves existing secret & verification
    const edited = await store.saveHfToken({ id: t1.id, label: 'Primary Renamed' });
    assert.equal(edited.token, validSecret);
    assert.equal(edited.username, 'alice_ml');

    // Deleting default promotes remaining token to default
    const deleted = await store.deleteHfToken(t1.id);
    assert.equal(deleted, true);
    const resolved = await store.resolveHfToken();
    assert.equal(resolved.id, t2.id);
    assert.equal(resolved.isDefault, true);

    // Settings validation
    await assert.rejects(() => store.updateHubSettings({ defaultMirrorEndpoint: 'ftp://invalid' }));
    const nextCfg = await store.updateHubSettings({
      autoInjectOnExec: false,
      hfHomeDir: '/content/hf_cache',
      defaultMirrorEndpoint: `${hfUrl}/`,
    });
    assert.equal(nextCfg.defaultMirrorEndpoint, hfUrl);
  } finally {
    await new Promise((resolve) => hfServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('RuntimeExecutor handles dual-kernel WS exec, HF injection + scrub, bg logs, chunked upload, download, 401 refresh & CLI', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-exec-test-'));
  const localWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-local-files-'));
  const mockServer = createMockRuntimeServer();
  const proxyUrl = await mockServer.listen();
  const hfSecret = 'hf_' + 'SecretWeightTok'.repeat(2);

  try {
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();

    const endpoint = 'm-s-test-gpu-01';
    await store.upsertRuntimeSession(endpoint, {
      accountId: 'acct-oauth-only',
      proxyUrl,
      proxyToken: 'proxy-tok-v1',
      tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      sessionName: 'colab-a100',
      accelerator: 'A100',
    });

    await store.saveHfToken({
      label: 'Primary HF',
      token: hfSecret,
      isDefault: true,
    });

    let refreshCount = 0;
    const mockApi = {
      listAssignments: async () => [{ endpoint }],
      refreshRuntimeProxyToken: async (accountId, ep) => {
        refreshCount += 1;
        mockServer.state.validToken = 'proxy-tok-v2';
        return {
          endpoint: ep,
          accountId,
          proxyUrl,
          proxyToken: 'proxy-tok-v2',
          tokenExpiresInSeconds: 3600,
          refreshedAt: new Date().toISOString(),
          accelerator: 'A100',
        };
      },
    };

    const executor = new execMod.RuntimeExecutor(store, mockApi);

    // 1. Sync Python execution on primary kernel + silent HF auto-injection
    const py1 = await executor.exec({
      endpoint,
      mode: 'python',
      code: 'import torch; print("ok")',
    });
    assert.equal(py1.ok, true);
    assert.equal(py1.kernelId, 'k-py-1');
    assert.equal(py1.hfInjected, true);
    assert.ok(py1.stdout.includes('py-ok:'));
    assert.equal(mockServer.state.hfEnv.token, hfSecret);

    // Second exec should hit cached hfInjectedHash (no redundant injection)
    const py2 = await executor.exec({
      endpoint,
      mode: 'python',
      code: 'print_secret()',
    });
    assert.equal(py2.hfInjected, false);
    assert.ok(!py2.stdout.includes(hfSecret), 'Python stdout must scrub HF token');
    assert.ok(py2.stdout.includes('hf_***'), 'Python stdout must show hf_*** mask');

    // 2. Sync Shell execution must use dedicated shellKernelId !== k-py-1
    const sh1 = await executor.exec({
      endpoint,
      mode: 'shell',
      code: 'uname -a && echo_hf_token',
    });
    assert.equal(sh1.ok, true);
    assert.notEqual(sh1.kernelId, 'k-py-1');
    assert.ok(!sh1.stdout.includes(hfSecret), 'Shell stdout must scrub HF token');

    // 3. Background job + log tailing + waitSec long-poll + kill
    const bg = await executor.exec({
      endpoint,
      mode: 'shell',
      background: true,
      jobId: 'train-run-1',
      code: 'python train.py',
    });
    assert.equal(bg.ok, true);
    assert.equal(bg.background, true);
    assert.equal(bg.jobId, 'train-run-1');

    const log1 = await executor.getJobLogs(endpoint, 'train-run-1', { offsetBytes: 0, waitSec: 0 });
    assert.equal(log1.status, 'running');
    assert.ok(log1.text.includes('started:train-run-1:hf=true'));

    const log2 = await executor.getJobLogs(endpoint, 'train-run-1', {
      offsetBytes: log1.nextOffsetBytes,
      waitSec: 2,
    });
    assert.equal(log2.status, 'exited');
    assert.equal(log2.exitCode, 0);
    assert.ok(log2.text.includes('step 2 complete'));

    const killRes = await executor.killJob(endpoint, 'train-run-1');
    assert.equal(killRes.ok, true);
    assert.equal(killRes.status, 'killed');

    // 4. Files API: mkdir, write, ls, read, chunked upload (>1.5 MiB), streaming download, delete
    await executor.mkdir(endpoint, '/content/work');
    await executor.writeFile(endpoint, '/content/work/config.txt', 'epochs=10');
    const dirList = await executor.listDir(endpoint, '/content/work');
    assert.equal(dirList.length, 1);
    assert.equal(dirList[0].name, 'config.txt');

    const readBack = await executor.readFile(endpoint, '/content/work/config.txt');
    assert.equal(readBack.content, 'epochs=10');

    // 2.0 MiB upload -> 2 chunks
    const bigSrc = path.join(localWorkDir, 'big-weights.bin');
    const bigBytes = crypto.randomBytes(2 * 1024 * 1024);
    fs.writeFileSync(bigSrc, bigBytes);

    const upRes = await executor.uploadLocalFile(endpoint, bigSrc, '/content/work/big-weights.bin');
    assert.equal(upRes.chunks, 2);
    assert.equal(upRes.bytes, bigBytes.length);

    const dlDst = path.join(localWorkDir, 'downloaded.bin');
    const dlRes = await executor.downloadToLocalFile(endpoint, '/content/work/big-weights.bin', dlDst);
    assert.equal(dlRes.bytes, bigBytes.length);
    assert.equal(Buffer.compare(fs.readFileSync(dlDst), bigBytes), 0);

    await executor.deletePath(endpoint, '/content/work/config.txt');

    // 5. Simulate expired proxyToken (server expects proxy-tok-v2, session still holds proxy-tok-v1)
    mockServer.state.validToken = 'proxy-tok-v2';
    const pyAfter401 = await executor.exec({
      endpoint,
      mode: 'python',
      code: 'print("recovered")',
    });
    assert.equal(pyAfter401.ok, true);
    assert.equal(refreshCount, 1);
    const updatedSess = await store.getRuntimeSession(endpoint);
    assert.equal(updatedSess.proxyToken, 'proxy-tok-v2');

    // 6. Zero-token CLI `dist/colab-run.mjs` E2E against same mock server & dataDir
    const { stdout: cliExecOut } = await execFileAsync(process.execPath, [
      colabRunEntry,
      'exec',
      '--data-dir',
      dataDir,
      '--endpoint',
      endpoint,
      '--py',
      'print_secret()',
      '--json',
    ]);
    const cliExecJson = JSON.parse(cliExecOut.trim());
    assert.equal(cliExecJson.ok, true);
    assert.ok(!cliExecOut.includes(hfSecret), 'colab-run CLI output must scrub HF secret');

    const { stdout: cliLsOut } = await execFileAsync(process.execPath, [
      colabRunEntry,
      'ls',
      '--data-dir',
      dataDir,
      '--endpoint',
      endpoint,
      '--remote',
      '/content/work',
      '--json',
    ]);
    const cliLsJson = JSON.parse(cliLsOut.trim());
    assert.equal(cliLsJson.entries.some((e) => e.name === 'big-weights.bin'), true);
  } finally {
    await mockServer.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(localWorkDir, { recursive: true, force: true });
  }
});

test('RuntimeExecutor.ensureKernel skips busy or browser-connected Web-UI kernels and spawns an isolated python3 kernel, while reusing idle unconnected kernels', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-web-kernel-iso-'));
  const mockServer = createMockRuntimeServer();
  const baseUrl = await mockServer.listen();

  try {
    const store = new storeMod.PluginStore(dataDir);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });

    const epWebBusy = 'gpu-t4-s-web-busy-01';
    const epWebConn = 'gpu-t4-s-web-conn-02';
    const epWebIdle = 'gpu-t4-s-web-idle-03';

    for (const ep of [epWebBusy, epWebConn, epWebIdle]) {
      await store.upsertRuntimeSession(ep, {
        accountId: 'acct-web',
        proxyUrl: baseUrl,
        proxyToken: mockServer.state.validToken,
        tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        sessionName: `web-${ep}`,
        accelerator: 'T4',
        machineShape: 'Standard',
      });
    }

    const fakeApi = {
      async refreshRuntimeProxyToken() {
        return null;
      },
      async listAssignments() {
        return [];
      },
    };
    const executor = new execMod.RuntimeExecutor(store, fakeApi);

    // 1. Existing kernel is busy (e.g. running a Colab Web notebook cell) -> MUST spawn a new isolated kernel
    mockServer.state.kernels.clear();
    mockServer.state.kernels.set('k-browser-busy', {
      id: 'k-browser-busy',
      name: 'python3',
      execution_state: 'busy',
      connections: 0,
    });
    const busyPicked = await executor.ensureKernel(epWebBusy, 'python');
    assert.notEqual(busyPicked, 'k-browser-busy', 'Must not hijack a busy existing kernel');
    assert.equal(mockServer.state.kernels.size, 2);

    // 2. Existing kernel is idle BUT has connections=1 (open Colab Web browser tab) -> MUST spawn a new isolated kernel
    mockServer.state.kernels.clear();
    mockServer.state.kernels.set('k-browser-open', {
      id: 'k-browser-open',
      name: 'python3',
      execution_state: 'idle',
      connections: 1,
    });
    const connPicked = await executor.ensureKernel(epWebConn, 'python');
    assert.notEqual(connPicked, 'k-browser-open', 'Must not hijack a browser-connected Web-UI kernel (connections > 0)');
    assert.equal(mockServer.state.kernels.size, 2);

    // Verify execution runs on the newly isolated kernel, never touching k-browser-open
    const execRes = await executor.exec({
      endpoint: epWebConn,
      mode: 'python',
      code: 'print("isolated")',
    });
    assert.equal(execRes.ok, true);
    assert.equal(
      mockServer.state.execCalls.some((c) => c.kernelId === 'k-browser-open'),
      false,
      'Execution must never target the browser-connected kernel'
    );
    assert.equal(
      mockServer.state.execCalls.some((c) => c.kernelId === connPicked),
      true,
      'Execution must target the newly created isolated kernel'
    );

    // 3. Existing kernel is idle with connections=0 (browser tab closed) -> MUST reuse without spawning extra kernel
    mockServer.state.kernels.clear();
    mockServer.state.kernels.set('k-idle-free', {
      id: 'k-idle-free',
      name: 'python3',
      execution_state: 'idle',
      connections: 0,
    });
    const idlePicked = await executor.ensureKernel(epWebIdle, 'python');
    assert.equal(idlePicked, 'k-idle-free', 'Idle unconnected kernel should be reused to save RAM/VRAM');
    assert.equal(mockServer.state.kernels.size, 1);
  } finally {
    await mockServer.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
