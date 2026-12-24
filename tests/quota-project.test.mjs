import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let sharedBuildDir = '';
let mods = null;

async function loadModules() {
  if (mods) return mods;
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-quota-project-build-'));
  const specs = [
    { key: 'store', src: 'src/server/state/store.ts' },
    { key: 'auth', src: 'src/server/colab/auth.ts' },
    { key: 'legacy', src: 'src/server/state/legacy-sync.ts' },
    { key: 'api', src: 'src/server/colab/api.ts' },
  ];

  const loaded = {};
  for (const spec of specs) {
    const outfile = path.join(sharedBuildDir, `${spec.key}.mjs`);
    esbuild.buildSync({
      entryPoints: [path.join(repoRoot, spec.src)],
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile,
    });
    loaded[spec.key] = await import(pathToFileURL(outfile).href);
  }
  mods = loaded;
  return mods;
}

test.after(() => {
  if (sharedBuildDir) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true });
    sharedBuildDir = '';
  }
});

function makeCreds(tag, extra = {}) {
  return {
    type: 'authorized_user',
    client_id: 'test-client-id',
    client_secret: 'test-client-secret',
    refresh_token: `refresh-${tag}`,
    ...extra,
  };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function startMockServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const entry = {
      method: req.method || 'GET',
      url: req.url || '/',
      headers: { ...req.headers },
      body,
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
    } catch (err) {
      if (!res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: String(err) } }));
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

function createFakeAuth() {
  return {
    async getAccessToken(accountId) {
      return `fake-access-token-${accountId}`;
    },
    invalidateToken() {},
  };
}

