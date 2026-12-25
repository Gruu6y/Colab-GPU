#!/usr/bin/env node
/**
 * Standalone CLI updater for Colab GPU (agy-colab).
 *
 * Works both from a source repository (`npm run update:plugin`) and directly inside an
 * installed portable plugin directory (`node ~/.gemini/config/plugins/agy-colab/update-plugin.mjs`).
 *
 * Security invariants:
 * - Never touches `${PLUGIN_DATA}` (`~/.gemini/antigravity/plugin_data/agy-colab`).
 * - Mandatory SHA-256 verification against the release `SHA256SUMS.txt` (fail-closed).
 * - Zip-Slip / path-traversal & symbolic-link rejection before/after extraction.
 * - Symlink/Windows-junction-safe swap with automatic rollback on failure.
 * - Refuses to overwrite a source repository checkout (`.git` or `src/`).
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_REPO = 'Gruu6y/Colab-GPU';
const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_WEB_BASE = 'https://github.com';
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MANAGED_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'assets',
  'dist',
  'skills',
  'node_modules',
  'LICENSE',
  'NOTICE',
  'THIRD_PARTY_NOTICES.md',
  'install-portable.mjs',
  'update-plugin.mjs',
];
const REQUIRED_PACKAGES = [
  '@modelcontextprotocol/sdk',
  '@modelcontextprotocol/ext-apps',
  'undici',
  'zod',
];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const defaultTargetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-colab');
const defaultDataDir = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-colab');

function scrubProxyText(text) {
  return String(text || '').replace(
    /((?:https?|socks[45]?):\/\/)([^/\s@?#]+)@/gi,
    '$1***@'
  );
}

function cleanVersion(raw) {
  return String(raw || '').trim().replace(/^[vV]/, '');
}

function parseSemver(raw) {
  const cleaned = cleanVersion(raw).split('+')[0] || '';
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const ca = cleanVersion(a);
    const cb = cleanVersion(b);
    return ca === cb ? 0 : ca > cb ? 1 : -1;
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.prerelease.length) return -1;
    if (i >= pb.prerelease.length) return 1;
    const ai = pa.prerelease[i];
    const bi = pb.prerelease[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) > Number(bi) ? 1 : -1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

function isLocalhostUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function isAllowedDownloadUrl(rawUrl, allowLocalhost) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (allowLocalhost && isLocalhostUrl(rawUrl)) {
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'github.com' ||
    host === 'api.github.com' ||
    host.endsWith('.github.com') ||
    host.endsWith('.githubusercontent.com')
  );
}

function isAllowedRedirectUrl(rawUrl, allowLocalhost) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (allowLocalhost && isLocalhostUrl(rawUrl)) {
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  }
  return parsed.protocol === 'https:';
}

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

function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!m) continue;
    const base = path.posix.basename(m[2].trim().replace(/\\/g, '/'));
    if (base) map.set(base, m[1].toLowerCase());
  }
  return map;
}

function selectAssets(assets, platform = process.platform) {
  const list = Array.isArray(assets) ? assets : [];
  const checksumAsset =
    list.find((a) => typeof a?.name === 'string' && a.name.toLowerCase() === 'sha256sums.txt') ||
    null;
  const zipAsset =
    list.find((a) => typeof a?.name === 'string' && /^agy-colab-v.+\.zip$/i.test(a.name.trim())) ||
    null;
  const tarAsset =
    list.find(
      (a) => typeof a?.name === 'string' && /^agy-colab-v.+\.tar\.gz$/i.test(a.name.trim())
    ) || null;

  if (platform === 'win32') {
    if (zipAsset) return { archiveAsset: zipAsset, archiveFormat: 'zip', checksumAsset };
    if (tarAsset) return { archiveAsset: tarAsset, archiveFormat: 'tar.gz', checksumAsset };
    return { archiveAsset: null, archiveFormat: null, checksumAsset };
  }
  if (tarAsset) return { archiveAsset: tarAsset, archiveFormat: 'tar.gz', checksumAsset };
  if (zipAsset) return { archiveAsset: zipAsset, archiveFormat: 'zip', checksumAsset };
  return { archiveAsset: null, archiveFormat: null, checksumAsset };
}

function validateArchiveEntryPath(rawEntry, extractDir) {
  const entry = rawEntry.replace(/\r$/, '');
  if (!entry || entry.includes('\0')) {
    throw new Error(`Unsafe archive entry: ${JSON.stringify(rawEntry)}`);
  }
  if (/^[A-Za-z]:/.test(entry) || entry.startsWith('/') || entry.startsWith('\\')) {
    throw new Error(`Archive contains absolute path entry: ${entry}`);
  }
  const normalized = entry.replace(/\\/g, '/');
  if (normalized.split('/').some((seg) => seg === '..')) {
    throw new Error(`Archive contains path traversal entry: ${entry}`);
  }
  const baseResolved = path.resolve(extractDir);
  const fullPath = path.resolve(baseResolved, normalized);
  if (fullPath !== baseResolved && !fullPath.startsWith(baseResolved + path.sep)) {
    throw new Error(`Archive entry escapes staging directory: ${entry}`);
  }
}

function assertNoSymlinksRecursive(rootDir) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const name of fs.readdirSync(cur)) {
      const full = path.join(cur, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`Archive contains forbidden symbolic link: ${path.relative(rootDir, full)}`);
      }
      if (stat.isDirectory()) stack.push(full);
      else if (!stat.isFile()) {
        throw new Error(`Archive contains unsupported file type: ${path.relative(rootDir, full)}`);
      }
    }
  }
}

function inspectZipEntriesSafe(archivePath, extractDir) {
  const buf = fs.readFileSync(archivePath);
  if (buf.length < 22) {
    throw new Error('Invalid or truncated release archive (.zip).');
  }
  const minEocdPos = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minEocdPos; i -= 1) {
    if (
      buf.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + buf.readUInt16LE(i + 20) === buf.length
    ) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error('Invalid release archive (.zip): missing End of Central Directory record.');
  }
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('Unsupported ZIP64 release archive.');
  }
  if (totalEntries === 0) {
    throw new Error('Release archive (.zip) is empty.');
  }
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocdPos) {
    throw new Error('Corrupted release archive (.zip): invalid central directory bounds.');
  }
  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Corrupted release archive (.zip): invalid central directory header.');
    }
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttr = buf.readUInt32LE(pos + 38);
    const nameEnd = pos + 46 + nameLen;
    if (nameEnd > cdEnd) {
      throw new Error('Corrupted release archive (.zip): entry name exceeds central directory.');
    }
    const name = buf.subarray(pos + 46, nameEnd).toString('utf8');
    validateArchiveEntryPath(name, extractDir);
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`Release archive contains forbidden symbolic link: ${name}`);
    }
    pos = nameEnd + extraLen + commentLen;
  }
}

function resolveTarCommand() {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const systemTar = path.join(systemRoot, 'System32', 'tar.exe');
    if (fs.existsSync(systemTar)) return systemTar;
  }
  return 'tar';
}

export function extractArchiveSafely(archivePath, archiveFormat, extractDir, platform = process.platform) {
  fs.mkdirSync(extractDir, { recursive: true });

  if (archiveFormat === 'tar.gz') {
    const tarBin = resolveTarCommand();
    const listed = execFileSync(tarBin, ['-tzf', archivePath], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    const entries = listed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (entries.length === 0) throw new Error('Release archive (.tar.gz) is empty.');
    for (const entry of entries) validateArchiveEntryPath(entry, extractDir);

    const verbose = execFileSync(tarBin, ['-tvzf', archivePath], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    for (const rawLine of verbose.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed && (trimmed.startsWith('l') || trimmed.startsWith('h'))) {
        throw new Error(`Release archive contains forbidden link entry: ${trimmed}`);
      }
    }

    execFileSync(tarBin, ['-xzf', archivePath, '-C', extractDir], {
      stdio: 'pipe',
      maxBuffer: 10 * 1024 * 1024,
    });
    assertNoSymlinksRecursive(extractDir);
    return;
  }

  inspectZipEntriesSafe(archivePath, extractDir);

  if (platform === 'win32') {
    const psScript = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      '$src = $env:AGY_ZIP_SRC',
      '$dst = [System.IO.Path]::GetFullPath($env:AGY_ZIP_DST)',
      'if (-not $dst.EndsWith([System.IO.Path]::DirectorySeparatorChar)) { $dst = $dst + [System.IO.Path]::DirectorySeparatorChar }',
      '$zip = [System.IO.Compression.ZipFile]::OpenRead($src)',
      'try {',
      '  if ($zip.Entries.Count -eq 0) { throw "Release archive (.zip) is empty." }',
      '  foreach ($entry in $zip.Entries) {',
      '    $name = $entry.FullName',
      '    if ($name -match "^[A-Za-z]:" -or $name.StartsWith("/") -or $name.StartsWith("\\")) { throw "Archive contains absolute path entry: $name" }',
      '    $segs = $name -split "[/\\\\]"',
      '    if ($segs -contains "..") { throw "Archive contains path traversal entry: $name" }',
      '    $extAttr = [System.BitConverter]::ToUInt32([System.BitConverter]::GetBytes([int32]$entry.ExternalAttributes), 0)',
      '    $unixMode = ($extAttr -shr 16) -band 0xF000',
      '    if ($unixMode -eq 0xA000) { throw "Archive contains forbidden symbolic link: $name" }',
      '    $targetPath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($dst, $name))',
      '    if (-not $targetPath.StartsWith($dst, [System.StringComparison]::OrdinalIgnoreCase)) { throw "Archive entry escapes staging directory: $name" }',
      '    if ($name.EndsWith("/") -or $name.EndsWith("\\")) {',
      '      [System.IO.Directory]::CreateDirectory($targetPath) | Out-Null',
      '    } else {',
      '      $parent = [System.IO.Path]::GetDirectoryName($targetPath)',
      '      if ($parent) { [System.IO.Directory]::CreateDirectory($parent) | Out-Null }',
      '      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $targetPath, $true)',
      '    }',
      '  }',
      '} finally { $zip.Dispose() }',
    ].join('\n');

    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      env: { ...process.env, AGY_ZIP_SRC: archivePath, AGY_ZIP_DST: extractDir },
      stdio: 'pipe',
      maxBuffer: 10 * 1024 * 1024,
    });
    assertNoSymlinksRecursive(extractDir);
    return;
  }

  execFileSync('unzip', ['-q', '-o', archivePath, '-d', extractDir], {
    stdio: 'pipe',
    maxBuffer: 10 * 1024 * 1024,
  });
  assertNoSymlinksRecursive(extractDir);
}

function locateBundleRoot(extractDir) {
  if (fs.existsSync(path.join(extractDir, 'plugin.json'))) return extractDir;
  const preferred = path.join(extractDir, 'agy-colab');
  if (fs.existsSync(path.join(preferred, 'plugin.json'))) return preferred;
  const subdirs = fs.readdirSync(extractDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (subdirs.length === 1) {
    const candidate = path.join(extractDir, subdirs[0].name);
    if (fs.existsSync(path.join(candidate, 'plugin.json'))) return candidate;
  }
  throw new Error('Extracted archive does not contain a valid agy-colab bundle (missing plugin.json).');
}

function validateBundle(bundleDir, expectedVersion) {
  const plugin = JSON.parse(fs.readFileSync(path.join(bundleDir, 'plugin.json'), 'utf8'));
  if (plugin.name !== 'agy-colab') {
    throw new Error(`Bundle plugin.json name mismatch: expected "agy-colab", got "${plugin.name}"`);
  }
  const version = cleanVersion(plugin.version);
  if (!parseSemver(version)) {
    throw new Error(`Invalid SemVer in bundle plugin.json: "${plugin.version}"`);
  }
  if (expectedVersion && cleanVersion(expectedVersion) !== version) {
    throw new Error(`Bundle version mismatch: expected ${cleanVersion(expectedVersion)}, got ${version}`);
  }

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(bundleDir, 'mcp_config.json'), 'utf8'));
  const agyServer = mcpCfg.mcpServers?.['agy-colab'];
  if (!agyServer || !Array.isArray(agyServer.args) || !agyServer.args.includes('${PLUGIN_ROOT}/dist/server.mjs')) {
    throw new Error('Bundle mcp_config.json missing valid agy-colab server entry.');
  }

  for (const rel of [
    path.join('dist', 'server.mjs'),
    path.join('dist', 'ui', 'index.html'),
    path.join('assets', 'logo.svg'),
    path.join('skills', 'colab-agent-workflow', 'SKILL.md'),
  ]) {
    if (!fs.existsSync(path.join(bundleDir, rel))) {
      throw new Error(`Bundle is missing required file: ${rel}`);
    }
  }

  for (const pkgName of REQUIRED_PACKAGES) {
    const pkgJson = path.join(bundleDir, 'node_modules', ...pkgName.split('/'), 'package.json');
    if (!fs.existsSync(pkgJson)) {
      throw new Error(`Bundle is missing runtime dependency: ${pkgName}`);
    }
  }
  return version;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function assertSafeTarget(targetDir) {
  const resolved = path.resolve(targetDir);
  const fsRoot = path.parse(resolved).root;
  const homeDir = path.resolve(os.homedir());
  if (resolved === fsRoot || resolved === homeDir) {
    throw new Error(`Refusing unsafe plugin target directory: ${resolved}`);
  }
  if (fs.existsSync(path.join(resolved, '.git')) || fs.existsSync(path.join(resolved, 'src'))) {
    throw new Error(
      `Refusing to overwrite source checkout (${resolved}). Use "git pull && npm run build" for source checkouts, or pass --target <installed-plugin-dir>.`
    );
  }
}

function swapBundleWithRollback(bundleDir, targetDir, expectedVersion) {
  fs.mkdirSync(targetDir, { recursive: true });
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-cli-backup-'));
  const backups = [];

  try {
    for (const entry of MANAGED_ENTRIES) {
      const dstPath = path.join(targetDir, entry);
      let stat = null;
      try {
        stat = fs.lstatSync(dstPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          backups.push({ entry, existed: false, isSymlink: false });
          continue;
        }
        throw err;
      }

      if (stat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(dstPath);
        let isDir = false;
        try {
          isDir = fs.statSync(dstPath).isDirectory();
        } catch {
          isDir = entry === 'node_modules';
        }
        backups.push({ entry, existed: true, isSymlink: true, linkTarget, isDirectory: isDir });
      } else {
        fs.cpSync(dstPath, path.join(backupDir, entry), {
          recursive: true,
          force: true,
          verbatimSymlinks: true,
        });
        backups.push({ entry, existed: true, isSymlink: false, isDirectory: stat.isDirectory() });
      }
    }

    try {
      for (const entry of MANAGED_ENTRIES) {
        const srcPath = path.join(bundleDir, entry);
        if (!fs.existsSync(srcPath)) continue;
        const dstPath = path.join(targetDir, entry);
        removeEntrySafe(dstPath);
        fs.cpSync(srcPath, dstPath, { recursive: true, force: true });
      }

      const installed = JSON.parse(fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8'));
      if (installed.name !== 'agy-colab' || cleanVersion(installed.version) !== cleanVersion(expectedVersion)) {
        throw new Error('Post-update verification failed: plugin.json version mismatch.');
      }
    } catch (applyErr) {
      for (const rec of backups) {
        const dstPath = path.join(targetDir, rec.entry);
        try {
          removeEntrySafe(dstPath);
          if (!rec.existed) continue;
          if (rec.isSymlink && rec.linkTarget) {
            const linkType =
              process.platform === 'win32'
                ? rec.isDirectory
                  ? 'junction'
                  : 'file'
                : rec.isDirectory
                  ? 'dir'
                  : 'file';
            fs.symlinkSync(rec.linkTarget, dstPath, linkType);
          } else {
            fs.cpSync(path.join(backupDir, rec.entry), dstPath, {
              recursive: true,
              force: true,
              verbatimSymlinks: true,
            });
          }
        } catch {
          // best-effort rollback for remaining entries
        }
      }
      throw applyErr;
    }
  } finally {
    removeEntrySafe(backupDir);
  }
}

function detectProxyFromConfig() {
  const dataDir = (process.env.AGY_COLAB_DATA_DIR || '').trim() || defaultDataDir;
  const cfgPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(cfgPath)) return '';
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!cfg || !cfg.proxyEnabled) return '';
    if (Array.isArray(cfg.proxyPool)) {
      const enabled = cfg.proxyPool.find((n) => n && n.enabled !== false && typeof n.url === 'string' && n.url.trim());
      if (enabled) return enabled.url.trim();
    }
    return typeof cfg.proxyUrl === 'string' ? cfg.proxyUrl.trim() : '';
  } catch {
    return '';
  }
}

async function createHttpClient(proxyUrl, targetDir) {
  if (!proxyUrl) {
    return {
      fetchImpl: globalThis.fetch,
      dispatcher: undefined,
      close: async () => {},
    };
  }

  let undiciMod = null;
  const candidates = [
    'undici',
    pathToFileURL(path.join(__dirname, '..', 'node_modules', 'undici', 'index.js')).href,
    pathToFileURL(path.join(__dirname, 'node_modules', 'undici', 'index.js')).href,
    pathToFileURL(path.join(targetDir, 'node_modules', 'undici', 'index.js')).href,
  ];
  for (const spec of candidates) {
    try {
      undiciMod = await import(spec);
      if (undiciMod?.ProxyAgent && undiciMod?.fetch) break;
    } catch {
      // try next location
    }
  }
  if (!undiciMod?.ProxyAgent || !undiciMod?.fetch) {
    throw new Error(
      'Proxy requested, but undici runtime could not be loaded. Run inside the plugin directory or unset --proxy.'
    );
  }
  const agent = new undiciMod.ProxyAgent(proxyUrl);
  return {
    fetchImpl: undiciMod.fetch,
    dispatcher: agent,
    close: async () => {
      await agent.close().catch(() => {});
    },
  };
}

async function downloadToFile(url, destPath, client, allowLocalhost, maxBytes = MAX_ARCHIVE_BYTES) {
  if (!isAllowedDownloadUrl(url, allowLocalhost)) {
    throw new Error(`Blocked untrusted download URL: ${scrubProxyText(url)}`);
  }
  let currentUrl = url;
  for (let hops = 0; hops <= 5; hops += 1) {
    const useDispatcher = client.dispatcher && !isLocalhostUrl(currentUrl) ? client.dispatcher : undefined;
    const resp = await client.fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'agy-colab-updater/1',
        Accept: 'application/octet-stream',
      },
      ...(useDispatcher ? { dispatcher: useDispatcher } : {}),
    });

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      await resp.body?.cancel().catch(() => {});
      if (!loc) throw new Error(`HTTP ${resp.status} redirect missing Location header.`);
      const nextUrl = new URL(loc, currentUrl).href;
      if (!isAllowedRedirectUrl(nextUrl, allowLocalhost)) {
        throw new Error(`Blocked insecure redirect URL: ${scrubProxyText(nextUrl)}`);
      }
      currentUrl = nextUrl;
      continue;
    }

    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Download failed with HTTP ${resp.status}`);
    }

    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Downloaded file exceeds safety limit (${buf.length} bytes > ${maxBytes} bytes).`);
    }
    fs.writeFileSync(destPath, buf);
    return buf.length;
  }
  throw new Error('Too many redirects while downloading release asset.');
}

async function fetchTextWithRedirects(url, client, allowLocalhost, maxBytes = 256 * 1024) {
  if (!isAllowedDownloadUrl(url, allowLocalhost)) {
    throw new Error(`Blocked untrusted URL: ${scrubProxyText(url)}`);
  }
  let currentUrl = url;
  for (let hops = 0; hops <= 5; hops += 1) {
    const useDispatcher = client.dispatcher && !isLocalhostUrl(currentUrl) ? client.dispatcher : undefined;
    const resp = await client.fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'agy-colab-updater/1',
        Accept: 'text/plain, */*',
      },
      ...(useDispatcher ? { dispatcher: useDispatcher } : {}),
    });

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      await resp.body?.cancel().catch(() => {});
      if (!loc) throw new Error(`HTTP ${resp.status} redirect missing Location header.`);
      const nextUrl = new URL(loc, currentUrl).href;
      if (!isAllowedRedirectUrl(nextUrl, allowLocalhost)) {
        throw new Error(`Blocked insecure redirect URL: ${scrubProxyText(nextUrl)}`);
      }
      currentUrl = nextUrl;
      continue;
    }

    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Request failed with HTTP ${resp.status}`);
    }

    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Downloaded response exceeds safety limit (${buf.length} bytes > ${maxBytes} bytes).`);
    }
    return buf.toString('utf8');
  }
  throw new Error('Too many redirects while fetching release metadata.');
}

