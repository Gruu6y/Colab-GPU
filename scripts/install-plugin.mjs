import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(__dirname, '..');
export const defaultTargetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-colab');

const MAX_UI_BYTES = 10 * 1024 * 1024;
const MANAGED_FILES = ['plugin.json', 'mcp_config.json'];
const MANAGED_DIRS = ['assets', 'dist', 'skills'];
const MANAGED_TOP_LEVEL = new Set([
  ...MANAGED_FILES,
  ...MANAGED_DIRS,
  'node_modules',
  'LICENSE',
  'NOTICE',
  'THIRD_PARTY_NOTICES.md',
  'install-portable.mjs',
  'update-plugin.mjs',
]);

function parseCliArgs(argv) {
  let targetDir = (process.env.AGY_COLAB_INSTALL_DIR || '').trim() || defaultTargetDir;
  let copyDeps = ['1', 'true', 'yes'].includes((process.env.AGY_COLAB_COPY_DEPS || '').trim().toLowerCase());
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--copy-deps') {
      copyDeps = true;
    } else if (arg === '--target') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing directory path after --target');
      }
      targetDir = next;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      const value = arg.slice('--target='.length).trim();
      if (!value) {
        throw new Error('Missing directory path in --target=<dir>');
      }
      targetDir = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { targetDir: path.resolve(targetDir), copyDeps, help };
}

function assertSafeTargetDir(targetDir, rootDir) {
  const resolvedTarget = path.resolve(targetDir);
  const resolvedRoot = path.resolve(rootDir);
  const fsRoot = path.parse(resolvedTarget).root;
  const homeDir = path.resolve(os.homedir());

  if (resolvedTarget === fsRoot || resolvedTarget === homeDir || resolvedTarget === resolvedRoot) {
    throw new Error(`Refusing unsafe install target directory: ${resolvedTarget}`);
  }
}

export function removeEntrySafe(targetPath) {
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
    } catch (err) {
      // On some Windows setups, removing a directory junction via unlinkSync can throw EPERM/EISDIR
      if (err && (err.code === 'EPERM' || err.code === 'EISDIR' || err.code === 'EACCES')) {
        fs.rmSync(targetPath, { recursive: true, force: true });
        return;
      }
      throw err;
    }
  }

  fs.rmSync(targetPath, { recursive: true, force: true });
}