test('Quota project bootstrap skips paid/custom projects, respects candidate priority, falls back on 403, self-bootstraps serviceusage, and enforces x-goog-user-project header boundaries', async (t) => {
  const { store: storeMod, api: apiMod } = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-qp-multi-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
  await store.saveAccount(
    {
      id: 'acct-multi',
      label: 'Multi',
      email: 'multi@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    makeCreds('multi')
  );

  const suCheckedProjects = [];
  let suSelfEnabled = false;
  let suEnableOpPolls = 0;
  let colabEnabled = false;
  let colabEnableOpPolls = 0;

  const crmServer = await startMockServer((req) => {
    if (req.method === 'GET' && req.url.startsWith('/v3/projects:search')) {
      return {
        status: 200,
        body: {
          projects: [
            // Paid / custom projects MUST NEVER be selected or probed
            { projectId: 'vt-ash-paid-001', displayName: 'VT Ash Paid', state: 'ACTIVE' },
            { projectId: 'my-first-project-002', displayName: 'My First Project', state: 'ACTIVE' },
            { projectId: 'gen-lang-client-999999', displayName: 'Renamed Paid Gemini', state: 'ACTIVE' },
            // Safe free candidates (intentionally scrambled order to verify priority sorting)
            { projectId: 'gen-lang-client-123456', displayName: 'Default Gemini Project', state: 'ACTIVE' },
            { projectId: 'colab-cli-public-api-abc123', displayName: 'Colab CLI Public API', state: 'ACTIVE' },
            { projectId: 'agy-colab-api-deadbeef', displayName: 'Agy Colab Public API', state: 'ACTIVE' },
          ],
        },
      };
    }
    return { status: 404, body: { error: { code: 404, message: 'not found' } } };
  });
  t.after(() => crmServer.close());

  const suServer = await startMockServer((req) => {
    const svcMatch = req.url.match(/^\/v1\/projects\/([^/]+)\/services\/([^:?]+)(?::enable)?/);
    if (svcMatch) {
      const [, projectId, serviceName] = svcMatch;
      suCheckedProjects.push(`${req.method}:${projectId}:${serviceName}:${req.url.includes(':enable') ? 'enable' : 'get'}`);

      // Candidate #1 (agy-colab-api-deadbeef) fails with 403 -> must fall back to #2
      if (projectId === 'agy-colab-api-deadbeef') {
        return {
          status: 403,
          body: { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Permission denied on project' } },
        };
      }
      // Candidate #2 (colab-cli-public-api-abc123) fails with 404 -> must fall back to #3
      if (projectId === 'colab-cli-public-api-abc123') {
        return {
          status: 404,
          body: { error: { code: 404, status: 'NOT_FOUND', message: 'Project not found' } },
        };
      }
      // Candidate #3 (Default Gemini Project: gen-lang-client-123456)
      if (projectId === 'gen-lang-client-123456') {
        if (req.method === 'GET' && serviceName === 'colaboratory.googleapis.com') {
          if (!suSelfEnabled) {
            return {
              status: 403,
              body: {
                error: {
                  code: 403,
                  status: 'PERMISSION_DENIED',
                  message: 'Service Usage API (serviceusage.googleapis.com) has not been used in project gen-lang-client-123456 before or it is disabled.',
                  details: [{ reason: 'SERVICE_DISABLED', metadata: { service: 'serviceusage.googleapis.com' } }],
                },
              },
            };
          }
          return {
            status: 200,
            body: { name: `projects/${projectId}/services/colaboratory.googleapis.com`, state: colabEnabled ? 'ENABLED' : 'DISABLED' },
          };
        }
        if (req.method === 'POST' && serviceName === 'serviceusage.googleapis.com' && req.url.includes(':enable')) {
          return { status: 200, body: { name: 'operations/su-enable-op-1', done: false } };
        }
        if (req.method === 'POST' && serviceName === 'colaboratory.googleapis.com' && req.url.includes(':enable')) {
          return { status: 200, body: { name: 'operations/colab-enable-op-1', done: false } };
        }
      }
    }

    if (req.method === 'GET' && req.url.includes('/operations/su-enable-op-1')) {
      suEnableOpPolls += 1;
      if (suEnableOpPolls >= 2) {
        suSelfEnabled = true;
        return { status: 200, body: { name: 'operations/su-enable-op-1', done: true, response: {} } };
      }
      return { status: 200, body: { name: 'operations/su-enable-op-1', done: false } };
    }

    if (req.method === 'GET' && req.url.includes('/operations/colab-enable-op-1')) {
      colabEnableOpPolls += 1;
      if (colabEnableOpPolls >= 2) {
        colabEnabled = true;
        return { status: 200, body: { name: 'operations/colab-enable-op-1', done: true, response: {} } };
      }
      return { status: 200, body: { name: 'operations/colab-enable-op-1', done: false } };
    }

    return { status: 404, body: { error: { code: 404, message: `unhandled ${req.method} ${req.url}` } } };
  });
  t.after(() => suServer.close());

  const pubServer = await startMockServer((req) => {
    if (req.method === 'GET' && req.url.startsWith('/v1beta/runtimes')) {
      return { status: 200, body: { runtimes: [] } };
    }
    return { status: 404, body: { error: { code: 404, message: 'not found' } } };
  });
  t.after(() => pubServer.close());

  const colabServer = await startMockServer(() => ({ status: 200, body: {} }));
  t.after(() => colabServer.close());

  const client = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: colabServer.domain,
    publicApiDomain: pubServer.domain,
    crmDomain: crmServer.domain,
    serviceUsageDomain: suServer.domain,
  });

  const assignments = await client.listAssignments('acct-multi');
  assert.deepEqual(assignments, []);

  // Verify paid/custom projects were NEVER probed
  for (const forbidden of ['vt-ash-paid-001', 'my-first-project-002', 'gen-lang-client-999999']) {
    assert.equal(
      suCheckedProjects.some((s) => s.includes(forbidden)),
      false,
      `Paid/custom project ${forbidden} must NEVER be probed or selected`
    );
  }

  // Verify exact priority order: agy-colab-api-* -> colab-cli-public-api-* -> Default Gemini Project
  const uniqueProjectOrder = [];
  for (const item of suCheckedProjects) {
    const pid = item.split(':')[1];
    if (!uniqueProjectOrder.includes(pid)) uniqueProjectOrder.push(pid);
  }
  assert.deepEqual(uniqueProjectOrder, [
    'agy-colab-api-deadbeef',
    'colab-cli-public-api-abc123',
    'gen-lang-client-123456',
  ]);

  // Verify serviceusage.googleapis.com self-bootstrap and colaboratory.googleapis.com enablement both ran
  assert.ok(suSelfEnabled, 'serviceusage.googleapis.com must be self-bootstrapped when disabled');
  assert.ok(colabEnabled, 'colaboratory.googleapis.com must be enabled on chosen candidate');

  // Verify x-goog-user-project is STRICTLY ABSENT on all CRM and ServiceUsage requests
  assert.ok(crmServer.requests.length >= 1);
  assert.ok(suServer.requests.length >= 4);
  for (const req of [...crmServer.requests, ...suServer.requests]) {
    assert.equal(
      req.headers['x-goog-user-project'],
      undefined,
      `x-goog-user-project MUST be absent on CRM/ServiceUsage request ${req.method} ${req.url}`
    );
  }

  // Verify x-goog-user-project is PRESENT and NO ?authuser=0 on colaboratory.googleapis.com requests
  assert.equal(pubServer.requests.length, 1);
  assert.equal(pubServer.requests[0].headers['x-goog-user-project'], 'gen-lang-client-123456');
  assert.equal(pubServer.requests[0].headers['x-colab-client-agent'], 'colab-cli');
  assert.equal(pubServer.requests[0].headers['authorization'], 'Bearer fake-access-token-acct-multi');
  assert.equal(
    pubServer.requests[0].url.includes('authuser='),
    false,
    `colaboratory.googleapis.com request must NOT contain ?authuser=0, got ${pubServer.requests[0].url}`
  );

  // Verify persisted credentials & 0o600 mode (on POSIX)
  const persistedCreds = await store.getAccountCredentials('acct-multi');
  assert.equal(persistedCreds?.quota_project_id, 'gen-lang-client-123456');
  assert.equal(persistedCreds?.colab_api_enabled, true);
  assert.equal(persistedCreds?.refresh_token, 'refresh-multi');
  if (process.platform !== 'win32') {
    const credsPath = path.join(tmpDir, 'accounts', 'acct-multi', 'credentials.json');
    const mode = fs.statSync(credsPath).mode & 0o777;
    assert.equal(mode, 0o600, `credentials.json must have mode 0o600, got 0o${mode.toString(8)}`);
  }
});

