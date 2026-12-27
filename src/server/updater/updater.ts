import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import type { RaceManager } from '../colab/racer.js';
import { stopKeepAliveDaemon } from '../colab/keepalive-daemon.js';
import { stopTunnelDaemon } from '../colab/tunnel.js';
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

const NO_PROXY: ProxyRoutingConfig = {
  proxyEnabled: false,
  proxyUrl: '',
  proxyPool: [],
  proxyPoolStrategy: 'per_account',
};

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
  serverBuildId?: string;
  diskVersion?: string | null;
  diskBuildId?: string | null;
  hotReloadSupported?: boolean;
  pid?: number;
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
  hotReloadSupported?: boolean;
  hotReloadScheduled?: boolean;
}

export interface InstallModeInfo {
  installMode: PluginInstallMode;
  canAutoUpdate: boolean;
  autoUpdateBlockedReason: string | null;
}

export interface PluginUpdaterOptions {
  pluginRoot: string;
  currentVersion: string;
  serverBuildId?: string;
  hotReloadSupported?: boolean;
  onRequestHotReload?: (reason: string) => void;
  store?: PluginStore;
  racer?: RaceManager;
  repo?: string;
  apiBaseUrl?: string;
  webBaseUrl?: string;
  platform?: NodeJS.Platform;
  proxyPool?: ProxyPoolManager;
  fetchFn?: typeof undiciFetch;
  nowFn?: () => number;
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
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  return m
    ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ? m[4].split('.') : [] }
    : null;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const ca = cleanVersionString(a);
    const cb = cleanVersionString(b);
    return ca === cb ? 0 : ca > cb ? 1 : -1;
  }
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (!aPre.length && !bPre.length) return 0;
  if (!aPre.length) return 1;
  if (!bPre.length) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) > Number(bi) ? 1 : -1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai > bi ? 1 : -1;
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
    const baseName = path.posix.basename(m[2].trim().replace(/\\/g, '/'));
    if (baseName) out.set(baseName, m[1].toLowerCase());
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
  const list = Array.isArray(assets) ? assets : [];
  const checksumAsset = list.find((a) => typeof a?.name === 'string' && a.name.toLowerCase() === 'sha256sums.txt') ?? null;
  const zipAsset = list.find((a) => typeof a?.name === 'string' && /^agy-colab-v.+\.zip$/i.test(a.name.trim())) ?? null;
  const tarAsset = list.find((a) => typeof a?.name === 'string' && /^agy-colab-v.+\.tar\.gz$/i.test(a.name.trim())) ?? null;
  const ordered: Array<[GithubReleaseAsset | null, 'zip' | 'tar.gz']> =
    platform === 'win32'
      ? [
          [zipAsset, 'zip'],
          [tarAsset, 'tar.gz'],
        ]
      : [
          [tarAsset, 'tar.gz'],
          [zipAsset, 'zip'],
        ];
  for (const [asset, fmt] of ordered) {
    if (asset) return { archiveAsset: asset, archiveFormat: fmt, checksumAsset };
  }
  return { archiveAsset: null, archiveFormat: null, checksumAsset };
}

export function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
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
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'github.com' ||
    host === 'api.github.com' ||
    host.endsWith('.github.com') ||
    host.endsWith('.githubusercontent.com')
  );
}

function isAllowedRedirectUrl(rawUrl: string, allowLocalhost = false): boolean {
  try {
    const { protocol } = new URL(rawUrl);
    if (allowLocalhost && isLocalhostUrl(rawUrl)) return protocol === 'http:' || protocol === 'https:';
    return protocol === 'https:';
  } catch {
    return false;
  }
}