async function fetchReleaseViaWebFallback({ repo, webBase, targetTag, client, allowLocalhost, installedVersion }) {
  let tagName = (targetTag || '').trim();
  if (!tagName) {
    const latestWebUrl = `${webBase}/${repo}/releases/latest`;
    if (!isAllowedDownloadUrl(latestWebUrl, allowLocalhost)) {
      throw new Error(`Blocked untrusted release URL: ${scrubProxyText(latestWebUrl)}`);
    }
    const useDispatcher = client.dispatcher && !isLocalhostUrl(latestWebUrl) ? client.dispatcher : undefined;
    const resp = await client.fetchImpl(latestWebUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': `agy-colab-updater/${installedVersion}` },
      ...(useDispatcher ? { dispatcher: useDispatcher } : {}),
    });
    const loc = resp.headers.get('location');
    await resp.body?.cancel().catch(() => {});
    if (resp.status < 300 || resp.status >= 400 || !loc) {
      throw new Error(`GitHub API rate limited and web fallback (${latestWebUrl}) returned HTTP ${resp.status}.`);
    }
    const resolvedLoc = new URL(loc, latestWebUrl).href;
    if (!isAllowedDownloadUrl(resolvedLoc, allowLocalhost)) {
      throw new Error(`Blocked untrusted release redirect: ${scrubProxyText(resolvedLoc)}`);
    }
    const match = resolvedLoc.match(/\/releases\/tag\/([^/?#]+)$/);
    if (!match) {
      throw new Error('Unable to parse release tag from GitHub latest release redirect.');
    }
    tagName = decodeURIComponent(match[1]);
  }

  const encodedTag = encodeURIComponent(tagName);
  const sumsUrl = `${webBase}/${repo}/releases/download/${encodedTag}/SHA256SUMS.txt`;
  const sumsText = await fetchTextWithRedirects(sumsUrl, client, allowLocalhost, 256 * 1024);
  const sums = parseSha256Sums(sumsText);
  if (sums.size === 0) {
    throw new Error(`Release ${tagName} SHA256SUMS.txt contained no valid checksum entries.`);
  }

  const assets = [];
  for (const [fileName, sha] of sums.entries()) {
    assets.push({
      name: fileName,
      browser_download_url: `${webBase}/${repo}/releases/download/${encodedTag}/${encodeURIComponent(fileName)}`,
      size: 0,
      digest: `sha256:${sha}`,
    });
  }
  assets.push({
    name: 'SHA256SUMS.txt',
    browser_download_url: sumsUrl,
    size: Buffer.byteLength(sumsText, 'utf8'),
  });

  return {
    tag_name: tagName,
    name: `Colab GPU ${tagName}`,
    html_url: `${webBase}/${repo}/releases/tag/${encodedTag}`,
    published_at: null,
    body: '',
    assets,
  };
}

function parseCliArgs(argv) {
  const opts = {
    check: false,
    force: false,
    json: false,
    help: false,
    noProxy: false,
    targetDir: (process.env.AGY_COLAB_INSTALL_DIR || '').trim() || defaultTargetDir,
    version: '',
    proxy: '',
    repo: (process.env.AGY_COLAB_UPDATE_REPO || '').trim() || DEFAULT_REPO,
    apiBase: (process.env.AGY_COLAB_UPDATE_API_BASE || '').trim() || DEFAULT_API_BASE,
    webBase: (process.env.AGY_COLAB_UPDATE_WEB_BASE || '').trim() || '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      const v = argv[i + 1];
      if (!v || v.startsWith('-')) throw new Error(`Missing value after ${arg}`);
      i += 1;
      return v.trim();
    };
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--check') opts.check = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--no-proxy') opts.noProxy = true;
    else if (arg === '--target') opts.targetDir = nextValue();
    else if (arg.startsWith('--target=')) opts.targetDir = arg.slice('--target='.length).trim();
    else if (arg === '--version') opts.version = nextValue();
    else if (arg.startsWith('--version=')) opts.version = arg.slice('--version='.length).trim();
    else if (arg === '--proxy') opts.proxy = nextValue();
    else if (arg.startsWith('--proxy=')) opts.proxy = arg.slice('--proxy='.length).trim();
    else if (arg === '--repo') opts.repo = nextValue();
    else if (arg.startsWith('--repo=')) opts.repo = arg.slice('--repo='.length).trim();
    else if (arg === '--api-base') opts.apiBase = nextValue();
    else if (arg.startsWith('--api-base=')) opts.apiBase = arg.slice('--api-base='.length).trim();
    else if (arg === '--web-base') opts.webBase = nextValue();
    else if (arg.startsWith('--web-base=')) opts.webBase = arg.slice('--web-base='.length).trim();
    else throw new Error(`Unknown option: ${arg}`);
  }

  opts.targetDir = path.resolve(opts.targetDir);
  opts.apiBase = opts.apiBase.replace(/\/+$/, '');
  opts.webBase = opts.webBase.replace(/\/+$/, '');
  return opts;
}