test('Quota project auto-creates agy-colab-api-<8hex> when 0 free projects exist, and returns clear console.cloud.google.com guidance on TOS_NOT_ACCEPTED', async (t) => {
  const { store: storeMod, api: apiMod } = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-qp-create-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
  await store.saveAccount(
    {
      id: 'acct-create',
      label: 'Create',
      email: 'create@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    makeCreds('create')
  );
  await store.saveAccount(
    {
      id: 'acct-tos',
      label: 'Tos',
      email: 'tos@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    makeCreds('tos')
  );

  let createdProjectBody = null;
  let createOpPolls = 0;
  let failWithTos = false;

  const crmServer = await startMockServer((req) => {
    if (req.method === 'GET' && req.url.startsWith('/v3/projects:search')) {
      // Only custom/paid projects exist -> 0 safe free candidates
      return {
        status: 200,
        body: {
          projects: [
            { projectId: 'vt-ash-paid-888', displayName: 'VT Ash Paid', state: 'ACTIVE' },
            { projectId: 'gen-lang-client-555555', displayName: 'Custom Renamed Billing', state: 'ACTIVE' },
          ],
        },
      };
    }
    if (req.method === 'POST' && req.url.startsWith('/v3/projects')) {
      if (failWithTos) {
        return {
          status: 400,
          body: {
            error: {
              code: 400,
              status: 'FAILED_PRECONDITION',
              message: 'User has not accepted Google Cloud Platform Terms of Service (TOS_NOT_ACCEPTED).',
            },
          },
        };
      }
      createdProjectBody = JSON.parse(req.body);
      return {
        status: 200,
        body: { name: 'operations/cp.12345', done: false },
      };
    }
    if (req.method === 'GET' && req.url.includes('/operations/cp.12345')) {
      createOpPolls += 1;
      return {
        status: 200,
        body: {
          name: 'operations/cp.12345',
          done: createOpPolls >= 2,
          ...(createOpPolls >= 2 ? { response: { projectId: createdProjectBody.projectId } } : {}),
        },
      };
    }
    return { status: 404, body: { error: { code: 404, message: `unhandled ${req.method} ${req.url}` } } };
  });
  t.after(() => crmServer.close());

  const enabledOnProjects = [];
  const suServer = await startMockServer((req) => {
    const m = req.url.match(/^\/v1\/projects\/([^/]+)\/services\/colaboratory\.googleapis\.com(:enable)?/);
    if (m) {
      const [, projectId, enableSuffix] = m;
      if (req.method === 'GET' && !enableSuffix) {
        return { status: 200, body: { state: 'DISABLED' } };
      }
      if (req.method === 'POST' && enableSuffix === ':enable') {
        enabledOnProjects.push(projectId);
        return { status: 200, body: { name: 'operations/enable-new-1', done: true } };
      }
    }
    return { status: 404, body: { error: { code: 404, message: 'not found' } } };
  });
  t.after(() => suServer.close());

  const pubServer = await startMockServer((req) => {
    if (req.method === 'GET' && req.url.startsWith('/v1beta/runtimes')) {
      return { status: 200, body: { runtimes: [] } };
    }
    return { status: 404, body: {} };
  });
  t.after(() => pubServer.close());

  const client = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: pubServer.domain,
    publicApiDomain: pubServer.domain,
    crmDomain: crmServer.domain,
    serviceUsageDomain: suServer.domain,
  });

  // 1. Auto-creation succeeds and enables colaboratory.googleapis.com
  const res = await client.listAssignments('acct-create');
  assert.deepEqual(res, []);
  assert.ok(createdProjectBody, 'POST /v3/projects must be called when 0 free projects exist');
  assert.match(createdProjectBody.projectId, /^agy-colab-api-[0-9a-f]{8}$/);
  assert.equal(createdProjectBody.displayName, 'Agy Colab Public API');
  assert.deepEqual(enabledOnProjects, [createdProjectBody.projectId]);
  assert.equal(pubServer.requests[0].headers['x-goog-user-project'], createdProjectBody.projectId);

  const saved = await store.getAccountCredentials('acct-create');
  assert.equal(saved?.quota_project_id, createdProjectBody.projectId);
  assert.equal(saved?.colab_api_enabled, true);

  // Confirm CRM & ServiceUsage NEVER saw x-goog-user-project
  for (const req of [...crmServer.requests, ...suServer.requests]) {
    assert.equal(req.headers['x-goog-user-project'], undefined);
  }

  // 2. TOS_NOT_ACCEPTED gives clear console.cloud.google.com guidance
  failWithTos = true;
  await assert.rejects(
    () => client.listAssignments('acct-tos'),
    (err) => {
      assert.match(err.message, /console\.cloud\.google\.com/i);
      return true;
    }
  );
});

