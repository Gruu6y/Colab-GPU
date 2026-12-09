import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const commands = process.argv.slice(2).filter((arg) => arg.trim().length > 0);
if (commands.length === 0) {
  console.error('Usage: node scripts/run-parallel.mjs "<cmd1>" "<cmd2>" ...');
  process.exit(1);
}

const localBinDir = path.resolve(process.cwd(), 'node_modules', '.bin');
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
const childEnv = fs.existsSync(localBinDir)
  ? {
      ...process.env,
      [pathKey]: process.env[pathKey] ? `${localBinDir}${path.delimiter}${process.env[pathKey]}` : localBinDir,
    }
  : process.env;

const activeChildren = new Set();
let failed = false;

function stopSiblings(exceptChild) {
  for (const child of activeChildren) {
    if (child !== exceptChild && !child.killed) {
      try {
        if (process.platform === 'win32' && child.pid) {
          execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        // ignore sibling kill errors during fast-fail shutdown
      }
    }
  }
}

function runCommand(command) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      stdio: 'inherit',
      windowsHide: true,
      env: childEnv,
    });
    activeChildren.add(child);

    child.once('error', (err) => {
      activeChildren.delete(child);
      if (!failed) {
        failed = true;
        stopSiblings(child);
        reject(err);
      }
    });

    child.once('exit', (code, signal) => {
      activeChildren.delete(child);
      const exitCode = code ?? (signal ? 1 : 0);
      if (exitCode !== 0) {
        if (!failed) {
          failed = true;
          stopSiblings(child);
          const error = new Error(`Command failed with exit code ${exitCode}: ${command}`);
          error.exitCode = exitCode;
          reject(error);
        }
        return;
      }
      resolve();
    });
  });
}

try {
  await Promise.all(commands.map(runCommand));
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[run-parallel] ${msg}`);
  const exitCode =
    err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number' && err.exitCode !== 0
      ? err.exitCode
      : 1;
  process.exit(exitCode);
}