export async function runCliUpdate(options) {
  const targetDir = path.resolve(options.targetDir || defaultTargetDir);
  assertSafeTarget(targetDir);

  let installedVersion = '0.0.0';
  const manifestPath = path.join(targetDir, 'plugin.json');
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.name && manifest.name !== 'agy-colab') {
      throw new Error(`Target directory contains a different plugin ("${manifest.name}"), refusing to overwrite.`);
    }
    installedVersion = cleanVersion(manifest.version || '0.0.0');
  }

  const repo = options.repo || DEFAULT_REPO;
  const apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
  const allowLocalhost = isLocalhostUrl(apiBase);
  const webBase = (options.webBase || (allowLocalhost ? apiBase : DEFAULT_WEB_BASE)).replace(/\/+$/, '');

  const releaseUrl = options.version
    ? `${apiBase}/repos/${repo}/releases/tags/${encodeURIComponent(options.version)}`
    : `${apiBase}/repos/${repo}/releases/latest`;

  let effectiveProxy = '';
  if (!options.noProxy && !isLocalhostUrl(releaseUrl)) {
    effectiveProxy =
      options.proxy ||
      (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '').trim() ||
      detectProxyFromConfig();
  }

  const client = await createHttpClient(effectiveProxy, targetDir);
  try {
    const useDispatcher = client.dispatcher && !isLocalhostUrl(releaseUrl) ? client.dispatcher : undefined;
    const apiHeaders = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `agy-colab-updater/${installedVersion}`,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    const ghToken = (
      process.env.AGY_COLAB_GITHUB_TOKEN ||
      process.env.GITHUB_TOKEN ||
      process.env.GH_TOKEN ||
      ''
    ).trim();
    if (ghToken && apiBase === DEFAULT_API_BASE) {
      apiHeaders.Authorization = `Bearer ${ghToken}`;
    }

    const resp = await client.fetchImpl(releaseUrl, {
      method: 'GET',
      headers: apiHeaders,
      ...(useDispatcher ? { dispatcher: useDispatcher } : {}),
    });

    let release;
    if (resp.status === 403 || resp.status === 429) {
      await resp.body?.cancel().catch(() => {});
      release = await fetchReleaseViaWebFallback({
        repo,
        webBase,
        targetTag: options.version,
        client,
        allowLocalhost,
        installedVersion,
      });
    } else if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`GitHub Release API returned HTTP ${resp.status} for ${releaseUrl}`);
    } else {
      release = await resp.json();
    }
    const targetVersion = cleanVersion(release.tag_name || '');
    if (!targetVersion) {
      throw new Error('Release metadata missing tag_name.');
    }

    const updateAvailable = compareSemver(targetVersion, installedVersion) > 0;
    const { archiveAsset, archiveFormat, checksumAsset } = selectAssets(release.assets || []);

    if (options.check) {
      return {
        checked: true,
        updated: false,
        currentVersion: installedVersion,
        latestVersion: targetVersion,
        releaseTag: release.tag_name,
        releaseUrl: release.html_url || null,
        updateAvailable,
        assetName: archiveAsset?.name || null,
        hasChecksum: Boolean(checksumAsset),
        targetDir,
      };
    }

    if (!options.force && !updateAvailable) {
      return {
        checked: true,
        updated: false,
        currentVersion: installedVersion,
        latestVersion: targetVersion,
        releaseTag: release.tag_name,
        releaseUrl: release.html_url || null,
        updateAvailable: false,
        targetDir,
        message: `Already up to date at v${installedVersion}. Pass --force to reinstall.`,
      };
    }

    if (!archiveAsset || !archiveFormat) {
      throw new Error(`Release ${release.tag_name} does not provide a compatible archive for ${process.platform}.`);
    }
    if (!checksumAsset) {
      throw new Error(`Release ${release.tag_name} is missing SHA256SUMS.txt (fail-closed).`);
    }

    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-cli-update-'));
    try {
      const sumsPath = path.join(stagingDir, 'SHA256SUMS.txt');
      await downloadToFile(checksumAsset.browser_download_url, sumsPath, client, allowLocalhost, 256 * 1024);
      const sums = parseSha256Sums(fs.readFileSync(sumsPath, 'utf8'));
      const expectedSha = sums.get(archiveAsset.name);
      if (!expectedSha) {
        throw new Error(`SHA256SUMS.txt is missing checksum for ${archiveAsset.name}.`);
      }

      const archivePath = path.join(stagingDir, archiveAsset.name);
      await downloadToFile(archiveAsset.browser_download_url, archivePath, client, allowLocalhost, MAX_ARCHIVE_BYTES);

      const actualSha = sha256File(archivePath);
      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 verification failed for ${archiveAsset.name}: expected ${expectedSha}, got ${actualSha}`);
      }

      const extractDir = path.join(stagingDir, 'extracted');
      extractArchiveSafely(archivePath, archiveFormat, extractDir, process.platform);
      const bundleRoot = locateBundleRoot(extractDir);
      const validatedVersion = validateBundle(bundleRoot, targetVersion);

      swapBundleWithRollback(bundleRoot, targetDir, validatedVersion);

      return {
        checked: true,
        updated: true,
        fromVersion: installedVersion,
        toVersion: validatedVersion,
        releaseTag: release.tag_name,
        releaseUrl: release.html_url || null,
        assetName: archiveAsset.name,
        sha256: actualSha,
        targetDir,
        message: `Updated Colab GPU (agy-colab) v${installedVersion} -> v${validatedVersion} in ${targetDir}`,
      };
    } finally {
      removeEntrySafe(stagingDir);
    }
  } finally {
    await client.close();
  }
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
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        [
          'Usage: node update-plugin.mjs [options]',
          '',
          'Checks for and applies verified GitHub Release updates for Colab GPU (agy-colab)',
          'without touching user credentials or plugin_data.',
          '',
          'Options:',
          '  --check               Check for updates without modifying files',
          `  --target <dir>        Override install target (default: ${defaultTargetDir})`,
          '  --version <tag>       Install a specific release tag (e.g. v1.1.1)',
          '  --force               Reinstall even if already at the target version',
          '  --proxy <url>         Explicit HTTP/HTTPS proxy URL',
          '  --no-proxy            Disable automatic proxy detection',
          `  --repo <owner/name>   Override GitHub repository (default: ${DEFAULT_REPO})`,
          '  --api-base <url>      Override GitHub API base URL',
          '  --web-base <url>      Override GitHub web base URL (rate-limit fallback)',
          '  --json                Output JSON result',
          '  -h, --help            Show this help message',
        ].join('\n')
      );
    } else {
      const res = await runCliUpdate(opts);
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (opts.check) {
        console.log(`[agy-colab] Installed: v${res.currentVersion} | Latest: v${res.latestVersion} (${res.releaseTag})`);
        console.log(
          res.updateAvailable
            ? `[agy-colab] Update available! Run without --check to upgrade ${res.targetDir}`
            : `[agy-colab] Already up to date.`
        );
      } else if (res.updated) {
        console.log(`[agy-colab] ${res.message}`);
        console.log(`[agy-colab] Verified SHA-256: ${res.sha256}`);
        console.log('[agy-colab] Toggle agy-colab off/on in Antigravity Plugins Manager (or reload window) to activate.');
      } else {
        console.log(`[agy-colab] ${res.message}`);
      }
    }
  } catch (err) {
    console.error(`[agy-colab] Update error: ${scrubProxyText(err instanceof Error ? err.message : String(err))}`);
    process.exitCode = 1;
  }
}