test('Single-flight deduplication runs 1 bootstrap for parallel calls, persists credentials, and enables 0-network fast path on subsequent calls', async (t) => {
  const { store: storeMod, api: apiMod } = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-qp-sf-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
  await store.saveAccount(
    {
      id: 'acct-sf',
      label: 'SingleFlight',
      email: 'sf@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    makeCreds('sf')
  );

  const crmServer = await startMockServer(async (req) => {
    if (req.method === 'GET' && req.url.startsWith('/v3/projects:search')) {
      // Delay to guarantee concurrent callers overlap in flight
      await new Promise((r) => setTimeout(r, 45));
      return {
        status: 200,
        body: {
          projects: [
            { projectId: 'agy-colab-api-11223344', displayName: 'Agy Colab Public API', state: 'ACTIVE' },
          ],
        },
      };
    }
    return { status: 404, body: {} };
  });
  t.after(() => crmServer.close());

  const suServer = await startMockServer((req) => {
    if (req.method === 'GET' && req.url.includes('/projects/agy-colab-api-11223344/services/colaboratory.googleapis.com')) {
      return { status: 200, body: { state: 'ENABLED' } };
    }
    return { status: 404, body: {} };
  });
  t.after(() => suServer.close());

  const pubServer = await startMockServer((req) => {
    if (req.method === 'GET' && req.url.startsWith('/v1beta/runtimes')) {
      return { status: 200, body: { runtimes: [] } };
    }
    return { status: 404, body: {} };
  });
  t.after(() => pubServer.close());

  const client1 = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: pubServer.domain,
    publicApiDomain: pubServer.domain,
    crmDomain: crmServer.domain,
    serviceUsageDomain: suServer.domain,
  });

  // Fire 4 concurrent requests for the same account
  const results = await Promise.all([
    client1.listAssignments('acct-sf'),
    client1.listAssignments('acct-sf'),
    client1.listAssignments('acct-sf'),
    client1.listAssignments('acct-sf'),
  ]);
  assert.equal(results.length, 4);
  for (const list of results) assert.deepEqual(list, []);

  // Single-flight deduplication: CRM & ServiceUsage must each be called ONLY ONCE!
  assert.equal(crmServer.requests.length, 1, `Expected exactly 1 CRM projects:search call, got ${crmServer.requests.length}`);
  assert.equal(suServer.requests.length, 1, `Expected exactly 1 ServiceUsage check call, got ${suServer.requests.length}`);
  assert.equal(pubServer.requests.length, 4);
  for (const r of pubServer.requests) {
    assert.equal(r.headers['x-goog-user-project'], 'agy-colab-api-11223344');
  }

  // Fresh ColabApiClient instance reads persisted credentials -> 0 CRM/ServiceUsage network calls!
  const crmBeforeFast = crmServer.requests.length;
  const suBeforeFast = suServer.requests.length;

  const client2 = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: pubServer.domain,
    publicApiDomain: pubServer.domain,
    crmDomain: crmServer.domain,
    serviceUsageDomain: suServer.domain,
  });
  const fastRes = await client2.listAssignments('acct-sf');
  assert.deepEqual(fastRes, []);
  assert.equal(crmServer.requests.length, crmBeforeFast, '0-network fast path must make 0 CRM requests');
  assert.equal(suServer.requests.length, suBeforeFast, '0-network fast path must make 0 ServiceUsage requests');
  assert.equal(pubServer.requests.length, 5);
  assert.equal(pubServer.requests[4].headers['x-goog-user-project'], 'agy-colab-api-11223344');
});

