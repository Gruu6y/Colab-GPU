import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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
    { src: 'src/server/colab/runtime.ts', out: 'runtime.mjs' },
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

function makeCreds(tag, quotaProjectId = `agy-colab-api-${tag.padEnd(8, '0').slice(0, 8)}`) {
  return {
    type: 'authorized_user',
    client_id: 'test-client-id',
    client_secret: 'test-client-secret',
    refresh_token: `refresh-${tag}`,
    quota_project_id: quotaProjectId,
    colab_api_enabled: true,
  };
}

function createFakeAuth() {
  return {
    async getAccessToken(accountId) {
      return `access-tok-${accountId}`;
    },
    invalidateToken() {},
  };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function startPublicApiMock(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const entry = {
      method: req.method || 'GET',
      url: req.url || '/',
      headers: { ...req.headers },
      body,
      rawReq: req,
      rawRes: res,
    };
    requests.push(entry);
    try {
      const result = await handler(entry, res);
      if (!res.writableEnded && result) {
        const status = result.status ?? 200;
        const headers = { 'Content-Type': 'application/json', ...(result.headers || {}) };
        res.writeHead(status, headers);
        res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body ?? {}));
      }
    } catch {
      if (!res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock server error' } }));
      }
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    domain: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function seedAccount(store, id, quotaProjectId) {
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
  await store.saveAccount(
    {
      id,
      label: id,
      email: `${id}@example.com`,
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    makeCreds(id, quotaProjectId)
  );
}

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
      httpRequest('https://colaboratory.googleapis.com/v1beta/runtimes', {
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
        httpRequest('https://colaboratory.googleapis.com/v1beta/runtimes', {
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

test('Public API assignGpu runs POST /v1beta/runtimes + multi-poll :wait LRO (simulating >30s A100 80G), extracts endpoint when connectionInfo.endpoint is null, and supports :wait 404/501 fallback', async (t) => {
  const { store: storeMod, api: apiMod, runtime: runtimeMod } = mods;

  // Verify pure helpers: parseEndpointFromProxyUrl & formatShapeLabel
  assert.equal(
    apiMod.parseEndpointFromProxyUrl(
      'https://8080-gpu-a100-hm-ass1c0-2plkayt9zri8i-c.asia-southeast1.prod.r.colab.dev'
    ),
    'gpu-a100-hm-ass1c0-2plkayt9zri8i'
  );
  assert.equal(
    apiMod.parseEndpointFromProxyUrl('https://8080-m-s-abc123def-b.us-east5.prod.r.colab.dev'),
    'm-s-abc123def'
  );
  assert.equal(apiMod.parseEndpointFromProxyUrl('not-a-valid-url'), null);
  assert.equal(runtimeMod.formatShapeLabel('SHAPE_HIGHMEM'), 'High-RAM');
  assert.equal(runtimeMod.formatShapeLabel('shape_highmem'), 'High-RAM');
  assert.equal(runtimeMod.formatShapeLabel('SHAPE_STANDARD'), 'Standard');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-v1beta-multipoll-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await seedAccount(store, 'acct-a100', 'agy-colab-api-a1000001');

  let capturedRuntimeId = '';
  let capturedRequestId = '';
  let waitPolls = 0;
  let fallbackMode = false;
  let plainGetPolls = 0;

  const mock = await startPublicApiMock((req) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && parsed.pathname === '/v1beta/runtimes') {
      capturedRuntimeId = parsed.searchParams.get('runtimeId') || '';
      capturedRequestId = parsed.searchParams.get('requestId') || '';
      assert.match(capturedRuntimeId, /^r-/);
      assert.ok(capturedRequestId.length >= 16);
      assert.equal(req.headers['x-goog-user-project'], 'agy-colab-api-a1000001');
      assert.equal(parsed.searchParams.has('authuser'), false);
      const body = JSON.parse(req.body);
      assert.deepEqual(body, {
        runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
      });
      return {
        status: 200,
        body: { name: 'operations/op-a100-hm-80g', done: false },
      };
    }

    if (req.method === 'GET' && parsed.pathname === '/v1/operations/op-a100-hm-80g:wait') {
      assert.equal(parsed.searchParams.get('timeout'), '30s');
      if (fallbackMode) {
        return { status: 501, body: { error: { code: 501, message: 'wait not implemented' } } };
      }
      waitPolls += 1;
      if (waitPolls === 1) {
        // Simulates >30s A100 80G spin-up still running after first :wait window
        return { status: 200, body: { name: 'operations/op-a100-hm-80g', done: false } };
      }
      return {
        status: 200,
        body: {
          name: 'operations/op-a100-hm-80g',
          done: true,
          response: {
            name: `runtimes/${capturedRuntimeId}`,
            state: 'RUNNING',
            runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
            connectionInfo: {
              endpoint: null,
              url: 'https://8080-gpu-a100-hm-ass1c0-2plkayt9zri8i-c.asia-southeast1.prod.r.colab.dev',
              token: 'proxy-tok-a100-80g',
              expireTime: new Date(Date.now() + 3600_000).toISOString(),
            },
          },
        },
      };
    }

    if (req.method === 'GET' && parsed.pathname === '/v1/operations/op-a100-hm-80g') {
      plainGetPolls += 1;
      return {
        status: 200,
        body: {
          name: 'operations/op-a100-hm-80g',
          done: true,
          response: {
            name: `runtimes/${capturedRuntimeId}`,
            state: 'RUNNING',
            runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
            connectionInfo: {
              endpoint: null,
              url: 'https://8080-gpu-a100-hm-fallback99-a.us-central1.prod.r.colab.dev',
              token: 'proxy-tok-fallback',
              expireTime: new Date(Date.now() + 3600_000).toISOString(),
            },
          },
        },
      };
    }

    return { status: 404, body: { error: { code: 404, message: `unhandled ${req.method} ${req.url}` } } };
  });
  t.after(() => mock.close());

  const client = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: mock.domain,
    publicApiDomain: mock.domain,
    crmDomain: mock.domain,
    serviceUsageDomain: mock.domain,
  });

  // 1. Multi-poll :wait succeeding on poll #2
  const res = await client.assignGpu('acct-a100', { accelerator: 'A100', highMem: true });
  assert.equal(res.ok, true);
  assert.equal(waitPolls, 2, 'A100 80G LRO must poll :wait twice across >30s spin-up');
  assert.equal(res.endpoint, 'gpu-a100-hm-ass1c0-2plkayt9zri8i');
  assert.equal(res.runtimeName, `runtimes/${capturedRuntimeId}`);
  assert.equal(res.accelerator, 'A100');
  assert.equal(res.machineShape, 'High-RAM');
  assert.equal(res.runtimeProxyInfo.token, 'proxy-tok-a100-80g');
  assert.ok(res.runtimeProxyInfo.tokenExpiresInSeconds > 3000);

  // 2. Fallback to GET /v1/operations/{id} when :wait returns 501
  fallbackMode = true;
  const fallbackRes = await client.assignGpu('acct-a100', { accelerator: 'A100', highMem: true });
  assert.equal(fallbackRes.ok, true);
  assert.equal(plainGetPolls, 1);
  assert.equal(fallbackRes.endpoint, 'gpu-a100-hm-fallback99');
});

test('assignGpu sends SHAPE_HIGHMEM ONLY for A100/T4 with highMem=true and forces SHAPE_STANDARD for L4/G4/H100', async (t) => {
  const { store: storeMod, api: apiMod } = mods;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-v1beta-shapes-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await seedAccount(store, 'acct-shape', 'agy-colab-api-shape001');

  const sentSpecs = [];
  const mock = await startPublicApiMock((req) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && parsed.pathname === '/v1beta/runtimes') {
      const runtimeId = parsed.searchParams.get('runtimeId');
      const body = JSON.parse(req.body);
      sentSpecs.push(body.runtimeSpec);
      return {
        status: 200,
        body: {
          name: `operations/op-${runtimeId}`,
          done: true,
          response: {
            name: `runtimes/${runtimeId}`,
            state: 'RUNNING',
            runtimeSpec: body.runtimeSpec,
            connectionInfo: {
              endpoint: `ep-${body.runtimeSpec.accelerator.toLowerCase()}`,
              url: `https://8080-ep-${body.runtimeSpec.accelerator.toLowerCase()}-a.us-east5.prod.r.colab.dev`,
              token: 'tok-shape',
              expireTime: new Date(Date.now() + 3600_000).toISOString(),
            },
          },
        },
      };
    }
    return { status: 404, body: {} };
  });
  t.after(() => mock.close());

  const client = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: mock.domain,
    publicApiDomain: mock.domain,
    crmDomain: mock.domain,
    serviceUsageDomain: mock.domain,
  });

  const cases = [
    { accelerator: 'A100', highMem: true, expectedShape: 'SHAPE_HIGHMEM', expectedLabel: 'High-RAM' },
    { accelerator: 'T4', highMem: true, expectedShape: 'SHAPE_HIGHMEM', expectedLabel: 'High-RAM' },
    { accelerator: 'A100', highMem: false, expectedShape: 'SHAPE_STANDARD', expectedLabel: 'Standard' },
    { accelerator: 'T4', highMem: false, expectedShape: 'SHAPE_STANDARD', expectedLabel: 'Standard' },
    { accelerator: 'L4', highMem: true, expectedShape: 'SHAPE_STANDARD', expectedLabel: 'Standard' },
    { accelerator: 'G4', highMem: true, expectedShape: 'SHAPE_STANDARD', expectedLabel: 'Standard' },
    { accelerator: 'H100', highMem: true, expectedShape: 'SHAPE_STANDARD', expectedLabel: 'Standard' },
  ];

  for (const c of cases) {
    const res = await client.assignGpu('acct-shape', { accelerator: c.accelerator, highMem: c.highMem });
    assert.equal(res.ok, true);
    assert.equal(res.machineShape, c.expectedLabel);
  }

  assert.deepEqual(
    sentSpecs,
    cases.map((c) => ({ variant: 'VARIANT_GPU', accelerator: c.accelerator, shape: c.expectedShape }))
  );
});

