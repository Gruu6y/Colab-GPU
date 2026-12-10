import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import esbuild from 'esbuild';
import {
  configureCodexHarness,
  configureDshHarness,
  installPlugin,
  parseHarnessList,
  uninstallCodexHarness,
  uninstallDshHarness,
  uninstallHarnessConfig,
} from '../scripts/install-plugin.mjs';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const serverEntry = path.join(repoRoot, 'dist', 'server.mjs');
const colabRunEntry = path.join(repoRoot, 'dist', 'colab-run.mjs');
const installScriptEntry = path.join(repoRoot, 'scripts', 'install-plugin.mjs');

let sharedBuildDir = '';
let sharedMods = null;

async function loadServerModules() {
  if (sharedMods) return sharedMods;
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-multi-harness-build-'));
  const entries = {
    storeMod: path.join(repoRoot, 'src', 'server', 'state', 'store.ts'),
    authMod: path.join(repoRoot, 'src', 'server', 'colab', 'auth.ts'),
    keepAliveMod: path.join(repoRoot, 'src', 'server', 'colab', 'keepalive.ts'),
    loopbackMod: path.join(repoRoot, 'src', 'server', 'ui', 'loopback-server.ts'),
    cacheMod: path.join(repoRoot, 'src', 'server', 'state', 'dashboard-cache.ts'),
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
  if (sharedBuildDir) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    sharedBuildDir = '';
  }
});

class StdioMcpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.buffer = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      while (true) {
        const nl = this.buffer.indexOf('\n');
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result);
        } else if (msg.id === undefined && typeof msg.method === 'string') {
          this.notifications.push(msg);
        }
      }
    });
    proc.once('exit', (code, signal) => {
      for (const { reject } of this.pending.values()) {
        reject(new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
}

async function stopChildProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => {
    proc.once('exit', () => resolve());
    proc.once('close', () => resolve());
  });
  try {
    proc.stdin?.end();
  } catch {
    // ignore
  }
  const killTimer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, 500);
  killTimer.unref?.();
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
  clearTimeout(killTimer);
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const bodyBuf = body === null || body === undefined
      ? null
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');

    const finalHeaders = {
      Connection: 'close',
      ...headers,
    };
    if (bodyBuf !== null && !Object.keys(finalHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      finalHeaders['Content-Length'] = String(bodyBuf.length);
    }

    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: finalHeaders,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json,
          });
        });
        res.on('error', reject);
      }
    );

    req.setTimeout(10000, () => {
      req.destroy(new Error(`HTTP timeout on ${method} ${reqPath}`));
    });
    req.on('error', reject);
    if (bodyBuf !== null) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

function extractSessionCookiePair(setCookieHeader) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const raw of list) {
    const firstPart = raw.split(';')[0]?.trim() || '';
    if (firstPart.startsWith('agy_colab_sid=')) {
      return { raw, pair: firstPart };
    }
  }
  return null;
}

