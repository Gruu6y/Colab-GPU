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

const MANAGED_START = '# >>> agy-colab managed start >>>';
const MANAGED_END = '# <<< agy-colab managed end <<<';
const PRIMARY_SKILL_NAME = 'colab-agent-workflow';
const CODEX_ENV_VARS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'AGY_COLAB_DATA_DIR',
  'AGY_COLAB_OAUTH_CLIENT_ID',
  'AGY_COLAB_OAUTH_CLIENT_SECRET',
  'AGY_COLAB_GITHUB_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
];

const TOML_KEY_SEGMENT = '(?:[A-Za-z0-9_-]+|"(?:[^"\\\\]|\\\\.)*"|\'[^\']*\')';
const AGY_TOML_HEADER_RE = new RegExp(
  `^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:agy-colab|"agy-colab"|'agy-colab')(?:\\s*\\.\\s*${TOML_KEY_SEGMENT})*\\s*\\]\\s*(?:#.*)?$`
);
const ANY_TOML_HEADER_RE = new RegExp(
  `^\\s*\\[{1,2}\\s*${TOML_KEY_SEGMENT}(?:\\s*\\.\\s*${TOML_KEY_SEGMENT})*\\s*\\]{1,2}\\s*(?:#.*)?$`
);
const DSH_UNMANAGED_ENTRY_RE =
  /^( +)(?:"@deepseek-ai\/dsh-mcp-client:agy_colab"|'@deepseek-ai\/dsh-mcp-client:agy_colab'|@deepseek-ai\/dsh-mcp-client:agy_colab)\s*:/;

function resolveDefaultCodexHome() {
  return (process.env.CODEX_HOME || '').trim() || path.join(os.homedir(), '.codex');
}

function resolveDefaultDshHome() {
  return (process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh');
}

export function parseHarnessList(raw, options = {}) {
  const forUninstall = Boolean(
    options?.forUninstall || options?.uninstall || options?.allowAgy === false
  );

  if (raw === undefined || raw === null) {
    return forUninstall ? [] : ['agy'];
  }

  const parts = Array.isArray(raw)
    ? raw.flatMap((item) => String(item ?? '').split(','))
    : String(raw).split(',');

  const tokens = parts.map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('Harness list cannot be empty');
  }

  const result = [];
  const seen = new Set();
  const add = (name) => {
    if (!seen.has(name)) {
      seen.add(name);
      result.push(name);
    }
  };

  for (const token of tokens) {
    if (token === 'all') {
      if (!forUninstall) add('agy');
      add('codex');
      add('dsh');
    } else if (token === 'codex' || token === 'dsh') {
      add(token);
    } else if (token === 'agy') {
      if (forUninstall) {
        throw new Error(
          'Cannot uninstall canonical Antigravity plugin via --uninstall-harness (expected codex, dsh, or all)'
        );
      }
      add('agy');
    } else {
      const expected = forUninstall ? 'codex, dsh, or all' : 'agy, codex, dsh, or all';
      throw new Error(`Unsupported harness "${token}" (expected ${expected})`);
    }
  }

  return result;
}