test('assignGpu returns ambiguousPost + pendingNotebookHash on mid-LRO network error/timeout and idempotently resumes, plus ALREADY_EXISTS (code 6 & HTTP 409) recovers via GET /v1beta/runtimes/{id}', async (t) => {
  const { store: storeMod, api: apiMod } = mods;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-v1beta-resume-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await seedAccount(store, 'acct-resume', 'agy-colab-api-resm0001');

  let failFirstWait = true;
  let mode = 'resume_after_network_drop';
  const postCalls = [];
  const waitCalls = [];
  const getRuntimeCalls = [];

  const mock = await startPublicApiMock((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'POST' && parsed.pathname === '/v1beta/runtimes') {
      const runtimeId = parsed.searchParams.get('runtimeId');
      const requestId = parsed.searchParams.get('requestId');
      postCalls.push({ runtimeId, requestId });

      if (mode === 'already_exists_rpc6') {
        return {
          status: 200,
          body: {
            name: 'operations/op-exists-rpc6',
            done: true,
            error: { code: 6, message: 'ALREADY_EXISTS: runtime already exists' },
          },
        };
      }
      if (mode === 'already_exists_http409') {
        return {
          status: 409,
          body: { error: { code: 409, status: 'ALREADY_EXISTS', message: 'Runtime already exists' } },
        };
      }
      return {
        status: 200,
        body: { name: `operations/op-resume-${runtimeId}`, done: false },
      };
    }

    if (req.method === 'GET' && parsed.pathname.includes('/operations/op-resume-')) {
      waitCalls.push(parsed.pathname);
      if (failFirstWait) {
        failFirstWait = false;
        // Abruptly sever socket mid-LRO to simulate transient mid-LRO network drop
        res.socket.destroy();
        return;
      }
      const runtimeId = postCalls[0].runtimeId;
      return {
        status: 200,
        body: {
          name: `operations/op-resume-${runtimeId}`,
          done: true,
          response: {
            name: `runtimes/${runtimeId}`,
            state: 'RUNNING',
            runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
            connectionInfo: {
              endpoint: 'gpu-a100-hm-resumed',
              url: 'https://8080-gpu-a100-hm-resumed-a.us-east5.prod.r.colab.dev',
              token: 'tok-resumed-123',
              expireTime: new Date(Date.now() + 3600_000).toISOString(),
            },
          },
        },
      };
    }

    if (req.method === 'GET' && parsed.pathname.startsWith('/v1beta/runtimes/r-')) {
      const runtimeId = parsed.pathname.replace('/v1beta/runtimes/', '');
      getRuntimeCalls.push(runtimeId);
      return {
        status: 200,
        body: {
          name: `runtimes/${runtimeId}`,
          state: 'RUNNING',
          runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'G4', shape: 'SHAPE_STANDARD' },
          connectionInfo: {
            endpoint: `ep-recovered-${mode}`,
            url: `https://8080-ep-recovered-${mode}-a.us-east5.prod.r.colab.dev`,
            token: `tok-${mode}`,
            expireTime: new Date(Date.now() + 3600_000).toISOString(),
          },
        },
      };
    }

    return { status: 404, body: {} };
  });
  t.after(() => mock.close());

  const client = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: mock.domain,
    publicApiDomain: mock.domain,
    crmDomain: mock.domain,
    serviceUsageDomain: mock.domain,
  });

  // 1. Mid-LRO network failure returns ambiguousPost + pendingNotebookHash
  const failed = await client.assignGpu('acct-resume', { accelerator: 'A100', highMem: true });
  assert.equal(failed.ok, false);
  assert.ok(failed.code === 'NETWORK_ERROR' || failed.code === 'UPSTREAM_TIMEOUT');
  assert.equal(failed.ambiguousPost, true);
  assert.equal(typeof failed.pendingNotebookHash, 'string');
  const pendingMeta = JSON.parse(failed.pendingNotebookHash);
  assert.equal(pendingMeta.runtimeId, postCalls[0].runtimeId);
  assert.equal(pendingMeta.requestId, postCalls[0].requestId);
  assert.ok(pendingMeta.operationName?.includes('op-resume-'));

  // 2. Next attempt passing notebookHash=pendingNotebookHash idempotently resumes exact same runtimeId/requestId/operation
  const resumed = await client.assignGpu('acct-resume', {
    accelerator: 'A100',
    highMem: true,
    notebookHash: failed.pendingNotebookHash,
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.endpoint, 'gpu-a100-hm-resumed');
  assert.equal(resumed.runtimeName, `runtimes/${postCalls[0].runtimeId}`);
  if (postCalls.length > 1) {
    assert.equal(postCalls[1].runtimeId, postCalls[0].runtimeId);
    assert.equal(postCalls[1].requestId, postCalls[0].requestId);
  }

  // 3. ALREADY_EXISTS via LRO RPC code === 6 recovers via GET /v1beta/runtimes/{id}
  mode = 'already_exists_rpc6';
  const rec6 = await client.assignGpu('acct-resume', { accelerator: 'G4' });
  assert.equal(rec6.ok, true);
  assert.equal(rec6.endpoint, 'ep-recovered-already_exists_rpc6');
  assert.ok(getRuntimeCalls.length >= 1);

  // 4. ALREADY_EXISTS via HTTP 409 recovers via GET /v1beta/runtimes/{id}
  mode = 'already_exists_http409';
  const rec409 = await client.assignGpu('acct-resume', { accelerator: 'G4' });
  assert.equal(rec409.ok, true);
  assert.equal(rec409.endpoint, 'ep-recovered-already_exists_http409');
  assert.ok(getRuntimeCalls.length >= 2);
});