function discoverSkills(skillsRoot) {
  if (!fs.existsSync(skillsRoot)) return [];
  const entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(skillsRoot, entry.name, 'SKILL.md');
    if (fs.existsSync(skillMd)) {
      skills.push(entry.name);
    }
  }
  return skills.sort();
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function enqueueNestedNodeModulesDeps(pkgDir, topNodeModules, queue) {
  const nestedNm = path.join(pkgDir, 'node_modules');
  if (!fs.existsSync(nestedNm)) return;

  const stack = [nestedNm];
  while (stack.length > 0) {
    const nmDir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(nmDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

      if (entry.name.startsWith('@')) {
        const scopeDir = path.join(nmDir, entry.name);
        let scopedEntries = [];
        try {
          scopedEntries = fs.readdirSync(scopeDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const scoped of scopedEntries) {
          if (!scoped.isDirectory() && !scoped.isSymbolicLink()) continue;
          const nestedPkgDir = path.join(scopeDir, scoped.name);
          inspectNestedPkg(nestedPkgDir, topNodeModules, queue, stack);
        }
      } else {
        const nestedPkgDir = path.join(nmDir, entry.name);
        inspectNestedPkg(nestedPkgDir, topNodeModules, queue, stack);
      }
    }
  }
}

function inspectNestedPkg(nestedPkgDir, topNodeModules, queue, stack) {
  const pkgJsonPath = path.join(nestedPkgDir, 'package.json');
  if (fs.existsSync(pkgJsonPath)) {
    const pkg = readJsonFile(pkgJsonPath);
    for (const dep of Object.keys(pkg.dependencies || {})) {
      if (fs.existsSync(path.join(topNodeModules, ...dep.split('/'), 'package.json'))) {
        queue.push(dep);
      }
    }
    for (const dep of Object.keys(pkg.optionalDependencies || {})) {
      if (fs.existsSync(path.join(topNodeModules, ...dep.split('/'), 'package.json'))) {
        queue.push(dep);
      }
    }
  }
  const deeperNm = path.join(nestedPkgDir, 'node_modules');
  if (fs.existsSync(deeperNm)) {
    stack.push(deeperNm);
  }
}

export function collectProductionDeps(rootDir) {
  const pkgPath = path.join(rootDir, 'package.json');
  const topNodeModules = path.join(rootDir, 'node_modules');
  const rootPkg = readJsonFile(pkgPath);

  const visited = new Set();
  const missingRequired = [];
  const queue = Object.keys(rootPkg.dependencies || {});

  while (queue.length > 0) {
    const name = queue.shift();
    if (!name || visited.has(name)) continue;

    const pkgDir = path.join(topNodeModules, ...name.split('/'));
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      missingRequired.push(name);
      continue;
    }

    visited.add(name);
    const pkg = readJsonFile(pkgJsonPath);

    for (const dep of Object.keys(pkg.dependencies || {})) {
      if (!visited.has(dep)) queue.push(dep);
    }

    for (const dep of Object.keys(pkg.optionalDependencies || {})) {
      if (!visited.has(dep) && fs.existsSync(path.join(topNodeModules, ...dep.split('/'), 'package.json'))) {
        queue.push(dep);
      }
    }

    const peerMeta = pkg.peerDependenciesMeta || {};
    for (const dep of Object.keys(pkg.peerDependencies || {})) {
      if (
        !peerMeta[dep]?.optional &&
        !visited.has(dep) &&
        fs.existsSync(path.join(topNodeModules, ...dep.split('/'), 'package.json'))
      ) {
        queue.push(dep);
      }
    }

    enqueueNestedNodeModulesDeps(pkgDir, topNodeModules, queue);
  }

  if (missingRequired.length > 0) {
    throw new Error(
      `Missing production dependencies in ${topNodeModules}: ${missingRequired.join(', ')}. Run npm install first.`
    );
  }

  return Array.from(visited).sort();
}

export function copyProductionDeps(rootDir, dstNodeModules) {
  const srcNodeModules = path.join(rootDir, 'node_modules');
  const deps = collectProductionDeps(rootDir);

  removeEntrySafe(dstNodeModules);
  fs.mkdirSync(dstNodeModules, { recursive: true });

  for (const name of deps) {
    const parts = name.split('/');
    const srcPkgDir = path.join(srcNodeModules, ...parts);
    const dstPkgDir = path.join(dstNodeModules, ...parts);
    fs.mkdirSync(path.dirname(dstPkgDir), { recursive: true });
    fs.cpSync(srcPkgDir, dstPkgDir, { recursive: true, force: true, dereference: true });
  }

  return {
    mode: 'copy-prod',
    packageCount: deps.length,
  };
}

export function installNodeModules(rootDir, dstNodeModules, options = {}) {
  const srcNodeModules = path.join(rootDir, 'node_modules');
  const copyDeps = Boolean(options.copyDeps);
  const platform = options.platform || process.platform;

  if (!fs.existsSync(srcNodeModules)) {
    throw new Error(`Missing node_modules directory: ${srcNodeModules}. Run npm install first.`);
  }

  removeEntrySafe(dstNodeModules);

  if (copyDeps) {
    return copyProductionDeps(rootDir, dstNodeModules);
  }

  const symlinkType = platform === 'win32' ? 'junction' : 'dir';
  try {
    fs.symlinkSync(srcNodeModules, dstNodeModules, symlinkType);
    return {
      mode: `symlink(${symlinkType})`,
      target: srcNodeModules,
    };
  } catch (err) {
    const reason = err && typeof err === 'object' && 'code' in err ? err.code : String(err);
    console.warn(
      `[install-plugin] Could not create ${symlinkType} link for node_modules (${reason}); falling back to copying production dependencies.`
    );
    removeEntrySafe(dstNodeModules);
    return copyProductionDeps(rootDir, dstNodeModules);
  }
}

