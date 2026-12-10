import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const serverEntry = path.join(repoRoot, 'dist', 'server.mjs');

let sharedBuildDir = '';
let storeMod = null;

test.before(async () => {
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-tasks-build-'));
  const outfile = path.join(sharedBuildDir, 'store.mjs');
  esbuild.buildSync({
    entryPoints: [path.join(repoRoot, 'src/server/state/store.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outfile,
  });
  storeMod = await import(pathToFileURL(outfile).href);
});

test.after(() => {
  if (sharedBuildDir) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true });
  }
});

class StdioMcpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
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
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 10000);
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

test('PluginStore persists tasks, computes step progress, sorts active first, and prunes >50 finished', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-tasks-store-'));
  try {
    const store = new storeMod.PluginStore(tmpData);
    await store.ensureInitialized();
    assert.deepEqual(await store.listTasks(), []);

    // Mandatory ETA: creating a brand new task without estimatedMinutes / estimatedFinishAt must throw
    await assert.rejects(
      () =>
        store.upsertTask({
          id: 'missing-eta',
          title: '缺少预估时间的任务',
          status: 'queued',
        }),
      /必须上报预估完成时间/
    );

    // Create task with explicit steps, ETA, & auto progress calculation
    const created = await store.upsertTask({
      id: 'ep09-demo',
      title: '60s 短片生产 · EP09',
      sourceAgent: '短片 Agent',
      summary: '两阶段测试流程',
      assignedEndpoint: 'gpu-g4-1',
      assignedGpu: 'G4 96G',
      accountLabel: 'cinema',
      estimatedMinutes: 45,
      steps: [
        { id: 's1', name: '音频预处理', status: 'done', note: '已回传', estMinutes: 10 },
        { id: 's2', name: '主体渲染', status: 'running', minVramGb: 80, assignedGpu: 'G4 96G', estMinutes: 35 },
      ],
    });
    assert.equal(created.id, 'ep09-demo');
    assert.equal(created.status, 'running');
    assert.equal(created.estimatedMinutes, 45);
    assert.ok(created.startedAt, 'running task must anchor startedAt');
    assert.ok(created.estimatedFinishAt, 'running task must anchor estimatedFinishAt');
    assert.equal(created.steps[0].estMinutes, 10);
    // (1 done + 0.4 running) / 2 = 70%
    assert.equal(created.progress, 70);
    assert.equal(created.finishedAt, undefined);

    // Fine-grained progress must NOT regress on note-only or same-status stepUpdates
    const fineGrained = await store.updateTask('ep09-demo', {
      progress: 85,
      statusText: '镜 08/10 渲染中',
    });
    assert.equal(fineGrained?.progress, 85);
    const noteOnly = await store.updateTask('ep09-demo', {
      stepUpdates: [{ id: 's2', note: '镜 09/10 渲染中' }],
    });
    assert.equal(noteOnly?.progress, 85, 'note-only stepUpdates must preserve fine-grained progress');
    const sameStatusStep = await store.updateTask('ep09-demo', {
      stepUpdates: [{ id: 's2', status: 'running', note: '镜 09/10 收尾中' }],
    });
    assert.equal(sameStatusStep?.progress, 85, 'same-status stepUpdates must preserve fine-grained progress');

    // Malformed estimatedFinishAt must be rejected cleanly
    await assert.rejects(
      () => store.updateTask('ep09-demo', { estimatedFinishAt: 'not-a-valid-date' }),
      /estimatedFinishAt/
    );
    await assert.rejects(
      () =>
        store.upsertTask({
          id: 'bad-eta-task',
          title: '非法时间测试',
          estimatedFinishAt: '2026-99-99',
        }),
      /estimatedFinishAt/
    );

    // Preserves createdAt, startedAt, and ETA on upsert with same id
    const reupserted = await store.upsertTask({
      id: 'ep09-demo',
      title: '60s 短片生产 · EP09 v2',
      statusText: '镜 05/10 渲染中',
    });
    assert.equal(reupserted.createdAt, created.createdAt);
    assert.equal(reupserted.startedAt, created.startedAt);
    assert.equal(reupserted.estimatedMinutes, 45);
    assert.equal(reupserted.estimatedFinishAt, created.estimatedFinishAt);
    assert.equal(reupserted.steps.length, 2);

    // Update step via stepUpdates -> completes all steps -> done & progress 100 & finishedAt
    const completed = await store.updateTask('ep09-demo', {
      statusText: '全部完成并已回传',
      assignedEndpoint: null,
      assignedGpu: null,
      stepUpdates: [{ index: 1, status: 'done', note: '10/10 已同步' }],
    });
    assert.ok(completed);
    assert.equal(completed.status, 'done');
    assert.equal(completed.progress, 100);
    assert.ok(completed.finishedAt);
    assert.equal(completed.assignedEndpoint, undefined);
    assert.equal(completed.assignedGpu, undefined);

    // Failed step transition
    await store.upsertTask({
      id: 'fail-task',
      title: 'OOM 验证任务',
      estimatedMinutes: 15,
      steps: [{ id: 'f1', name: '加载权重', status: 'running' }],
    });
    const failed = await store.updateTask('fail-task', {
      stepUpdates: [{ id: 'f1', status: 'failed', note: '显存不足' }],
    });
    assert.equal(failed?.status, 'failed');
    assert.ok(failed?.finishedAt);

    // Queued task holds estimatedMinutes without freezing wall-clock estimatedFinishAt or startedAt until running
    const q1 = await store.upsertTask({ id: 'q1', title: '排队任务', status: 'queued', estimatedMinutes: 40 });
    assert.equal(q1.estimatedMinutes, 40);
    assert.equal(q1.startedAt, undefined);
    assert.equal(q1.estimatedFinishAt, undefined);

    // Sorting: running -> queued -> failed -> done
    const r1 = await store.upsertTask({
      id: 'r1',
      title: '运行中任务',
      status: 'running',
      progress: 35,
      estimatedMinutes: 30,
    });
    assert.ok(r1.startedAt);
    assert.ok(r1.estimatedFinishAt);
    const sorted = await store.listTasks();
    assert.deepEqual(
      sorted.map((t) => t.id),
      ['r1', 'q1', 'fail-task', 'ep09-demo']
    );

    // Transition queued -> running anchors startedAt & estimatedFinishAt; updating estimatedMinutes recalculates it
    const q1Running = await store.updateTask('q1', { status: 'running' });
    assert.ok(q1Running?.startedAt, 'transition queued -> running should anchor startedAt');
    assert.ok(q1Running?.estimatedFinishAt, 'transition queued -> running should anchor estimatedFinishAt');
    const firstFinishMs = Date.parse(q1Running.estimatedFinishAt);
    assert.ok(firstFinishMs > Date.now() + 30 * 60_000);

    const q1Revised = await store.updateTask('q1', { estimatedMinutes: 90 });
    assert.equal(q1Revised?.estimatedMinutes, 90);
    assert.ok(Date.parse(q1Revised.estimatedFinishAt) > firstFinishMs + 30 * 60_000);

    // Move q1 back to queued before testing active prune order
    await store.updateTask('q1', { status: 'queued', estimatedMinutes: 40 });

    // Pruning > 50 keeps active tasks and prunes oldest finished tasks
    for (let i = 0; i < 55; i++) {
      await store.upsertTask({
        id: `old-done-${i}`,
        title: `完成任务 ${i}`,
        status: 'done',
        estimatedMinutes: 10,
      });
    }
    const afterPrune = await store.listTasks();
    assert.equal(afterPrune.length, 50);
    assert.ok(afterPrune.some((t) => t.id === 'r1'), 'running task must survive prune');
    assert.ok(afterPrune.some((t) => t.id === 'q1'), 'queued task must survive prune');

    assert.equal(await store.removeTask('q1'), true);
    assert.equal(await store.removeTask('does-not-exist'), false);
    assert.equal(await store.getTask('q1'), null);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('MCP stdio exposes colab_task_* tools and reflects live updates in app_get_dashboard immediately', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-tasks-mcp-'));
  const proc = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, AGY_COLAB_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const client = new StdioMcpClient(proc);
  try {
    await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': {
            mimeTypes: ['text/html;profile=mcp-app'],
          },
        },
      },
      clientInfo: { name: 'tasks-test', version: '1.0.0' },
    });
    client.notify('notifications/initialized', {});

    const toolsRes = await client.request('tools/list', {});
    const byName = Object.fromEntries(toolsRes.tools.map((t) => [t.name, t]));

    for (const name of ['colab_task_create', 'colab_task_update', 'colab_task_list', 'colab_task_remove']) {
      assert.ok(byName[name], `${name} must be registered`);
      assert.equal(byName[name]._meta?.ui?.visibility, undefined, `${name} must be model-visible`);
    }
    // app_get_dashboard schema only exposes optional localOnly/background flags (never demo, no required fields)
    const dashProps = byName.app_get_dashboard?.inputSchema?.properties || {};
    assert.deepEqual(Object.keys(dashProps), ['localOnly', 'background']);
    assert.deepEqual(byName.app_get_dashboard?.inputSchema?.required || [], []);
    assert.equal('demo' in dashProps, false);

    // colab_task_create MUST require estimatedMinutes in its JSON schema
    const createReq = byName.colab_task_create?.inputSchema?.required || [];
    assert.ok(createReq.includes('title'), 'title must be required');
    assert.ok(createReq.includes('estimatedMinutes'), 'estimatedMinutes must be required');

    // Calling colab_task_create without estimatedMinutes must be rejected
    let rejectedMissingEta = false;
    try {
      const badRes = await client.request('tools/call', {
        name: 'colab_task_create',
        arguments: { title: '未报预估时间测试' },
      });
      rejectedMissingEta = Boolean(badRes?.isError);
    } catch {
      rejectedMissingEta = true;
    }
    assert.equal(rejectedMissingEta, true, 'colab_task_create without estimatedMinutes must fail');

    // Drop negotiated task into pool with required estimatedMinutes
    const createRes = await client.request('tools/call', {
      name: 'colab_task_create',
      arguments: {
        id: 'mcp-vid-01',
        title: '短片生成 · 协商任务',
        sourceAgent: '视频 Agent',
        status: 'running',
        statusText: '第 1 步执行中',
        assignedGpu: 'G4 96G',
        estimatedMinutes: 45,
        steps: [
          { id: 's1', name: '音频合成', status: 'running', estMinutes: 10 },
          { id: 's2', name: '视频渲染', status: 'pending', minVramGb: 80, estMinutes: 35 },
        ],
      },
    });
    assert.equal(createRes.structuredContent.task.id, 'mcp-vid-01');
    assert.equal(createRes.structuredContent.task.progress, 20);
    assert.equal(createRes.structuredContent.task.estimatedMinutes, 45);
    assert.ok(createRes.structuredContent.task.startedAt);
    assert.ok(createRes.structuredContent.task.estimatedFinishAt);

    // Warm app_get_dashboard cache (triggers 3s cooldown)
    const dash1 = await client.request('tools/call', { name: 'app_get_dashboard', arguments: {} });
    assert.equal(dash1.structuredContent.tasks.length, 1);
    assert.equal(dash1.structuredContent.tasks[0].statusText, '第 1 步执行中');
    assert.equal(dash1.structuredContent.tasks[0].estimatedMinutes, 45);

    // Update task immediately within 3s cooldown window, revising ETA
    const updateRes = await client.request('tools/call', {
      name: 'colab_task_update',
      arguments: {
        id: 'mcp-vid-01',
        statusText: '视频渲染 5/10 镜',
        estimatedMinutes: 75,
        stepUpdates: [
          { id: 's1', status: 'done', note: '已回传' },
          { id: 's2', status: 'running', assignedGpu: 'G4 96G', note: '5/10 镜' },
        ],
      },
    });
    assert.equal(updateRes.structuredContent.task.progress, 70);
    assert.equal(updateRes.structuredContent.task.estimatedMinutes, 75);

    // Fine-grained progress must survive note-only stepUpdates over MCP stdio
    const fineRes = await client.request('tools/call', {
      name: 'colab_task_update',
      arguments: {
        id: 'mcp-vid-01',
        progress: 82,
        statusText: '视频渲染 8/10 镜',
      },
    });
    assert.equal(fineRes.structuredContent.task.progress, 82);
    const noteOnlyRes = await client.request('tools/call', {
      name: 'colab_task_update',
      arguments: {
        id: 'mcp-vid-01',
        stepUpdates: [{ id: 's2', note: '9/10 镜' }],
      },
    });
    assert.equal(noteOnlyRes.structuredContent.task.progress, 82, 'MCP note-only stepUpdates must not reset fine-grained progress');

    // Malformed estimatedFinishAt via MCP colab_task_update must fail
    let rejectedBadEta = false;
    try {
      const badEtaRes = await client.request('tools/call', {
        name: 'colab_task_update',
        arguments: { id: 'mcp-vid-01', estimatedFinishAt: 'not-an-iso-timestamp' },
      });
      rejectedBadEta = Boolean(badEtaRes?.isError);
    } catch {
      rejectedBadEta = true;
    }
    assert.equal(rejectedBadEta, true, 'malformed estimatedFinishAt must be rejected');

    // app_get_dashboard MUST return fresh tasks even inside 3s cooldown!
    const dash2 = await client.request('tools/call', { name: 'app_get_dashboard', arguments: {} });
    assert.equal(dash2.structuredContent.tasks[0].progress, 82);
    assert.equal(dash2.structuredContent.tasks[0].statusText, '视频渲染 8/10 镜');
    assert.equal(dash2.structuredContent.tasks[0].estimatedMinutes, 75);

    const openRes = await client.request('tools/call', { name: 'colab_open_panel', arguments: {} });
    assert.equal(openRes.structuredContent.tasks.length, 1);

    const listRes = await client.request('tools/call', {
      name: 'colab_task_list',
      arguments: { status: 'running' },
    });
    assert.equal(listRes.structuredContent.tasks.length, 1);

    const rmRes = await client.request('tools/call', {
      name: 'colab_task_remove',
      arguments: { id: 'mcp-vid-01' },
    });
    assert.equal(rmRes.structuredContent.removed, true);

    const listEmpty = await client.request('tools/call', { name: 'colab_task_list', arguments: {} });
    assert.equal(listEmpty.structuredContent.tasks.length, 0);
  } finally {
    proc.kill();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('Multi-card Task Pool: store canonicalizes assignedEndpoints + step endpoints and MCP stdio round-trips sharded tasks', async () => {
  const { PluginStore, getActiveTaskBoundEndpoints } = storeMod;

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-task-multicard-'));
  try {
    const store = new PluginStore(tmpData);
    await store.ensureInitialized();

    const created = await store.upsertTask({
      id: 'shard-job-1',
      title: 'Two-Card Sharded Training',
      status: 'running',
      assignedEndpoints: ['ep-shard-1', 'ep-shard-2', 'ep-shard-1'],
      estimatedMinutes: 40,
      steps: [
        { id: 's1', name: 'Shard 1', status: 'running', assignedEndpoint: 'ep-shard-1' },
        { id: 's2', name: 'Shard 2', status: 'running', assignedEndpoint: 'ep-shard-2' },
        { id: 's3', name: 'Eval', status: 'pending', assignedEndpoint: 'ep-eval-pending' },
      ],
    });
    assert.deepEqual(created.assignedEndpoints, ['ep-shard-1', 'ep-shard-2']);
    assert.equal(created.assignedEndpoint, 'ep-shard-1');
    assert.deepEqual(getActiveTaskBoundEndpoints(created), ['ep-shard-1', 'ep-shard-2']);

    // Release ep-shard-1 early while keeping ep-shard-2 protected
    const partial = await store.updateTask('shard-job-1', {
      assignedEndpoints: ['ep-shard-2'],
      stepUpdates: [{ id: 's1', status: 'done', note: 'shard 1 released' }],
    });
    assert.deepEqual(partial.assignedEndpoints, ['ep-shard-2']);
    assert.equal(partial.assignedEndpoint, 'ep-shard-2');
    assert.deepEqual(getActiveTaskBoundEndpoints(partial), ['ep-shard-2']);

    // Clearing all bindings via empty array clears both assignedEndpoint and assignedEndpoints
    const cleared = await store.updateTask('shard-job-1', {
      status: 'done',
      assignedEndpoints: [],
      stepUpdates: [{ id: 's2', status: 'done' }],
    });
    assert.equal(cleared.assignedEndpoints, undefined);
    assert.equal(cleared.assignedEndpoint, undefined);
    assert.deepEqual(getActiveTaskBoundEndpoints(cleared), []);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }

  // Real MCP stdio round-trip with multi-card assignedEndpoints & step assignedEndpoint
  if (!fs.existsSync(serverEntry)) {
    return;
  }
  const tmpMcpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-mcp-multicard-'));
  const proc = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, AGY_COLAB_DATA_DIR: tmpMcpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const client = new StdioMcpClient(proc);
  try {
    await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'tasks-multicard-test', version: '1.0.0' },
    });
    client.notify('notifications/initialized', {});

    const createRes = await client.request('tools/call', {
      name: 'colab_task_create',
      arguments: {
        id: 'mcp-shard-01',
        title: 'Dual GPU Render',
        status: 'running',
        assignedEndpoints: ['ep-a100-1', 'ep-a100-2'],
        estimatedMinutes: 30,
        steps: [
          { id: 's1', name: 'Left Camera', status: 'running', assignedEndpoint: 'ep-a100-1' },
          { id: 's2', name: 'Right Camera', status: 'running', assignedEndpoint: 'ep-a100-2' },
        ],
      },
    });
    assert.deepEqual(createRes.structuredContent.task.assignedEndpoints, ['ep-a100-1', 'ep-a100-2']);
    assert.equal(createRes.structuredContent.task.assignedEndpoint, 'ep-a100-1');
    assert.equal(createRes.structuredContent.task.steps[1].assignedEndpoint, 'ep-a100-2');

    const listRes = await client.request('tools/call', { name: 'colab_task_list', arguments: {} });
    const listText = String(listRes.content?.[0]?.text || '');
    assert.ok(listText.includes('ep-a100-1') && listText.includes('ep-a100-2'), `colab_task_list must list all bound endpoints: ${listText}`);
    assert.ok(listText.includes('2 cards:'), `colab_task_list must highlight multi-card count: ${listText}`);

    const clearRes = await client.request('tools/call', {
      name: 'colab_task_update',
      arguments: {
        id: 'mcp-shard-01',
        status: 'done',
        assignedEndpoint: null,
        assignedEndpoints: [],
      },
    });
    assert.equal(clearRes.structuredContent.task.assignedEndpoint, undefined);
    assert.equal(clearRes.structuredContent.task.assignedEndpoints, undefined);
  } finally {
    proc.kill();
    fs.rmSync(tmpMcpData, { recursive: true, force: true });
  }
});