test('403 SERVICE_DISABLED and 403 USER_PROJECT_DENIED on colaboratory.googleapis.com invalidate cache, re-bootstrap, and retry transparently', async (t) => {
  const { store: storeMod, api: apiMod } = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-qp-rebootstrap-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });

  await store.saveAccount(
    {
      id: 'acct-sd',
      label: 'ServiceDisabled',
      email: 'sd@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    makeCreds('sd', { quota_project_id: 'agy-colab-api-stale001', colab_api_enabled: true })
  );
  await store.saveAccount(
    {
      id: 'acct-upd',
      label: 'UserProjectDenied',
      email: 'upd@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    makeCreds('upd', { quota_project_id: 'agy-colab-api-denied01', colab_api_enabled: true })
  );

  const crmServer = await startMockServer((req) => {
    if (req.method === 'GET' && req.url.startsWith('/v3/projects:search')) {
      const auth = req.headers['authorization'] || '';
      if (auth.includes('acct-sd')) {
        return {
          status: 200,
          body: {
            projects: [
              { projectId: 'agy-colab-api-stale001', displayName: 'Agy Colab Public API', state: 'ACTIVE' },
              { projectId: 'agy-colab-api-fresh002', displayName: 'Agy Colab Public API', state: 'ACTIVE' },
            ],
          },
        };
      }
      return {
        status: 200,
        body: {
          projects: [
            { projectId: 'gen-lang-client-backup02', displayName: 'Default Gemini Project', state: 'ACTIVE' },
          ],
        },
      };
    }
    return { status: 404, body: {} };
  });
  t.after(() => crmServer.close());

  const suServer = await startMockServer((req) => {
    if (req.url.includes('agy-colab-api-stale001') || req.url.includes('agy-colab-api-denied01')) {
      return {
        status: 403,
        body: { error: { code: 403, status: 'PERMISSION_DENIED', message: 'User project denied or deleted' } },
      };
    }
    if (req.url.includes('agy-colab-api-fresh002') || req.url.includes('gen-lang-client-backup02')) {
      return { status: 200, body: { state: 'ENABLED' } };
    }
    return { status: 404, body: {} };
  });
  t.after(() => suServer.close());

  const pubServer = await startMockServer((req) => {
    const qp = req.headers['x-goog-user-project'];
    if (qp === 'agy-colab-api-stale001') {
      return {
        status: 403,
        body: {
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: 'Colaboratory API has not been used in project agy-colab-api-stale001 before or it is disabled.',
            details: [{ reason: 'SERVICE_DISABLED' }],
          },
        },
      };
    }
    if (qp === 'agy-colab-api-denied01') {
      return {
        status: 403,
        body: {
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: 'Caller does not have required permission to use project agy-colab-api-denied01.',
            details: [{ reason: 'USER_PROJECT_DENIED' }],
          },
        },
      };
    }
    return { status: 200, body: { runtimes: [] } };
  });
  t.after(() => pubServer.close());

  const client = new apiMod.ColabApiClient(store, createFakeAuth(), {
    colabDomain: pubServer.domain,
    publicApiDomain: pubServer.domain,
    crmDomain: crmServer.domain,
    serviceUsageDomain: suServer.domain,
  });

  // Case 1: 403 SERVICE_DISABLED -> re-bootstrap to agy-colab-api-fresh002 & retry succeeds
  const resSd = await client.listAssignments('acct-sd');
  assert.deepEqual(resSd, []);
  const credsSd = await store.getAccountCredentials('acct-sd');
  assert.equal(credsSd?.quota_project_id, 'agy-colab-api-fresh002');
  assert.equal(credsSd?.colab_api_enabled, true);

  // Case 2: 403 USER_PROJECT_DENIED -> re-bootstrap to gen-lang-client-backup02 & retry succeeds
  const resUpd = await client.listAssignments('acct-upd');
  assert.deepEqual(resUpd, []);
  const credsUpd = await store.getAccountCredentials('acct-upd');
  assert.equal(credsUpd?.quota_project_id, 'gen-lang-client-backup02');
  assert.equal(credsUpd?.colab_api_enabled, true);

  // Verify the retries actually used the newly recovered quota projects
  const seenProjects = pubServer.requests.map((r) => r.headers['x-goog-user-project']);
  assert.deepEqual(seenProjects, [
    'agy-colab-api-stale001',
    'agy-colab-api-fresh002',
    'agy-colab-api-denied01',
    'gen-lang-client-backup02',
  ]);
});