test('Detached LRO Reaper returns cancelled immediately (<200ms) on abort while background reaper waits for LRO and sends DELETE /v1beta/runtimes/{id}?allowMissing=true', async (t) => {
  const { store: storeMod, api: apiMod } = mods;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-v1beta-reaper-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await seedAccount(store, 'acct-reap', 'agy-colab-api-reap0001');

  let runtimeId = '';
  let waitAttempt = 0;
  let releaseSecondWait = null;
  const deletedUrls = [];

  const mock = await startPublicApiMock(async (req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && parsed.pathname === '/v1beta/runtimes') {
      runtimeId = parsed.searchParams.get('runtimeId');
      return {
        status: 200,
        body: { name: 'operations/op-orphan-reap', done: false },
      };
    }

    if (req.method === 'GET' && parsed.pathname.includes('/operations/op-orphan-reap')) {
      waitAttempt += 1;
      if (waitAttempt === 1) {
        // Hold first :wait open until caller aborts (or timeout)
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 2500);
          req.rawReq.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        if (!res.writableEnded) {
          return { status: 200, body: { name: 'operations/op-orphan-reap', done: false } };
        }
        return;
      }
      // Detached background reaper's poll: wait for test signal then complete LRO with newly allocated runtime
      await new Promise((resolve) => {
        releaseSecondWait = resolve;
        setTimeout(resolve, 60);
      });
      return {
        status: 200,
        body: {
          name: 'operations/op-orphan-reap',
          done: true,
          response: {
            name: `runtimes/${runtimeId}`,
            state: 'RUNNING',
            runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
            connectionInfo: {
              endpoint: 'gpu-a100-hm-orphan',
              url: 'https://8080-gpu-a100-hm-orphan-a.us-east5.prod.r.colab.dev',
              token: 'tok-orphan',
              expireTime: new Date(Date.now() + 3600_000).toISOString(),
            },
          },
        },
      };
    }

    if (req.method === 'DELETE' && parsed.pathname.startsWith('/v1beta/runtimes/')) {
      deletedUrls.push(req.url);
      return { status: 200, body: {} };
    }

    return { status: 404, body: {} };
  });
  t.after(() => mock.close());

  const client = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: mock.domain,
    publicApiDomain: mock.domain,
    crmDomain: mock.domain,
    serviceUsageDomain: mock.domain,
  });

  const ac = new AbortController();
  const assignPromise = client.assignGpu('acct-reap', {
    accelerator: 'A100',
    highMem: true,
    signal: ac.signal,
  });

  // Wait until POST + first :wait are in flight, then abort caller signal
  const deadline = Date.now() + 1000;
  while (waitAttempt < 1 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(waitAttempt, 1);

  const abortStartMs = Date.now();
  ac.abort();
  const res = await assignPromise;
  const abortElapsedMs = Date.now() - abortStartMs;

  assert.equal(res.ok, false);
  assert.equal(res.code, 'ERROR');
  assert.equal(res.status, 0);
  assert.equal(res.message, '已取消');
  assert.ok(abortElapsedMs < 200, `assignGpu abort must return immediately (<200ms), took ${abortElapsedMs}ms`);

  // Release & deterministically wait for detached background reaper to finish DELETE
  if (releaseSecondWait) releaseSecondWait();
  if (typeof client.waitForDetachedReapersForTest === 'function') {
    await client.waitForDetachedReapersForTest();
  } else {
    const waitDeleteDeadline = Date.now() + 3000;
    while (deletedUrls.length === 0 && Date.now() < waitDeleteDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  assert.equal(
    deletedUrls.includes(`/v1beta/runtimes/${runtimeId}?allowMissing=true`),
    true,
    `Expected detached reaper to send DELETE /v1beta/runtimes/${runtimeId}?allowMissing=true, got ${JSON.stringify(deletedUrls)}`
  );
});

test('Official colab-vscode v2 LRO error classification maps NO_RUNTIMES and unknown code=9 to NO_CAPACITY (never NOT_ENTITLED)', async (t) => {
  const { store: storeMod, api: apiMod } = mods;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-v1beta-errors-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await seedAccount(store, 'acct-err', 'agy-colab-api-err00001');

  let currentResponse = { status: 200, body: {} };
  const mock = await startPublicApiMock((req) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && parsed.pathname === '/v1beta/runtimes') {
      return currentResponse;
    }
    return { status: 404, body: {} };
  });
  t.after(() => mock.close());

  const client = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: mock.domain,
    publicApiDomain: mock.domain,
    crmDomain: mock.domain,
    serviceUsageDomain: mock.domain,
  });

  const errorCases = [
    {
      label: 'LRO code=9 NO_RUNTIMES',
      response: {
        status: 200,
        body: {
          name: 'operations/op-e1',
          done: true,
          error: { code: 9, message: 'NO_RUNTIMES available in region', details: [{ reason: 'NO_RUNTIMES' }] },
        },
      },
      expectedCode: 'NO_CAPACITY',
    },
    {
      label: 'LRO code=9 unknown sub-reason must map to NO_CAPACITY (NOT NOT_ENTITLED!)',
      response: {
        status: 200,
        body: {
          name: 'operations/op-e2',
          done: true,
          error: {
            code: 9,
            message: 'FAILED_PRECONDITION: temporary backend constraint',
            details: [{ reason: 'BRAND_NEW_UNKNOWN_SUBREASON' }],
          },
        },
      },
      expectedCode: 'NO_CAPACITY',
    },
    {
      label: 'LRO code=8 RESOURCE_EXHAUSTED',
      response: {
        status: 200,
        body: { name: 'operations/op-e3', done: true, error: { code: 8, message: 'RESOURCE_EXHAUSTED' } },
      },
      expectedCode: 'NO_CAPACITY',
    },
    {
      label: 'LRO code=4 DEADLINE_EXCEEDED',
      response: {
        status: 200,
        body: { name: 'operations/op-e4', done: true, error: { code: 4, message: 'DEADLINE_EXCEEDED' } },
      },
      expectedCode: 'NO_CAPACITY',
    },
    {
      label: 'LRO code=14 UNAVAILABLE',
      response: {
        status: 200,
        body: { name: 'operations/op-e5', done: true, error: { code: 14, message: 'UNAVAILABLE' } },
      },
      expectedCode: 'NO_CAPACITY',
    },
    {
      label: 'LRO DENYLISTED',
      response: {
        status: 200,
        body: {
          name: 'operations/op-e6',
          done: true,
          error: { code: 7, message: 'Account DENYLISTED', details: [{ reason: 'DENYLISTED' }] },
        },
      },
      expectedCode: 'DENYLISTED',
    },
    {
      label: 'LRO TOO_MANY_ACTIVE_RUNTIMES',
      response: {
        status: 200,
        body: {
          name: 'operations/op-e7',
          done: true,
          error: {
            code: 9,
            message: 'TOO_MANY_ACTIVE_RUNTIMES',
            details: [{ reason: 'TOO_MANY_ACTIVE_RUNTIMES' }],
          },
        },
      },
      expectedCode: 'TOO_MANY_ASSIGNMENTS',
    },
    {
      label: 'LRO QUOTA_EXCEEDED_USAGE_TIME',
      response: {
        status: 200,
        body: {
          name: 'operations/op-e8',
          done: true,
          error: { code: 8, message: 'QUOTA_EXCEEDED_USAGE_TIME' },
        },
      },
      expectedCode: 'TOO_MANY_ASSIGNMENTS',
    },
    {
      label: 'LRO INSUFFICIENT_QUOTA',
      response: {
        status: 200,
        body: {
          name: 'operations/op-e9',
          done: true,
          error: { code: 8, message: 'INSUFFICIENT_QUOTA' },
        },
      },
      expectedCode: 'TOO_MANY_ASSIGNMENTS',
    },
    {
      label: 'HTTP 412 -> TOO_MANY_ASSIGNMENTS',
      response: { status: 412, body: { error: { code: 412, message: 'Precondition failed' } } },
      expectedCode: 'TOO_MANY_ASSIGNMENTS',
    },
    {
      label: 'HTTP 429 -> RATE_LIMITED',
      response: { status: 429, body: { error: { code: 429, message: 'Too many requests' } } },
      expectedCode: 'RATE_LIMITED',
    },
    {
      label: 'HTTP 400 -> NOT_ENTITLED',
      response: { status: 400, body: { error: { code: 400, message: 'Invalid accelerator for tier' } } },
      expectedCode: 'NOT_ENTITLED',
    },
    {
      label: 'Explicit INELIGIBLE reason -> NOT_ENTITLED',
      response: {
        status: 200,
        body: {
          name: 'operations/op-e10',
          done: true,
          error: { code: 9, message: 'Tier INELIGIBLE for H100', details: [{ reason: 'INELIGIBLE' }] },
        },
      },
      expectedCode: 'NOT_ENTITLED',
    },
  ];

  for (const c of errorCases) {
    currentResponse = c.response;
    const res = await client.assignGpu('acct-err', { accelerator: 'A100', highMem: true });
    assert.equal(res.ok, false, `${c.label} should return ok=false`);
    assert.equal(res.code, c.expectedCode, `${c.label}: expected ${c.expectedCode}, got ${res.code} (${res.message})`);
  }
});