test('dist/task-ping.mjs updates Task Pool with 0 LLM tokens, scrubs secrets, and colab_task_create returns taskPingCommand', async () => {
  const taskPingEntry = path.join(repoRoot, 'dist', 'task-ping.mjs');
  if (!fs.existsSync(taskPingEntry) || !fs.existsSync(serverEntry)) {
    return;
  }

  const runTaskPingCli = (cliArgs) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [taskPingEntry, ...cliArgs], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d.toString()));
      child.stderr.on('data', (d) => (stderr += d.toString()));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-taskping-'));
  const proc = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, AGY_COLAB_DATA_DIR: tmpData },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const client = new StdioMcpClient(proc);
  try {
    await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'taskping-test', version: '1.0.0' },
    });
    client.notify('notifications/initialized', {});

    const createRes = await client.request('tools/call', {
      name: 'colab_task_create',
      arguments: {
        id: 'cli-ping-job',
        title: 'CLI Ping Training',
        status: 'running',
        progress: 10,
        assignedEndpoint: 'ep-cli-1',
        estimatedMinutes: 30,
        steps: [
          { id: 'prep', name: 'Prepare', status: 'done' },
          { id: 'train', name: 'Train', status: 'running', assignedEndpoint: 'ep-cli-1' },
        ],
      },
    });
    assert.ok(String(createRes.structuredContent.taskPingScript).endsWith('task-ping.mjs'));
    const pingCmd = String(createRes.structuredContent.taskPingCommand || '');
    assert.ok(pingCmd.includes('cli-ping-job'), `taskPingCommand must reference taskId: ${pingCmd}`);
    assert.ok(pingCmd.includes('--data-dir'), `custom dataDir must be included in taskPingCommand: ${pingCmd}`);

    // 1. Update progress, text with secret credential, eta, and step note via CLI
    const res1 = await runTaskPingCli([
      'cli-ping-job',
      '--data-dir',
      tmpData,
      '--progress',
      '42',
      '--text',
      'Downloading weights via http://myuser:supersecret@proxy.example.com:8080',
      '--eta',
      '20',
      '--step',
      'train',
      '--step-status',
      'running',
      '--step-note',
      'step via https://u2:p2@p.example:3128',
      '--json',
    ]);
    assert.equal(res1.code, 0, `task-ping failed: ${res1.stderr}`);
    const task1 = JSON.parse(res1.stdout);
    assert.equal(task1.progress, 42);
    assert.equal(task1.estimatedMinutes, 20);
    assert.ok(!task1.statusText.includes('supersecret'), 'proxy secret in --text must be scrubbed');
    assert.ok(!task1.statusText.includes('myuser'), 'proxy user in --text must be scrubbed');
    assert.ok(!task1.steps[1].note.includes('p2'), 'proxy secret in --step-note must be scrubbed');

    // 2. Heartbeat-only invocation (no flags) refreshes updatedAt without clobbering progress
    await new Promise((r) => setTimeout(r, 15));
    const resTouch = await runTaskPingCli(['cli-ping-job', '--data-dir', tmpData, '--json']);
    assert.equal(resTouch.code, 0);
    const taskTouched = JSON.parse(resTouch.stdout);
    assert.equal(taskTouched.progress, 42);
    assert.notEqual(taskTouched.updatedAt, task1.updatedAt);

    // 3. Finalize with --status done --progress 100 --clear-gpu
    const resDone = await runTaskPingCli([
      'cli-ping-job',
      '--data-dir',
      tmpData,
      '--status',
      'done',
      '--progress',
      '100',
      '--step',
      'train',
      '--step-status',
      'done',
      '--clear-gpu',
      '--json',
    ]);
    assert.equal(resDone.code, 0);
    const taskDone = JSON.parse(resDone.stdout);
    assert.equal(taskDone.status, 'done');
    assert.equal(taskDone.progress, 100);
    assert.equal(taskDone.assignedEndpoint, undefined);
    assert.equal(taskDone.assignedEndpoints, undefined);

    // 4. Missing/unknown task ID exits non-zero
    const resMissing = await runTaskPingCli(['nonexistent-task', '--data-dir', tmpData]);
    assert.notEqual(resMissing.code, 0);
  } finally {
    proc.kill();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