export function detectInstallMode(pluginRoot: string): InstallModeInfo {
  const resolved = path.resolve(pluginRoot);
  if (resolved === path.parse(resolved).root || resolved === path.resolve(os.homedir())) {
    return { installMode: 'unknown', canAutoUpdate: false, autoUpdateBlockedReason: 'Refusing unsafe plugin directory path.' };
  }
  if (fs.existsSync(path.join(resolved, '.git')) || fs.existsSync(path.join(resolved, 'src'))) {
    return {
      installMode: 'source-checkout',
      canAutoUpdate: false,
      autoUpdateBlockedReason: 'Running from a source repository checkout (.git or src/ detected). Update via git pull && npm run build.',
    };
  }
  if (!fs.existsSync(path.join(resolved, 'plugin.json'))) {
    return { installMode: 'unknown', canAutoUpdate: false, autoUpdateBlockedReason: 'Missing plugin.json in target directory.' };
  }
  try {
    if (fs.lstatSync(path.join(resolved, 'node_modules')).isSymbolicLink()) {
      return { installMode: 'dev-link', canAutoUpdate: true, autoUpdateBlockedReason: null };
    }
  } catch {
    // ignore missing node_modules
  }
  return { installMode: 'portable', canAutoUpdate: true, autoUpdateBlockedReason: null };
}

export function removeEntrySafe(targetPath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') return;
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

function validateArchiveEntryPath(rawEntry: string, extractDir: string): string {
  const entry = rawEntry.replace(/\r$/, '');
  if (!entry || entry.includes('\0')) throw new Error(`Unsafe archive entry: ${JSON.stringify(rawEntry)}`);
  if (/^[A-Za-z]:/.test(entry) || entry.startsWith('/') || entry.startsWith('\\')) {
    throw new Error(`Archive contains absolute path entry: ${entry}`);
  }
  const normalized = entry.replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) {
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
    for (const name of fs.readdirSync(cur)) {
      const full = path.join(cur, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error(`Archive contains forbidden symbolic link: ${path.relative(rootDir, full)}`);
      if (stat.isDirectory()) stack.push(full);
      else if (!stat.isFile()) throw new Error(`Archive contains unsupported file type: ${path.relative(rootDir, full)}`);
    }
  }
}

function inspectZipEntriesSafe(archivePath: string, extractDir: string): void {
  const buf = fs.readFileSync(archivePath);
  if (buf.length < 22) throw new Error('Invalid or truncated .zip archive.');
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minEocd; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) throw new Error('Invalid .zip archive: missing EOCD.');
  const total = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('Unsupported ZIP64 archive.');
  if (total === 0) throw new Error('Release .zip archive is empty.');
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocdPos) throw new Error('Corrupted .zip central directory bounds.');

  let pos = cdOffset;
  for (let idx = 0; idx < total; idx += 1) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Corrupted .zip central directory header.');
    }
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttr = buf.readUInt32LE(pos + 38);
    const nameEnd = pos + 46 + nameLen;
    if (nameEnd > cdEnd) throw new Error('Corrupted .zip entry name bounds.');
    const name = buf.subarray(pos + 46, nameEnd).toString('utf8');
    validateArchiveEntryPath(name, extractDir);
    if (((externalAttr >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`Archive contains forbidden symbolic link: ${name}`);
    }
    pos = nameEnd + extraLen + commentLen;
  }
}

function resolveTarCommand(): string {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const systemTar = path.join(systemRoot, 'System32', 'tar.exe');
    if (fs.existsSync(systemTar)) return systemTar;
  }
  return 'tar';
}

