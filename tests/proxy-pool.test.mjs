import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let sharedBuildDir = '';
let poolMod = null;
let httpMod = null;

test.before(async () => {
  // MUST be inside tests/ (not os.tmpdir()) so packages:'external' resolves undici from repo node_modules
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-proxy-pool-build-'));
  const specs = [
    { src: 'src/server/net/proxy-pool.ts', out: 'proxy-pool.mjs' },
    { src: 'src/server/net/http.ts', out: 'http.mjs' },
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
  }
  poolMod = await import(pathToFileURL(path.join(sharedBuildDir, 'proxy-pool.mjs')).href);
  httpMod = await import(pathToFileURL(path.join(sharedBuildDir, 'http.mjs')).href);
});

test.after(() => {
  if (sharedBuildDir) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true });
  }
});

function createFakeAgentFactory() {
  const created = [];
  const factory = (uri, connectTimeoutMs) => {
    const agent = {
      uri,
      connectTimeoutMs,
      closed: false,
      closeCalls: 0,
      async close() {
        this.closed = true;
        this.closeCalls += 1;
      },
    };
    created.push(agent);
    return agent;
  };
  return { factory, created };
}

function makeFakeResponse(status, text = '', headers = {}) {
  const normalized = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : `HTTP_${status}`,
    headers: {
      get(name) {
        return normalized.get(String(name).toLowerCase()) ?? null;
      },
    },
    async text() {
      return text;
    },
    body: {
      async cancel() {},
    },
  };
}