function parseCliArgs(argv) {
  let targetDir = (process.env.AGY_COLAB_INSTALL_DIR || '').trim() || defaultTargetDir;
  let copyDeps = ['1', 'true', 'yes'].includes((process.env.AGY_COLAB_COPY_DEPS || '').trim().toLowerCase());
  let help = false;
  let harnessRaw = '';
  let uninstallHarnessRaw = '';
  let codexHome = '';
  let dshHome = '';
  const dshProfiles = [];
  let nodePath = '';

  const takeValue = (flag, idx) => {
    const next = argv[idx + 1];
    if (!next || next.startsWith('-')) {
      throw new Error(`Missing value after ${flag}`);
    }
    return next.trim();
  };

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
    } else if (arg === '--harness') {
      const value = takeValue('--harness', i);
      harnessRaw = harnessRaw ? `${harnessRaw},${value}` : value;
      i += 1;
    } else if (arg.startsWith('--harness=')) {
      const value = arg.slice('--harness='.length).trim();
      if (!value) {
        throw new Error('Missing harness name in --harness=<agy|codex|dsh|all>');
      }
      harnessRaw = harnessRaw ? `${harnessRaw},${value}` : value;
    } else if (arg === '--uninstall-harness') {
      const value = takeValue('--uninstall-harness', i);
      uninstallHarnessRaw = uninstallHarnessRaw ? `${uninstallHarnessRaw},${value}` : value;
      i += 1;
    } else if (arg.startsWith('--uninstall-harness=')) {
      const value = arg.slice('--uninstall-harness='.length).trim();
      if (!value) {
        throw new Error('Missing harness name in --uninstall-harness=<codex|dsh|all>');
      }
      uninstallHarnessRaw = uninstallHarnessRaw ? `${uninstallHarnessRaw},${value}` : value;
    } else if (arg === '--codex-home') {
      codexHome = takeValue('--codex-home', i);
      i += 1;
    } else if (arg.startsWith('--codex-home=')) {
      const value = arg.slice('--codex-home='.length).trim();
      if (!value) {
        throw new Error('Missing directory path in --codex-home=<dir>');
      }
      codexHome = value;
    } else if (arg === '--dsh-home') {
      dshHome = takeValue('--dsh-home', i);
      i += 1;
    } else if (arg.startsWith('--dsh-home=')) {
      const value = arg.slice('--dsh-home='.length).trim();
      if (!value) {
        throw new Error('Missing directory path in --dsh-home=<dir>');
      }
      dshHome = value;
    } else if (arg === '--dsh-profile') {
      dshProfiles.push(takeValue('--dsh-profile', i));
      i += 1;
    } else if (arg.startsWith('--dsh-profile=')) {
      const value = arg.slice('--dsh-profile='.length).trim();
      if (!value) {
        throw new Error('Missing profile name in --dsh-profile=<name>');
      }
      dshProfiles.push(value);
    } else if (arg === '--node-path') {
      nodePath = takeValue('--node-path', i);
      i += 1;
    } else if (arg.startsWith('--node-path=')) {
      const value = arg.slice('--node-path='.length).trim();
      if (!value) {
        throw new Error('Missing executable path in --node-path=<path>');
      }
      nodePath = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (harnessRaw && uninstallHarnessRaw) {
    throw new Error('Cannot combine --harness and --uninstall-harness in the same command');
  }

  return {
    targetDir: path.resolve(targetDir),
    copyDeps,
    help,
    harness: harnessRaw || null,
    uninstallHarness: uninstallHarnessRaw || null,
    codexHome: codexHome ? path.resolve(codexHome) : null,
    dshHome: dshHome ? path.resolve(dshHome) : null,
    dshProfile: dshProfiles.length > 0 ? dshProfiles.join(',') : null,
    nodePath: nodePath || null,
  };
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
        try {
          fs.rmdirSync(targetPath);
          return;
        } catch {
          fs.rmSync(targetPath, { recursive: true, force: true });
          return;
        }
      }
      throw err;
    }
  }

  fs.rmSync(targetPath, { recursive: true, force: true });
}

function trimTrailingBlankLines(lines) {
  const copy = lines.slice();
  while (copy.length > 0 && copy[copy.length - 1].trim() === '') {
    copy.pop();
  }
  return copy;
}

function stripManagedLines(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim() === MANAGED_START) {
      let endIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() === MANAGED_END) {
          endIdx = j;
          break;
        }
      }
      if (endIdx !== -1) {
        i = endIdx + 1;
        if (out.length > 0 && out[out.length - 1].trim() === '') {
          while (i < lines.length && lines[i].trim() === '') {
            i += 1;
          }
        }
        continue;
      }
    }
    out.push(lines[i]);
    i += 1;
  }
  return out;
}