test('Frozen account makes ZERO outbound requests to CRM, ServiceUsage, Public API, or Colab endpoints', async (t) => {
  const { store: storeMod, api: apiMod } = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-qp-frozen-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(tmpDir);
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });
  await store.saveAccount(
    {
      id: 'acct-frozen',
      label: 'Frozen',
      email: 'frozen@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    makeCreds('frozen')
  );
  await store.setAccountFrozen('acct-frozen', true);

  let authTokenCalls = 0;
  const authSpy = {
    async getAccessToken() {
      authTokenCalls += 1;
      return 'should-never-be-issued';
    },
    invalidateToken() {},
  };

  const mockServer = await startMockServer(() => ({ status: 200, body: {} }));
  t.after(() => mockServer.close());

  const client = new apiMod.ColabApiClient(store, authSpy, {
    colabDomain: mockServer.domain,
    publicApiDomain: mockServer.domain,
    crmDomain: mockServer.domain,
    serviceUsageDomain: mockServer.domain,
  });

  await assert.rejects(() => client.listAssignments('acct-frozen'), /冻结|frozen/i);
  const assignRes = await client.assignGpu('acct-frozen', { accelerator: 'A100' }).catch((err) => ({ threw: err }));
  if (!('threw' in assignRes)) {
    assert.equal(assignRes.ok, false);
  }
  // listRuntimeSpecs & getSubscription skip frozen accounts cleanly with 0 outbound calls
  assert.deepEqual(await client.listRuntimeSpecs('acct-frozen'), []);
  const frozenSub = await client.getSubscription('acct-frozen');
  assert.equal(frozenSub.detectedTier, undefined);

  assert.equal(mockServer.requests.length, 0, 'Frozen account MUST trigger 0 outbound HTTP requests');
  assert.equal(authTokenCalls, 0, 'Frozen account MUST trigger 0 OAuth token fetches');
});