test('validateProxyUrl strictly validates http/https URLs and returns clear Chinese errors', () => {
  const { validateProxyUrl } = poolMod;

  assert.deepEqual(validateProxyUrl('http://127.0.0.1:7897'), {
    ok: true,
    normalized: 'http://127.0.0.1:7897',
  });
  assert.deepEqual(validateProxyUrl('  https://proxy.example.com:8443/  '), {
    ok: true,
    normalized: 'https://proxy.example.com:8443',
  });
  assert.deepEqual(validateProxyUrl('http://alice:secret123@10.0.0.2:3128'), {
    ok: true,
    normalized: 'http://alice:secret123@10.0.0.2:3128',
  });

  // Bare host:port without scheme -> rejected with clear Chinese message
  const bare = validateProxyUrl('127.0.0.1:7897');
  assert.equal(bare.ok, false);
  assert.match(bare.error, /协议|http:\/\//);

  // Unsupported protocols -> rejected
  const socks = validateProxyUrl('socks5://127.0.0.1:1080');
  assert.equal(socks.ok, false);
  assert.match(socks.error, /不支持.*socks5/);

  const ftp = validateProxyUrl('ftp://proxy.example.com:21');
  assert.equal(ftp.ok, false);
  assert.match(ftp.error, /不支持.*ftp/);

  // Empty, whitespace/control chars, port 0, invalid syntax, non-string
  assert.equal(validateProxyUrl('').ok, false);
  assert.equal(validateProxyUrl('   ').ok, false);
  assert.equal(validateProxyUrl('http://127.0.0.1:7897\n').ok, true); // trimmed outer newline
  assert.equal(validateProxyUrl('http://127.0.0.1 :7897').ok, false);
  assert.equal(validateProxyUrl('http://127.0.0.1:0').ok, false);
  assert.equal(validateProxyUrl('http://127.0.0.1:99999').ok, false);
  assert.equal(validateProxyUrl(null).ok, false);
});

test('maskProxyUrl & scrubProxyCredentialsFromText never leak usernames or passwords', () => {
  const { maskProxyUrl, scrubProxyCredentialsFromText } = poolMod;

  assert.equal(maskProxyUrl('http://alice:topsecret@10.0.0.5:7897'), 'http://***:***@10.0.0.5:7897');
  assert.equal(maskProxyUrl('https://tokenOnly@proxy.example.com:8443/path'), 'https://***@proxy.example.com:8443/path');
  assert.equal(maskProxyUrl('http://:onlypass@127.0.0.1:8080'), 'http://***:***@127.0.0.1:8080');
  assert.equal(maskProxyUrl('http://127.0.0.1:7897/'), 'http://127.0.0.1:7897');
  assert.equal(maskProxyUrl(''), '');

  const scrubbed = scrubProxyCredentialsFromText(
    'connect ECONNREFUSED http://bob:hunter2@198.51.100.10:3128 via https://carol:p@ss99@p2.example.com:443?email=ok@test.com'
  );
  assert.ok(!scrubbed.includes('bob'));
  assert.ok(!scrubbed.includes('hunter2'));
  assert.ok(!scrubbed.includes('carol'));
  assert.ok(!scrubbed.includes('ss99'));
  assert.ok(scrubbed.includes('http://***@198.51.100.10:3128'));
  assert.ok(scrubbed.includes('https://***@p2.example.com:443?email=ok@test.com'));
  assert.equal(maskProxyUrl('http://u:p@ss@127.0.0.1:7897'), 'http://***:***@127.0.0.1:7897');
  assert.equal(maskProxyUrl('http://u:p@ss@127.0.0.1:99999'), 'http://***@127.0.0.1:99999');
});

test('normalizeProxyPoolNodes deduplicates by normalized URL, auto-generates id/name, and respects strict mode', () => {
  const { normalizeProxyPoolNodes } = poolMod;

  const nonStrict = normalizeProxyPoolNodes([
    'http://127.0.0.1:7897/',
    { url: 'http://127.0.0.1:7897', name: 'Duplicate should be dropped' },
    { id: 'us-1', name: 'US Node', url: 'https://user:pass@us.proxy.example:8443', enabled: true },
    { id: 'us-1', url: 'http://10.0.0.9:8080', enabled: false }, // duplicate id gets suffix
    { url: 'socks5://127.0.0.1:1080' }, // invalid filtered in non-strict
    { url: '127.0.0.1:9999' }, // invalid filtered in non-strict
    null,
  ]);

  assert.equal(nonStrict.length, 3);
  assert.equal(nonStrict[0].url, 'http://127.0.0.1:7897');
  assert.equal(nonStrict[0].name, '127.0.0.1:7897');
  assert.ok(nonStrict[0].id.startsWith('proxy-'));
  assert.equal(nonStrict[1].id, 'us-1');
  assert.equal(nonStrict[1].name, 'US Node');
  assert.equal(nonStrict[2].id, 'us-1-2');
  assert.equal(nonStrict[2].enabled, false);

  // Strict mode throws and masks credentials in error message
  assert.throws(
    () =>
      normalizeProxyPoolNodes(
        [{ url: 'socks5://secretuser:secretpass@127.0.0.1:1080' }],
        { strict: true }
      ),
    (err) => {
      assert.match(err.message, /无效/);
      assert.ok(!err.message.includes('secretuser'));
      assert.ok(!err.message.includes('secretpass'));
      return true;
    }
  );
  assert.throws(() => normalizeProxyPoolNodes('not-an-array', { strict: true }), /数组/);
});

test('ProxyPoolManager resolves direct mode, legacy fallback, and pool override accurately', () => {
  const { ProxyPoolManager, LEGACY_DEFAULT_NODE_ID } = poolMod;
  const { factory } = createFakeAgentFactory();
  const manager = new ProxyPoolManager({ agentFactory: factory });

  // Disabled -> direct mode (null)
  assert.equal(
    manager.selectNode({
      proxyEnabled: false,
      proxyUrl: 'http://127.0.0.1:7897',
      proxyPool: [{ id: 'n1', name: 'N1', url: 'http://127.0.0.1:8001', enabled: true }],
    }),
    null
  );

  // Enabled with empty pool -> synthetic legacy-default node
  const legacySel = manager.selectNode({
    proxyEnabled: true,
    proxyUrl: 'http://127.0.0.1:7897',
    proxyPool: [],
  });
  assert.ok(legacySel);
  assert.equal(legacySel.node.id, LEGACY_DEFAULT_NODE_ID);
  assert.equal(legacySel.node.url, 'http://127.0.0.1:7897');

  // Enabled with all pool nodes disabled -> falls back to legacy proxyUrl
  const fallbackSel = manager.selectNode({
    proxyEnabled: true,
    proxyUrl: 'http://127.0.0.1:7897',
    proxyPool: [{ id: 'disabled-1', name: 'D1', url: 'http://127.0.0.1:8001', enabled: false }],
  });
  assert.equal(fallbackSel?.node.id, LEGACY_DEFAULT_NODE_ID);

  // Enabled with enabled pool nodes -> uses pool nodes, ignores legacy proxyUrl
  const poolSel = manager.selectNode({
    proxyEnabled: true,
    proxyUrl: 'http://127.0.0.1:7897',
    proxyPool: [{ id: 'p1', name: 'P1', url: 'http://127.0.0.1:8001', enabled: true }],
  });
  assert.equal(poolSel?.node.id, 'p1');
});

test('ProxyPoolManager strategies: per_account affinity + failover, fastest latency + tie-break, round_robin rotation', () => {
  const { ProxyPoolManager } = poolMod;
  let now = Date.parse('2026-12-01T10:00:00.000Z');
  const { factory } = createFakeAgentFactory();
  const manager = new ProxyPoolManager({ now: () => now, agentFactory: factory });

  const nodes = [
    { id: 'n1', name: 'Node 1', url: 'http://127.0.0.1:9001', enabled: true },
    { id: 'n2', name: 'Node 2', url: 'http://127.0.0.1:9002', enabled: true },
    { id: 'n3', name: 'Node 3', url: 'http://127.0.0.1:9003', enabled: true },
  ];

  // 1. per_account: deterministic affinity for same accountId
  const cfgPerAccount = {
    proxyEnabled: true,
    proxyUrl: '',
    proxyPool: nodes,
    proxyPoolStrategy: 'per_account',
  };
  const firstChoice = manager.selectNode(cfgPerAccount, { accountId: 'acct-alpha' });
  assert.ok(firstChoice);
  assert.equal(firstChoice.isFallback, false);
  for (let i = 0; i < 5; i += 1) {
    const again = manager.selectNode(cfgPerAccount, { accountId: 'acct-alpha' });
    assert.equal(again.node.id, firstChoice.node.id);
    assert.equal(again.isFallback, false);
  }

  // Excluding preferred node triggers failover to another node
  const excludedSel = manager.selectNode(cfgPerAccount, {
    accountId: 'acct-alpha',
    excludeNodeIds: new Set([firstChoice.node.id]),
  });
  assert.ok(excludedSel);
  assert.notEqual(excludedSel.node.id, firstChoice.node.id);
  assert.equal(excludedSel.isFallback, true);

  // Putting preferred node in cooldown triggers automatic ring failover
  manager.recordFailure(firstChoice.node.id, 'ECONNREFUSED', false);
  const failedOver = manager.selectNode(cfgPerAccount, { accountId: 'acct-alpha' });
  assert.ok(failedOver);
  assert.notEqual(failedOver.node.id, firstChoice.node.id);
  assert.equal(failedOver.isFallback, true);

  // If ALL nodes are cooling, pick the one whose cooldown expires earliest
  const otherIds = nodes.map((n) => n.id).filter((id) => id !== firstChoice.node.id);
  now += 2_000;
  manager.recordFailure(otherIds[0], 'ECONNREFUSED', false); // expires at t0 + 17s
  now += 2_000;
  manager.recordFailure(otherIds[1], 'ECONNREFUSED', false); // expires at t0 + 19s
  // firstChoice expires earliest (t0 + 15s)
  const earliestCooling = manager.selectNode(cfgPerAccount, { accountId: 'acct-alpha' });
  assert.equal(earliestCooling.node.id, firstChoice.node.id);
  assert.equal(earliestCooling.isFallback, true);

  // Reset all healthy for fastest & round_robin checks
  now += 60_000;
  for (const n of nodes) {
    manager.recordSuccess(n.id, 100);
  }

  // 2. fastest: prefers lowest latencyMs; neutral tie-break rotates among unknown/tied nodes
  const fastestMgr = new ProxyPoolManager({ now: () => now, agentFactory: factory });
  const cfgFastest = {
    proxyEnabled: true,
    proxyUrl: '',
    proxyPool: nodes,
    proxyPoolStrategy: 'fastest',
  };
  // All unknown latencies -> tie-break rotates across n1, n2, n3
  const tiePicks = [
    fastestMgr.selectNode(cfgFastest).node.id,
    fastestMgr.selectNode(cfgFastest).node.id,
    fastestMgr.selectNode(cfgFastest).node.id,
  ];
  assert.deepEqual(tiePicks, ['n1', 'n2', 'n3']);

  // Assign distinct latencies -> always picks lowest latency healthy node (n2 = 40ms)
  fastestMgr.recordSuccess('n1', 220);
  fastestMgr.recordSuccess('n2', 40);
  fastestMgr.recordSuccess('n3', 150);
  assert.equal(fastestMgr.selectNode(cfgFastest).node.id, 'n2');
  assert.equal(fastestMgr.selectNode(cfgFastest).node.id, 'n2');

  // Exclude n2 -> picks next fastest (n3 = 150ms)
  assert.equal(
    fastestMgr.selectNode(cfgFastest, { excludeNodeIds: new Set(['n2']) }).node.id,
    'n3'
  );

  // EMA update on recordSuccess: 40 * 0.6 + 140 * 0.4 = 24 + 56 = 80
  fastestMgr.recordSuccess('n2', 140);
  const snapFast = fastestMgr.getSnapshot(cfgFastest);
  assert.equal(snapFast.nodes.find((n) => n.id === 'n2').latencyMs, 80);

  // 3. round_robin: rotates evenly across healthy non-cooling nodes
  const rrMgr = new ProxyPoolManager({ now: () => now, agentFactory: factory });
  const cfgRR = {
    proxyEnabled: true,
    proxyUrl: '',
    proxyPool: nodes,
    proxyPoolStrategy: 'round_robin',
  };
  const rrPicks = Array.from({ length: 6 }, () => rrMgr.selectNode(cfgRR).node.id);
  assert.deepEqual(rrPicks, ['n1', 'n2', 'n3', 'n1', 'n2', 'n3']);
});

test('ProxyPoolManager circuit breaker: per-node agent recycling, exponential cooldown, 429 cooldown, and half-open recovery', () => {
  const { ProxyPoolManager } = poolMod;
  let now = Date.parse('2026-12-01T11:00:00.000Z');
  const { factory, created } = createFakeAgentFactory();
  const manager = new ProxyPoolManager({ now: () => now, agentFactory: factory });

  const cfg = {
    proxyEnabled: true,
    proxyUrl: '',
    proxyPoolStrategy: 'round_robin',
    proxyPool: [
      { id: 'n1', name: 'N1', url: 'http://user1:pass1@127.0.0.1:9101', enabled: true },
      { id: 'n2', name: 'N2', url: 'http://user2:pass2@127.0.0.1:9102', enabled: true },
    ],
  };

  // Populate per-URL agent cache for both nodes
  const s1 = manager.selectNode(cfg);
  const s2 = manager.selectNode(cfg);
  assert.equal(s1.node.id, 'n1');
  assert.equal(s2.node.id, 'n2');
  assert.equal(manager.getCachedAgentCount(), 2);
  const agent1 = created[0];
  const agent2 = created[1];

  // Single non-immediate error: recycles ONLY n1's ProxyAgent, keeps n1 healthy until 2nd consecutive failure
  manager.recordFailure('n1', 'generic timeout without socket death', false);
  assert.equal(agent1.closed, true, 'n1 agent must be recycled on failure');
  assert.equal(agent2.closed, false, 'n2 agent MUST remain untouched when n1 fails');
  assert.equal(manager.getCachedAgentCount(), 1);

  let snap = manager.getSnapshot(cfg);
  let h1 = snap.nodes.find((n) => n.id === 'n1');
  assert.equal(h1.healthy, true);
  assert.equal(h1.consecutiveFailures, 1);
  assert.equal(h1.cooldownUntil, null);

  // 2nd consecutive failure -> triggers 15s cooldown & unhealthy
  manager.recordFailure('n1', 'second failure', false);
  snap = manager.getSnapshot(cfg);
  h1 = snap.nodes.find((n) => n.id === 'n1');
  assert.equal(h1.healthy, false);
  assert.equal(h1.consecutiveFailures, 2);
  assert.equal(Date.parse(h1.cooldownUntil) - now, 15_000);
  assert.equal(snap.healthyCount, 1);

  // During cooldown, round_robin skips n1 and hasHealthyAlternate excluding n2 is false
  assert.equal(manager.selectNode(cfg).node.id, 'n2');
  assert.equal(manager.hasHealthyAlternate(cfg, new Set(['n2'])), false);

  // After 15s cooldown expires -> half-open recovery makes n1 eligible again in round_robin AND hasHealthyAlternate
  now += 15_001;
  assert.equal(manager.hasHealthyAlternate(cfg, new Set(['n2'])), true, 'Recovered node must be eligible for failover');
  const postCooldownPicks = [manager.selectNode(cfg).node.id, manager.selectNode(cfg).node.id];
  assert.ok(postCooldownPicks.includes('n1'), 'round_robin must retry n1 after cooldown expires');

  // If half-open attempt fails again -> exponential backoff doubles to 30s -> 60s -> 120s -> capped at 180s
  manager.recordFailure('n1', 'third failure', false); // consecutive=3 -> 30s
  assert.equal(Date.parse(manager.getSnapshot(cfg).nodes.find((n) => n.id === 'n1').cooldownUntil) - now, 30_000);
  manager.recordFailure('n1', 'fourth failure', false); // consecutive=4 -> 60s
  assert.equal(Date.parse(manager.getSnapshot(cfg).nodes.find((n) => n.id === 'n1').cooldownUntil) - now, 60_000);
  manager.recordFailure('n1', 'fifth failure', false); // consecutive=5 -> 120s
  assert.equal(Date.parse(manager.getSnapshot(cfg).nodes.find((n) => n.id === 'n1').cooldownUntil) - now, 120_000);
  manager.recordFailure('n1', 'sixth failure', false); // consecutive=6 -> capped 180s
  assert.equal(Date.parse(manager.getSnapshot(cfg).nodes.find((n) => n.id === 'n1').cooldownUntil) - now, 180_000);

  // recordSuccess clears failures, cooldown, and lastError
  manager.recordSuccess('n1', 55);
  h1 = manager.getSnapshot(cfg).nodes.find((n) => n.id === 'n1');
  assert.equal(h1.healthy, true);
  assert.equal(h1.consecutiveFailures, 0);
  assert.equal(h1.cooldownUntil, null);
  assert.equal(h1.lastError, null);

  // 429 rate-limit handling: short cooldown (10s -> 20s -> 30s) when pool > 1
  manager.recordFailure('n2', 'HTTP 429', true, { poolSize: 2 });
  let h2 = manager.getSnapshot(cfg).nodes.find((n) => n.id === 'n2');
  assert.equal(h2.rateLimit429Count, 1);
  assert.equal(Date.parse(h2.cooldownUntil) - now, 10_000);

  manager.recordFailure('n2', 'HTTP 429', true, { poolSize: 2 });
  h2 = manager.getSnapshot(cfg).nodes.find((n) => n.id === 'n2');
  assert.equal(Date.parse(h2.cooldownUntil) - now, 20_000);

  manager.recordFailure('n2', 'HTTP 429', true, { poolSize: 2 });
  manager.recordFailure('n2', 'HTTP 429', true, { poolSize: 2 });
  h2 = manager.getSnapshot(cfg).nodes.find((n) => n.id === 'n2');
  assert.equal(Date.parse(h2.cooldownUntil) - now, 30_000);

  // Single-node pool (poolSize: 1) does NOT put the sole node into 429 cooldown
  const soloMgr = new ProxyPoolManager({ now: () => now, agentFactory: factory });
  const soloCfg = {
    proxyEnabled: true,
    proxyUrl: 'http://127.0.0.1:9199',
  };
  const soloSel = soloMgr.selectNode(soloCfg);
  soloMgr.recordFailure(soloSel.node.id, 'HTTP 429', true, { poolSize: 1 });
  assert.equal(soloMgr.getSnapshot(soloCfg).nodes[0].cooldownUntil, null);
  assert.equal(soloMgr.getSnapshot(soloCfg).nodes[0].rateLimit429Count, 1);

  // Snapshot masks all credentials in node URLs and lastError
  manager.recordFailure('n2', 'connect ECONNRESET http://user2:pass2@127.0.0.1:9102', false);
  const serialized = JSON.stringify(manager.getSnapshot(cfg));
  assert.ok(!serialized.includes('user1'));
  assert.ok(!serialized.includes('pass1'));
  assert.ok(!serialized.includes('user2'));
  assert.ok(!serialized.includes('pass2'));
});

test('Ephemeral probes (probeProxyNode, probeProxyPool, testProxyConnectivity) never pollute live ProxyAgent cache', async () => {
  const { ProxyPoolManager, globalProxyPool } = poolMod;
  const { testProxyConnectivity } = httpMod;

  const { factory, created } = createFakeAgentFactory();
  const fakeFetch = async (url) => {
    if (String(url).includes('oauth2')) return makeFakeResponse(200, '{}');
    if (String(url).includes('colab.research.google.com')) return makeFakeResponse(401, 'unauthorized');
    return makeFakeResponse(200, 'ok');
  };

  const manager = new ProxyPoolManager({ agentFactory: factory, fetchFn: fakeFetch });
  const cfg = {
    proxyEnabled: true,
    proxyUrl: '',
    proxyPool: [
      { id: 'live-1', name: 'Live 1', url: 'http://u:p@127.0.0.1:9201', enabled: true },
    ],
  };

  // Warm one live agent
  manager.selectNode(cfg);
  assert.equal(manager.getCachedAgentCount(), 1);
  const liveAgent = created[0];

  // 1. probeProxyNode uses an ephemeral agent, closes it in finally, never touches cache
  const probeRes = await manager.probeProxyNode('http://probeuser:probepass@127.0.0.1:9299', 2000);
  assert.equal(probeRes.ok, true);
  assert.equal(probeRes.oauthStatus, 200);
  assert.equal(probeRes.colabStatus, 401);
  assert.equal(manager.getCachedAgentCount(), 1);
  assert.equal(manager.hasCachedAgent('http://probeuser:probepass@127.0.0.1:9299'), false);
  assert.equal(created.length, 2);
  assert.equal(created[1].closed, true, 'Ephemeral probe agent must be closed in finally');
  assert.equal(liveAgent.closed, false, 'Live cached agent must remain untouched');

  // 2. probeProxyPool with overrideNodes probes draft nodes WITHOUT mutating live healthMap or cache
  const draftRes = await manager.probeProxyPool(cfg, [
    { id: 'live-1', name: 'Draft Changed', url: 'http://draftu:draftp@127.0.0.1:9300', enabled: true },
    { id: 'bad-1', name: 'Invalid', url: '127.0.0.1:9301', enabled: true },
    { id: 'off-1', name: 'Disabled', url: 'http://127.0.0.1:9302', enabled: false },
  ]);
  assert.equal(draftRes.totalCount, 3);
  assert.equal(draftRes.healthyCount, 1);
  assert.equal(draftRes.nodes[0].healthy, true);
  assert.ok(!draftRes.nodes[0].url.includes('draftu') && !draftRes.nodes[0].url.includes('draftp'));
  assert.equal(draftRes.nodes[1].healthy, false);
  assert.ok(draftRes.nodes[1].lastError);
  assert.equal(draftRes.nodes[2].enabled, false);
  // Live state for 'live-1' was NOT mutated (still 0 successes, still 1 cached agent)
  assert.equal(manager.getSnapshot(cfg).nodes[0].successCount, 0);
  assert.equal(manager.getCachedAgentCount(), 1);

  // 3. probeProxyPool without overrideNodes updates live healthMap while still using ephemeral agents
  const liveProbeRes = await manager.probeProxyPool(cfg);
  assert.equal(liveProbeRes.healthyCount, 1);
  assert.equal(manager.getSnapshot(cfg).nodes[0].successCount, 1);
  assert.equal(manager.getCachedAgentCount(), 1);
  assert.equal(liveAgent.closed, false);

  // 4. testProxyConnectivity never pollutes globalProxyPool and masks credentials
  const beforeGlobalCount = globalProxyPool.getCachedAgentCount();
  const connReport = await testProxyConnectivity(
    { proxyEnabled: true, proxyUrl: 'http://testu:testp@127.0.0.1:9399' },
    { timeoutMs: 2000, fetchFn: fakeFetch }
  );
  assert.equal(connReport.overallOk, true);
  assert.equal(connReport.proxyUrl, 'http://***:***@127.0.0.1:9399');
  assert.equal(globalProxyPool.getCachedAgentCount(), beforeGlobalCount);
  assert.equal(globalProxyPool.hasCachedAgent('http://testu:testp@127.0.0.1:9399'), false);

  // 5. Failed ProxyAgent constructor never caches broken URL
  const throwingMgr = new ProxyPoolManager({
    agentFactory: () => {
      throw new Error('ProxyAgent init boom');
    },
  });
  assert.throws(
    () => throwingMgr.selectNode({ proxyEnabled: true, proxyUrl: 'http://127.0.0.1:9444' }),
    /ProxyAgent init boom/
  );
  assert.equal(throwingMgr.getCachedAgentCount(), 0);
});

test('httpRequest performs automatic single failover onto healthy alternate node even when retries === 0', async () => {
  const { ProxyPoolManager } = poolMod;
  const { httpRequest } = httpMod;

  const { factory, created } = createFakeAgentFactory();
  const manager = new ProxyPoolManager({ agentFactory: factory });
  const proxyConfig = {
    proxyEnabled: true,
    proxyUrl: '',
    proxyPoolStrategy: 'per_account',
    proxyPool: [
      { id: 'primary', name: 'Primary', url: 'http://127.0.0.1:9501', enabled: true },
      { id: 'backup', name: 'Backup', url: 'http://127.0.0.1:9502', enabled: true },
    ],
  };

  // Determine which node acct-failover prefers first
  const preferredId = manager.selectNode(proxyConfig, { accountId: 'acct-failover' }).node.id;
  const alternateId = preferredId === 'primary' ? 'backup' : 'primary';
  const preferredUrl = proxyConfig.proxyPool.find((n) => n.id === preferredId).url;
  const alternateUrl = proxyConfig.proxyPool.find((n) => n.id === alternateId).url;

  const attemptedUris = [];
  const fetchFailPrimary = async (_url, init) => {
    attemptedUris.push(init.dispatcher.uri);
    if (init.dispatcher.uri === preferredUrl) {
      const err = new Error('fetch failed');
      err.cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      throw err;
    }
    return makeFakeResponse(200, '{"ok":true}');
  };

  // retries: 0, allowFailover default (true) -> seamlessly fails over to alternate node!
  const resp = await httpRequest('https://colab.research.google.com/tun/m/ccu-info', {
    proxyConfig,
    accountId: 'acct-failover',
    retries: 0,
    proxyPool: manager,
    fetchFn: fetchFailPrimary,
  });

  assert.equal(resp.ok, true);
  assert.equal(resp.status, 200);
  assert.equal(resp.proxyNodeId, alternateId);
  assert.deepEqual(attemptedUris, [preferredUrl, alternateUrl]);

  // Failed node's agent was closed; alternate node succeeded and stays healthy
  const primaryAgent = created.find((a) => a.uri === preferredUrl);
  assert.equal(primaryAgent.closed, true);
  const snap = manager.getSnapshot(proxyConfig);
  assert.equal(snap.nodes.find((n) => n.id === preferredId).healthy, false);
  assert.equal(snap.nodes.find((n) => n.id === alternateId).healthy, true);
  assert.equal(snap.nodes.find((n) => n.id === alternateId).successCount, 1);

  // allowFailover: false disables failover when retries === 0
  const noFailoverMgr = new ProxyPoolManager({ agentFactory: createFakeAgentFactory().factory });
  const attemptedNoFailover = [];
  await assert.rejects(
    () =>
      httpRequest('https://colab.research.google.com/tun/m/ccu-info', {
        proxyConfig,
        accountId: 'acct-failover',
        retries: 0,
        allowFailover: false,
        proxyPool: noFailoverMgr,
        fetchFn: async (_url, init) => {
          attemptedNoFailover.push(init.dispatcher.uri);
          const err = new Error('connect ECONNREFUSED');
          err.code = 'ECONNREFUSED';
          throw err;
        },
      }),
    /连接被拒绝/
  );
  assert.equal(attemptedNoFailover.length, 1);

  // HTTP 407 Proxy Authentication Required also fails over to alternate healthy node
  const authMgr = new ProxyPoolManager({ agentFactory: createFakeAgentFactory().factory });
  const authPrefId = authMgr.selectNode(proxyConfig, { accountId: 'acct-407' }).node.id;
  const authPrefUrl = proxyConfig.proxyPool.find((n) => n.id === authPrefId).url;
  const authResp = await httpRequest('https://colab.research.google.com/tun/m/ccu-info', {
    proxyConfig,
    accountId: 'acct-407',
    retries: 0,
    proxyPool: authMgr,
    fetchFn: async (_url, init) => {
      if (init.dispatcher.uri === authPrefUrl) {
        return makeFakeResponse(407, 'Proxy Auth Required');
      }
      return makeFakeResponse(200, 'ok');
    },
  });
  assert.equal(authResp.status, 200);
  assert.notEqual(authResp.proxyNodeId, authPrefId);
});

test('ProxyPoolManager per_account affinity guarantees collision-free 1-IP-per-account isolation and non-colliding failover', () => {
  const { ProxyPoolManager } = poolMod;
  let now = Date.parse('2026-12-22T10:00:00.000Z');
  const { factory } = createFakeAgentFactory();

  const sevenNodes = Array.from({ length: 7 }, (_, i) => ({
    id: `node-${i}`,
    name: `Proxy ${i}`,
    url: `http://127.0.0.1:${9600 + i}`,
    enabled: true,
  }));
  const cfg7 = {
    proxyEnabled: true,
    proxyUrl: '',
    proxyPoolStrategy: 'per_account',
    proxyPool: sevenNodes,
  };

  // Colliding fictional account IDs (under plain FNV-1a % 7: acct-demo-1 & acct-demo-6 both -> 6,
  // acct-demo-9 & acct-demo-13 both -> 4). Must all receive 4 distinct IPs!
  const collidingAccounts = ['acct-demo-1', 'acct-demo-6', 'acct-demo-9', 'acct-demo-13'];

  const mgrA = new ProxyPoolManager({ now: () => now, agentFactory: factory });
  mgrA.setAffinityAccounts(collidingAccounts);
  const picksA = collidingAccounts.map((id) => mgrA.selectNode(cfg7, { accountId: id }));
  const nodeIdsA = picksA.map((p) => p.node.id);
  assert.equal(new Set(nodeIdsA).size, 4, `Expected 4 unique IPs for 4 accounts, got ${JSON.stringify(nodeIdsA)}`);
  assert.ok(picksA.every((p) => p.isFallback === false));

  // Deterministic across restarts / fresh manager instances with same roster
  const mgrB = new ProxyPoolManager({ now: () => now, agentFactory: factory });
  mgrB.setAffinityAccounts([...collidingAccounts].reverse());
  const nodeIdsB = collidingAccounts.map((id) => mgrB.selectNode(cfg7, { accountId: id }).node.id);
  assert.deepEqual(nodeIdsB, nodeIdsA, 'Roster-synced per_account assignments must be deterministic regardless of input order');

  // Failover prefers one of the 3 unclaimed spare nodes rather than stealing another active account's IP
  const assignedSet = new Set(nodeIdsA);
  const targetAcct = collidingAccounts[0];
  const targetPrimary = nodeIdsA[0];
  const failoverSel = mgrA.selectNode(cfg7, {
    accountId: targetAcct,
    excludeNodeIds: new Set([targetPrimary]),
  });
  assert.equal(failoverSel.isFallback, true);
  assert.notEqual(failoverSel.node.id, targetPrimary);
  assert.equal(
    assignedSet.has(failoverSel.node.id),
    false,
    `Failover should pick an unclaimed spare node instead of colliding with another account's IP (${failoverSel.node.id})`
  );

  // Removing/freezing an account via setAffinityAccounts releases its slot without shuffling remaining accounts
  const keptBefore = collidingAccounts.slice(1).map((id) => mgrA.selectNode(cfg7, { accountId: id }).node.id);
  mgrA.setAffinityAccounts(collidingAccounts.slice(1));
  const keptAfter = collidingAccounts.slice(1).map((id) => mgrA.selectNode(cfg7, { accountId: id }).node.id);
  assert.deepEqual(keptAfter, keptBefore);
  assert.equal(mgrA.getAccountAffinityMap(cfg7)[targetAcct], undefined);

  // Dynamic mode (without setAffinityAccounts) also avoids collisions and keeps existing accounts sticky
  const dynMgr = new ProxyPoolManager({ now: () => now, agentFactory: factory });
  const dynFirst = collidingAccounts.map((id) => dynMgr.selectNode(cfg7, { accountId: id }).node.id);
  assert.equal(new Set(dynFirst).size, 4, `Dynamic mode must assign 4 distinct IPs, got ${JSON.stringify(dynFirst)}`);
  const dynRepeat = collidingAccounts.map((id) => dynMgr.selectNode(cfg7, { accountId: id }).node.id);
  assert.deepEqual(dynRepeat, dynFirst);

  // When accounts > nodes (5 accounts on 3 nodes), load balances evenly (max 2 per node),
  // and expanding pool to 5 nodes immediately relieves collisions to 5 unique IPs
  const fiveAccounts = ['a1', 'a2', 'a3', 'a4', 'a5'];
  const scaleMgr = new ProxyPoolManager({ now: () => now, agentFactory: factory });
  scaleMgr.setAffinityAccounts(fiveAccounts);
  const cfg3 = {
    proxyEnabled: true,
    proxyUrl: '',
    proxyPoolStrategy: 'per_account',
    proxyPool: sevenNodes.slice(0, 3),
  };
  const loads3 = new Map();
  for (const id of fiveAccounts) {
    const nid = scaleMgr.selectNode(cfg3, { accountId: id }).node.id;
    loads3.set(nid, (loads3.get(nid) ?? 0) + 1);
  }
  assert.equal(loads3.size, 3);
  assert.ok(Math.max(...loads3.values()) <= 2, `Expected balanced <=2 accounts/node, got ${JSON.stringify([...loads3])}`);

  const cfg5 = {
    proxyEnabled: true,
    proxyUrl: '',
    proxyPoolStrategy: 'per_account',
    proxyPool: sevenNodes.slice(0, 5),
  };
  const picks5 = fiveAccounts.map((id) => scaleMgr.selectNode(cfg5, { accountId: id }).node.id);
  assert.equal(new Set(picks5).size, 5, `Expanding pool to 5 nodes must restore 5 unique IPs, got ${JSON.stringify(picks5)}`);
});

test('PROXY_PROBE_TARGETS keeps [0]/[1] indices intact and appends Colab Public API (v1beta) at [2] with 401/403 reachability', async () => {
  const { PROXY_PROBE_TARGETS, ProxyPoolManager } = poolMod;
  const { testProxyConnectivity } = httpMod;

  assert.equal(PROXY_PROBE_TARGETS.length, 3);
  assert.equal(PROXY_PROBE_TARGETS[0].url, 'https://www.googleapis.com/oauth2/v3/certs');
  assert.equal(PROXY_PROBE_TARGETS[1].url, 'https://colab.research.google.com/tun/m/ccu-info?authuser=0');
  assert.equal(PROXY_PROBE_TARGETS[2].name, 'Colab Public API (v1beta)');
  assert.equal(PROXY_PROBE_TARGETS[2].url, 'https://colaboratory.googleapis.com/v1beta/runtimes');

  const { factory } = createFakeAgentFactory();
  const seenUrls = [];
  let v1betaStatus = 401;
  const fakeFetch = async (url) => {
    const s = String(url);
    seenUrls.push(s);
    const parsed = new URL(s);
    if (parsed.hostname === 'www.googleapis.com' && parsed.pathname.startsWith('/oauth2/')) {
      return makeFakeResponse(200, '{}');
    }
    if (parsed.hostname === 'colab.research.google.com') {
      return makeFakeResponse(401, 'unauthorized');
    }
    if (parsed.hostname === 'colaboratory.googleapis.com' && parsed.pathname === '/v1beta/runtimes') {
      return makeFakeResponse(v1betaStatus, v1betaStatus >= 500 ? 'service unavailable' : 'unauthenticated');
    }
    return makeFakeResponse(200, 'ok');
  };

  // HTTP 401 on colaboratory.googleapis.com/v1beta/runtimes counts as reachable TLS + routing
  v1betaStatus = 401;
  const report401 = await testProxyConnectivity(
    { proxyEnabled: false, proxyUrl: '' },
    { timeoutMs: 2000, fetchFn: fakeFetch }
  );
  assert.equal(report401.overallOk, true);
  assert.equal(report401.probes.length, 3);
  assert.equal(report401.probes[2].name, 'Colab Public API (v1beta)');
  assert.equal(report401.probes[2].status, 401);
  assert.equal(report401.probes[2].ok, true);

  // HTTP 403 on colaboratory.googleapis.com/v1beta/runtimes also counts as reachable
  v1betaStatus = 403;
  const report403 = await testProxyConnectivity(
    { proxyEnabled: false, proxyUrl: '' },
    { timeoutMs: 2000, fetchFn: fakeFetch }
  );
  assert.equal(report403.overallOk, true);
  assert.equal(report403.probes[2].status, 403);
  assert.equal(report403.probes[2].ok, true);

  // HTTP 503 on colaboratory.googleapis.com/v1beta/runtimes marks the 3rd probe unhealthy
  v1betaStatus = 503;
  const mgr = new ProxyPoolManager({ agentFactory: factory, fetchFn: fakeFetch });
  const nodeProbe503 = await mgr.probeProxyNode('http://127.0.0.1:9398', 2000);
  assert.equal(nodeProbe503.ok, false);
  assert.equal(nodeProbe503.oauthStatus, 200);
  assert.equal(nodeProbe503.colabStatus, 401);
  assert.ok(seenUrls.some((u) => u === 'https://colaboratory.googleapis.com/v1beta/runtimes'));
});
