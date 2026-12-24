import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let sharedBuildDir = '';
let mods = {};

test.before(async () => {
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-build-assign-reconnect-'));
  const specs = [
    { src: 'src/server/net/proxy-pool.ts', out: 'proxy-pool.mjs' },
    { src: 'src/server/net/http.ts', out: 'http.mjs' },
    { src: 'src/server/state/store.ts', out: 'store.mjs' },
    { src: 'src/server/colab/api.ts', out: 'api.mjs' },
  ];

  for (const spec of specs) {
    const outfile = path.join(sharedBuildDir, spec.out);
    esbuild.buildSync({
      entryPoints: [path.join(repoRoot, spec.src)],
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile,
    });
    const key = spec.out.replace('.mjs', '');
    mods[key] = await import(pathToFileURL(outfile).href);
  }
});

test.after(() => {
  if (sharedBuildDir) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true });
  }
});

function createFakeAgentFactory() {
  const created = [];
  const factory = (uri) => {
    const agent = {
      uri,
      closed: false,
      async close() {
        this.closed = true;
      },
    };
    created.push(agent);
    return agent;
  };
  return { factory, created };
}

test('assign timeout constants match expected 15s / 45s / 10s budgets', () => {
  const { api } = mods;
  assert.equal(api.ASSIGN_GET_TIMEOUT_MS, 15_000);
  assert.equal(api.ASSIGN_POST_TIMEOUT_MS, 45_000);
  assert.equal(api.ASSIGN_RECONNECT_GET_TIMEOUT_MS, 10_000);
});

test('httpRequest skips failover and node failure/cooldown on timeout when allowFailover=false and recordTimeoutAsNodeFailure=false', async () => {
  const { ProxyPoolManager } = mods['proxy-pool'];
  const { httpRequest } = mods.http;

  const { factory, created } = createFakeAgentFactory();
  const pool = new ProxyPoolManager({ agentFactory: factory });
  const proxyConfig = {
    proxyEnabled: true,
    proxyUrl: '',
    proxyPoolStrategy: 'per_account',
    proxyPool: [
      { id: 'node-a', name: 'Node A', url: 'http://127.0.0.1:9601', enabled: true },
      { id: 'node-b', name: 'Node B', url: 'http://127.0.0.1:9602', enabled: true },
    ],
  };

  const attemptedUris = [];
  const slowAbortFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      attemptedUris.push(init.dispatcher.uri);
      const onAbort = () => {
        reject(new DOMException('The operation was aborted due to timeout', 'AbortError'));
      };
      if (init.signal?.aborted) {
        onAbort();
        return;
      }
      init.signal?.addEventListener('abort', onAbort, { once: true });
    });

  await assert.rejects(
    () =>
      httpRequest('https://colab.research.google.com/tun/m/assign', {
        method: 'POST',
        timeoutMs: 25,
        retries: 0,
        allowFailover: false,
        recordTimeoutAsNodeFailure: false,
        proxyConfig,
        accountId: 'acct-timeout-keep-healthy',
        proxyPool: pool,
        fetchFn: slowAbortFetch,
      }),
    /请求超时/
  );

  // Must NOT send a 2nd failover POST to the alternate node
  assert.equal(attemptedUris.length, 1);

  // Selected node must remain healthy with zero failures/cooldown and unclosed agent
  const snap = pool.getSnapshot(proxyConfig);
  assert.equal(snap.healthyCount, 2);
  for (const node of snap.nodes) {
    assert.equal(node.healthy, true);
    assert.equal(node.failureCount, 0);
    assert.equal(node.consecutiveFailures, 0);
    assert.equal(node.cooldownUntil, null);
  }
  assert.ok(created.every((a) => !a.closed));

  // Contrast: default recordTimeoutAsNodeFailure (true) records failure and cools node down after 2 timeouts
  const defaultCreated = [];
  const defaultPool = new ProxyPoolManager({
    agentFactory: (uri) => {
      const a = { uri, closed: false, async close() { this.closed = true; } };
      defaultCreated.push(a);
      return a;
    },
  });
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(
      () =>
        httpRequest('https://colab.research.google.com/tun/m/assign', {
          method: 'POST',
          timeoutMs: 25,
          retries: 0,
          allowFailover: false,
          proxyConfig,
          accountId: 'acct-timeout-default',
          proxyPool: defaultPool,
          fetchFn: slowAbortFetch,
        }),
      /请求超时/
    );
  }
  const defaultSnap = defaultPool.getSnapshot(proxyConfig);
  assert.equal(defaultSnap.healthyCount, 1);
  assert.equal(defaultSnap.nodes.filter((n) => n.failureCount === 2 && !n.healthy && n.cooldownUntil).length, 1);
  assert.ok(defaultCreated.some((a) => a.closed));
});