function stripUnmanagedCodexSections(lines) {
  const out = [];
  let inUnmanaged = false;
  let sawBlank = false;
  let trailing = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inUnmanaged) {
      if (AGY_TOML_HEADER_RE.test(line)) {
        inUnmanaged = true;
        sawBlank = false;
        trailing = [];
        continue;
      }
      out.push(line);
      continue;
    }

    if (AGY_TOML_HEADER_RE.test(line)) {
      sawBlank = false;
      trailing = [];
      continue;
    }

    if (ANY_TOML_HEADER_RE.test(line)) {
      if (trailing.length > 0) {
        if (out.length > 0 && out[out.length - 1].trim() === '' && trailing[0].trim() === '') {
          trailing.shift();
        }
        while (out.length === 0 && trailing.length > 0 && trailing[0].trim() === '') {
          trailing.shift();
        }
        out.push(...trailing);
      } else if (out.length > 0 && out[out.length - 1].trim() !== '') {
        out.push('');
      }
      inUnmanaged = false;
      sawBlank = false;
      trailing = [];
      out.push(line);
      continue;
    }

    if (trimmed === '') {
      sawBlank = true;
      trailing.push(line);
    } else if (sawBlank && trimmed.startsWith('#')) {
      trailing.push(line);
    } else {
      sawBlank = false;
      trailing = [];
    }
  }

  return out;
}

function buildCodexManagedBlock(nodePath, serverMjsPath) {
  const envVarsToml = `[${CODEX_ENV_VARS.map((name) => JSON.stringify(name)).join(', ')}]`;
  return [
    MANAGED_START,
    '[mcp_servers.agy-colab]',
    `command = ${JSON.stringify(nodePath)}`,
    `args = [${JSON.stringify(serverMjsPath)}]`,
    'tool_timeout_sec = 330',
    'startup_timeout_sec = 20',
    `env_vars = ${envVarsToml}`,
    MANAGED_END,
  ].join('\n');
}

function upsertCodexToml(existingContent, nodePath, serverMjsPath) {
  const rawLines = existingContent ? existingContent.split(/\r?\n/) : [];
  const cleaned = trimTrailingBlankLines(stripUnmanagedCodexSections(stripManagedLines(rawLines)));
  while (cleaned.length > 0 && cleaned[0].trim() === '') {
    cleaned.shift();
  }
  const block = buildCodexManagedBlock(nodePath, serverMjsPath);
  if (cleaned.length === 0) {
    return `${block}\n`;
  }
  return `${cleaned.join('\n')}\n\n${block}\n`;
}

function removeCodexToml(existingContent) {
  const rawLines = existingContent ? existingContent.split(/\r?\n/) : [];
  const stripped = stripUnmanagedCodexSections(stripManagedLines(rawLines));
  const changed =
    stripped.length !== rawLines.length || stripped.some((line, idx) => line !== rawLines[idx]);
  if (!changed) {
    return { content: existingContent, changed: false };
  }
  const cleaned = trimTrailingBlankLines(stripped);
  while (cleaned.length > 0 && cleaned[0].trim() === '') {
    cleaned.shift();
  }
  return {
    content: cleaned.length > 0 ? `${cleaned.join('\n')}\n` : '',
    changed: true,
  };
}

function findPluginsSectionBounds(lines) {
  const pluginsIdx = lines.findIndex((line) => /^plugins:(?:\s|$)/.test(line));
  if (pluginsIdx === -1) {
    return { pluginsIdx: -1, blockEnd: -1 };
  }
  let blockEnd = lines.length;
  for (let i = pluginsIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    if (/^\S/.test(line)) {
      blockEnd = i;
      break;
    }
  }
  return { pluginsIdx, blockEnd };
}