function entryExistsLstat(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

async function ensureLoopbackStopped(dataDir, env) {
  const uiStatePath = path.join(dataDir, 'ui-console.json');
  try {
    await execFileAsync(process.execPath, [colabRunEntry, 'ui', '--stop', '--json', '--data-dir', dataDir], {
      env,
      timeout: 8000,
    });
  } catch {
    // fallback below if CLI stop failed
  }
  if (fs.existsSync(uiStatePath)) {
    try {
      const info = JSON.parse(fs.readFileSync(uiStatePath, 'utf8'));
      if (info?.port && info?.adminSecret) {
        await rawHttpRequest({
          port: info.port,
          method: 'POST',
          reqPath: '/api/internal/shutdown',
          headers: {
            Host: `127.0.0.1:${info.port}`,
            'X-Agy-Internal-Secret': info.adminSecret,
          },
        }).catch(() => {});
      }
      if (Number.isInteger(info?.pid) && info.pid > 0 && info.pid !== process.pid) {
        try {
          process.kill(info.pid, 'SIGTERM');
        } catch {
          // ignore ESRCH
        }
      }
    } catch {
      // ignore cleanup parse errors
    }
  }
}

test('Loopback Web Console end-to-end security, session auth, CSRF, allowlist, and daemon lifecycle', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-loopback-e2e-'));
  const testEnv = {
    ...process.env,
    AGY_COLAB_DATA_DIR: tempDataDir,
    AGY_COLAB_NO_BROWSER: '1',
    AGY_COLAB_DISABLE_OS_NOTIFY: '1',
    AGY_COLAB_DISABLE_DAEMON: '1',
  };
  const proc = spawn(process.execPath, [serverEntry], {
    env: testEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const client = new StdioMcpClient(proc);
  const uiConsolePath = path.join(tempDataDir, 'ui-console.json');

  try {
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'dsh-mcp-client', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo.name, 'agy-colab');
    client.notify('notifications/initialized', {});

    // 1. Plain MCP client calling colab_open_panel spawns loopback UI daemon and leaks ZERO credentials
    const openRes = await client.request('tools/call', { name: 'colab_open_panel', arguments: {} });
    assert.ok(!openRes.isError, 'colab_open_panel should succeed for plain MCP client');
    assert.equal(openRes.structuredContent.panelMode, 'loopback');
    assert.equal(openRes.structuredContent.browserOpened, false);

    assert.equal(fs.existsSync(uiConsolePath), true, 'ui-console.json must be created by loopback daemon');
    const uiInfo = JSON.parse(fs.readFileSync(uiConsolePath, 'utf8'));
    assert.ok(Number.isInteger(uiInfo.port) && uiInfo.port > 0, 'ui-console.json must contain a valid port');
    assert.ok(Number.isInteger(uiInfo.pid) && uiInfo.pid > 0, 'ui-console.json must contain a valid pid');
    assert.ok(
      typeof uiInfo.adminSecret === 'string' && uiInfo.adminSecret.length >= 32,
      'ui-console.json must contain adminSecret'
    );

    const expectedOrigin = `http://127.0.0.1:${uiInfo.port}`;
    const expectedHost = `127.0.0.1:${uiInfo.port}`;
    assert.equal(openRes.structuredContent.panelBaseUrl, `${expectedOrigin}/`);

    const contentText = (openRes.content || []).map((c) => c.text || '').join('\n');
    const structuredJson = JSON.stringify(openRes.structuredContent || {});
    for (const [label, payload] of [
      ['content text', contentText],
      ['structuredContent', structuredJson],
    ]) {
      assert.ok(!payload.includes(uiInfo.adminSecret), `${label} must never leak adminSecret`);
      assert.ok(!payload.includes('#bootstrap='), `${label} must never leak bootstrap URL/nonce`);
      assert.ok(!payload.includes('agy_colab_sid'), `${label} must never leak session cookie name`);
    }

    // Second call reuses the exact same single-instance daemon (same pid & port)
    const openRes2 = await client.request('tools/call', { name: 'colab_open_panel', arguments: {} });
    assert.ok(!openRes2.isError);
    assert.equal(openRes2.structuredContent.panelBaseUrl, `${expectedOrigin}/`);
    const uiInfoAfterReuse = JSON.parse(fs.readFileSync(uiConsolePath, 'utf8'));
    assert.equal(uiInfoAfterReuse.pid, uiInfo.pid, 'Loopback daemon must be single-instance reused');
    assert.equal(uiInfoAfterReuse.port, uiInfo.port, 'Reused loopback daemon must keep the same port');

    // 2. GET / returns 200 with loopback console flag and strict security headers
    const rootRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'GET',
      reqPath: '/',
      headers: { Host: expectedHost },
    });
    assert.equal(rootRes.status, 200);
    assert.ok(
      rootRes.text.includes('window.__AGY_LOOPBACK_CONSOLE__=true'),
      'Loopback HTML must inject window.__AGY_LOOPBACK_CONSOLE__=true'
    );
    assert.ok(
      rootRes.text.includes('window.__AGY_DISK_BUILD_ID__='),
      'Loopback HTML must inject window.__AGY_DISK_BUILD_ID__'
    );
    assert.equal(rootRes.headers['cache-control'], 'no-store');
    assert.equal(rootRes.headers['x-frame-options'], 'DENY');
    assert.equal(rootRes.headers['x-content-type-options'], 'nosniff');
    assert.ok(
      typeof rootRes.headers['content-security-policy'] === 'string' &&
        rootRes.headers['content-security-policy'].includes("frame-ancestors 'none'"),
      'Loopback HTML must include strict Content-Security-Policy'
    );

    // 3. Unauthenticated POST /api/app-tool returns 401
    const unauthToolRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/app-tool',
      headers: {
        Host: expectedHost,
        Origin: expectedOrigin,
        'Content-Type': 'application/json',
      },
      body: { name: 'app_get_dashboard', arguments: {} },
    });
    assert.equal(unauthToolRes.status, 401, 'Unauthenticated POST /api/app-tool must return 401');

    // 4. DNS rebinding defense: bad Host header returns 403
    const badHostRootRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'GET',
      reqPath: '/',
      headers: { Host: 'evil.example:1234' },
    });
    assert.equal(badHostRootRes.status, 403, 'Bad Host header on GET / must return 403');

    const badHostApiRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/auth/bootstrap',
      headers: {
        Host: `evil.example:${uiInfo.port}`,
        Origin: expectedOrigin,
        'Content-Type': 'application/json',
      },
      body: { nonce: 'ignored' },
    });
    assert.equal(badHostApiRes.status, 403, 'Bad Host header on POST /api/auth/bootstrap must return 403');

    // 5. Cross-site Origin on POST /api/auth/bootstrap returns 403
    const badOriginRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/auth/bootstrap',
      headers: {
        Host: expectedHost,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: { nonce: 'any' },
    });
    assert.equal(badOriginRes.status, 403, 'Cross-site Origin on POST /api/auth/bootstrap must return 403');

    // 6. Internal mint-nonce rejects wrong secret (403) and succeeds with valid adminSecret (200)
    const badInternalRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/internal/mint-nonce',
      headers: {
        Host: expectedHost,
        'X-Agy-Internal-Secret': 'wrong-secret',
      },
    });
    assert.equal(badInternalRes.status, 403, 'Wrong X-Agy-Internal-Secret must return 403');

    const mintRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/internal/mint-nonce',
      headers: {
        Host: expectedHost,
        'X-Agy-Internal-Secret': uiInfo.adminSecret,
      },
    });
    assert.equal(mintRes.status, 200);
    assert.equal(mintRes.json?.ok, true);
    assert.ok(typeof mintRes.json?.nonce === 'string' && mintRes.json.nonce.length >= 32);
    const nonce = mintRes.json.nonce;

    // Also verify colab-run.mjs ui --no-open --json reuses daemon and mints a bootstrap URL
    const cliUiOut = await execFileAsync(
      process.execPath,
      [colabRunEntry, 'ui', '--no-open', '--json', '--data-dir', tempDataDir],
      { env: testEnv, timeout: 10000 }
    );
    const cliUiJson = JSON.parse(cliUiOut.stdout.trim());
    assert.equal(cliUiJson.ok, true);
    assert.equal(cliUiJson.reused, true);
    assert.equal(cliUiJson.port, uiInfo.port);
    assert.equal(cliUiJson.pid, uiInfo.pid);
    assert.equal(cliUiJson.openedBrowser, false);
    assert.ok(cliUiJson.url.startsWith(`${expectedOrigin}/#bootstrap=`));

    // 7. Exchange minted nonce via POST /api/auth/bootstrap with matching Origin -> 200 + HttpOnly SameSite=Strict cookie + csrfToken
    const bootstrapRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/auth/bootstrap',
      headers: {
        Host: expectedHost,
        Origin: expectedOrigin,
        'Content-Type': 'application/json',
      },
      body: { nonce },
    });
    assert.equal(bootstrapRes.status, 200);
    assert.equal(bootstrapRes.json?.ok, true);
    assert.ok(typeof bootstrapRes.json?.csrfToken === 'string' && bootstrapRes.json.csrfToken.length >= 32);
    const csrfToken = bootstrapRes.json.csrfToken;

    const cookieInfo = extractSessionCookiePair(bootstrapRes.headers['set-cookie']);
    assert.ok(cookieInfo, 'Bootstrap must return Set-Cookie with agy_colab_sid=...');
    assert.match(cookieInfo.raw, /\bHttpOnly\b/i, 'Session cookie must set HttpOnly');
    assert.match(cookieInfo.raw, /\bSameSite=Strict\b/i, 'Session cookie must set SameSite=Strict');

    // 8. Replaying the exact same nonce a second time returns 401 (strictly single-use)
    const replayRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/auth/bootstrap',
      headers: {
        Host: expectedHost,
        Origin: expectedOrigin,
        'Content-Type': 'application/json',
      },
      body: { nonce },
    });
    assert.equal(replayRes.status, 401, 'Replaying a consumed bootstrap nonce must return 401');

    // 9. GET /api/auth/session with valid cookie returns 200 { ok: true, csrfToken }
    const sessionRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'GET',
      reqPath: '/api/auth/session',
      headers: {
        Host: expectedHost,
        Cookie: cookieInfo.pair,
      },
    });
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionRes.json?.ok, true);
    assert.equal(sessionRes.json?.csrfToken, csrfToken);

    const noCookieSessionRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'GET',
      reqPath: '/api/auth/session',
      headers: { Host: expectedHost },
    });
    assert.equal(noCookieSessionRes.status, 401, 'GET /api/auth/session without cookie must return 401');

    // 10. POST /api/app-tool with valid cookie + Origin but missing or wrong X-Agy-Csrf returns 403
    const missingCsrfRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/app-tool',
      headers: {
        Host: expectedHost,
        Origin: expectedOrigin,
        Cookie: cookieInfo.pair,
        'Content-Type': 'application/json',
      },
      body: { name: 'app_get_dashboard', arguments: {} },
    });
    assert.equal(missingCsrfRes.status, 403, 'Missing X-Agy-Csrf must return 403');

    const wrongCsrfRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/app-tool',
      headers: {
        Host: expectedHost,
        Origin: expectedOrigin,
        Cookie: cookieInfo.pair,
        'X-Agy-Csrf': 'invalid-csrf-token',
        'Content-Type': 'application/json',
      },
      body: { name: 'app_get_dashboard', arguments: {} },
    });
    assert.equal(wrongCsrfRes.status, 403, 'Wrong X-Agy-Csrf must return 403');

    const badOriginToolRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/app-tool',
      headers: {
        Host: expectedHost,
        Origin: 'https://evil.example',
        Cookie: cookieInfo.pair,
        'X-Agy-Csrf': csrfToken,
        'Content-Type': 'application/json',
      },
      body: { name: 'app_get_dashboard', arguments: {} },
    });
    assert.equal(badOriginToolRes.status, 403, 'Cross-site Origin on POST /api/app-tool must return 403');

    // 11. POST /api/app-tool attempting non-app_* tool names returns 403
    for (const forbiddenTool of ['colab_status', 'evil']) {
      const forbiddenRes = await rawHttpRequest({
        port: uiInfo.port,
        method: 'POST',
        reqPath: '/api/app-tool',
        headers: {
          Host: expectedHost,
          Origin: expectedOrigin,
          Cookie: cookieInfo.pair,
          'X-Agy-Csrf': csrfToken,
          'Content-Type': 'application/json',
        },
        body: { name: forbiddenTool, arguments: {} },
      });
      assert.equal(
        forbiddenRes.status,
        403,
        `POST /api/app-tool must reject non-app_* tool "${forbiddenTool}" with 403`
      );
    }

    // 12. POST /api/app-tool with valid cookie + X-Agy-Csrf + Origin calling app_get_dashboard succeeds
    const dashRes = await rawHttpRequest({
      port: uiInfo.port,
      method: 'POST',
      reqPath: '/api/app-tool',
      headers: {
        Host: expectedHost,
        Origin: expectedOrigin,
        Cookie: cookieInfo.pair,
        'X-Agy-Csrf': csrfToken,
        'Content-Type': 'application/json',
      },
      body: { name: 'app_get_dashboard', arguments: {} },
    });
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.json?.ok, true);
    const structured = dashRes.json?.result?.structuredContent;
    assert.ok(structured && typeof structured === 'object', 'app_get_dashboard must return structuredContent');
    assert.ok(Array.isArray(structured.accounts), 'structuredContent.accounts must be an array');
    assert.ok(Array.isArray(structured.runtimes), 'structuredContent.runtimes must be an array');
    assert.equal(structured.mode, 'live');
    assert.equal(structured.protocolVersion, 3);

    // 13. colab-run.mjs ui --status reports running, then --stop cleanly terminates daemon and removes ui-console.json
    const statusBefore = await execFileAsync(
      process.execPath,
      [colabRunEntry, 'ui', '--status', '--json', '--data-dir', tempDataDir],
      { env: testEnv, timeout: 10000 }
    );
    const statusBeforeJson = JSON.parse(statusBefore.stdout.trim());
    assert.equal(statusBeforeJson.running, true);
    assert.equal(statusBeforeJson.pid, uiInfo.pid);
    assert.equal(statusBeforeJson.port, uiInfo.port);

    const stopOut = await execFileAsync(
      process.execPath,
      [colabRunEntry, 'ui', '--stop', '--json', '--data-dir', tempDataDir],
      { env: testEnv, timeout: 10000 }
    );
    const stopJson = JSON.parse(stopOut.stdout.trim());
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.alreadyStopped, false);
    assert.equal(stopJson.previousPid, uiInfo.pid);
    assert.equal(fs.existsSync(uiConsolePath), false, 'ui-console.json must be removed after ui --stop');

    const statusAfter = await execFileAsync(
      process.execPath,
      [colabRunEntry, 'ui', '--status', '--json', '--data-dir', tempDataDir],
      { env: testEnv, timeout: 10000 }
    );
    const statusAfterJson = JSON.parse(statusAfter.stdout.trim());
    assert.equal(statusAfterJson.running, false);
  } finally {
    await ensureLoopbackStopped(tempDataDir, testEnv);
    await stopChildProcess(proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Cross-process state sync: AuthManager evicts tokenCache on external account deletion or freeze', async () => {
  const { storeMod, authMod } = await loadServerModules();
  const { PluginStore } = storeMod;
  const { AuthManager } = authMod;

  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-auth-sync-'));
  try {
    const storeProcessA = new PluginStore(tempDataDir);
    const storeProcessB = new PluginStore(tempDataDir);
    await storeProcessA.ensureInitialized();

    const makeCreds = (suffix) => ({
      type: 'authorized_user',
      client_id: `test-client-${suffix}`,
      client_secret: `test-secret-${suffix}`,
      refresh_token: `test-refresh-${suffix}`,
    });

    await storeProcessA.saveAccount(
      {
        id: 'acct-del',
        label: 'Account To Delete',
        email: 'del@example.test',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('del')
    );
    await storeProcessA.saveAccount(
      {
        id: 'acct-freeze',
        label: 'Account To Freeze',
        email: 'freeze@example.test',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      makeCreds('freeze')
    );

    const authA = new AuthManager(storeProcessA);
    const farFuture = Date.now() + 60 * 60 * 1000;
    authA.tokenCache.set('acct-del', { accessToken: 'cached-tok-del', expiresAtMs: farFuture });
    authA.tokenCache.set('acct-freeze', { accessToken: 'cached-tok-freeze', expiresAtMs: farFuture });

    // Sanity check: both cached tokens are served without network when accounts are active
    assert.equal(await authA.getAccessToken('acct-del'), 'cached-tok-del');
    assert.equal(await authA.getAccessToken('acct-freeze'), 'cached-tok-freeze');

    // External process B removes acct-del from PluginStore on disk
    const removed = await storeProcessB.removeAccount('acct-del');
    assert.equal(removed, true);

    await assert.rejects(
      () => authA.getAccessToken('acct-del'),
      /不存在或已被移除/,
      'AuthManager.getAccessToken must reject after external account deletion'
    );
    assert.equal(
      authA.tokenCache.has('acct-del'),
      false,
      'AuthManager.getAccessToken must immediately evict tokenCache for externally deleted account'
    );

    // External process B freezes acct-freeze on disk
    const frozenMeta = await storeProcessB.setAccountFrozen('acct-freeze', true);
    assert.equal(frozenMeta?.frozen, true);

    await assert.rejects(
      () => authA.getAccessToken('acct-freeze'),
      /凭据已冻结/,
      'AuthManager.getAccessToken must reject after external account freeze'
    );
    assert.equal(
      authA.tokenCache.has('acct-freeze'),
      false,
      'AuthManager.getAccessToken must immediately evict tokenCache for externally frozen account'
    );
  } finally {
    fs.rmSync(tempDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Cross-process state sync: KeepAliveManager.tick() reconciles external config.json, leases.json, and account mutations', async () => {
  const { storeMod, keepAliveMod } = await loadServerModules();
  const { PluginStore } = storeMod;
  const { KeepAliveManager } = keepAliveMod;

  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-ka-sync-'));
  let keepAlive = null;
  try {
    const storeProcessA = new PluginStore(tempDataDir);
    const storeProcessB = new PluginStore(tempDataDir);
    await storeProcessA.ensureInitialized();

    await storeProcessA.saveAccount(
      {
        id: 'acct-ka',
        label: 'KA Sync Account',
        email: 'ka@example.test',
        source: 'oauth',
        createdAt: new Date().toISOString(),
      },
      {
        type: 'authorized_user',
        client_id: 'test-client-ka',
        client_secret: 'test-secret-ka',
        refresh_token: 'test-refresh-ka',
      }
    );

    await storeProcessA.registerReadyCard({
      endpoint: 'm-s-sync-ep-1',
      sessionName: 'gpu-sync-1',
      accountId: 'acct-ka',
      accelerator: 'L4',
      machineShape: 'High-RAM',
      vramGb: 24,
    });

    const pinged = [];
    const mockApi = {
      async sendKeepAlive(accountId, endpoint) {
        pinged.push(`${accountId}:${endpoint}`);
        return { ok: true, status: 200 };
      },
    };

    let fakeNow = Date.parse('2026-12-09T12:00:00.000Z');
    keepAlive = new KeepAliveManager(storeProcessA, mockApi, {
      intervalMs: 60_000,
      now: () => fakeNow,
    });

    await keepAlive.hydrateFromStore();
    assert.equal(keepAlive.getStatus('m-s-sync-ep-1')?.enabled, true);

    await keepAlive.tick();
    assert.deepEqual(pinged, ['acct-ka:m-s-sync-ep-1']);

    // 1. External mutation to config.json: defaultKeepAlive true -> false
    await storeProcessB.updateConfig({ defaultKeepAlive: false });
    fakeNow += 65_000;
    await keepAlive.tick();
    assert.equal(
      keepAlive.getStatus('m-s-sync-ep-1')?.enabled,
      false,
      'KeepAliveManager.tick() must disable inherited endpoint when config.json defaultKeepAlive flips to false externally'
    );
    assert.deepEqual(pinged, ['acct-ka:m-s-sync-ep-1'], 'Disabled endpoint must not be pinged');

    // 2. External mutations to leases.json: remove ep-1, add ep-2 with explicit keepAliveEnabled: true
    await storeProcessB.removeLease('m-s-sync-ep-1');
    await storeProcessB.registerReadyCard({
      endpoint: 'm-s-sync-ep-2',
      sessionName: 'gpu-sync-2',
      accountId: 'acct-ka',
      accelerator: 'A100',
      machineShape: 'High-RAM',
      vramGb: 80,
    });
    await storeProcessB.setLeaseKeepAlive('m-s-sync-ep-2', true, { accountId: 'acct-ka' });

    fakeNow += 65_000;
    await keepAlive.tick();
    assert.equal(
      keepAlive.getStatus('m-s-sync-ep-1'),
      null,
      'KeepAliveManager.tick() must drop leases deleted externally from leases.json'
    );
    assert.equal(
      keepAlive.getStatus('m-s-sync-ep-2')?.enabled,
      true,
      'KeepAliveManager.tick() must pick up leases added externally to leases.json'
    );
    assert.deepEqual(pinged, ['acct-ka:m-s-sync-ep-1', 'acct-ka:m-s-sync-ep-2']);

    // 3. External account deletion evicts tracked entries owned by that account
    await storeProcessB.removeAccount('acct-ka');
    fakeNow += 65_000;
    await keepAlive.tick();
    assert.equal(
      keepAlive.getStatus('m-s-sync-ep-2'),
      null,
      'KeepAliveManager.tick() must evict entries whose account was removed externally'
    );
  } finally {
    keepAlive?.stop();
    fs.rmSync(tempDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Multi-harness installer: default install isolates codexHome/dshHome, --harness all is idempotent, and --uninstall-harness cleans up cleanly', async () => {
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-harness-test-'));
  const targetDir = path.join(sandboxRoot, 'plugin-target');
  const defaultCodexHome = path.join(sandboxRoot, 'codex-untouched');
  const defaultDshHome = path.join(sandboxRoot, 'dsh-untouched');
  const codexHome = path.join(sandboxRoot, 'codex-home');
  const dshHome = path.join(sandboxRoot, 'dsh-home');

  try {
    // Unit checks for parseHarnessList helper
    assert.deepEqual(parseHarnessList(undefined), ['agy']);
    assert.deepEqual(parseHarnessList('all'), ['agy', 'codex', 'dsh']);
    assert.deepEqual(parseHarnessList('codex,dsh'), ['codex', 'dsh']);
    assert.deepEqual(parseHarnessList('all', { forUninstall: true }), ['codex', 'dsh']);
    assert.throws(() => parseHarnessList('agy', { forUninstall: true }), /Cannot uninstall canonical Antigravity/);
    assert.throws(() => parseHarnessList('unknown-harness'), /Unsupported harness/);

    // 1. Default installPlugin({ targetDir }) must NOT touch codexHome or dshHome
    const defaultInstall = installPlugin({ targetDir });
    assert.equal(defaultInstall.targetDir, path.resolve(targetDir));
    assert.ok(fs.existsSync(path.join(targetDir, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(targetDir, 'dist', 'server.mjs')));
    assert.ok(fs.existsSync(path.join(targetDir, 'skills', 'colab-agent-workflow', 'SKILL.md')));
    assert.equal(fs.existsSync(defaultCodexHome), false, 'Default install must not touch codexHome');
    assert.equal(fs.existsSync(defaultDshHome), false, 'Default install must not touch dshHome');

    // Default CLI without --harness also must NOT touch CODEX_HOME / DSH_HOME
    await execFileAsync(process.execPath, [installScriptEntry, '--target', targetDir], {
      env: {
        ...process.env,
        CODEX_HOME: defaultCodexHome,
        DSH_HOME: defaultDshHome,
      },
      timeout: 15000,
    });
    assert.equal(fs.existsSync(defaultCodexHome), false, 'Default CLI install must leave CODEX_HOME untouched');
    assert.equal(fs.existsSync(defaultDshHome), false, 'Default CLI install must leave DSH_HOME untouched');

    // 2. Seed pre-existing Codex config (with unrelated sections + unmanaged agy-colab section)
    //    and DSH profiles (one with `plugins: {}`, one with unrelated plugins + unmanaged agy_colab entry)
    fs.mkdirSync(codexHome, { recursive: true });
    const codexConfigPath = path.join(codexHome, 'config.toml');
    fs.writeFileSync(
      codexConfigPath,
      [
        'model = "o3"',
        '',
        '[mcp_servers.other-tool]',
        'command = "python"',
        'args = ["-m", "other_mcp"]',
        '',
        '[mcp_servers.agy-colab]',
        'command = "old-node-bin"',
        'args = ["/stale/path/server.mjs"]',
        '',
        '[mcp_servers.agy-colab.env]',
        'STALE_VAR = "remove-me"',
        '',
        '[profiles.work]',
        'approval_policy = "on-request"',
        '',
      ].join('\n'),
      'utf8'
    );

    const alphaDir = path.join(dshHome, 'profiles', 'alpha');
    const betaDir = path.join(dshHome, 'profiles', 'beta');
    fs.mkdirSync(alphaDir, { recursive: true });
    fs.mkdirSync(betaDir, { recursive: true });
    const alphaPatchPath = path.join(alphaDir, 'cordis.patch.yml');
    const betaPatchPath = path.join(betaDir, 'cordis.patch.yml');

    fs.writeFileSync(
      alphaPatchPath,
      ['logLevel: info', 'plugins: {}', ''].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      betaPatchPath,
      [
        'plugins:',
        '  "@other/plugin:keep-before":',
        '    enabled: true',
        '  "@deepseek-ai/dsh-mcp-client:agy_colab":',
        '    serverName: agy_colab',
        '    transport: stdio',
        '    command: "old-dsh-node"',
        '    args:',
        '      - "/stale/dsh/server.mjs"',
        '  "@other/plugin:keep-after":',
        '    enabled: false',
        '',
      ].join('\n'),
      'utf8'
    );

    // 3. Run CLI --harness all against isolated temp target/codexHome/dshHome
    const isolatedEnv = {
      ...process.env,
      CODEX_HOME: codexHome,
      DSH_HOME: dshHome,
    };
    const expectedServerPath = path.join(targetDir, 'dist', 'server.mjs');
    const expectedServerJson = JSON.stringify(expectedServerPath);
    const expectedNodeJson = JSON.stringify(process.execPath);

    await execFileAsync(
      process.execPath,
      [
        installScriptEntry,
        '--target',
        targetDir,
        '--harness',
        'all',
        '--codex-home',
        codexHome,
        '--dsh-home',
        dshHome,
      ],
      { env: isolatedEnv, timeout: 15000 }
    );

    const codexTomlAfterFirst = fs.readFileSync(codexConfigPath, 'utf8');
    assert.equal(
      (codexTomlAfterFirst.match(/^\[mcp_servers\.agy-colab\]$/gm) || []).length,
      1,
      'Codex config.toml must contain exactly one [mcp_servers.agy-colab] header'
    );
    assert.ok(codexTomlAfterFirst.includes('tool_timeout_sec = 330'), 'Codex config must set tool_timeout_sec = 330');
    assert.ok(codexTomlAfterFirst.includes('startup_timeout_sec = 20'), 'Codex config must set startup_timeout_sec = 20');
    assert.ok(codexTomlAfterFirst.includes(`command = ${expectedNodeJson}`), 'Codex command must use JSON-escaped nodePath');
    assert.ok(codexTomlAfterFirst.includes(`args = [${expectedServerJson}]`), 'Codex args must point to single-source server.mjs');
    assert.ok(codexTomlAfterFirst.includes('env_vars = ['), 'Codex config must include env_vars');
    assert.ok(codexTomlAfterFirst.includes('"AGY_COLAB_DATA_DIR"'), 'Codex env_vars must forward AGY_COLAB_DATA_DIR');
    assert.ok(codexTomlAfterFirst.includes('"HTTPS_PROXY"'), 'Codex env_vars must forward HTTPS_PROXY');
    // Pre-existing unrelated sections preserved
    assert.ok(codexTomlAfterFirst.includes('model = "o3"'), 'Unrelated top-level TOML key must be preserved');
    assert.ok(codexTomlAfterFirst.includes('[mcp_servers.other-tool]'), 'Unrelated MCP server section must be preserved');
    assert.ok(codexTomlAfterFirst.includes('[profiles.work]'), 'Unrelated profile section after agy-colab must be preserved');
    assert.ok(codexTomlAfterFirst.includes('approval_policy = "on-request"'), 'Unrelated profile body must be preserved');
    // Unmanaged stale agy-colab section replaced
    assert.ok(!codexTomlAfterFirst.includes('old-node-bin'), 'Stale unmanaged Codex command must be removed');
    assert.ok(!codexTomlAfterFirst.includes('STALE_VAR'), 'Stale unmanaged Codex subtable must be removed');
    // Validate JSON-compatible array/string literals in managed block
    const envVarsLine = codexTomlAfterFirst.match(/^env_vars\s*=\s*(\[.*\])$/m);
    assert.ok(envVarsLine, 'env_vars line must be valid single-line TOML array');
    const parsedEnvVars = JSON.parse(envVarsLine[1]);
    assert.ok(Array.isArray(parsedEnvVars) && parsedEnvVars.includes('AGY_COLAB_DATA_DIR'));

    // Verify DSH YAML for alpha (`plugins: {}` expansion) and beta (unmanaged cleanup + sibling preservation)
    const alphaYamlAfterFirst = fs.readFileSync(alphaPatchPath, 'utf8');
    assert.ok(alphaYamlAfterFirst.includes('logLevel: info'), 'DSH alpha unrelated keys must be preserved');
    assert.ok(!/^plugins:\s*\{\s*\}$/m.test(alphaYamlAfterFirst), 'DSH alpha plugins: {} must be expanded to mapping');
    assert.ok(alphaYamlAfterFirst.includes('"@deepseek-ai/dsh-mcp-client:agy_colab":'));
    assert.ok(alphaYamlAfterFirst.includes('toolCallTimeoutMs: 330000'));
    assert.ok(alphaYamlAfterFirst.includes(`- ${expectedServerJson}`));
    assert.ok(alphaYamlAfterFirst.includes(`command: ${expectedNodeJson}`));

    const betaYamlAfterFirst = fs.readFileSync(betaPatchPath, 'utf8');
    assert.equal(
      (betaYamlAfterFirst.match(/@deepseek-ai\/dsh-mcp-client:agy_colab/g) || []).length,
      1,
      'DSH beta must contain exactly one agy_colab entry'
    );
    assert.ok(betaYamlAfterFirst.includes('"@other/plugin:keep-before":'), 'DSH beta earlier plugin must be preserved');
    assert.ok(betaYamlAfterFirst.includes('"@other/plugin:keep-after":'), 'DSH beta later plugin must be preserved');
    assert.ok(!betaYamlAfterFirst.includes('old-dsh-node'), 'Stale unmanaged DSH command must be removed');
    assert.ok(betaYamlAfterFirst.includes('toolCallTimeoutMs: 330000'));

    // Verify readable SKILL.md links in both Codex and DSH homes
    const codexSkillMd = path.join(codexHome, 'skills', 'colab-agent-workflow', 'SKILL.md');
    const dshSkillMd = path.join(dshHome, 'skills', 'colab-agent-workflow', 'SKILL.md');
    assert.equal(fs.existsSync(codexSkillMd), true, 'Codex skill link must expose readable SKILL.md');
    assert.equal(fs.existsSync(dshSkillMd), true, 'DSH skill link must expose readable SKILL.md');
    const codexSkillContent = fs.readFileSync(codexSkillMd, 'utf8');
    const dshSkillContent = fs.readFileSync(dshSkillMd, 'utf8');
    assert.match(codexSkillContent, /^---\r?\nname:\s*colab-agent-workflow\r?\ndescription:\s*"/);
    assert.equal(codexSkillContent, dshSkillContent, 'Codex and DSH skill links must point to the same single-source SKILL.md');

    // 4. Running --harness all twice is 100% idempotent
    await execFileAsync(
      process.execPath,
      [
        installScriptEntry,
        '--target',
        targetDir,
        '--harness',
        'all',
        '--codex-home',
        codexHome,
        '--dsh-home',
        dshHome,
      ],
      { env: isolatedEnv, timeout: 15000 }
    );
    assert.equal(fs.readFileSync(codexConfigPath, 'utf8'), codexTomlAfterFirst, 'Codex config.toml must be idempotent across runs');
    assert.equal(fs.readFileSync(alphaPatchPath, 'utf8'), alphaYamlAfterFirst, 'DSH alpha YAML must be idempotent across runs');
    assert.equal(fs.readFileSync(betaPatchPath, 'utf8'), betaYamlAfterFirst, 'DSH beta YAML must be idempotent across runs');

    // Also verify direct exported API calls are idempotent on the same directories
    const codexDirect = configureCodexHarness({ targetDir, codexHome });
    const dshDirect = configureDshHarness({ targetDir, dshHome });
    assert.equal(codexDirect.harness, 'codex');
    assert.deepEqual(dshDirect.profiles, ['alpha', 'beta']);
    assert.equal(fs.readFileSync(codexConfigPath, 'utf8'), codexTomlAfterFirst);
    assert.equal(fs.readFileSync(alphaPatchPath, 'utf8'), alphaYamlAfterFirst);
    assert.equal(fs.readFileSync(betaPatchPath, 'utf8'), betaYamlAfterFirst);

    // 5. --uninstall-harness all cleans managed blocks & skill links while preserving unrelated config & canonical targetDir
    await execFileAsync(
      process.execPath,
      [
        installScriptEntry,
        '--uninstall-harness',
        'all',
        '--codex-home',
        codexHome,
        '--dsh-home',
        dshHome,
      ],
      { env: isolatedEnv, timeout: 15000 }
    );

    const codexTomlAfterUninstall = fs.readFileSync(codexConfigPath, 'utf8');
    assert.ok(!codexTomlAfterUninstall.includes('agy-colab'), 'Uninstalled Codex config must not contain agy-colab');
    assert.ok(!codexTomlAfterUninstall.includes('managed start'), 'Uninstalled Codex config must remove managed markers');
    assert.ok(codexTomlAfterUninstall.includes('model = "o3"'), 'Uninstall must preserve unrelated Codex top-level keys');
    assert.ok(codexTomlAfterUninstall.includes('[mcp_servers.other-tool]'), 'Uninstall must preserve unrelated Codex MCP server');
    assert.ok(codexTomlAfterUninstall.includes('[profiles.work]'), 'Uninstall must preserve unrelated Codex profile');
    assert.equal(
      entryExistsLstat(path.join(codexHome, 'skills', 'colab-agent-workflow')),
      false,
      'Uninstall must remove Codex skill link'
    );

    const alphaYamlAfterUninstall = fs.readFileSync(alphaPatchPath, 'utf8');
    assert.ok(!alphaYamlAfterUninstall.includes('agy_colab'), 'Uninstalled DSH alpha must remove agy_colab');
    assert.ok(alphaYamlAfterUninstall.includes('logLevel: info'), 'Uninstall must preserve DSH alpha unrelated keys');
    assert.ok(/^plugins:\s*\{\s*\}$/m.test(alphaYamlAfterUninstall), 'Uninstall must restore empty plugins: {} in DSH alpha');

    const betaYamlAfterUninstall = fs.readFileSync(betaPatchPath, 'utf8');
    assert.ok(!betaYamlAfterUninstall.includes('agy_colab'), 'Uninstalled DSH beta must remove agy_colab');
    assert.ok(betaYamlAfterUninstall.includes('"@other/plugin:keep-before":'), 'Uninstall must preserve DSH beta earlier plugin');
    assert.ok(betaYamlAfterUninstall.includes('"@other/plugin:keep-after":'), 'Uninstall must preserve DSH beta later plugin');
    assert.equal(
      entryExistsLstat(path.join(dshHome, 'skills', 'colab-agent-workflow')),
      false,
      'Uninstall must remove DSH skill link'
    );

    // Canonical targetDir must remain intact after --uninstall-harness all
    assert.equal(fs.existsSync(path.join(targetDir, 'plugin.json')), true, 'Canonical targetDir plugin.json must stay intact');
    assert.equal(fs.existsSync(expectedServerPath), true, 'Canonical targetDir dist/server.mjs must stay intact');
    assert.equal(
      fs.existsSync(path.join(targetDir, 'skills', 'colab-agent-workflow', 'SKILL.md')),
      true,
      'Canonical targetDir SKILL.md must stay intact'
    );

    // Exported uninstall helpers are also idempotent when already clean
    const repeatUninstall = uninstallHarnessConfig({ harnesses: 'all', codexHome, dshHome });
    assert.equal(repeatUninstall.codex.configUpdated, false);
    assert.equal(repeatUninstall.codex.skillRemoved, false);
    assert.deepEqual(repeatUninstall.dsh.updatedConfigPaths, []);
    assert.equal(repeatUninstall.dsh.skillRemoved, false);
    assert.equal(uninstallCodexHarness({ codexHome }).configUpdated, false);
    assert.equal(uninstallDshHarness({ dshHome }).updatedConfigPaths.length, 0);
  } finally {
    fs.rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Loopback server idle timeout hygiene: background app_get_dashboard does NOT bump lastActivityMs while interactive/manual calls do', async () => {
  const { storeMod, loopbackMod, cacheMod } = await loadServerModules();
  const { PluginStore } = storeMod;
  const { startLoopbackUiServer } = loopbackMod;
  const { DashboardCache } = cacheMod;

  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-loopback-idle-'));
  let handle = null;
  try {
    const store = new PluginStore(tempDataDir);
    await store.ensureInitialized();
    await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });

    let fakeNow = Date.parse('2026-12-10T12:00:00.000Z');
    const mockAuth = { invalidateToken() {} };
    const mockApi = {
      async getCcuInfo() {
        return { currentBalance: 100, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ['L4'] };
      },
      async listAssignments() {
        return [];
      },
    };
    const mockRacer = {
      isRunning: () => false,
      getSnapshot: () => null,
      getVisibleSnapshots: () => [],
      getRateLimitedAccounts: () => new Map(),
      stopAndWait: async () => {},
    };

    handle = await startLoopbackUiServer({
      store,
      port: 0,
      idleTimeoutSec: 0.4,
      persistState: false,
      startKeepAlive: false,
      nowFn: () => fakeNow,
      auth: mockAuth,
      api: mockApi,
      cache: new DashboardCache(() => fakeNow),
      racer: mockRacer,
    });

    const expectedHost = `127.0.0.1:${handle.port}`;
    const expectedOrigin = `http://127.0.0.1:${handle.port}`;
    const nonce = handle.mintNonce();
    const bootstrapRes = await rawHttpRequest({
      port: handle.port,
      method: 'POST',
      reqPath: '/api/auth/bootstrap',
      headers: {
        Host: expectedHost,
        Origin: expectedOrigin,
        'Content-Type': 'application/json',
      },
      body: { nonce },
    });
    assert.equal(bootstrapRes.status, 200);
    const csrfToken = bootstrapRes.json?.csrfToken;
    const cookieInfo = extractSessionCookiePair(bootstrapRes.headers['set-cookie']);
    assert.ok(csrfToken && cookieInfo);

    const callAppTool = (name, args) =>
      rawHttpRequest({
        port: handle.port,
        method: 'POST',
        reqPath: '/api/app-tool',
        headers: {
          Host: expectedHost,
          Origin: expectedOrigin,
          Cookie: cookieInfo.pair,
          'X-Agy-Csrf': csrfToken,
          'Content-Type': 'application/json',
        },
        body: { name, arguments: args },
      });

    const tAfterBootstrap = handle.getLastActivityMs();
    assert.equal(tAfterBootstrap, fakeNow);

    // 1. Passive background polls MUST NOT update lastActivityMs
    fakeNow += 200;
    const bgRes1 = await callAppTool('app_get_dashboard', { background: true });
    assert.equal(bgRes1.status, 200);
    assert.equal(bgRes1.json?.ok, true);
    assert.equal(
      handle.getLastActivityMs(),
      tAfterBootstrap,
      'app_get_dashboard({ background: true }) must NOT bump lastActivityMs'
    );

    fakeNow += 100;
    const bgRes2 = await callAppTool('app_get_dashboard', { background: true, localOnly: true });
    assert.equal(bgRes2.status, 200);
    assert.equal(bgRes2.json?.ok, true);
    assert.equal(
      handle.getLastActivityMs(),
      tAfterBootstrap,
      'app_get_dashboard({ background: true, localOnly: true }) must NOT bump lastActivityMs'
    );

    // 2. Interactive app_get_dashboard (no background flag) MUST bump lastActivityMs
    fakeNow += 50;
    const interactiveRes = await callAppTool('app_get_dashboard', {});
    assert.equal(interactiveRes.status, 200);
    assert.equal(handle.getLastActivityMs(), fakeNow, 'interactive app_get_dashboard({}) must update lastActivityMs');

    // 3. Manual app_refresh_dashboard MUST bump lastActivityMs
    fakeNow += 100;
    const refreshRes = await callAppTool('app_refresh_dashboard', {});
    assert.equal(refreshRes.status, 200);
    assert.equal(handle.getLastActivityMs(), fakeNow, 'app_refresh_dashboard must update lastActivityMs');

    const lastInteractiveMs = handle.getLastActivityMs();

    // 4. Repeated background polls while unattended must allow idle timeout auto-shutdown
    fakeNow = lastInteractiveMs + 250;
    const bgStillOpen = await callAppTool('app_get_dashboard', { background: true });
    assert.equal(bgStillOpen.status, 200);
    assert.equal(handle.getLastActivityMs(), lastInteractiveMs);
    assert.equal(handle.isClosed(), false);

    fakeNow = lastInteractiveMs + 500;
    const exitReason = await Promise.race([
      handle.waitUntilClosed(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Loopback server did not auto-close on idle_timeout')), 2000)
      ),
    ]);
    assert.equal(exitReason, 'idle_timeout');
    assert.equal(handle.isClosed(), true);
  } finally {
    if (handle && !handle.isClosed()) {
      await handle.close('test_cleanup');
    }
    fs.rmSync(tempDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
