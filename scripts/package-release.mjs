import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPlugin, removeEntrySafe } from './install-plugin.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function readPkgVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  return String(pkg.version || '').trim();
}

function buildPortableInstallerScript() {
  return `import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultTarget = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-colab');

let targetDir = (process.env.AGY_COLAB_INSTALL_DIR || '').trim() || defaultTarget;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '-h' || arg === '--help') {
    console.log([
      'Usage: node install-portable.mjs [--target <dir>]',
      '',
      'Copies this self-contained Colab GPU (agy-colab) plugin bundle into Antigravity plugins.',
      \`Default target: \${defaultTarget}\`,
    ].join('\\n'));
    process.exit(0);
  } else if (arg === '--target') {
    const next = args[i + 1];
    if (!next || next.startsWith('-')) {
      throw new Error('Missing directory path after --target');
    }
    targetDir = next;
    i += 1;
  } else if (arg.startsWith('--target=')) {
    targetDir = arg.slice('--target='.length).trim() || defaultTarget;
  } else {
    throw new Error(\`Unknown option: \${arg}\`);
  }
}

targetDir = path.resolve(targetDir);
const fsRoot = path.parse(targetDir).root;
if (targetDir === fsRoot || targetDir === path.resolve(os.homedir()) || targetDir === path.resolve(__dirname)) {
  throw new Error(\`Refusing unsafe target directory: \${targetDir}\`);
}

fs.mkdirSync(targetDir, { recursive: true });
function removeEntrySafe(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    try {
      fs.unlinkSync(targetPath);
      return;
    } catch {
      try {
        fs.rmdirSync(targetPath);
        return;
      } catch {
        fs.rmSync(targetPath, { recursive: true, force: true });
        return;
      }
    }
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

const copyList = ['plugin.json', 'mcp_config.json', 'assets', 'dist', 'skills', 'node_modules', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'update-plugin.mjs'];
for (const entry of copyList) {
  const src = path.join(__dirname, entry);
  if (!fs.existsSync(src)) continue;
  const dst = path.join(targetDir, entry);
  removeEntrySafe(dst);
  fs.cpSync(src, dst, { recursive: true, force: true, dereference: true });
}

console.log(\`Installed Colab GPU (agy-colab) -> \${targetDir}\`);
console.log('Restart or toggle agy-colab off/on in Antigravity Plugins Manager to activate.');
`;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function createTarGz(stageParentDir, folderName, outFile) {
  execFileSync('tar', ['-czf', outFile, '-C', stageParentDir, folderName], {
    stdio: 'inherit',
  });
}

function createZip(stageDir, outFile) {
  if (process.platform === 'win32') {
    const escapedSrc = stageDir.replace(/'/g, "''");
    const escapedOut = outFile.replace(/'/g, "''");
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${escapedSrc}', '${escapedOut}', [System.IO.Compression.CompressionLevel]::Optimal, $true)`,
      ],
      { stdio: 'inherit' }
    );
    return;
  }
  const parentDir = path.dirname(stageDir);
  const folderName = path.basename(stageDir);
  execFileSync('zip', ['-rq', outFile, folderName], {
    cwd: parentDir,
    stdio: 'inherit',
  });
}

export function packageRelease() {
  const version = readPkgVersion();
  if (!version) {
    throw new Error('Missing version in package.json');
  }

  const releaseDir = path.join(repoRoot, 'release');
  const stageParentDir = path.join(releaseDir, '.stage');
  const stageDir = path.join(stageParentDir, 'agy-colab');

  removeEntrySafe(stageParentDir);
  fs.mkdirSync(releaseDir, { recursive: true });
  fs.mkdirSync(stageParentDir, { recursive: true });

  const installResult = installPlugin({
    repoRoot,
    targetDir: stageDir,
    copyDeps: true,
  });

  for (const noticeFile of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) {
    const src = path.join(repoRoot, noticeFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(stageDir, noticeFile));
    }
  }

  fs.writeFileSync(path.join(stageDir, 'install-portable.mjs'), buildPortableInstallerScript(), 'utf8');
  const cliUpdaterSrc = path.join(repoRoot, 'scripts', 'update-plugin.mjs');
  if (fs.existsSync(cliUpdaterSrc)) {
    fs.copyFileSync(cliUpdaterSrc, path.join(stageDir, 'update-plugin.mjs'));
  }

  const tarName = `agy-colab-v${version}.tar.gz`;
  const zipName = `agy-colab-v${version}.zip`;
  const tarPath = path.join(releaseDir, tarName);
  const zipPath = path.join(releaseDir, zipName);

  removeEntrySafe(tarPath);
  removeEntrySafe(zipPath);

  createTarGz(stageParentDir, 'agy-colab', tarPath);
  createZip(stageDir, zipPath);

  const tarHash = sha256File(tarPath);
  const zipHash = sha256File(zipPath);
  const checksumPath = path.join(releaseDir, 'SHA256SUMS.txt');
  fs.writeFileSync(
    checksumPath,
    `${zipHash}  ${zipName}\n${tarHash}  ${tarName}\n`,
    'utf8'
  );

  removeEntrySafe(stageParentDir);

  return {
    version,
    releaseDir,
    artifacts: [
      { name: zipName, path: zipPath, bytes: fs.statSync(zipPath).size, sha256: zipHash },
      { name: tarName, path: tarPath, bytes: fs.statSync(tarPath).size, sha256: tarHash },
    ],
    checksumPath,
    packageCount: installResult.depsResult.packageCount,
  };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  const res = packageRelease();
  console.log(`[package:release] Packaged Colab GPU v${res.version} (${res.packageCount} prod deps):`);
  for (const item of res.artifacts) {
    console.log(`  - ${item.name}: ${(item.bytes / 1024).toFixed(1)} KiB (sha256:${item.sha256})`);
  }
  console.log(`  - SHA256SUMS.txt -> ${res.checksumPath}`);
}