function stripUnmanagedDshEntries(lines) {
  const { pluginsIdx, blockEnd } = findPluginsSectionBounds(lines);
  if (pluginsIdx === -1) return lines;

  const out = lines.slice(0, pluginsIdx + 1);
  let inUnmanaged = false;
  let entryIndent = 0;
  let sawBlank = false;
  let trailing = [];

  for (let i = pluginsIdx + 1; i < blockEnd; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!inUnmanaged) {
      const match = line.match(DSH_UNMANAGED_ENTRY_RE);
      if (match) {
        inUnmanaged = true;
        entryIndent = match[1].length;
        sawBlank = false;
        trailing = [];
        continue;
      }
      out.push(line);
      continue;
    }

    if (trimmed === '') {
      sawBlank = true;
      trailing.push(line);
      continue;
    }

    const indentMatch = line.match(/^( *)/);
    const indent = indentMatch ? indentMatch[1].length : 0;

    if (trimmed.startsWith('#')) {
      if (sawBlank || indent <= entryIndent) {
        trailing.push(line);
      }
      continue;
    }

    if (indent <= entryIndent) {
      const nextMatch = line.match(DSH_UNMANAGED_ENTRY_RE);
      if (nextMatch) {
        entryIndent = nextMatch[1].length;
        sawBlank = false;
        trailing = [];
        continue;
      }
      if (trailing.length > 0) {
        out.push(...trailing);
      }
      inUnmanaged = false;
      sawBlank = false;
      trailing = [];
      out.push(line);
      continue;
    }

    sawBlank = false;
    trailing = [];
  }

  if (inUnmanaged && trailing.length > 0 && blockEnd < lines.length) {
    out.push(...trailing);
  }

  out.push(...lines.slice(blockEnd));
  return out;
}

function buildDshManagedBlockLines(nodePath, serverMjsPath) {
  return [
    MANAGED_START,
    '  "@deepseek-ai/dsh-mcp-client:agy_colab":',
    '    serverName: agy_colab',
    '    transport: stdio',
    `    command: ${JSON.stringify(nodePath)}`,
    '    args:',
    `      - ${JSON.stringify(serverMjsPath)}`,
    '    toolCallTimeoutMs: 330000',
    MANAGED_END,
  ];
}

