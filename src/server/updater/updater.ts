import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import type { RaceManager } from '../colab/racer.js';
import { stopKeepAliveDaemon } from '../colab/keepalive-daemon.js';
import { formatReadableNetworkError, httpRequest, type ProxyRoutingConfig } from '../net/http.js';
import {
  globalProxyPool,
  scrubProxyCredentialsFromText,
  validateProxyUrl,
  type ProxyPoolManager,
} from '../net/proxy-pool.js';
import type { PluginStore } from '../state/store.js';

export const DEFAULT_UPDATE_REPO = 'Gruu6y/Colab-GPU';
export const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
export const DEFAULT_GITHUB_WEB_BASE = 'https://github.com';
export const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const MAX_RELEASE_NOTES_CHARS = 8000;

export const MANAGED_PLUGIN_ENTRIES = [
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
] as const;

const REQUIRED_RUNTIME_PACKAGES = [
  '@modelcontextprotocol/sdk',
  '@modelcontextprotocol/ext-apps',
  'undici',
  'zod',
] as const;

export type PluginInstallMode = 'portable' | 'dev-link' | 'source-checkout' | 'unknown';

export interface GithubReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
  digest?: string | null;
}

export interface GithubReleasePayload {
  tag_name: string;
  name?: string | null;
  html_url?: string | null;
  published_at?: string | null;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GithubReleaseAsset[];
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  repo: string;
  releaseTag: string | null;
  releaseName: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  releaseNotes: string | null;
  assetName: string | null;
  assetSizeBytes: number | null;
  hasChecksum: boolean;
  installDir: string;
  installMode: PluginInstallMode;
  canAutoUpdate: boolean;
  autoUpdateBlockedReason: string | null;
  appliedVersion: string | null;
  restartRequired: boolean;
  checkedAt: string;
  fromCache?: boolean;
  error?: string | null;
}

export interface UpdateApplyResult {
  updated: boolean;
  fromVersion: string;
  toVersion: string;
  releaseTag: string;
  releaseUrl: string | null;
  assetName: string;
  sha256: string;
  installDir: string;
  previousInstallMode: PluginInstallMode;
  restartRequired: boolean;
  appliedAt: string;
  message: string;
}

export interface InstallModeInfo {
  installMode: PluginInstallMode;
  canAutoUpdate: boolean;
  autoUpdateBlockedReason: string | null;
}