export function installPlugin(options = {}) {
  const rootDir = path.resolve(options.repoRoot || repoRoot);
  const targetDir = path.resolve(options.targetDir || defaultTargetDir);
  const copyDeps = Boolean(options.copyDeps);
  const platform = options.platform || process.platform;

  assertSafeTargetDir(targetDir, rootDir);

  const serverPath = path.join(rootDir, 'dist', 'server.mjs');
  const uiHtmlPath = path.join(rootDir, 'dist', 'ui', 'index.html');
  const skillsDir = path.join(rootDir, 'skills');

  if (!fs.existsSync(serverPath)) {
    throw new Error(`Missing build artifact: ${serverPath}. Run npm run build first.`);
  }
  if (!fs.existsSync(uiHtmlPath)) {
    throw new Error(`Missing UI bundle: ${uiHtmlPath}. Run npm run build first.`);
  }

  const uiBytes = fs.statSync(uiHtmlPath).size;
  if (uiBytes > MAX_UI_BYTES) {
    throw new Error(`UI bundle exceeds 10 MiB limit (${uiBytes} bytes)`);
  }

  for (const file of MANAGED_FILES) {
    const srcFile = path.join(rootDir, file);
    if (!fs.existsSync(srcFile)) {
      throw new Error(`Missing required plugin manifest: ${srcFile}`);
    }
  }

  for (const sub of MANAGED_DIRS) {
    const srcSub = path.join(rootDir, sub);
    if (!fs.existsSync(srcSub)) {
      throw new Error(`Missing required plugin directory: ${srcSub}`);
    }
  }

  const skills = discoverSkills(skillsDir);
  if (skills.length === 0) {
    throw new Error(`No skills found under ${skillsDir} (expected skills/<name>/SKILL.md)`);
  }

  fs.mkdirSync(targetDir, { recursive: true });

  // Clean any stale top-level entries left over from previous installations
  for (const entry of fs.readdirSync(targetDir)) {
    if (!MANAGED_TOP_LEVEL.has(entry)) {
      removeEntrySafe(path.join(targetDir, entry));
    }
  }

  for (const file of MANAGED_FILES) {
    const srcFile = path.join(rootDir, file);
    const dstFile = path.join(targetDir, file);
    removeEntrySafe(dstFile);
    fs.copyFileSync(srcFile, dstFile);
  }

  for (const sub of MANAGED_DIRS) {
    const srcSub = path.join(rootDir, sub);
    const dstSub = path.join(targetDir, sub);
    removeEntrySafe(dstSub);
    fs.cpSync(srcSub, dstSub, { recursive: true, force: true });
  }

  const dstNodeModules = path.join(targetDir, 'node_modules');
  const depsResult = installNodeModules(rootDir, dstNodeModules, { copyDeps, platform });

  return {
    targetDir,
    serverBytes: fs.statSync(serverPath).size,
    uiBytes,
    skills,
    depsResult,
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
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(
      [
        'Usage: node scripts/install-plugin.mjs [options]',
        '',
        'Options:',
        `  --target <dir>   Override install target (default: ${defaultTargetDir})`,
        '  --copy-deps      Copy production dependencies instead of linking node_modules',
        '  -h, --help       Show this help message',
      ].join('\n')
    );
    process.exit(0);
  }

  const result = installPlugin({
    targetDir: parsed.targetDir,
    copyDeps: parsed.copyDeps,
  });

  const depsDesc =
    result.depsResult.mode === 'copy-prod'
      ? `copied ${result.depsResult.packageCount} production packages`
      : `${result.depsResult.mode} -> ${result.depsResult.target}`;

  console.log(`Installed agy-colab plugin -> ${result.targetDir}`);
  console.log(`  server: ${(result.serverBytes / 1024).toFixed(1)} KiB`);
  console.log(`  ui:     ${(result.uiBytes / 1024).toFixed(1)} KiB`);
  console.log(`  skills: ${result.skills.join(', ')}`);
  console.log(`  deps:   ${depsDesc}`);
}