export function extractArchiveSafely(
  archivePath: string,
  archiveFormat: 'zip' | 'tar.gz',
  extractDir: string,
  platform: NodeJS.Platform = process.platform
): void {
  fs.mkdirSync(extractDir, { recursive: true });
  const maxBuffer = 20 * 1024 * 1024;

  if (archiveFormat === 'tar.gz') {
    const tarBin = resolveTarCommand();
    const entries = execFileSync(tarBin, ['-tzf', archivePath], { encoding: 'utf8', maxBuffer })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!entries.length) throw new Error('Release .tar.gz archive is empty.');
    for (const entry of entries) validateArchiveEntryPath(entry, extractDir);

    const verbose = execFileSync(tarBin, ['-tvzf', archivePath], { encoding: 'utf8', maxBuffer });
    for (const rawLine of verbose.split(/\r?\n/)) {
      const t = rawLine.trim();
      if (t && (t.startsWith('l') || t.startsWith('h'))) {
        throw new Error(`Archive contains forbidden link entry: ${t}`);
      }
    }
    execFileSync(tarBin, ['-xzf', archivePath, '-C', extractDir], { stdio: 'pipe', maxBuffer });
    assertNoSymlinksRecursive(extractDir);
    return;
  }

  inspectZipEntriesSafe(archivePath, extractDir);

  if (platform === 'win32') {
    const psScript = [
      '$ErrorActionPreference="Stop"',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      '$d=[System.IO.Path]::GetFullPath($env:AGY_ZIP_DST)',
      'if(-not $d.EndsWith([System.IO.Path]::DirectorySeparatorChar)){$d+=[System.IO.Path]::DirectorySeparatorChar}',
      '$z=[System.IO.Compression.ZipFile]::OpenRead($env:AGY_ZIP_SRC)',
      'try{if($z.Entries.Count -eq 0){throw "Empty zip"}foreach($e in $z.Entries){$n=$e.FullName;if($n -match "^[A-Za-z]:" -or $n.StartsWith("/") -or $n.StartsWith("\\")){throw "Absolute path: $n"}if(($n -split "[/\\\\]") -contains ".."){throw "Path traversal: $n"}$m=([System.BitConverter]::ToUInt32([System.BitConverter]::GetBytes([int32]$e.ExternalAttributes),0) -shr 16) -band 0xF000;if($m -eq 0xA000){throw "Forbidden symbolic link: $n"}$t=[System.IO.Path]::GetFullPath([System.IO.Path]::Combine($d,$n));if(-not $t.StartsWith($d,[System.StringComparison]::OrdinalIgnoreCase)){throw "Entry escapes dir: $n"}if($n.EndsWith("/") -or $n.EndsWith("\\")){[System.IO.Directory]::CreateDirectory($t)|Out-Null}else{$p=[System.IO.Path]::GetDirectoryName($t);if($p){[System.IO.Directory]::CreateDirectory($p)|Out-Null}[System.IO.Compression.ZipFileExtensions]::ExtractToFile($e,$t,$true)}}}finally{$z.Dispose()}',
    ].join('\n');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      env: { ...process.env, AGY_ZIP_SRC: archivePath, AGY_ZIP_DST: extractDir },
      stdio: 'pipe',
      maxBuffer: 10 * 1024 * 1024,
    });
    assertNoSymlinksRecursive(extractDir);
    return;
  }

  execFileSync('unzip', ['-q', '-o', archivePath, '-d', extractDir], { stdio: 'pipe', maxBuffer: 10 * 1024 * 1024 });
  assertNoSymlinksRecursive(extractDir);
}