test('completeOAuthLogin and importLegacyAccount preserve existing quota_project_id and colab_api_enabled', async (t) => {
  const { store: storeMod, auth: authMod, legacy: legacyMod } = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-qp-preserve-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new storeMod.PluginStore(path.join(tmpDir, 'data'));
  await store.ensureInitialized();
  await store.updateConfig({ proxyEnabled: false, proxyUrl: '', proxyPool: [] });

  // Part 1: completeOAuthLogin preserves quota_project_id & colab_api_enabled when re-authenticating same email
  await store.saveAccount(
    {
      id: 'alice',
      label: 'Alice',
      email: 'alice@example.com',
      source: 'oauth',
      createdAt: new Date().toISOString(),
    },
    makeCreds('alice-old', {
      quota_project_id: 'agy-colab-api-keep0001',
      colab_api_enabled: true,
    })
  );

  const origDispatcher = getGlobalDispatcher();
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  t.after(async () => {
    setGlobalDispatcher(origDispatcher);
    await mockAgent.close().catch(() => {});
  });

  mockAgent
    .get('https://oauth2.googleapis.com')
    .intercept({ path: '/token', method: 'POST' })
    .reply(
      200,
      JSON.stringify({
        access_token: 'new-oauth-access-token',
        refresh_token: 'new-oauth-refresh-token',
        expires_in: 3600,
      }),
      { headers: { 'content-type': 'application/json' } }
    );
  mockAgent
    .get('https://www.googleapis.com')
    .intercept({ path: '/oauth2/v2/userinfo', method: 'GET' })
    .reply(200, JSON.stringify({ email: 'alice@example.com' }), {
      headers: { 'content-type': 'application/json' },
    });

  const auth = new authMod.AuthManager(store);
  const started = auth.startOAuthLogin();
  const completedMeta = await auth.completeOAuthLogin({
    loginId: started.loginId,
    code: 'mock-auth-code-123',
  });
  assert.equal(completedMeta.id, 'alice');
  const afterOAuthCreds = await store.getAccountCredentials('alice');
  assert.equal(afterOAuthCreds?.refresh_token, 'new-oauth-refresh-token');
  assert.equal(afterOAuthCreds?.quota_project_id, 'agy-colab-api-keep0001');
  assert.equal(afterOAuthCreds?.colab_api_enabled, true);

  // Part 2: importLegacyAccount preserves existing quota_project_id & colab_api_enabled on re-import
  const legacyDir = path.join(tmpDir, 'legacy-bob');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, 'adc_credentials.json'),
    JSON.stringify({
      type: 'authorized_user',
      client_id: 'cid-legacy',
      client_secret: 'csec-legacy',
      refresh_token: 'rt-legacy-v1',
    }),
    'utf8'
  );

  const offlineAuth = {
    async getAccessToken() {
      throw new Error('offline in test');
    },
    async fetchUserEmail() {
      return null;
    },
  };

  const imported1 = await legacyMod.importLegacyAccount(store, offlineAuth, {
    dirPath: legacyDir,
    label: 'Bob Legacy',
  });
  const updated = await store.updateAccountCredentials(imported1.id, {
    quota_project_id: 'agy-colab-api-keep0002',
    colab_api_enabled: true,
  });
  assert.equal(updated?.quota_project_id, 'agy-colab-api-keep0002');
  assert.equal(updated?.colab_api_enabled, true);

  // Update ADC file with a rotated refresh_token (without quota_project_id) and re-import
  fs.writeFileSync(
    path.join(legacyDir, 'adc_credentials.json'),
    JSON.stringify({
      type: 'authorized_user',
      client_id: 'cid-legacy',
      client_secret: 'csec-legacy',
      refresh_token: 'rt-legacy-v2',
    }),
    'utf8'
  );
  const imported2 = await legacyMod.importLegacyAccount(store, offlineAuth, {
    dirPath: legacyDir,
  });
  assert.equal(imported2.id, imported1.id);
  const afterImportCreds = await store.getAccountCredentials(imported2.id);
  assert.equal(afterImportCreds?.refresh_token, 'rt-legacy-v2');
  assert.equal(afterImportCreds?.quota_project_id, 'agy-colab-api-keep0002');
  assert.equal(afterImportCreds?.colab_api_enabled, true);
});