function upsertDshYaml(existingContent, nodePath, serverMjsPath) {
  const rawLines = existingContent ? existingContent.split(/\r?\n/) : [];
  let lines = stripUnmanagedDshEntries(stripManagedLines(rawLines));
  const blockLines = buildDshManagedBlockLines(nodePath, serverMjsPath);

  const { pluginsIdx, blockEnd } = findPluginsSectionBounds(lines);
  if (pluginsIdx === -1) {
    lines = trimTrailingBlankLines(lines);
    let docEndLine = null;
    if (lines.length > 0 && lines[lines.length - 1].trim() === '...') {
      docEndLine = lines.pop();
      lines = trimTrailingBlankLines(lines);
    }
    const out = [...lines];
    if (out.length > 0) {
      out.push('');
    }
    out.push('plugins:', ...blockLines);
    if (docEndLine !== null) {
      out.push(docEndLine);
    }
    return `${out.join('\n')}\n`;
  }

  const emptyPluginsMatch = lines[pluginsIdx].match(/^plugins:\s*(?:\{\s*\}|null|~)\s*(#.*)?$/);
  if (emptyPluginsMatch) {
    lines[pluginsIdx] = emptyPluginsMatch[1] ? `plugins: ${emptyPluginsMatch[1]}` : 'plugins:';
  }

  let insertIdx = blockEnd;
  while (insertIdx > pluginsIdx + 1) {
    const prev = lines[insertIdx - 1];
    if (prev.trim() === '') {
      insertIdx -= 1;
    } else if (blockEnd < lines.length && /^#/.test(prev)) {
      insertIdx -= 1;
    } else {
      break;
    }
  }

  const out = [...lines.slice(0, insertIdx), ...blockLines, ...lines.slice(insertIdx)];
  const cleaned = trimTrailingBlankLines(out);
  return `${cleaned.join('\n')}\n`;
}

function removeDshYaml(existingContent) {
  const rawLines = existingContent ? existingContent.split(/\r?\n/) : [];
  const lines = stripUnmanagedDshEntries(stripManagedLines(rawLines));
  const changed =
    lines.length !== rawLines.length || lines.some((line, idx) => line !== rawLines[idx]);
  if (!changed) {
    return { content: existingContent, changed: false };
  }

  const { pluginsIdx, blockEnd } = findPluginsSectionBounds(lines);
  if (pluginsIdx !== -1 && /^plugins:\s*(#.*)?$/.test(lines[pluginsIdx])) {
    let hasRemainingEntry = false;
    for (let i = pluginsIdx + 1; i < blockEnd; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed !== '' && !trimmed.startsWith('#')) {
        hasRemainingEntry = true;
        break;
      }
    }
    if (!hasRemainingEntry) {
      const commentMatch = lines[pluginsIdx].match(/^plugins:\s*(#.*)$/);
      lines[pluginsIdx] = commentMatch ? `plugins: {} ${commentMatch[1]}` : 'plugins: {}';
    }
  }

  const cleaned = trimTrailingBlankLines(lines);
  return {
    content: cleaned.length > 0 ? `${cleaned.join('\n')}\n` : '',
    changed: true,
  };
}

function normalizeProfileList(rawProfiles) {
  if (rawProfiles === undefined || rawProfiles === null) return [];
  const parts = Array.isArray(rawProfiles)
    ? rawProfiles.flatMap((item) => String(item ?? '').split(','))
    : String(rawProfiles).split(',');
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    const name = part.trim();
    if (!name) continue;
    if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
      throw new Error(`Invalid DSH profile name: ${name}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function discoverDshProfiles(dshHome, explicitProfiles, { fallbackDefault = true } = {}) {
  const explicit = normalizeProfileList(explicitProfiles);
  if (explicit.length > 0) {
    return explicit;
  }

  const profilesDir = path.join(dshHome, 'profiles');
  if (fs.existsSync(profilesDir)) {
    const discovered = fs
      .readdirSync(profilesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
    if (discovered.length > 0) {
      return discovered;
    }
  }

  return fallbackDefault ? ['default'] : [];
}

function linkSkillDirectory(srcSkillDir, dstSkillDir, options = {}) {
  const resolvedSrc = path.resolve(srcSkillDir);
  const resolvedDst = path.resolve(dstSkillDir);
  const platform = options.platform || process.platform;

  if (resolvedSrc === resolvedDst) {
    return { mode: 'same-path', linkPath: resolvedDst, target: resolvedSrc };
  }

  fs.mkdirSync(path.dirname(resolvedDst), { recursive: true });
  removeEntrySafe(resolvedDst);

  const symlinkType = platform === 'win32' ? 'junction' : 'dir';
  try {
    fs.symlinkSync(resolvedSrc, resolvedDst, symlinkType);
    return { mode: `symlink(${symlinkType})`, linkPath: resolvedDst, target: resolvedSrc };
  } catch (err) {
    removeEntrySafe(resolvedDst);
    if (!fs.existsSync(resolvedSrc)) {
      throw err;
    }
    fs.cpSync(resolvedSrc, resolvedDst, { recursive: true, force: true });
    return { mode: 'copy', linkPath: resolvedDst, target: resolvedSrc };
  }
}

function entryExistsLstat(entryPath) {
  try {
    fs.lstatSync(entryPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

export function configureCodexHarness(options = {}) {
  const targetDir = path.resolve(options.targetDir || defaultTargetDir);
  const codexHome = path.resolve(options.codexHome || resolveDefaultCodexHome());
  const nodePath = String(options.nodePath || process.execPath).trim() || process.execPath;
  const platform = options.platform || process.platform;

  const serverMjsPath = path.join(targetDir, 'dist', 'server.mjs');
  const srcSkillDir = path.join(targetDir, 'skills', PRIMARY_SKILL_NAME);
  const configPath = path.join(codexHome, 'config.toml');
  const skillLinkPath = path.join(codexHome, 'skills', PRIMARY_SKILL_NAME);

  fs.mkdirSync(codexHome, { recursive: true });
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const updated = upsertCodexToml(existing, nodePath, serverMjsPath);
  fs.writeFileSync(configPath, updated, 'utf8');

  const skillResult = linkSkillDirectory(srcSkillDir, skillLinkPath, { platform });

  return {
    harness: 'codex',
    codexHome,
    configPath,
    serverPath: serverMjsPath,
    nodePath,
    skillPath: skillResult.linkPath,
    skillTarget: skillResult.target,
    skillMode: skillResult.mode,
  };
}

export function configureDshHarness(options = {}) {
  const targetDir = path.resolve(options.targetDir || defaultTargetDir);
  const dshHome = path.resolve(options.dshHome || resolveDefaultDshHome());
  const nodePath = String(options.nodePath || process.execPath).trim() || process.execPath;
  const platform = options.platform || process.platform;
  const explicitProfiles = options.profiles ?? options.dshProfile ?? options.profile;

  const serverMjsPath = path.join(targetDir, 'dist', 'server.mjs');
  const srcSkillDir = path.join(targetDir, 'skills', PRIMARY_SKILL_NAME);
  const targetProfiles = discoverDshProfiles(dshHome, explicitProfiles, { fallbackDefault: true });
  const configPaths = [];

  for (const profile of targetProfiles) {
    const profileDir = path.join(dshHome, 'profiles', profile);
    const patchPath = path.join(profileDir, 'cordis.patch.yml');
    fs.mkdirSync(profileDir, { recursive: true });
    const existing = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : '';
    const updated = upsertDshYaml(existing, nodePath, serverMjsPath);
    fs.writeFileSync(patchPath, updated, 'utf8');
    configPaths.push(patchPath);
  }

  const skillLinkPath = path.join(dshHome, 'skills', PRIMARY_SKILL_NAME);
  const skillResult = linkSkillDirectory(srcSkillDir, skillLinkPath, { platform });

  return {
    harness: 'dsh',
    dshHome,
    profiles: targetProfiles,
    configPaths,
    serverPath: serverMjsPath,
    nodePath,
    skillPath: skillResult.linkPath,
    skillTarget: skillResult.target,
    skillMode: skillResult.mode,
  };
}

export function uninstallCodexHarness(options = {}) {
  const codexHome = path.resolve(options.codexHome || resolveDefaultCodexHome());
  const configPath = path.join(codexHome, 'config.toml');
  const skillLinkPath = path.join(codexHome, 'skills', PRIMARY_SKILL_NAME);

  let configUpdated = false;
  if (fs.existsSync(configPath)) {
    const existing = fs.readFileSync(configPath, 'utf8');
    const cleaned = removeCodexToml(existing);
    if (cleaned.changed) {
      fs.writeFileSync(configPath, cleaned.content, 'utf8');
      configUpdated = true;
    }
  }

  let skillRemoved = false;
  if (entryExistsLstat(skillLinkPath)) {
    removeEntrySafe(skillLinkPath);
    skillRemoved = true;
  }

  return {
    harness: 'codex',
    codexHome,
    configPath,
    configUpdated,
    skillPath: skillLinkPath,
    skillRemoved,
  };
}

export function uninstallDshHarness(options = {}) {
  const dshHome = path.resolve(options.dshHome || resolveDefaultDshHome());
  const explicitProfiles = options.profiles ?? options.dshProfile ?? options.profile;
  const targetProfiles = discoverDshProfiles(dshHome, explicitProfiles, { fallbackDefault: false });
  const updatedConfigPaths = [];

  for (const profile of targetProfiles) {
    const patchPath = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
    if (!fs.existsSync(patchPath)) continue;
    const existing = fs.readFileSync(patchPath, 'utf8');
    const cleaned = removeDshYaml(existing);
    if (cleaned.changed) {
      fs.writeFileSync(patchPath, cleaned.content, 'utf8');
      updatedConfigPaths.push(patchPath);
    }
  }

  const skillLinkPath = path.join(dshHome, 'skills', PRIMARY_SKILL_NAME);
  let skillRemoved = false;
  if (entryExistsLstat(skillLinkPath)) {
    removeEntrySafe(skillLinkPath);
    skillRemoved = true;
  }

  return {
    harness: 'dsh',
    dshHome,
    profiles: targetProfiles,
    updatedConfigPaths,
    skillPath: skillLinkPath,
    skillRemoved,
  };
}

export function uninstallHarnessConfig(options = {}) {
  const harnesses = parseHarnessList(options.harnesses ?? options.harness ?? 'all', {
    forUninstall: true,
  });

  const results = [];
  let codex = null;
  let dsh = null;

  if (harnesses.includes('codex')) {
    codex = uninstallCodexHarness({ codexHome: options.codexHome });
    results.push(codex);
  }
  if (harnesses.includes('dsh')) {
    dsh = uninstallDshHarness({
      dshHome: options.dshHome,
      dshProfile: options.dshProfile ?? options.profile ?? options.profiles,
    });
    results.push(dsh);
  }

  return {
    harnesses,
    results,
    codex,
    dsh,
  };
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
  const requestedHarnessesRaw = options.harnesses ?? options.harness ?? null;
  const requestedHarnesses =
    requestedHarnessesRaw !== null ? parseHarnessList(requestedHarnessesRaw) : null;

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

  const baseResult = {
    targetDir,
    serverBytes: fs.statSync(serverPath).size,
    uiBytes,
    skills,
    depsResult,
  };

  if (!requestedHarnesses) {
    return baseResult;
  }

  const harnessResults = [];
  if (requestedHarnesses.includes('codex')) {
    harnessResults.push(
      configureCodexHarness({
        targetDir,
        codexHome: options.codexHome,
        nodePath: options.nodePath,
        platform,
      })
    );
  }
  if (requestedHarnesses.includes('dsh')) {
    harnessResults.push(
      configureDshHarness({
        targetDir,
        dshHome: options.dshHome,
        dshProfile: options.dshProfile ?? options.profile ?? options.profiles,
        nodePath: options.nodePath,
        platform,
      })
    );
  }

  return {
    ...baseResult,
    harnesses: requestedHarnesses,
    harnessResults,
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
        `  --target <dir>                    Override install target (default: ${defaultTargetDir})`,
        '  --copy-deps                       Copy production dependencies instead of linking node_modules',
        '  --harness <agy|codex|dsh|all>     Register single-source MCP & skill links (comma-separated allowed)',
        '  --uninstall-harness <codex|dsh|all> Remove harness MCP config & skill links without deleting plugin/data',
        `  --codex-home <dir>                Override Codex home (default: $CODEX_HOME or ~/.codex)`,
        `  --dsh-home <dir>                  Override DeepSeek Harness home (default: $DSH_HOME or ~/.dsh)`,
        '  --dsh-profile <name>              Target specific DSH profile(s) (default: discovered or "default")',
        '  --node-path <path>                Override Node.js binary written to harness configs (default: process.execPath)',
        '  -h, --help                        Show this help message',
      ].join('\n')
    );
    process.exit(0);
  }

  if (parsed.uninstallHarness) {
    const uninstallRes = uninstallHarnessConfig({
      harnesses: parsed.uninstallHarness,
      codexHome: parsed.codexHome || undefined,
      dshHome: parsed.dshHome || undefined,
      dshProfile: parsed.dshProfile || undefined,
    });
    console.log(`Uninstalled agy-colab harness registrations (${uninstallRes.harnesses.join(', ')})`);
    if (uninstallRes.codex) {
      console.log(
        `  codex: config ${uninstallRes.codex.configUpdated ? 'cleaned' : 'unchanged'} (${uninstallRes.codex.configPath}), skill ${uninstallRes.codex.skillRemoved ? 'removed' : 'not present'}`
      );
    }
    if (uninstallRes.dsh) {
      console.log(
        `  dsh:   ${uninstallRes.dsh.updatedConfigPaths.length} profile config(s) cleaned (${uninstallRes.dsh.dshHome}), skill ${uninstallRes.dsh.skillRemoved ? 'removed' : 'not present'}`
      );
    }
    process.exit(0);
  }

  const result = installPlugin({
    targetDir: parsed.targetDir,
    copyDeps: parsed.copyDeps,
    harness: parsed.harness || undefined,
    codexHome: parsed.codexHome || undefined,
    dshHome: parsed.dshHome || undefined,
    dshProfile: parsed.dshProfile || undefined,
    nodePath: parsed.nodePath || undefined,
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

  if (Array.isArray(result.harnessResults)) {
    for (const h of result.harnessResults) {
      if (h.harness === 'codex') {
        console.log(`  codex:  ${h.configPath} (skill: ${h.skillMode} -> ${h.skillPath})`);
      } else if (h.harness === 'dsh') {
        console.log(
          `  dsh:    profiles [${h.profiles.join(', ')}] under ${h.dshHome} (skill: ${h.skillMode} -> ${h.skillPath})`
        );
      }
    }
  }
}