export function locateExtractedBundleRoot(extractDir: string): string {
  if (fs.existsSync(path.join(extractDir, 'plugin.json'))) return extractDir;
  const preferred = path.join(extractDir, 'agy-colab');
  if (fs.existsSync(path.join(preferred, 'plugin.json'))) return preferred;
  const subdirs = fs.readdirSync(extractDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (subdirs.length === 1) {
    const candidate = path.join(extractDir, subdirs[0].name);
    if (fs.existsSync(path.join(candidate, 'plugin.json'))) return candidate;
  }
  throw new Error('Extracted archive missing valid agy-colab plugin.json.');
}

export function validateExtractedBundle(bundleDir: string, expectedVersion?: string | null): string {
  const pluginJsonPath = path.join(bundleDir, 'plugin.json');
  if (!fs.existsSync(pluginJsonPath)) throw new Error('Bundle missing plugin.json.');
  const plugin = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8')) as { name?: string; version?: string };
  if (plugin.name !== 'agy-colab') throw new Error(`Bundle name mismatch: "${String(plugin.name)}"`);
  const bundleVersion = cleanVersionString(String(plugin.version || ''));
  if (!parseSemver(bundleVersion)) throw new Error(`Invalid bundle SemVer: "${String(plugin.version)}"`);
  if (expectedVersion && cleanVersionString(expectedVersion) !== bundleVersion) {
    throw new Error(`Bundle version mismatch: expected ${cleanVersionString(expectedVersion)}, got ${bundleVersion}`);
  }

  const mcpConfigPath = path.join(bundleDir, 'mcp_config.json');
  if (!fs.existsSync(mcpConfigPath)) throw new Error('Bundle missing mcp_config.json.');
  const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')) as { mcpServers?: Record<string, { args?: string[] }> };
  const agyServer = mcpConfig.mcpServers?.['agy-colab'];
  if (!agyServer || !Array.isArray(agyServer.args) || !agyServer.args.includes('${PLUGIN_ROOT}/dist/server.mjs')) {
    throw new Error('Bundle mcp_config.json missing valid agy-colab entry.');
  }

  const checks: Array<[string[], number, number]> = [
    [['dist', 'server.mjs'], 100, 5 * 1024 * 1024],
    [['dist', 'ui', 'index.html'], 100, 10 * 1024 * 1024],
    [['assets', 'logo.svg'], 1, 512 * 1024],
    [['skills', 'colab-agent-workflow', 'SKILL.md'], 1, 512 * 1024],
  ];
  for (const [parts, minB, maxB] of checks) {
    const p = path.join(bundleDir, ...parts);
    if (!fs.existsSync(p)) throw new Error(`Bundle missing ${parts.join('/')}.`);
    const sz = fs.statSync(p).size;
    if (sz < minB || sz > maxB) throw new Error(`Bundle ${parts.join('/')} size out of bounds (${sz} B).`);
  }

  for (const pkgName of REQUIRED_RUNTIME_PACKAGES) {
    if (!fs.existsSync(path.join(bundleDir, 'node_modules', ...pkgName.split('/'), 'package.json'))) {
      throw new Error(`Bundle missing runtime dependency: ${pkgName}`);
    }
  }
  return bundleVersion;
}

export function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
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
    for (const entry of MANAGED_PLUGIN_ENTRIES) {
      const dstPath = path.join(targetDir, entry);
      let stat: fs.Stats;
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
        let isDirectory = entry === 'node_modules';
        try {
          isDirectory = fs.statSync(dstPath).isDirectory();
        } catch {
          // keep fallback
        }
        backups.push({ entry, existed: true, isSymlink: true, linkTarget, isDirectory });
      } else {
        fs.cpSync(dstPath, path.join(backupDir, entry), { recursive: true, force: true, verbatimSymlinks: true });
        backups.push({ entry, existed: true, isSymlink: false, isDirectory: stat.isDirectory() });
      }
    }

    try {
      for (const entry of MANAGED_PLUGIN_ENTRIES) {
        const srcPath = path.join(bundleDir, entry);
        if (!fs.existsSync(srcPath)) continue;
        beforeEntryCopy?.(entry);
        const dstPath = path.join(targetDir, entry);
        removeEntrySafe(dstPath);
        fs.cpSync(srcPath, dstPath, { recursive: true, force: true });
      }

      const installed = JSON.parse(fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (
        installed.name !== 'agy-colab' ||
        cleanVersionString(String(installed.version || '')) !== cleanVersionString(expectedVersion) ||
        !fs.existsSync(path.join(targetDir, 'dist', 'server.mjs')) ||
        !fs.existsSync(path.join(targetDir, 'dist', 'ui', 'index.html'))
      ) {
        throw new Error('Post-update verification failed.');
      }
    } catch (applyErr) {
      const rollbackErrors: string[] = [];
      for (const rec of backups) {
        const dstPath = path.join(targetDir, rec.entry);
        try {
          removeEntrySafe(dstPath);
          if (!rec.existed) continue;
          if (rec.isSymlink && rec.linkTarget) {
            const linkType = process.platform === 'win32' ? (rec.isDirectory ? 'junction' : 'file') : rec.isDirectory ? 'dir' : 'file';
            fs.symlinkSync(rec.linkTarget, dstPath, linkType);
          } else {
            fs.cpSync(path.join(backupDir, rec.entry), dstPath, { recursive: true, force: true, verbatimSymlinks: true });
          }
        } catch (rbErr) {
          rollbackErrors.push(`${rec.entry}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
        }
      }
      const baseMsg = applyErr instanceof Error ? applyErr.message : String(applyErr);
      throw new Error(
        rollbackErrors.length
          ? `Update failed (${baseMsg}); rollback errors: ${rollbackErrors.join('; ')}`
          : `Update failed and was cleanly rolled back: ${baseMsg}`
      );
    }
  } finally {
    removeEntrySafe(backupDir);
  }
}

export class PluginUpdater {
  private readonly pluginRoot: string;
  private readonly currentVersion: string;
  private readonly serverBuildId?: string;
  private readonly hotReloadSupported: boolean;
  private readonly onRequestHotReload?: (reason: string) => void;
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

  private cachedCheck: { result: UpdateCheckResult; cachedAtMs: number; release: GithubReleasePayload | null } | null = null;
  private appliedVersion: string | null = null;
  private inFlightApply: Promise<UpdateApplyResult> | null = null;

  constructor(options: PluginUpdaterOptions) {
    this.pluginRoot = path.resolve(options.pluginRoot);
    this.currentVersion = cleanVersionString(options.currentVersion);
    this.serverBuildId = options.serverBuildId;
    this.hotReloadSupported = Boolean(options.hotReloadSupported);
    this.onRequestHotReload = options.onRequestHotReload;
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

  getServerBuildId(): string | undefined {
    return this.serverBuildId;
  }

  isHotReloadSupported(): boolean {
    return this.hotReloadSupported;
  }

  requestHotReload(reason: string): boolean {
    if (!this.hotReloadSupported || !this.onRequestHotReload) return false;
    this.onRequestHotReload(reason);
    return true;
  }

  getDiskState(): { diskVersion: string | null; diskBuildId: string | null } {
    let diskVersion: string | null = null;
    let diskBuildId: string | null = null;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.pluginRoot, 'plugin.json'), 'utf8')) as { version?: unknown };
      if (typeof raw?.version === 'string' && raw.version.trim()) {
        diskVersion = cleanVersionString(raw.version);
      }
    } catch {
      // ignore missing/unreadable plugin.json
    }
    try {
      diskBuildId = fs.statSync(path.join(this.pluginRoot, 'dist', 'server.mjs')).mtimeMs.toString(36);
    } catch {
      // ignore missing dist/server.mjs
    }
    return { diskVersion, diskBuildId };
  }

  private async resolveProxyConfig(targetUrl: string): Promise<ProxyRoutingConfig> {
    if (isLocalhostUrl(targetUrl)) return NO_PROXY;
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
        return { proxyEnabled: true, proxyUrl: check.normalized, proxyPool: [], proxyPoolStrategy: 'per_account' };
      }
    }
    return NO_PROXY;
  }

  private async fetchWithRedirects<T>(
    initialUrl: string,
    opts: {
      timeoutMs: number;
      accept: string;
      checkAlternate?: boolean;
      onError?: () => void;
      onResponse: (resp: Awaited<ReturnType<typeof undiciFetch>>) => Promise<T>;
    }
  ): Promise<T> {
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
          const timeoutId = setTimeout(() => controller.abort(), opts.timeoutMs);
          try {
            const init: UndiciRequestInit = {
              method: 'GET',
              redirect: 'manual',
              signal: controller.signal,
              headers: { 'User-Agent': `agy-colab/${this.currentVersion}`, Accept: opts.accept },
              ...(selected && !isLocalhostUrl(currentUrl) ? { dispatcher: selected.dispatcher } : {}),
            };
            const resp = await this.fetchFn(currentUrl, init);
            if (resp.status >= 300 && resp.status < 400) {
              const loc = resp.headers.get('location');
              await resp.body?.cancel().catch(() => {});
              if (!loc) throw new Error(`HTTP ${resp.status} redirect missing Location.`);
              const nextUrl = new URL(loc, currentUrl).href;
              if (!isAllowedRedirectUrl(nextUrl, this.allowLocalhost)) {
                throw new Error(`Blocked insecure redirect: ${scrubProxyCredentialsFromText(nextUrl)}`);
              }
              currentUrl = nextUrl;
              continue;
            }
            if (!resp.ok) {
              await resp.body?.cancel().catch(() => {});
              throw new Error(`HTTP ${resp.status} (${resp.statusText || 'error'})`);
            }
            const out = await opts.onResponse(resp);
            if (selected) this.proxyPool.recordSuccess(selected.node.id, 0);
            return out;
          } finally {
            clearTimeout(timeoutId);
          }
        }
        throw new Error('Too many HTTP redirects.');
      } catch (err) {
        opts.onError?.();
        if (selected) excludedNodeIds.add(selected.node.id);
        const canRetry =
          attempt + 1 < maxAttempts &&
          selected &&
          (!opts.checkAlternate || this.proxyPool.hasHealthyAlternate(proxyConfig, excludedNodeIds));
        if (canRetry && selected) {
          if (!opts.checkAlternate) {
            this.proxyPool.recordFailure(selected.node.id, err instanceof Error ? err.message : String(err));
          }
          continue;
        }
        throw new Error(
          scrubProxyCredentialsFromText(
            opts.checkAlternate && err instanceof Error ? err.message : formatReadableNetworkError(err)
          )
        );
      }
    }
    throw new Error('Request failed after proxy failover.');
  }

  private fetchTextWithRedirects(initialUrl: string, maxBytes = 256 * 1024): Promise<string> {
    return this.fetchWithRedirects(initialUrl, {
      timeoutMs: 15_000,
      accept: 'text/plain, */*',
      onResponse: async (resp) => {
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > maxBytes) throw new Error(`Response exceeds safety limit (${buf.length} > ${maxBytes} B).`);
        return buf.toString('utf8');
      },
    });
  }

  private async fetchReleaseMetadataViaWebFallback(targetTag?: string): Promise<GithubReleasePayload> {
    let tagName = targetTag?.trim() || '';
    if (!tagName) {
      const latestWebUrl = `${this.webBaseUrl}/${this.repo}/releases/latest`;
      if (!isAllowedDownloadUrl(latestWebUrl, this.allowLocalhost)) {
        throw new Error(`Blocked untrusted URL: ${scrubProxyCredentialsFromText(latestWebUrl)}`);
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
          headers: { 'User-Agent': `agy-colab/${this.currentVersion}` },
          ...(selected && !isLocalhostUrl(latestWebUrl) ? { dispatcher: selected.dispatcher } : {}),
        });
        const loc = resp.headers.get('location');
        await resp.body?.cancel().catch(() => {});
        if (resp.status < 300 || resp.status >= 400 || !loc) {
          throw new Error(`GitHub API rate limit and web fallback returned HTTP ${resp.status}.`);
        }
        const resolvedLoc = new URL(loc, latestWebUrl).href;
        if (!isAllowedDownloadUrl(resolvedLoc, this.allowLocalhost)) {
          throw new Error(`Blocked untrusted redirect: ${scrubProxyCredentialsFromText(resolvedLoc)}`);
        }
        const tagMatch = resolvedLoc.match(/\/releases\/tag\/([^/?#]+)$/);
        if (!tagMatch) throw new Error('Unable to parse release tag from GitHub redirect.');
        tagName = decodeURIComponent(tagMatch[1]);
      } finally {
        clearTimeout(timeoutId);
      }
    }

    const encodedTag = encodeURIComponent(tagName);
    const sumsUrl = `${this.webBaseUrl}/${this.repo}/releases/download/${encodedTag}/SHA256SUMS.txt`;
    const sumsText = await this.fetchTextWithRedirects(sumsUrl, 256 * 1024);
    const sums = parseSha256Sums(sumsText);
    if (sums.size === 0) throw new Error(`Release ${tagName} SHA256SUMS.txt had no valid entries.`);

    const assets: GithubReleaseAsset[] = [];
    for (const [fileName, sha] of sums.entries()) {
      assets.push({
        name: fileName,
        browser_download_url: `${this.webBaseUrl}/${this.repo}/releases/download/${encodedTag}/${encodeURIComponent(fileName)}`,
        size: 0,
        digest: `sha256:${sha}`,
      });
    }
    assets.push({ name: 'SHA256SUMS.txt', browser_download_url: sumsUrl, size: Buffer.byteLength(sumsText, 'utf8') });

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
    const ghToken = (process.env.AGY_COLAB_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
    if (ghToken && this.apiBaseUrl === DEFAULT_GITHUB_API_BASE) headers.Authorization = `Bearer ${ghToken}`;

    const res = await httpRequest(url, {
      method: 'GET',
      timeoutMs: 12000,
      retries: 1,
      proxyConfig: await this.resolveProxyConfig(url),
      proxyPool: this.proxyPool,
      fetchFn: this.fetchFn,
      headers,
    });
    if (res.status === 404) throw new Error(cleanTag ? `Release "${cleanTag}" not found.` : `No release found in ${this.repo}.`);
    if (res.status === 403 || res.status === 429) return this.fetchReleaseMetadataViaWebFallback(cleanTag);
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status} (${res.statusText || 'error'}).`);
    const parsed = JSON.parse(res.text) as GithubReleasePayload;
    if (!parsed || typeof parsed.tag_name !== 'string' || !parsed.tag_name.trim()) {
      throw new Error('Invalid GitHub Release response (missing tag_name).');
    }
    return parsed;
  }

  private downloadBinaryToFile(initialUrl: string, destPath: string, maxBytes = MAX_ARCHIVE_BYTES): Promise<number> {
    return this.fetchWithRedirects(initialUrl, {
      timeoutMs: 90_000,
      accept: 'application/octet-stream',
      checkAlternate: true,
      onError: () => removeEntrySafe(destPath),
      onResponse: async (resp) => {
        const declared = Number(resp.headers.get('content-length') || '');
        if (Number.isFinite(declared) && declared > maxBytes) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`Archive exceeds safety limit (${declared} > ${maxBytes} B).`);
        }
        if (!resp.body) {
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf.length > maxBytes) throw new Error(`Archive exceeds safety limit (${buf.length} B).`);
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
            if (totalBytes > maxBytes) throw new Error(`Archive exceeds safety limit (> ${maxBytes} B).`);
            fs.writeFileSync(fd, value);
          }
        } finally {
          fs.closeSync(fd);
        }
        return totalBytes;
      },
    });
  }

  private async fetchChecksumMap(checksumAsset: GithubReleaseAsset): Promise<Map<string, string>> {
    if (!isAllowedDownloadUrl(checksumAsset.browser_download_url, this.allowLocalhost)) {
      throw new Error('Blocked untrusted SHA256SUMS.txt URL.');
    }
    const tmpFile = path.join(os.tmpdir(), `agy-colab-sums-${crypto.randomUUID()}.txt`);
    try {
      await this.downloadBinaryToFile(checksumAsset.browser_download_url, tmpFile, 256 * 1024);
      const map = parseSha256Sums(fs.readFileSync(tmpFile, 'utf8'));
      if (map.size === 0) throw new Error('SHA256SUMS.txt contained no valid SHA-256 entries.');
      return map;
    } finally {
      removeEntrySafe(tmpFile);
    }
  }

  private buildCheckResult(release: GithubReleasePayload | null, fromCache: boolean, error: string | null = null): UpdateCheckResult {
    const modeInfo = detectInstallMode(this.pluginRoot);
    const { diskVersion, diskBuildId } = this.getDiskState();
    const versionDrifted = Boolean(diskVersion && diskVersion !== this.currentVersion);
    const buildDrifted = Boolean(
      this.serverBuildId &&
        diskBuildId &&
        diskBuildId !== this.serverBuildId &&
        modeInfo.installMode === 'portable'
    );
    const restartRequired = Boolean(this.appliedVersion || versionDrifted || buildDrifted);
    const appliedVersion = restartRequired ? this.appliedVersion || diskVersion || this.currentVersion : null;
    const effectiveInstalled = appliedVersion || this.currentVersion;
    const latestVersion = release ? cleanVersionString(release.tag_name) : null;
    const updateAvailable = latestVersion !== null && compareSemver(latestVersion, effectiveInstalled) > 0;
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
        ? 'Release lacks a compatible agy-colab archive asset.'
        : 'Release is missing SHA256SUMS.txt.';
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
      appliedVersion,
      restartRequired,
      checkedAt: new Date(this.nowFn()).toISOString(),
      fromCache,
      error,
      ...(this.serverBuildId !== undefined ? { serverBuildId: this.serverBuildId } : {}),
      diskVersion,
      diskBuildId,
      hotReloadSupported: this.hotReloadSupported,
      pid: process.pid,
    };
  }

  async checkForUpdate(options?: { force?: boolean }): Promise<UpdateCheckResult> {
    const now = this.nowFn();
    if (!options?.force && this.cachedCheck && now - this.cachedCheck.cachedAtMs < UPDATE_CHECK_TTL_MS) {
      return this.buildCheckResult(this.cachedCheck.release, true, null);
    }
    try {
      const release = await this.fetchReleaseMetadata();
      const result = this.buildCheckResult(release, false, null);
      this.cachedCheck = { result, cachedAtMs: now, release };
      return result;
    } catch (err) {
      return this.buildCheckResult(
        null,
        false,
        scrubProxyCredentialsFromText(err instanceof Error ? err.message : String(err || 'Update check error'))
      );
    }
  }

  async applyUpdate(options?: { targetTag?: string; force?: boolean }): Promise<UpdateApplyResult> {
    if (this.inFlightApply) throw new Error('Another plugin update is already in progress.');
    const job = this.runApplyUpdate(options).finally(() => {
      this.inFlightApply = null;
    });
    this.inFlightApply = job;
    return job;
  }

  private async runApplyUpdate(options?: { targetTag?: string; force?: boolean }): Promise<UpdateApplyResult> {
    const modeInfo = detectInstallMode(this.pluginRoot);
    if (!modeInfo.canAutoUpdate) {
      throw new Error(modeInfo.autoUpdateBlockedReason || 'Auto-update blocked for this install mode.');
    }
    if (this.racer?.isRunning()) {
      throw new Error('Cannot apply plugin update while an emergency GPU race is running. Stop the race first.');
    }

    const force = Boolean(options?.force);
    const release = await this.fetchReleaseMetadata(options?.targetTag?.trim() || undefined);
    const targetVersion = cleanVersionString(release.tag_name);
    const effectiveInstalled = this.appliedVersion || this.currentVersion;
    if (!force && compareSemver(targetVersion, effectiveInstalled) <= 0) {
      throw new Error(`Already at v${effectiveInstalled} (target ${release.tag_name}). Pass force=true to reinstall.`);
    }

    const { archiveAsset, archiveFormat, checksumAsset } = selectReleaseAsset(release.assets || [], this.platform);
    if (!archiveAsset || !archiveFormat) {
      throw new Error(`Release ${release.tag_name} has no compatible archive for ${this.platform}.`);
    }
    if (!checksumAsset) {
      throw new Error(`Release ${release.tag_name} is missing SHA256SUMS.txt (fail-closed).`);
    }

    const expectedSha = (await this.fetchChecksumMap(checksumAsset)).get(archiveAsset.name);
    if (!expectedSha) {
      throw new Error(`SHA256SUMS.txt missing checksum for ${archiveAsset.name}.`);
    }
    if (typeof archiveAsset.digest === 'string' && archiveAsset.digest.startsWith('sha256:')) {
      const apiDigest = archiveAsset.digest.slice(7).trim().toLowerCase();
      if (apiDigest && apiDigest !== expectedSha) {
        throw new Error(`Checksum mismatch between asset digest and SHA256SUMS.txt for ${archiveAsset.name}.`);
      }
    }

    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-update-'));
    try {
      const archivePath = path.join(stagingDir, archiveAsset.name);
      const extractDir = path.join(stagingDir, 'extracted');
      await this.downloadBinaryToFile(archiveAsset.browser_download_url, archivePath, MAX_ARCHIVE_BYTES);

      const actualSha = sha256File(archivePath);
      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 verification failed for ${archiveAsset.name}: expected ${expectedSha}, got ${actualSha}.`);
      }

      extractArchiveSafely(archivePath, archiveFormat, extractDir, this.platform);
      const bundleRoot = locateExtractedBundleRoot(extractDir);
      const validatedVersion = validateExtractedBundle(bundleRoot, targetVersion);

      if (this.store) {
        await stopKeepAliveDaemon({ store: this.store, timeoutMs: 2500 }).catch(() => {});
        await stopTunnelDaemon({ store: this.store, timeoutMs: 2500 }).catch(() => {});
      }
      swapBundleWithRollback(bundleRoot, this.pluginRoot, validatedVersion, this.beforeEntryCopy);

      this.appliedVersion = validatedVersion;
      this.cachedCheck = { result: this.buildCheckResult(release, false, null), cachedAtMs: this.nowFn(), release };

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
        hotReloadSupported: this.hotReloadSupported,
        hotReloadScheduled: false,
        message: `Updated agy-colab from v${this.currentVersion} to v${validatedVersion} (SHA-256 verified). Toggle agy-colab off/on in Antigravity Plugins Manager to load the new server.`,
      };
    } finally {
      removeEntrySafe(stagingDir);
    }
  }
}