test('Single-card refreshRuntimeProxyToken via GET /v1beta/{runtimeName}, stopAndVerify via DELETE ?allowMissing=true, listAssignments CPU normalization, and store runtimeName preservation', async (t) => {
  const { store: storeMod, api: apiMod } = mods;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-v1beta-lifecycle-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await seedAccount(store, 'acct-lc', 'agy-colab-api-life0001');

  let runtimeAlive = true;
  let tokenVersion = 1;
  const seenRequests = [];

  const mock = await startPublicApiMock((req) => {
    seenRequests.push(`${req.method} ${req.url}`);
    const parsed = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && parsed.pathname === '/v1beta/runtimes') {
      return {
        status: 200,
        body: {
          runtimes: runtimeAlive
            ? [
                {
                  name: 'runtimes/r-lc-gpu-1',
                  state: 'RUNNING',
                  runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
                  connectionInfo: {
                    endpoint: null,
                    url: 'https://8080-gpu-a100-hm-lc01-a.asia-southeast1.prod.r.colab.dev',
                    token: `tok-v${tokenVersion}`,
                    expireTime: new Date(Date.now() + 3600_000).toISOString(),
                  },
                },
                {
                  name: 'runtimes/r-lc-cpu-2',
                  state: 'RUNNING',
                  runtimeSpec: { variant: 'VARIANT_CPU', accelerator: 'NONE', shape: 'SHAPE_STANDARD' },
                  connectionInfo: {
                    endpoint: 'm-s-cpu-lc02',
                    url: 'https://8080-m-s-cpu-lc02-b.us-east5.prod.r.colab.dev',
                    token: 'tok-cpu',
                    expireTime: new Date(Date.now() + 3600_000).toISOString(),
                  },
                },
              ]
            : [],
        },
      };
    }

    if (req.method === 'GET' && parsed.pathname === '/v1beta/runtimes/r-lc-gpu-1') {
      if (!runtimeAlive) {
        return { status: 404, body: { error: { code: 404, message: 'Not found' } } };
      }
      tokenVersion += 1;
      return {
        status: 200,
        body: {
          name: 'runtimes/r-lc-gpu-1',
          state: 'RUNNING',
          runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
          connectionInfo: {
            endpoint: null,
            url: 'https://8080-gpu-a100-hm-lc01-a.asia-southeast1.prod.r.colab.dev',
            token: `tok-refreshed-v${tokenVersion}`,
            expireTime: new Date(Date.now() + 3500_000).toISOString(),
          },
        },
      };
    }

    if (req.method === 'DELETE' && parsed.pathname === '/v1beta/runtimes/r-lc-gpu-1') {
      assert.equal(parsed.searchParams.get('allowMissing'), 'true');
      runtimeAlive = false;
      return { status: 200, body: {} };
    }

    return { status: 404, body: {} };
  });
  t.after(() => mock.close());

  const client = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: mock.domain,
    publicApiDomain: mock.domain,
    crmDomain: mock.domain,
    serviceUsageDomain: mock.domain,
  });

  // 1. listAssignments maps null endpoint via URL extraction, SHAPE_HIGHMEM -> High-RAM, VARIANT_CPU/NONE -> CPU
  const listed = await client.listAssignments('acct-lc');
  assert.equal(listed.length, 2);
  assert.equal(listed[0].endpoint, 'gpu-a100-hm-lc01');
  assert.equal(listed[0].runtimeName, 'runtimes/r-lc-gpu-1');
  assert.equal(listed[0].accelerator, 'A100');
  assert.equal(listed[0].machineShape, 'High-RAM');
  assert.equal(listed[1].endpoint, 'm-s-cpu-lc02');
  assert.equal(listed[1].runtimeName, 'runtimes/r-lc-cpu-2');
  assert.equal(listed[1].accelerator, 'CPU');
  assert.equal(listed[1].machineShape, 'Standard');

  // 2. Single-card refreshRuntimeProxyToken calls GET /v1beta/runtimes/r-lc-gpu-1 directly (NOT listAssignments)
  const reqCountBeforeRefresh = seenRequests.length;
  const refreshed = await client.refreshRuntimeProxyToken('acct-lc', 'gpu-a100-hm-lc01', 'runtimes/r-lc-gpu-1');
  assert.ok(refreshed);
  assert.equal(refreshed.proxyToken, 'tok-refreshed-v2');
  assert.equal(refreshed.runtimeName, 'runtimes/r-lc-gpu-1');
  assert.ok(refreshed.tokenExpiresInSeconds > 3000);
  assert.deepEqual(seenRequests.slice(reqCountBeforeRefresh), ['GET /v1beta/runtimes/r-lc-gpu-1']);

  // 3. store.upsertRuntimeSession & lease transitions preserve runtimeName across subsequent updates
  await store.upsertRuntimeSession('gpu-a100-hm-lc01', {
    accountId: 'acct-lc',
    runtimeName: 'runtimes/r-lc-gpu-1',
    proxyUrl: 'https://8080-gpu-a100-hm-lc01-a.asia-southeast1.prod.r.colab.dev',
    proxyToken: 'tok-refreshed-v2',
  });
  await store.upsertRuntimeSession('gpu-a100-hm-lc01', { kernelId: 'kern-101' });
  await store.upsertRuntimeSession('gpu-a100-hm-lc01', { shellKernelId: 'shell-202' });
  await store.upsertRuntimeSession('gpu-a100-hm-lc01', { hfInjectedHash: 'hf-hash-303', driveMounted: true });
  const persistedSession = await store.getRuntimeSession('gpu-a100-hm-lc01');
  assert.equal(persistedSession?.runtimeName, 'runtimes/r-lc-gpu-1', 'upsertRuntimeSession must preserve runtimeName across kernelId/shellKernelId/drive updates');
  assert.equal(persistedSession?.kernelId, 'kern-101');
  assert.equal(persistedSession?.shellKernelId, 'shell-202');
  assert.equal(persistedSession?.driveMounted, true);

  await store.registerReadyCard({
    endpoint: 'gpu-a100-hm-lc01',
    runtimeName: 'runtimes/r-lc-gpu-1',
    sessionName: 's-lc-1',
    accountId: 'acct-lc',
    accelerator: 'A100',
    machineShape: 'High-RAM',
    vramGb: 80,
  });
  await store.claimReadyCard('gpu-a100-hm-lc01', 'agent-1', 'training');
  await store.updateLease('gpu-a100-hm-lc01', 'agent-1', 'epoch 2');
  let lease = (await store.getLeases())['gpu-a100-hm-lc01'];
  assert.equal(lease?.runtimeName, 'runtimes/r-lc-gpu-1');
  await store.releaseCardToReady('gpu-a100-hm-lc01', 'done');
  lease = (await store.getLeases())['gpu-a100-hm-lc01'];
  assert.equal(lease?.runtimeName, 'runtimes/r-lc-gpu-1');

  // 4. stopAndVerify sends DELETE /v1beta/runtimes/r-lc-gpu-1?allowMissing=true and verifies gone
  const stopped = await client.stopAndVerify('acct-lc', 'gpu-a100-hm-lc01', 'runtimes/r-lc-gpu-1');
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.remainingCount, 0);
  assert.ok(seenRequests.includes('DELETE /v1beta/runtimes/r-lc-gpu-1?allowMissing=true'));

  // 5. refreshRuntimeProxyToken after deletion returns null on 404
  const afterStopRefresh = await client.refreshRuntimeProxyToken('acct-lc', 'gpu-a100-hm-lc01', 'runtimes/r-lc-gpu-1');
  assert.equal(afterStopRefresh, null);
});
