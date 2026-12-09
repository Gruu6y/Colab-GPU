import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubProxyCredentialsFromText } from '../net/proxy-pool.js';
import {
  PluginStore,
  resolveDataDir,
  type PoolTask,
  type TaskStatus,
  type TaskStepPatch,
  type TaskStepStatus,
  type UpdateTaskPatch,
} from '../state/store.js';

const VALID_TASK_STATUSES = new Set<TaskStatus>(['queued', 'running', 'done', 'failed']);
const VALID_STEP_STATUSES = new Set<TaskStepStatus>(['pending', 'running', 'done', 'failed']);

export interface ParsedTaskPingArgs {
  help: boolean;
  json: boolean;
  dataDir?: string;
  taskId: string;
  patch: UpdateTaskPatch;
}

function readFlagValue(argv: string[], index: number, flagName: string): { value: string; nextIndex: number } {
  const eqIdx = argv[index].indexOf('=');
  if (eqIdx !== -1) {
    return { value: argv[index].slice(eqIdx + 1), nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined) {
    throw new Error(`Missing value after ${flagName}`);
  }
  return { value: next, nextIndex: index + 1 };
}

export function formatTaskPingHelp(): string {
  return [
    'Usage: node dist/task-ping.mjs <taskId> [options]',
    '',
    'Zero-token local Task Pool updater for long-running scripts.',
    'Calling with only <taskId> refreshes updatedAt without modifying progress.',
    '',
    'Options:',
    '  -p, --progress <0-100>     Update overall progress percentage',
    '  -t, --text <message>       Update live statusText (proxy secrets scrubbed)',
    '  --eta, --est <minutes>     Revise remaining estimatedMinutes (> 0)',
    '  --finish-at <iso8601>      Override estimatedFinishAt timestamp',
    '  --status <status>          queued | running | done | failed',
    '  --step <stepId>            Target step ID for step updates',
    '  --step-status <status>     pending | running | done | failed',
    '  --step-note <note>         Step note text (proxy secrets scrubbed)',
    '  --clear-gpu                Unbind assignedEndpoint/assignedEndpoints/assignedGpu',
    '  --data-dir <dir>           Override AGY_COLAB_DATA_DIR',
    '  --json                     Print updated PoolTask JSON',
    '  -h, --help                 Show help',
  ].join('\n');
}

export function parseTaskPingArgs(argv: string[]): ParsedTaskPingArgs {
  let help = false;
  let json = false;
  let dataDir: string | undefined;
  let taskId = '';
  const patch: UpdateTaskPatch = {};
  let stepId: string | undefined;
  let stepStatus: TaskStepStatus | undefined;
  let stepNote: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '-h' || raw === '--help') {
      help = true;
      continue;
    }
    if (raw === '--json') {
      json = true;
      continue;
    }
    if (raw === '--clear-gpu') {
      patch.assignedEndpoint = null;
      patch.assignedEndpoints = [];
      patch.assignedGpu = null;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx !== -1 ? raw.slice(0, eqIdx) : raw;

    if (flag === '--data-dir') {
      const res = readFlagValue(argv, i, flag);
      dataDir = res.value.trim() || undefined;
      i = res.nextIndex;
      continue;
    }
    if (flag === '-p' || flag === '--progress') {
      const res = readFlagValue(argv, i, flag);
      const n = Number(res.value);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        throw new Error(`Invalid --progress value "${res.value}": expected 0..100`);
      }
      patch.progress = n;
      i = res.nextIndex;
      continue;
    }
    if (flag === '-t' || flag === '--text') {
      const res = readFlagValue(argv, i, flag);
      patch.statusText = scrubProxyCredentialsFromText(res.value);
      i = res.nextIndex;
      continue;
    }
    if (flag === '--eta' || flag === '--est') {
      const res = readFlagValue(argv, i, flag);
      const n = Number(res.value);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid ${flag} value "${res.value}": expected positive minutes`);
      }
      patch.estimatedMinutes = n;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--finish-at') {
      const res = readFlagValue(argv, i, flag);
      patch.estimatedFinishAt = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--status') {
      const res = readFlagValue(argv, i, flag);
      const val = res.value.trim() as TaskStatus;
      if (!VALID_TASK_STATUSES.has(val)) {
        throw new Error(`Invalid --status "${res.value}": expected queued|running|done|failed`);
      }
      patch.status = val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--step') {
      const res = readFlagValue(argv, i, flag);
      stepId = res.value.trim();
      if (!stepId) {
        throw new Error('--step cannot be empty');
      }
      i = res.nextIndex;
      continue;
    }
    if (flag === '--step-status') {
      const res = readFlagValue(argv, i, flag);
      const val = res.value.trim() as TaskStepStatus;
      if (!VALID_STEP_STATUSES.has(val)) {
        throw new Error(`Invalid --step-status "${res.value}": expected pending|running|done|failed`);
      }
      stepStatus = val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--step-note') {
      const res = readFlagValue(argv, i, flag);
      stepNote = scrubProxyCredentialsFromText(res.value);
      i = res.nextIndex;
      continue;
    }
    if (raw.startsWith('-')) {
      throw new Error(`Unknown flag: ${raw}`);
    }
    if (!taskId) {
      taskId = raw.trim();
    } else {
      throw new Error(`Unexpected positional argument: ${raw}`);
    }
  }

  if (help) {
    return { help: true, json, dataDir, taskId, patch };
  }

  if (!taskId) {
    throw new Error('Missing <taskId>. Run with --help for usage.');
  }

  if ((stepStatus !== undefined || stepNote !== undefined) && !stepId) {
    throw new Error('--step-status / --step-note requires --step <stepId>');
  }

  if (stepId) {
    const stepPatch: TaskStepPatch = { id: stepId };
    if (stepStatus !== undefined) stepPatch.status = stepStatus;
    if (stepNote !== undefined) stepPatch.note = stepNote;
    patch.stepUpdates = [stepPatch];
  }

  return { help: false, json, dataDir, taskId, patch };
}

export async function runTaskPing(argv: string[]): Promise<{ help?: boolean; task?: PoolTask; output: string }> {
  const parsed = parseTaskPingArgs(argv);
  if (parsed.help) {
    return { help: true, output: formatTaskPingHelp() };
  }

  const store = new PluginStore(parsed.dataDir || resolveDataDir());
  const task = await store.updateTask(parsed.taskId, parsed.patch);
  if (!task) {
    throw new Error(`Task not found in Task Pool: ${parsed.taskId}`);
  }

  if (parsed.json) {
    return { task, output: JSON.stringify(task) };
  }
  const etaPart = task.autoEta
    ? ` | ~${task.autoEta.remainingMinutes}m left (auto:${task.autoEta.source})`
    : task.estimatedMinutes
      ? ` | ~${task.estimatedMinutes}m`
      : '';
  const textPart = task.statusText ? ` | ${task.statusText}` : '';
  return {
    task,
    output: `[${task.id}] ${task.status} (${task.progress}%${etaPart})${textPart}`,
  };
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  runTaskPing(process.argv.slice(2))
    .then((res) => {
      console.log(res.output);
    })
    .catch((err) => {
      const msg = scrubProxyCredentialsFromText(err instanceof Error ? err.message : String(err));
      console.error(`[task-ping] ${msg}`);
      process.exit(1);
    });
}