export interface PluginUpdaterOptions {
  pluginRoot: string;
  currentVersion: string;
  store?: PluginStore;
  racer?: RaceManager;
  repo?: string;
  apiBaseUrl?: string;
  webBaseUrl?: string;
  platform?: NodeJS.Platform;
  proxyPool?: ProxyPoolManager;
  fetchFn?: typeof undiciFetch;
  nowFn?: () => number;
  /** Test-only hook invoked right before writing each managed entry during apply. */
  beforeEntryCopy?: (entry: string) => void;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function cleanVersionString(raw: string): string {
  return raw.trim().replace(/^[vV]/, '');
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = cleanVersionString(raw).split('+')[0] || '';
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

/**
 * Compare two SemVer strings (accepts optional leading `v`).
 * Returns `1` if `a > b`, `-1` if `a < b`, `0` if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const ca = cleanVersionString(a);
    const cb = cleanVersionString(b);
    return ca === cb ? 0 : ca > cb ? 1 : -1;
  }

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ai > bi ? 1 : -1;
    }
  }
  return 0;
}

export function parseSha256Sums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!m) continue;
    const hash = m[1].toLowerCase();
    const rawName = m[2].trim().replace(/\\/g, '/');
    const baseName = path.posix.basename(rawName);
    if (baseName) {
      out.set(baseName, hash);
    }
  }
  return out;
}

export function selectReleaseAsset(
  assets: GithubReleaseAsset[],
  platform: NodeJS.Platform = process.platform
): {
  archiveAsset: GithubReleaseAsset | null;
  archiveFormat: 'zip' | 'tar.gz' | null;
  checksumAsset: GithubReleaseAsset | null;
} {
  const safeAssets = Array.isArray(assets) ? assets : [];
  const checksumAsset =
    safeAssets.find((a) => typeof a?.name === 'string' && a.name.toLowerCase() === 'sha256sums.txt') ??
    null;

  const zipAsset =
    safeAssets.find(
      (a) => typeof a?.name === 'string' && /^agy-colab-v.+\.zip$/i.test(a.name.trim())
    ) ?? null;
  const tarAsset =
    safeAssets.find(
      (a) => typeof a?.name === 'string' && /^agy-colab-v.+\.tar\.gz$/i.test(a.name.trim())
    ) ?? null;

  if (platform === 'win32') {
    if (zipAsset) return { archiveAsset: zipAsset, archiveFormat: 'zip', checksumAsset };
    if (tarAsset) return { archiveAsset: tarAsset, archiveFormat: 'tar.gz', checksumAsset };
    return { archiveAsset: null, archiveFormat: null, checksumAsset };
  }

  if (tarAsset) return { archiveAsset: tarAsset, archiveFormat: 'tar.gz', checksumAsset };
  if (zipAsset) return { archiveAsset: zipAsset, archiveFormat: 'zip', checksumAsset };
  return { archiveAsset: null, archiveFormat: null, checksumAsset };
}

export function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isAllowedDownloadUrl(rawUrl: string, allowLocalhost = false): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (allowLocalhost && isLocalhostUrl(rawUrl)) {
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  }

  if (parsed.protocol !== 'https:') {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  return (
    host === 'github.com' ||
    host === 'api.github.com' ||
    host.endsWith('.github.com') ||
    host.endsWith('.githubusercontent.com')
  );
}

function isAllowedRedirectUrl(rawUrl: string, allowLocalhost = false): boolean {
  let parsed: URL;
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

export function detectInstallMode(pluginRoot: string): InstallModeInfo {
  const resolved = path.resolve(pluginRoot);
  const fsRoot = path.parse(resolved).root;
  const homeDir = path.resolve(os.homedir());

  if (resolved === fsRoot || resolved === homeDir) {
    return {
      installMode: 'unknown',
      canAutoUpdate: false,
      autoUpdateBlockedReason: 'Refusing unsafe plugin directory path.',
    };
  }

  if (fs.existsSync(path.join(resolved, '.git')) || fs.existsSync(path.join(resolved, 'src'))) {
    return {
      installMode: 'source-checkout',
      canAutoUpdate: false,
      autoUpdateBlockedReason:
        'Running from a source repository checkout (.git or src/ detected). Update via git pull && npm run build instead.',
    };
  }

  if (!fs.existsSync(path.join(resolved, 'plugin.json'))) {
    return {
      installMode: 'unknown',
      canAutoUpdate: false,
      autoUpdateBlockedReason: 'Missing plugin.json in target directory.',
    };
  }

  const nmPath = path.join(resolved, 'node_modules');
  try {
    const stat = fs.lstatSync(nmPath);
    if (stat.isSymbolicLink()) {
      return {
        installMode: 'dev-link',
        canAutoUpdate: true,
        autoUpdateBlockedReason: null,
      };
    }
  } catch {
    // node_modules missing or inaccessible; still treat as portable bundle
  }

  return {
    installMode: 'portable',
    canAutoUpdate: true,
    autoUpdateBlockedReason: null,
  };
}

/**
 * Safely removes a file, directory, or symlink/Windows directory junction WITHOUT
 * ever deleting the contents of a symlink/junction target.
 */
export function removeEntrySafe(targetPath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    try {
      fs.unlinkSync(targetPath);
      return;
    } catch {
      // On Windows, directory junctions are removed via rmdirSync (removes only the reparse point)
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

function validateArchiveEntryPath(rawEntry: string, extractDir: string): string {
  const entry = rawEntry.replace(/\r$/, '');
  if (!entry || entry.includes('\0')) {
    throw new Error(`Unsafe archive entry: ${JSON.stringify(rawEntry)}`);
  }
  if (/^[A-Za-z]:/.test(entry) || entry.startsWith('/') || entry.startsWith('\\')) {
    throw new Error(`Archive contains absolute path entry: ${entry}`);
  }
  const normalized = entry.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Archive contains path traversal entry: ${entry}`);
  }
  const baseResolved = path.resolve(extractDir);
  const fullPath = path.resolve(baseResolved, normalized);
  if (fullPath !== baseResolved && !fullPath.startsWith(baseResolved + path.sep)) {
    throw new Error(`Archive entry escapes staging directory: ${entry}`);
  }
  return fullPath;
}

function assertNoSymlinksRecursive(rootDir: string): void {
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const entries = fs.readdirSync(cur);
    for (const name of entries) {
      const full = path.join(cur, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`Archive contains forbidden symbolic link: ${path.relative(rootDir, full)}`);
      }
      if (stat.isDirectory()) {
        stack.push(full);
      } else if (!stat.isFile()) {
        throw new Error(`Archive contains unsupported file type: ${path.relative(rootDir, full)}`);
      }
    }
  }
}

function inspectZipEntriesSafe(archivePath: string, extractDir: string): void {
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

export function extractArchiveSafely(
  archivePath: string,
  archiveFormat: 'zip' | 'tar.gz',
  extractDir: string,
  platform: NodeJS.Platform = process.platform
): void {
  fs.mkdirSync(extractDir, { recursive: true });

  if (archiveFormat === 'tar.gz') {
    const listed = execFileSync('tar', ['-tzf', archivePath], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    const entryLines = listed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (entryLines.length === 0) {
      throw new Error('Release archive (.tar.gz) is empty.');
    }
    for (const entry of entryLines) {
      validateArchiveEntryPath(entry, extractDir);
    }

    // Reject symlinks/hardlinks before writing to disk
    const verbose = execFileSync('tar', ['-tvzf', archivePath], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    for (const rawLine of verbose.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('l') || trimmed.startsWith('h')) {
        throw new Error(`Release archive contains forbidden link entry: ${trimmed}`);
      }
    }

    execFileSync('tar', ['-xzf', archivePath, '-C', extractDir], {
      stdio: 'pipe',
      maxBuffer: 10 * 1024 * 1024,
    });
    assertNoSymlinksRecursive(extractDir);
    return;
  }

  // .zip extraction: inspect Central Directory in pure Node.js across all OSes before extracting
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

  // Unix zip extraction via standard unzip (works with both Info-ZIP and macOS BSD libarchive unzip)
  execFileSync('unzip', ['-q', '-o', archivePath, '-d', extractDir], {
    stdio: 'pipe',
    maxBuffer: 10 * 1024 * 1024,
  });
  assertNoSymlinksRecursive(extractDir);
}

export function locateExtractedBundleRoot(extractDir: string): string {
  if (fs.existsSync(path.join(extractDir, 'plugin.json'))) {
    return extractDir;
  }
  const preferred = path.join(extractDir, 'agy-colab');
  if (fs.existsSync(path.join(preferred, 'plugin.json'))) {
    return preferred;
  }
  const subdirs = fs
    .readdirSync(extractDir, { withFileTypes: true })
    .filter((d) => d.isDirectory());
  if (subdirs.length === 1) {
    const candidate = path.join(extractDir, subdirs[0].name);
    if (fs.existsSync(path.join(candidate, 'plugin.json'))) {
      return candidate;
    }
  }
  throw new Error('Extracted archive does not contain a valid agy-colab plugin bundle (missing plugin.json).');
}

export function validateExtractedBundle(bundleDir: string, expectedVersion?: string | null): string {
  const pluginJsonPath = path.join(bundleDir, 'plugin.json');
  if (!fs.existsSync(pluginJsonPath)) {
    throw new Error('Downloaded bundle is missing plugin.json.');
  }
  const plugin = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8')) as {
    name?: string;
    version?: string;
  };
  if (plugin.name !== 'agy-colab') {
    throw new Error(`Bundle plugin.json name mismatch: expected "agy-colab", got "${String(plugin.name)}"`);
  }
  const bundleVersion = cleanVersionString(String(plugin.version || ''));
  if (!parseSemver(bundleVersion)) {
    throw new Error(`Bundle plugin.json has invalid SemVer version: "${String(plugin.version)}"`);
  }
  if (expectedVersion && cleanVersionString(expectedVersion) !== bundleVersion) {
    throw new Error(
      `Bundle version mismatch: release tag expects ${cleanVersionString(expectedVersion)}, bundle has ${bundleVersion}`
    );
  }

  const mcpConfigPath = path.join(bundleDir, 'mcp_config.json');
  if (!fs.existsSync(mcpConfigPath)) {
    throw new Error('Downloaded bundle is missing mcp_config.json.');
  }
  const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')) as {
    mcpServers?: Record<string, { args?: string[] }>;
  };
  const agyServer = mcpConfig.mcpServers?.['agy-colab'];
  if (!agyServer || !Array.isArray(agyServer.args) || !agyServer.args.includes('${PLUGIN_ROOT}/dist/server.mjs')) {
    throw new Error('Downloaded bundle mcp_config.json is missing valid agy-colab server entry.');
  }

  const serverPath = path.join(bundleDir, 'dist', 'server.mjs');
  const uiPath = path.join(bundleDir, 'dist', 'ui', 'index.html');
  const logoPath = path.join(bundleDir, 'assets', 'logo.svg');
  const skillPath = path.join(bundleDir, 'skills', 'colab-agent-workflow', 'SKILL.md');

  if (!fs.existsSync(serverPath)) throw new Error('Downloaded bundle is missing dist/server.mjs.');
  const serverBytes = fs.statSync(serverPath).size;
  if (serverBytes < 100 || serverBytes > 5 * 1024 * 1024) {
    throw new Error(`Downloaded dist/server.mjs size out of bounds (${serverBytes} bytes).`);
  }

  if (!fs.existsSync(uiPath)) throw new Error('Downloaded bundle is missing dist/ui/index.html.');
  const uiBytes = fs.statSync(uiPath).size;
  if (uiBytes < 100 || uiBytes > 10 * 1024 * 1024) {
    throw new Error(`Downloaded dist/ui/index.html size out of bounds (${uiBytes} bytes).`);
  }

  if (!fs.existsSync(logoPath)) throw new Error('Downloaded bundle is missing assets/logo.svg.');
  if (!fs.existsSync(skillPath)) {
    throw new Error('Downloaded bundle is missing skills/colab-agent-workflow/SKILL.md.');
  }

  for (const pkgName of REQUIRED_RUNTIME_PACKAGES) {
    const pkgJson = path.join(bundleDir, 'node_modules', ...pkgName.split('/'), 'package.json');
    if (!fs.existsSync(pkgJson)) {
      throw new Error(`Downloaded bundle is missing runtime dependency: ${pkgName}`);
    }
  }

  return bundleVersion;
}

export function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

interface BackupEntryRecord {
  entry: string;
  existed: boolean;
  isSymlink: boolean;
  linkTarget?: string;
  isDirectory?: boolean;
}

export function swapBundleWithRollback(
  bundleDir: string,
  targetDir: string,
  expectedVersion: string,
  beforeEntryCopy?: (entry: string) => void
): void {
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-backup-'));
  const backups: BackupEntryRecord[] = [];

  try {
    // 1. Snapshot all managed entries before mutating targetDir
    for (const entry of MANAGED_PLUGIN_ENTRIES) {
      const dstPath = path.join(targetDir, entry);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(dstPath);
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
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
        backups.push({
          entry,
          existed: true,
          isSymlink: true,
          linkTarget,
          isDirectory: isDir,
        });
      } else {
        fs.cpSync(dstPath, path.join(backupDir, entry), {
          recursive: true,
          force: true,
          verbatimSymlinks: true,
        });
        backups.push({
          entry,
          existed: true,
          isSymlink: false,
          isDirectory: stat.isDirectory(),
        });
      }
    }

    // 2. Replace managed entries from validated bundle
    try {
      for (const entry of MANAGED_PLUGIN_ENTRIES) {
        const srcPath = path.join(bundleDir, entry);
        const dstPath = path.join(targetDir, entry);
        const hasSrc = fs.existsSync(srcPath);
        if (!hasSrc) continue;

        if (beforeEntryCopy) {
          beforeEntryCopy(entry);
        }

        removeEntrySafe(dstPath);
        fs.cpSync(srcPath, dstPath, { recursive: true, force: true });
      }

      // 3. Post-swap verification
      const installedPlugin = JSON.parse(
        fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8')
      ) as { name?: string; version?: string };
      if (
        installedPlugin.name !== 'agy-colab' ||
        cleanVersionString(String(installedPlugin.version || '')) !== cleanVersionString(expectedVersion)
      ) {
        throw new Error('Post-update verification failed: plugin.json did not match target version.');
      }
      if (!fs.existsSync(path.join(targetDir, 'dist', 'server.mjs'))) {
        throw new Error('Post-update verification failed: dist/server.mjs missing.');
      }
      if (!fs.existsSync(path.join(targetDir, 'dist', 'ui', 'index.html'))) {
        throw new Error('Post-update verification failed: dist/ui/index.html missing.');
      }
    } catch (applyErr) {
      // Rollback every managed entry from backup
      const rollbackErrors: string[] = [];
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
        } catch (rbErr) {
          rollbackErrors.push(
            `${rec.entry}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`
          );
        }
      }

      const baseMsg = applyErr instanceof Error ? applyErr.message : String(applyErr);
      if (rollbackErrors.length > 0) {
        throw new Error(
          `Update failed (${baseMsg}); rollback encountered issues: ${rollbackErrors.join('; ')}`
        );
      }
      throw new Error(`Update failed and was cleanly rolled back: ${baseMsg}`);
    }
  } finally {
    removeEntrySafe(backupDir);
  }
}

export class PluginUpdater {
  private readonly pluginRoot: string;
  private readonly currentVersion: string;
  private readonly store?: PluginStore;
  private readonly racer?: RaceManager;
  private readonly repo: string;
  private readonly apiBaseUrl: string;
  private readonly webBaseUrl: string;
  private readonly allowLocalhost: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly proxyPool: ProxyPoolManager;
  private readonly fetchFn: typeof undiciFetch;
  private readonly nowFn: () => number;
  private readonly beforeEntryCopy?: (entry: string) => void;

  private cachedCheck: { result: UpdateCheckResult; cachedAtMs: number; release: GithubReleasePayload | null } | null =
    null;
  private appliedVersion: string | null = null;
  private inFlightApply: Promise<UpdateApplyResult> | null = null;

  constructor(options: PluginUpdaterOptions) {
    this.pluginRoot = path.resolve(options.pluginRoot);
    this.currentVersion = cleanVersionString(options.currentVersion);
    this.store = options.store;
    this.racer = options.racer;
    const rawRepo = (options.repo ?? process.env.AGY_COLAB_UPDATE_REPO ?? DEFAULT_UPDATE_REPO).trim();
    this.repo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(rawRepo) ? rawRepo : DEFAULT_UPDATE_REPO;
    const rawBase = (options.apiBaseUrl ?? process.env.AGY_COLAB_UPDATE_API_BASE ?? DEFAULT_GITHUB_API_BASE)
      .trim()
      .replace(/\/+$/, '');
    this.apiBaseUrl = rawBase || DEFAULT_GITHUB_API_BASE;
    this.allowLocalhost = isLocalhostUrl(this.apiBaseUrl);
    const rawWebBase = (
      options.webBaseUrl ??
      process.env.AGY_COLAB_UPDATE_WEB_BASE ??
      (this.allowLocalhost ? this.apiBaseUrl : DEFAULT_GITHUB_WEB_BASE)
    )
      .trim()
      .replace(/\/+$/, '');
    this.webBaseUrl = rawWebBase || DEFAULT_GITHUB_WEB_BASE;
    this.platform = options.platform ?? process.platform;
    this.proxyPool = options.proxyPool ?? globalProxyPool;
    this.fetchFn = options.fetchFn ?? undiciFetch;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.beforeEntryCopy = options.beforeEntryCopy;
  }

  getCurrentVersion(): string {
    return this.currentVersion;
  }

  getAppliedVersion(): string | null {
    return this.appliedVersion;
  }

  getInstallDir(): string {
    return this.pluginRoot;
  }

  private async resolveProxyConfig(targetUrl: string): Promise<ProxyRoutingConfig> {
    if (isLocalhostUrl(targetUrl)) {
      return {
        proxyEnabled: false,
        proxyUrl: '',
        proxyPool: [],
        proxyPoolStrategy: 'per_account',
      };
    }

    if (this.store) {
      const cfg = await this.store.getConfig();
      if (cfg.proxyEnabled) {
        return {
          proxyEnabled: true,
          proxyUrl: cfg.proxyUrl,
          proxyPool: cfg.proxyPool,
          proxyPoolStrategy: cfg.proxyPoolStrategy,
        };
      }
    }

    const envProxy = (
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      ''
    ).trim();
    if (envProxy) {
      const check = validateProxyUrl(envProxy);
      if (check.ok) {
        return {
          proxyEnabled: true,
          proxyUrl: check.normalized,
          proxyPool: [],
          proxyPoolStrategy: 'per_account',
        };
      }
    }

    return {
      proxyEnabled: false,
      proxyUrl: '',
      proxyPool: [],
      proxyPoolStrategy: 'per_account',
    };
  }

  private async fetchTextWithRedirects(initialUrl: string, maxBytes = 256 * 1024): Promise<string> {
    if (!isAllowedDownloadUrl(initialUrl, this.allowLocalhost)) {
      throw new Error(`Blocked untrusted URL: ${scrubProxyCredentialsFromText(initialUrl)}`);
    }

    const proxyConfig = await this.resolveProxyConfig(initialUrl);
    const excludedNodeIds = new Set<string>();
    const maxAttempts = proxyConfig.proxyEnabled ? 2 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let currentUrl = initialUrl;
      const selected = proxyConfig.proxyEnabled
        ? this.proxyPool.selectNode(proxyConfig, {
            excludeNodeIds: excludedNodeIds.size > 0 ? excludedNodeIds : undefined,
          })
        : null;

      try {
        for (let hops = 0; hops <= 5; hops += 1) {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 15_000);
          try {
            const init: UndiciRequestInit = {
              method: 'GET',
              redirect: 'manual',
              signal: controller.signal,
              headers: {
                'User-Agent': `agy-colab/${this.currentVersion}`,
                Accept: 'text/plain, */*',
              },
              ...(selected && !isLocalhostUrl(currentUrl) ? { dispatcher: selected.dispatcher } : {}),
            };
            const resp = await this.fetchFn(currentUrl, init);
            if (resp.status >= 300 && resp.status < 400) {
              const loc = resp.headers.get('location');
              await resp.body?.cancel().catch(() => {});
              if (!loc) {
                throw new Error(`HTTP ${resp.status} redirect missing Location header.`);
              }
              const nextUrl = new URL(loc, currentUrl).href;
              if (!isAllowedRedirectUrl(nextUrl, this.allowLocalhost)) {
                throw new Error(`Blocked insecure redirect URL: ${scrubProxyCredentialsFromText(nextUrl)}`);
              }
              currentUrl = nextUrl;
              continue;
            }
            if (!resp.ok) {
              await resp.body?.cancel().catch(() => {});
              throw new Error(`HTTP ${resp.status} (${resp.statusText || 'error'})`);
            }
            const buf = Buffer.from(await resp.arrayBuffer());
            if (buf.length > maxBytes) {
              throw new Error(`Response exceeds safety limit (${buf.length} bytes > ${maxBytes} bytes).`);
            }
            if (selected) {
              this.proxyPool.recordSuccess(selected.node.id, 0);
            }
            return buf.toString('utf8');
          } finally {
            clearTimeout(timeoutId);
          }
        }
        throw new Error('Too many HTTP redirects while fetching release metadata.');
      } catch (err) {
        if (selected && attempt + 1 < maxAttempts) {
          this.proxyPool.recordFailure(selected.node.id, err instanceof Error ? err.message : String(err));
          excludedNodeIds.add(selected.node.id);
          continue;
        }
        throw new Error(scrubProxyCredentialsFromText(formatReadableNetworkError(err)));
      }
    }

    throw new Error('Failed to fetch release metadata after proxy failover.');
  }

  private async fetchReleaseMetadataViaWebFallback(targetTag?: string): Promise<GithubReleasePayload> {
    let tagName = targetTag?.trim() || '';

    if (!tagName) {
      const latestWebUrl = `${this.webBaseUrl}/${this.repo}/releases/latest`;
      if (!isAllowedDownloadUrl(latestWebUrl, this.allowLocalhost)) {
        throw new Error(`Blocked untrusted release URL: ${scrubProxyCredentialsFromText(latestWebUrl)}`);
      }
      const proxyConfig = await this.resolveProxyConfig(latestWebUrl);
      const selected = proxyConfig.proxyEnabled ? this.proxyPool.selectNode(proxyConfig) : null;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15_000);
      try {
        const resp = await this.fetchFn(latestWebUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': `agy-colab/${this.currentVersion}`,
          },
          ...(selected && !isLocalhostUrl(latestWebUrl) ? { dispatcher: selected.dispatcher } : {}),
        });
        const loc = resp.headers.get('location');
        await resp.body?.cancel().catch(() => {});
        if (resp.status < 300 || resp.status >= 400 || !loc) {
          throw new Error(
            `GitHub API rate limit reached and web fallback (${latestWebUrl}) returned HTTP ${resp.status}.`
          );
        }
        const resolvedLoc = new URL(loc, latestWebUrl).href;
        if (!isAllowedDownloadUrl(resolvedLoc, this.allowLocalhost)) {
          throw new Error(`Blocked untrusted release redirect: ${scrubProxyCredentialsFromText(resolvedLoc)}`);
        }
        const tagMatch = resolvedLoc.match(/\/releases\/tag\/([^/?#]+)$/);
        if (!tagMatch) {
          throw new Error('Unable to parse release tag from GitHub latest release redirect.');
        }
        tagName = decodeURIComponent(tagMatch[1]);
      } finally {
        clearTimeout(timeoutId);
      }
    }

    const encodedTag = encodeURIComponent(tagName);
    const sumsUrl = `${this.webBaseUrl}/${this.repo}/releases/download/${encodedTag}/SHA256SUMS.txt`;
    const sumsText = await this.fetchTextWithRedirects(sumsUrl, 256 * 1024);
    const sums = parseSha256Sums(sumsText);
    if (sums.size === 0) {
      throw new Error(`Release ${tagName} SHA256SUMS.txt contained no valid checksum entries.`);
    }

    const assets: GithubReleaseAsset[] = [];
    for (const [fileName, sha] of sums.entries()) {
      assets.push({
        name: fileName,
        browser_download_url: `${this.webBaseUrl}/${this.repo}/releases/download/${encodedTag}/${encodeURIComponent(fileName)}`,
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
      html_url: `${this.webBaseUrl}/${this.repo}/releases/tag/${encodedTag}`,
      published_at: null,
      body: '',
      assets,
    };
  }

  private async fetchReleaseMetadata(targetTag?: string): Promise<GithubReleasePayload> {
    const cleanTag = targetTag?.trim();
    const url = cleanTag
      ? `${this.apiBaseUrl}/repos/${this.repo}/releases/tags/${encodeURIComponent(cleanTag)}`
      : `${this.apiBaseUrl}/repos/${this.repo}/releases/latest`;

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `agy-colab/${this.currentVersion}`,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    const ghToken = (
      process.env.AGY_COLAB_GITHUB_TOKEN ||
      process.env.GITHUB_TOKEN ||
      process.env.GH_TOKEN ||
      ''
    ).trim();
    if (ghToken && this.apiBaseUrl === DEFAULT_GITHUB_API_BASE) {
      headers.Authorization = `Bearer ${ghToken}`;
    }

    const proxyConfig = await this.resolveProxyConfig(url);
    const res = await httpRequest(url, {
      method: 'GET',
      timeoutMs: 12000,
      retries: 1,
      proxyConfig,
      proxyPool: this.proxyPool,
      fetchFn: this.fetchFn,
      headers,
    });

    if (res.status === 404) {
      throw new Error(
        cleanTag
          ? `GitHub Release tag "${cleanTag}" was not found in ${this.repo}.`
          : `No published GitHub Release found in ${this.repo}.`
      );
    }
    if (res.status === 403 || res.status === 429) {
      return this.fetchReleaseMetadataViaWebFallback(cleanTag);
    }
    if (!res.ok) {
      throw new Error(`GitHub Release API returned HTTP ${res.status} (${res.statusText || 'error'}).`);
    }

    const parsed = JSON.parse(res.text) as GithubReleasePayload;
    if (!parsed || typeof parsed.tag_name !== 'string' || !parsed.tag_name.trim()) {
      throw new Error('Invalid GitHub Release response (missing tag_name).');
    }
    return parsed;
  }

  private async downloadBinaryToFile(
    initialUrl: string,
    destPath: string,
    maxBytes = MAX_ARCHIVE_BYTES
  ): Promise<number> {
    if (!isAllowedDownloadUrl(initialUrl, this.allowLocalhost)) {
      throw new Error(`Blocked untrusted download URL: ${scrubProxyCredentialsFromText(initialUrl)}`);
    }

    const proxyConfig = await this.resolveProxyConfig(initialUrl);
    const excludedNodeIds = new Set<string>();
    const maxAttempts = proxyConfig.proxyEnabled ? 2 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let currentUrl = initialUrl;
      const selected = proxyConfig.proxyEnabled
        ? this.proxyPool.selectNode(proxyConfig, {
            excludeNodeIds: excludedNodeIds.size > 0 ? excludedNodeIds : undefined,
          })
        : null;

      try {
        for (let hops = 0; hops <= 5; hops += 1) {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 90_000);
          try {
            const init: UndiciRequestInit = {
              method: 'GET',
              redirect: 'manual',
              signal: controller.signal,
              headers: {
                'User-Agent': `agy-colab/${this.currentVersion}`,
                Accept: 'application/octet-stream',
              },
              ...(selected && !isLocalhostUrl(currentUrl) ? { dispatcher: selected.dispatcher } : {}),
            };
            const resp = await this.fetchFn(currentUrl, init);

            if (resp.status >= 300 && resp.status < 400) {
              const loc = resp.headers.get('location');
              await resp.body?.cancel().catch(() => {});
              if (!loc) {
                throw new Error(`HTTP ${resp.status} redirect missing Location header.`);
              }
              const nextUrl = new URL(loc, currentUrl).href;
              if (!isAllowedRedirectUrl(nextUrl, this.allowLocalhost)) {
                throw new Error(`Blocked insecure redirect URL: ${scrubProxyCredentialsFromText(nextUrl)}`);
              }
              currentUrl = nextUrl;
              continue;
            }

            if (!resp.ok) {
              await resp.body?.cancel().catch(() => {});
              throw new Error(`Download failed with HTTP ${resp.status} (${resp.statusText || 'error'}).`);
            }

            const contentLengthRaw = resp.headers.get('content-length');
            if (contentLengthRaw) {
              const declared = Number(contentLengthRaw);
              if (Number.isFinite(declared) && declared > maxBytes) {
                await resp.body?.cancel().catch(() => {});
                throw new Error(
                  `Release archive exceeds safety limit (${declared} bytes > ${maxBytes} bytes).`
                );
              }
            }

            if (!resp.body) {
              const buf = Buffer.from(await resp.arrayBuffer());
              if (buf.length > maxBytes) {
                throw new Error(`Release archive exceeds safety limit (${buf.length} bytes).`);
              }
              fs.writeFileSync(destPath, buf);
              return buf.length;
            }

            const reader = resp.body.getReader();
            const fd = fs.openSync(destPath, 'w');
            let totalBytes = 0;
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value) continue;
                totalBytes += value.byteLength;
                if (totalBytes > maxBytes) {
                  throw new Error(`Release archive exceeds safety limit (> ${maxBytes} bytes).`);
                }
                fs.writeFileSync(fd, value);
              }
            } finally {
              fs.closeSync(fd);
            }
            return totalBytes;
          } finally {
            clearTimeout(timeoutId);
          }
        }
        throw new Error('Too many redirects while downloading release archive.');
      } catch (err) {
        removeEntrySafe(destPath);
        if (selected) {
          excludedNodeIds.add(selected.node.id);
        }
        if (
          attempt + 1 < maxAttempts &&
          selected &&
          this.proxyPool.hasHealthyAlternate(proxyConfig, excludedNodeIds)
        ) {
          continue;
        }
        const safeMsg = scrubProxyCredentialsFromText(
          err instanceof Error ? err.message : formatReadableNetworkError(err)
        );
        throw new Error(safeMsg);
      }
    }

    throw new Error('Failed to download release archive.');
  }

  private async fetchChecksumMap(checksumAsset: GithubReleaseAsset): Promise<Map<string, string>> {
    if (!isAllowedDownloadUrl(checksumAsset.browser_download_url, this.allowLocalhost)) {
      throw new Error('Blocked untrusted SHA256SUMS.txt URL.');
    }
    const tmpFile = path.join(os.tmpdir(), `agy-colab-sums-${crypto.randomUUID()}.txt`);
    try {
      await this.downloadBinaryToFile(checksumAsset.browser_download_url, tmpFile, 256 * 1024);
      const text = fs.readFileSync(tmpFile, 'utf8');
      const map = parseSha256Sums(text);
      if (map.size === 0) {
        throw new Error('SHA256SUMS.txt contained no valid SHA-256 entries.');
      }
      return map;
    } finally {
      removeEntrySafe(tmpFile);
    }
  }

  private buildCheckResult(
    release: GithubReleasePayload | null,
    fromCache: boolean,
    error: string | null = null
  ): UpdateCheckResult {
    const modeInfo = detectInstallMode(this.pluginRoot);
    const effectiveInstalled = this.appliedVersion || this.currentVersion;
    const latestVersion = release ? cleanVersionString(release.tag_name) : null;
    const updateAvailable =
      latestVersion !== null ? compareSemver(latestVersion, effectiveInstalled) > 0 : false;

    const selected = release
      ? selectReleaseAsset(release.assets || [], this.platform)
      : { archiveAsset: null, archiveFormat: null, checksumAsset: null };

    const rawNotes = typeof release?.body === 'string' ? release.body.trim() : '';
    const releaseNotes = rawNotes
      ? rawNotes.length > MAX_RELEASE_NOTES_CHARS
        ? `${rawNotes.slice(0, MAX_RELEASE_NOTES_CHARS)}…`
        : rawNotes
      : null;

    let canAutoUpdate = modeInfo.canAutoUpdate;
    let autoUpdateBlockedReason = modeInfo.autoUpdateBlockedReason;
    if (canAutoUpdate && release && (!selected.archiveAsset || !selected.checksumAsset)) {
      canAutoUpdate = false;
      autoUpdateBlockedReason = !selected.archiveAsset
        ? 'Release does not contain a compatible agy-colab archive asset.'
        : 'Release is missing SHA256SUMS.txt required for verified updates.';
    }

    return {
      currentVersion: this.currentVersion,
      latestVersion,
      updateAvailable,
      repo: this.repo,
      releaseTag: release?.tag_name ?? null,
      releaseName: release?.name ?? release?.tag_name ?? null,
      releaseUrl: release?.html_url ?? null,
      publishedAt: release?.published_at ?? null,
      releaseNotes,
      assetName: selected.archiveAsset?.name ?? null,
      assetSizeBytes: selected.archiveAsset?.size ?? null,
      hasChecksum: Boolean(selected.checksumAsset),
      installDir: this.pluginRoot,
      installMode: modeInfo.installMode,
      canAutoUpdate,
      autoUpdateBlockedReason,
      appliedVersion: this.appliedVersion,
      restartRequired: Boolean(this.appliedVersion),
      checkedAt: new Date(this.nowFn()).toISOString(),
      fromCache,
      error,
    };
  }

  async checkForUpdate(options?: { force?: boolean }): Promise<UpdateCheckResult> {
    const force = Boolean(options?.force);
    const now = this.nowFn();

    if (!force && this.cachedCheck && now - this.cachedCheck.cachedAtMs < UPDATE_CHECK_TTL_MS) {
      return this.buildCheckResult(this.cachedCheck.release, true, null);
    }

    try {
      const release = await this.fetchReleaseMetadata();
      const result = this.buildCheckResult(release, false, null);
      this.cachedCheck = { result, cachedAtMs: now, release };
      return result;
    } catch (err) {
      const safeErr = scrubProxyCredentialsFromText(
        err instanceof Error ? err.message : String(err || 'Unknown update check error')
      );
      return this.buildCheckResult(null, false, safeErr);
    }
  }

  async applyUpdate(options?: { targetTag?: string; force?: boolean }): Promise<UpdateApplyResult> {
    if (this.inFlightApply) {
      throw new Error('Another plugin update is already in progress.');
    }

    const job = this.runApplyUpdate(options).finally(() => {
      this.inFlightApply = null;
    });
    this.inFlightApply = job;
    return job;
  }

  private async runApplyUpdate(options?: {
    targetTag?: string;
    force?: boolean;
  }): Promise<UpdateApplyResult> {
    const modeInfo = detectInstallMode(this.pluginRoot);
    if (!modeInfo.canAutoUpdate) {
      throw new Error(modeInfo.autoUpdateBlockedReason || 'Auto-update is not permitted for this install mode.');
    }

    if (this.racer?.isRunning()) {
      throw new Error('Cannot apply plugin update while an emergency GPU race is running. Stop the race first.');
    }

    const force = Boolean(options?.force);
    const targetTag = options?.targetTag?.trim() || undefined;
    const release = await this.fetchReleaseMetadata(targetTag);
    const targetVersion = cleanVersionString(release.tag_name);
    const effectiveInstalled = this.appliedVersion || this.currentVersion;

    if (!force && compareSemver(targetVersion, effectiveInstalled) <= 0) {
      throw new Error(
        `Already at version v${effectiveInstalled} (target release is ${release.tag_name}). Pass force=true to reinstall.`
      );
    }

    const { archiveAsset, archiveFormat, checksumAsset } = selectReleaseAsset(
      release.assets || [],
      this.platform
    );
    if (!archiveAsset || !archiveFormat) {
      throw new Error(
        `Release ${release.tag_name} does not provide a compatible portable archive for ${this.platform}.`
      );
    }
    if (!checksumAsset) {
      throw new Error(
        `Release ${release.tag_name} is missing SHA256SUMS.txt; refusing unverified update (fail-closed).`
      );
    }

    const checksumMap = await this.fetchChecksumMap(checksumAsset);
    const expectedSha = checksumMap.get(archiveAsset.name);
    if (!expectedSha) {
      throw new Error(
        `SHA256SUMS.txt does not contain a checksum entry for ${archiveAsset.name}; refusing unverified update.`
      );
    }

    // If GitHub Release asset metadata also includes a sha256 digest, cross-check it as well
    if (typeof archiveAsset.digest === 'string' && archiveAsset.digest.startsWith('sha256:')) {
      const apiDigest = archiveAsset.digest.slice('sha256:'.length).trim().toLowerCase();
      if (apiDigest && apiDigest !== expectedSha) {
        throw new Error(
          `Checksum mismatch between GitHub asset digest and SHA256SUMS.txt for ${archiveAsset.name}.`
        );
      }
    }

    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-update-'));
    try {
      const archivePath = path.join(stagingDir, archiveAsset.name);
      const extractDir = path.join(stagingDir, 'extracted');

      await this.downloadBinaryToFile(archiveAsset.browser_download_url, archivePath, MAX_ARCHIVE_BYTES);

      const actualSha = sha256File(archivePath);
      if (actualSha !== expectedSha) {
        throw new Error(
          `SHA-256 verification failed for ${archiveAsset.name}: expected ${expectedSha}, got ${actualSha}.`
        );
      }

      extractArchiveSafely(archivePath, archiveFormat, extractDir, this.platform);
      const bundleRoot = locateExtractedBundleRoot(extractDir);
      const validatedVersion = validateExtractedBundle(bundleRoot, targetVersion);

      if (this.store) {
        await stopKeepAliveDaemon({ store: this.store, timeoutMs: 2500 }).catch(() => {});
      }
      swapBundleWithRollback(bundleRoot, this.pluginRoot, validatedVersion, this.beforeEntryCopy);

      this.appliedVersion = validatedVersion;
      this.cachedCheck = {
        result: this.buildCheckResult(release, false, null),
        cachedAtMs: this.nowFn(),
        release,
      };

      return {
        updated: true,
        fromVersion: this.currentVersion,
        toVersion: validatedVersion,
        releaseTag: release.tag_name,
        releaseUrl: release.html_url ?? null,
        assetName: archiveAsset.name,
        sha256: actualSha,
        installDir: this.pluginRoot,
        previousInstallMode: modeInfo.installMode,
        restartRequired: true,
        appliedAt: new Date(this.nowFn()).toISOString(),
        message: `Updated agy-colab from v${this.currentVersion} to v${validatedVersion} (SHA-256 verified). Toggle agy-colab off/on in Antigravity Plugins Manager to load the new server.`,
      };
    } finally {
      removeEntrySafe(stagingDir);
    }
  }
}