test('assignGpu immediate same-nbh reconnect GET adopts GPU allocated right as POST timed out', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-assign-adopt-'));
  try {
    const { store: storeMod, api: apiMod } = mods;
    const store = new storeMod.PluginStore(tmpDir);
    await store.ensureInitialized();
    const fakeAuth = {
      async getAccessToken() {
        return 'access-tok-1';
      },
      invalidateToken() {},
    };
    const client = new apiMod.ColabApiClient(store, fakeAuth);

    const calls = [];
    client.requestAssignRaw = async (_accountId, pathWithQuery, options) => {
      calls.push({ pathWithQuery, options });
      if (calls.length === 1) {
        return {
          ok: true,
          status: 200,
          text: JSON.stringify({ token: 'xsrf-token-step1' }),
        };
      }
      if (calls.length === 2) {
        throw new Error('请求超时 (The operation was aborted due to timeout)');
      }
      return {
        ok: true,
        status: 200,
        text: JSON.stringify({
          endpoint: 'm-s-adopted-card-01',
          accelerator: 'A100',
          runtimeProxyInfo: {
            url: 'https://colab-proxy.example.com/runtime-01',
            token: 'proxy-tok-adopted-999',
            tokenExpiresInSeconds: 3600,
          },
        }),
      };
    };

    const res = await client.assignGpu('acct-1', { accelerator: 'A100', highMem: true });

    assert.equal(res.ok, true);
    assert.equal(res.endpoint, 'm-s-adopted-card-01');
    assert.equal(res.accelerator, 'A100');
    assert.equal(res.machineShape, 'High-RAM');
    assert.equal(res.runtimeProxyInfo.url, 'https://colab-proxy.example.com/runtime-01');
    assert.equal(res.runtimeProxyInfo.token, 'proxy-tok-adopted-999');

    assert.equal(calls.length, 3);
    assert.equal(calls[0].options.method, 'GET');
    assert.equal(calls[0].options.timeoutMs, apiMod.ASSIGN_GET_TIMEOUT_MS);

    assert.equal(calls[1].options.method, 'POST');
    assert.equal(calls[1].options.body, '{}');
    assert.equal(calls[1].options.timeoutMs, apiMod.ASSIGN_POST_TIMEOUT_MS);
    assert.equal(calls[1].options.allowFailover, false);
    assert.equal(calls[1].options.recordTimeoutAsNodeFailure, false);
    assert.equal(calls[1].options.signal, undefined);

    assert.equal(calls[2].options.method, 'GET');
    assert.equal(calls[2].options.timeoutMs, apiMod.ASSIGN_RECONNECT_GET_TIMEOUT_MS);
    // All 3 requests share the exact same assignPath and nbh
    assert.equal(calls[1].pathWithQuery, calls[0].pathWithQuery);
    assert.equal(calls[2].pathWithQuery, calls[0].pathWithQuery);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('assignGpu returns UPSTREAM_TIMEOUT with pendingNotebookHash when reconnect GET returns token only, and next call reuses exact same nbh', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-assign-pending-nbh-'));
  try {
    const { store: storeMod, api: apiMod } = mods;
    const store = new storeMod.PluginStore(tmpDir);
    await store.ensureInitialized();
    const fakeAuth = {
      async getAccessToken() {
        return 'access-tok-2';
      },
      invalidateToken() {},
    };
    const client = new apiMod.ColabApiClient(store, fakeAuth);

    const firstPassPaths = [];
    let callNum = 0;
    client.requestAssignRaw = async (_accountId, pathWithQuery, _options) => {
      callNum += 1;
      if (callNum <= 3) {
        firstPassPaths.push(pathWithQuery);
      }
      if (callNum === 1) {
        return { ok: true, status: 200, text: JSON.stringify({ token: 'xsrf-1' }) };
      }
      if (callNum === 2) {
        throw new Error('请求超时 (http://user:secretpass@127.0.0.1:7897)');
      }
      if (callNum === 3) {
        // Reconnect GET sees only a fresh token (card not yet allocated)
        return { ok: true, status: 200, text: JSON.stringify({ token: 'xsrf-2' }) };
      }
      // Second assignGpu call reusing pendingNotebookHash: GET immediately returns allocated card
      return {
        ok: true,
        status: 200,
        text: JSON.stringify({
          endpoint: 'm-s-reused-nbh-card',
          accelerator: 'A100',
          runtimeProxyInfo: {
            url: 'https://colab-proxy.example.com/runtime-reused',
            token: 'proxy-tok-reused',
            tokenExpiresInSeconds: 3600,
          },
        }),
      };
    };

    const timedOutRes = await client.assignGpu('acct-2', { accelerator: 'A100' });
    assert.equal(timedOutRes.ok, false);
    assert.equal(timedOutRes.code, 'UPSTREAM_TIMEOUT');
    assert.equal(timedOutRes.ambiguousPost, true);
    assert.equal(typeof timedOutRes.pendingNotebookHash, 'string');
    assert.ok(timedOutRes.pendingNotebookHash.length >= 32);
    // Proxy credentials must be scrubbed from error message
    assert.ok(!timedOutRes.message.includes('secretpass'));
    assert.ok(timedOutRes.message.includes('http://***@127.0.0.1:7897'));

    // Next call passes pendingNotebookHash back in and must reuse exact same nbh
    let secondPassPath = '';
    const origRaw = client.requestAssignRaw;
    client.requestAssignRaw = async (accountId, pathWithQuery, options) => {
      secondPassPath = pathWithQuery;
      return origRaw.call(client, accountId, pathWithQuery, options);
    };

    const adoptedRes = await client.assignGpu('acct-2', {
      accelerator: 'A100',
      notebookHash: timedOutRes.pendingNotebookHash,
    });
    assert.equal(adoptedRes.ok, true);
    assert.equal(adoptedRes.endpoint, 'm-s-reused-nbh-card');
    assert.equal(secondPassPath, firstPassPaths[0]);
    const expectedNbh = apiMod.uuidToWebSafeBase64(timedOutRes.pendingNotebookHash);
    assert.ok(secondPassPath.includes(`nbh=${encodeURIComponent(expectedNbh)}`));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('assignGpu returns cancelled error if caller signal aborts during reconnect GET probe', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-assign-abort-probe-'));
  try {
    const { store: storeMod, api: apiMod } = mods;
    const store = new storeMod.PluginStore(tmpDir);
    await store.ensureInitialized();
    const fakeAuth = {
      async getAccessToken() {
        return 'access-tok-3';
      },
      invalidateToken() {},
    };
    const client = new apiMod.ColabApiClient(store, fakeAuth);
    const ac = new AbortController();

    let step = 0;
    client.requestAssignRaw = async () => {
      step += 1;
      if (step === 1) {
        return { ok: true, status: 200, text: JSON.stringify({ token: 'xsrf-abort' }) };
      }
      if (step === 2) {
        throw new Error('请求超时 (45000ms)');
      }
      ac.abort();
      throw new DOMException('Aborted', 'AbortError');
    };

    const res = await client.assignGpu('acct-3', { accelerator: 'T4', signal: ac.signal });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ERROR');
    assert.equal(res.status, 0);
    assert.equal(res.message, '已取消');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
