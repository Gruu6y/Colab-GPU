import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import esbuild from 'esbuild';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let sharedTmpBuild = '';
let updaterMod = null;

async function loadUpdaterModule() {
  if (updaterMod) return updaterMod;
  sharedTmpBuild = fs.mkdtempSync(path.join(__dirname, '.tmp-updater-build-'));
  const outfile = path.join(sharedTmpBuild, 'updater.mjs');
  esbuild.buildSync({
    entryPoints: [path.join(repoRoot, 'src', 'server', 'updater', 'updater.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outfile,
  });
  updaterMod = await import(pathToFileURL(outfile).href);
  return updaterMod;
}

test.after(() => {
  if (sharedTmpBuild) {
    fs.rmSync(sharedTmpBuild, { recursive: true, force: true });
    sharedTmpBuild = '';
  }
});

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeFakePluginTree(dir, version, extraMarker = 'v-marker') {
  fs.mkdirSync(path.join(dir, 'dist', 'ui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'skills', 'colab-agent-workflow'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ name: 'agy-colab', displayName: 'Colab GPU', version, logo: 'assets/logo.svg' }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'mcp_config.json'),
    JSON.stringify(
      {
        mcpServers: {
          'agy-colab': {
            command: 'node',
            args: ['${PLUGIN_ROOT}/dist/server.mjs'],
            env: { AGY_COLAB_DATA_DIR: '${PLUGIN_DATA}' },
          },
        },
      },
      null,
      2
    ),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'dist', 'server.mjs'),
    `// fake server ${version} ${extraMarker}\nexport const VERSION = ${JSON.stringify(version)};\n${' '.repeat(120)}\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'dist', 'ui', 'index.html'),
    `<!doctype html><html><head><title>${version}</title></head><body><div id="root">${extraMarker}</div>${' '.repeat(120)}</body></html>`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'assets', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'skills', 'colab-agent-workflow', 'SKILL.md'),
    '---\nname: colab-agent-workflow\n---\n',
    'utf8'
  );
  for (const pkg of ['@modelcontextprotocol/sdk', '@modelcontextprotocol/ext-apps', 'undici', 'zod']) {
    const pkgDir = path.join(dir, 'node_modules', ...pkg.split('/'));
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: pkg, version: '1.0.0' }),
      'utf8'
    );
  }
}

function buildReleaseArchives(bundleParentDir, version, outDir) {
  const stageDir = path.join(bundleParentDir, 'agy-colab');
  const tarName = `agy-colab-v${version}.tar.gz`;
  const zipName = `agy-colab-v${version}.zip`;
  const tarPath = path.join(outDir, tarName);
  const zipPath = path.join(outDir, zipName);

  const tarBin =
    process.platform === 'win32' &&
    fs.existsSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'))
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
  execFileSync(tarBin, ['-czf', tarPath, '-C', bundleParentDir, 'agy-colab'], { stdio: 'pipe' });

  if (process.platform === 'win32') {
    const escapedSrc = stageDir.replace(/'/g, "''");
    const escapedOut = zipPath.replace(/'/g, "''");
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${escapedSrc}', '${escapedOut}', [System.IO.Compression.CompressionLevel]::Optimal, $true)`,
      ],
      { stdio: 'pipe' }
    );
  } else {
    execFileSync('zip', ['-rq', zipPath, 'agy-colab'], { cwd: bundleParentDir, stdio: 'pipe' });
  }

  const tarBuf = fs.readFileSync(tarPath);
  const zipBuf = fs.readFileSync(zipPath);
  const tarSha = sha256(tarBuf);
  const zipSha = sha256(zipBuf);
  const sumsText = `${zipSha}  ${zipName}\n${tarSha}  ${tarName}\n`;

  return { tarName, zipName, tarBuf, zipBuf, tarSha, zipSha, sumsText };
}

/**
 * Create a minimal uncompressed (store) ZIP buffer in pure JS for Zip-Slip testing across all OSes.
 */
function createRawZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content, externalAttributes = 0, versionMadeBy = 20 } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = zlib.crc32(dataBuf) >>> 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(versionMadeBy, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(externalAttributes >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

test('Updater helpers: compareSemver, parseSha256Sums, selectReleaseAsset, and download URL allowlist', async () => {
  const mod = await loadUpdaterModule();
  const { compareSemver, parseSha256Sums, selectReleaseAsset, isAllowedDownloadUrl } = mod;

  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('v1.1.0', '1.1.0'), 0);
  assert.equal(compareSemver('1.1.0', '1.0.9'), 1);
  assert.equal(compareSemver('1.10.0', '1.2.0'), 1);
  assert.equal(compareSemver('1.1.0-beta.1', '1.1.0'), -1);
  assert.equal(compareSemver('1.1.0-beta.2', '1.1.0-beta.1'), 1);
  assert.equal(compareSemver('2.0.0', '1.99.99'), 1);

  const hashA = 'a'.repeat(64);
  const hashB = 'B'.repeat(64);
  const parsed = parseSha256Sums(`${hashA}  agy-colab-v1.2.0.zip\n${hashB} *release/agy-colab-v1.2.0.tar.gz\n`);
  assert.equal(parsed.get('agy-colab-v1.2.0.zip'), hashA);
  assert.equal(parsed.get('agy-colab-v1.2.0.tar.gz'), 'b'.repeat(64));

  const assets = [
    { name: 'agy-colab-v1.2.0.zip', browser_download_url: 'https://github.com/a/b/zip', size: 100 },
    { name: 'agy-colab-v1.2.0.tar.gz', browser_download_url: 'https://github.com/a/b/tar', size: 90 },
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/a/b/sums', size: 10 },
  ];
  assert.equal(selectReleaseAsset(assets, 'win32').archiveFormat, 'zip');
  assert.equal(selectReleaseAsset(assets, 'linux').archiveFormat, 'tar.gz');
  assert.equal(selectReleaseAsset(assets, 'darwin').archiveFormat, 'tar.gz');

  assert.equal(isAllowedDownloadUrl('https://github.com/Gruu6y/Colab-GPU/releases/download/v1.1.0/a.zip', false), true);
  assert.equal(isAllowedDownloadUrl('https://objects.githubusercontent.com/file.zip', false), true);
  assert.equal(isAllowedDownloadUrl('http://github.com/Gruu6y/Colab-GPU/a.zip', false), false);
  assert.equal(isAllowedDownloadUrl('https://evil.example.com/a.zip', false), false);
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:9999/a.zip', false), false);
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:9999/a.zip', true), true);
});

test('PluginUpdater end-to-end: check caching, junction-safe apply, fail-closed SHA-256, Zip-Slip, guardrails & rollback', async () => {
  const mod = await loadUpdaterModule();
  const {
    PluginUpdater,
    UPDATE_CHECK_TTL_MS,
    detectInstallMode,
    extractArchiveSafely,
    removeEntrySafe,
  } = mod;
  assert.equal(UPDATE_CHECK_TTL_MS, 6 * 60 * 60 * 1000, 'UPDATE_CHECK_TTL_MS must be 6 hours');

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-updater-test-'));
  const bundleStageParent = path.join(workDir, 'stage-1.2.0');
  const archivesDir = path.join(workDir, 'archives');
  fs.mkdirSync(archivesDir, { recursive: true });
  writeFakePluginTree(path.join(bundleStageParent, 'agy-colab'), '1.2.0', 'release-1.2.0-body');
  const archives = buildReleaseArchives(bundleStageParent, '1.2.0', archivesDir);

  let mode = 'normal'; // 'normal' | 'bad-sha' | 'no-sums' | 'error' | 'rate-limit'
  let latestCalls = 0;

  const server = http.createServer((req, res) => {
    const urlPath = req.url || '/';
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    if (urlPath === '/repos/Gruu6y/Colab-GPU/releases/latest') {
      latestCalls += 1;
      if (mode === 'rate-limit') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'API rate limit exceeded for test IP' }));
        return;
      }
      if (mode === 'error') {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Upstream error');
        return;
      }
      const assets = [
        {
          name: archives.zipName,
          browser_download_url: `${baseUrl}/dl/${archives.zipName}`,
          size: archives.zipBuf.length,
        },
        {
          name: archives.tarName,
          browser_download_url: `${baseUrl}/dl/${archives.tarName}`,
          size: archives.tarBuf.length,
        },
      ];
      if (mode !== 'no-sums') {
        assets.push({
          name: 'SHA256SUMS.txt',
          browser_download_url: `${baseUrl}/dl/SHA256SUMS.txt`,
          size: Buffer.byteLength(archives.sumsText, 'utf8'),
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v1.2.0',
          name: 'Colab GPU v1.2.0',
          html_url: 'https://github.com/Gruu6y/Colab-GPU/releases/tag/v1.2.0',
          published_at: '2026-12-03T00:00:00Z',
          body: 'Release notes for 1.2.0',
          assets,
        })
      );
      return;
    }

    if (urlPath === '/Gruu6y/Colab-GPU/releases/latest') {
      res.writeHead(302, { Location: `${baseUrl}/Gruu6y/Colab-GPU/releases/tag/v1.2.0` });
      res.end();
      return;
    }
    if (urlPath === '/Gruu6y/Colab-GPU/releases/download/v1.2.0/SHA256SUMS.txt' || urlPath === '/dl/SHA256SUMS.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      if (mode === 'bad-sha') {
        res.end(`${'0'.repeat(64)}  ${archives.zipName}\n${'0'.repeat(64)}  ${archives.tarName}\n`);
      } else {
        res.end(archives.sumsText);
      }
      return;
    }

    if (urlPath === `/dl/${archives.zipName}` || urlPath === `/Gruu6y/Colab-GPU/releases/download/v1.2.0/${archives.zipName}`) {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(archives.zipBuf);
      return;
    }
    if (urlPath === `/dl/${archives.tarName}` || urlPath === `/Gruu6y/Colab-GPU/releases/download/v1.2.0/${archives.tarName}`) {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      res.end(archives.tarBuf);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Source checkout detection must block auto-update
    const sourceCheckoutDir = path.join(workDir, 'fake-src-repo');
    writeFakePluginTree(sourceCheckoutDir, '1.0.0');
    fs.mkdirSync(path.join(sourceCheckoutDir, 'src'), { recursive: true });
    const srcMode = detectInstallMode(sourceCheckoutDir);
    assert.equal(srcMode.installMode, 'source-checkout');
    assert.equal(srcMode.canAutoUpdate, false);

    const srcUpdater = new PluginUpdater({
      pluginRoot: sourceCheckoutDir,
      currentVersion: '1.0.0',
      apiBaseUrl,
    });
    await assert.rejects(() => srcUpdater.applyUpdate(), /source repository checkout/i);

    // 2. Installed plugin with symlink/junction node_modules pointing to external dir with sentinel file
    const externalDepsDir = path.join(workDir, 'external-dev-node-modules');
    fs.mkdirSync(externalDepsDir, { recursive: true });
    const sentinelFile = path.join(externalDepsDir, 'DO_NOT_DELETE.txt');
    fs.writeFileSync(sentinelFile, 'keep-me-intact', 'utf8');

    const installedDir = path.join(workDir, 'installed-agy-colab');
    writeFakePluginTree(installedDir, '1.0.0', 'initial-1.0.0');
    removeEntrySafe(path.join(installedDir, 'node_modules'));
    fs.symlinkSync(
      externalDepsDir,
      path.join(installedDir, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    assert.equal(detectInstallMode(installedDir).installMode, 'dev-link');

    // 3. Check caching & force refresh
    let fakeNow = Date.parse('2026-12-03T01:00:00.000Z');
    const updater = new PluginUpdater({
      pluginRoot: installedDir,
      currentVersion: '1.0.0',
      apiBaseUrl,
      nowFn: () => fakeNow,
    });

    const c1 = await updater.checkForUpdate({ force: false });
    assert.equal(c1.updateAvailable, true);
    assert.equal(c1.latestVersion, '1.2.0');
    assert.equal(c1.installMode, 'dev-link');
    assert.equal(c1.canAutoUpdate, true);
    assert.equal(c1.fromCache, false);
    assert.equal(latestCalls, 1);

    const c2 = await updater.checkForUpdate({ force: false });
    assert.equal(c2.fromCache, true);
    assert.equal(latestCalls, 1, 'second check within 6h TTL must use cache');

    // Advancing 5h 59m still stays within 6h TTL cache
    fakeNow += 5 * 60 * 60 * 1000 + 59 * 60 * 1000;
    const c2b = await updater.checkForUpdate({ force: false });
    assert.equal(c2b.fromCache, true);
    assert.equal(latestCalls, 1, 'check at 5h 59m must still hit 6h cache');

    // Advancing past 6h TTL triggers a fresh GitHub check
    fakeNow += 2 * 60 * 1000;
    const c2c = await updater.checkForUpdate({ force: false });
    assert.equal(c2c.fromCache, false);
    assert.equal(latestCalls, 2, 'check after 6h TTL expiry must fetch fresh release metadata');

    const c3 = await updater.checkForUpdate({ force: true });
    assert.equal(c3.fromCache, false);
    assert.equal(latestCalls, 3, 'force=true must bypass 6h cache');

    // 4. Active race running must block applyUpdate
    const racingUpdater = new PluginUpdater({
      pluginRoot: installedDir,
      currentVersion: '1.0.0',
      apiBaseUrl,
      racer: { isRunning: () => true },
    });
    await assert.rejects(() => racingUpdater.applyUpdate(), /race is running/i);

    // 5. Missing SHA256SUMS.txt -> fail-closed
    mode = 'no-sums';
    await assert.rejects(() => updater.applyUpdate(), /missing SHA256SUMS\.txt/i);
    assert.equal(JSON.parse(fs.readFileSync(path.join(installedDir, 'plugin.json'), 'utf8')).version, '1.0.0');

    // 6. SHA-256 mismatch -> fail-closed
    mode = 'bad-sha';
    await assert.rejects(() => updater.applyUpdate(), /SHA-256 verification failed/i);
    assert.equal(JSON.parse(fs.readFileSync(path.join(installedDir, 'plugin.json'), 'utf8')).version, '1.0.0');

    // 7. Mid-apply failure -> automatic rollback restores plugin.json AND junction symlink cleanly!
    mode = 'normal';
    const failingUpdater = new PluginUpdater({
      pluginRoot: installedDir,
      currentVersion: '1.0.0',
      apiBaseUrl,
      beforeEntryCopy: (entry) => {
        if (entry === 'dist') {
          throw new Error('Simulated disk error mid-apply');
        }
      },
    });
    await assert.rejects(() => failingUpdater.applyUpdate(), /cleanly rolled back/i);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(installedDir, 'plugin.json'), 'utf8')).version,
      '1.0.0',
      'rollback must restore original plugin.json'
    );
    assert.equal(
      fs.lstatSync(path.join(installedDir, 'node_modules')).isSymbolicLink(),
      true,
      'rollback must restore original symlink/junction'
    );
    assert.equal(
      fs.readFileSync(sentinelFile, 'utf8'),
      'keep-me-intact',
      'rollback must never delete external junction target contents'
    );

    // 8. Successful verified applyUpdate upgrades dev-link -> portable WITHOUT touching junction target!
    const applied = await updater.applyUpdate();
    assert.equal(applied.updated, true);
    assert.equal(applied.fromVersion, '1.0.0');
    assert.equal(applied.toVersion, '1.2.0');
    assert.equal(applied.previousInstallMode, 'dev-link');
    assert.equal(applied.restartRequired, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(installedDir, 'plugin.json'), 'utf8')).version, '1.2.0');
    assert.ok(fs.readFileSync(path.join(installedDir, 'dist', 'server.mjs'), 'utf8').includes('release-1.2.0-body'));
    assert.equal(
      fs.lstatSync(path.join(installedDir, 'node_modules')).isSymbolicLink(),
      false,
      'upgraded portable install must have self-contained node_modules directory'
    );
    assert.equal(
      fs.readFileSync(sentinelFile, 'utf8'),
      'keep-me-intact',
      'CRITICAL: replacing junction node_modules must NEVER delete external target files!'
    );

    // Subsequent check reports restartRequired, diskVersion & updateAvailable=false
    const postCheck = await updater.checkForUpdate({ force: true });
    assert.equal(postCheck.appliedVersion, '1.2.0');
    assert.equal(postCheck.diskVersion, '1.2.0');
    assert.equal(typeof postCheck.diskBuildId, 'string');
    assert.equal(postCheck.hotReloadSupported, false);
    assert.equal(postCheck.pid, process.pid);
    assert.equal(postCheck.restartRequired, true);
    assert.equal(postCheck.updateAvailable, false);
    assert.equal(postCheck.installMode, 'portable');

    // 8b. External CLI disk-drift detection (version drift & portable build-id drift)
    const driftDir = path.join(workDir, 'drift-installed-agy-colab');
    writeFakePluginTree(driftDir, '1.2.0', 'drift-initial');
    const initialDriftBuildId = fs.statSync(path.join(driftDir, 'dist', 'server.mjs')).mtimeMs.toString(36);
    const driftUpdater = new PluginUpdater({
      pluginRoot: driftDir,
      currentVersion: '1.2.0',
      serverBuildId: initialDriftBuildId,
      hotReloadSupported: true,
      apiBaseUrl,
      nowFn: () => fakeNow,
    });
    const driftClean = await driftUpdater.checkForUpdate({ force: true });
    assert.equal(driftClean.restartRequired, false);
    assert.equal(driftClean.diskVersion, '1.2.0');
    assert.equal(driftClean.diskBuildId, initialDriftBuildId);
    assert.equal(driftClean.hotReloadSupported, true);

    // Touching dist/server.mjs in portable mode triggers build-id drift even without plugin.json change
    const futureBuildDate = new Date(Date.now() + 10_000);
    fs.utimesSync(path.join(driftDir, 'dist', 'server.mjs'), futureBuildDate, futureBuildDate);
    const driftBuildCheck = await driftUpdater.checkForUpdate({ force: false });
    assert.equal(driftBuildCheck.restartRequired, true);
    assert.notEqual(driftBuildCheck.diskBuildId, initialDriftBuildId);

    // Updating plugin.json version on disk surfaces diskVersion & appliedVersion immediately
    const driftManifest = JSON.parse(fs.readFileSync(path.join(driftDir, 'plugin.json'), 'utf8'));
    fs.writeFileSync(
      path.join(driftDir, 'plugin.json'),
      JSON.stringify({ ...driftManifest, version: '1.2.1' }, null, 2),
      'utf8'
    );
    const driftVersionCheck = await driftUpdater.checkForUpdate({ force: false });
    assert.equal(driftVersionCheck.restartRequired, true);
    assert.equal(driftVersionCheck.diskVersion, '1.2.1');
    assert.equal(driftVersionCheck.appliedVersion, '1.2.1');

    // 9. Zip-Slip protection test (cross-platform pure-JS ZIP with ../escape.txt)
    const evilZipPath = path.join(workDir, 'evil-slip.zip');
    const evilZipBuf = createRawZipBuffer([
      { name: 'agy-colab/plugin.json', content: '{}' },
      { name: '../escaped-pwn.txt', content: 'bad' },
    ]);
    fs.writeFileSync(evilZipPath, evilZipBuf);
    const evilExtractDir = path.join(workDir, 'evil-extract');
    assert.throws(
      () => extractArchiveSafely(evilZipPath, 'zip', evilExtractDir, process.platform),
      /traversal|escapes/i
    );
    assert.equal(fs.existsSync(path.join(workDir, 'escaped-pwn.txt')), false);

    // 9b. Linux-packaged ZIP entries with high-bit Unix ExternalAttributes (e.g. 0x81a40000 = signed Int32 -2119958528)
    const cliMod = await import(pathToFileURL(path.join(repoRoot, 'scripts', 'update-plugin.mjs')).href);
    const unixRegularZipPath = path.join(workDir, 'unix-regular.zip');
    fs.writeFileSync(
      unixRegularZipPath,
      createRawZipBuffer([
        {
          name: 'agy-colab/',
          content: '',
          versionMadeBy: (3 << 8) | 20,
          externalAttributes: 0x41ed0000,
        },
        {
          name: 'agy-colab/plugin.json',
          content: '{"name":"agy-colab","version":"1.2.1"}',
          versionMadeBy: (3 << 8) | 20,
          externalAttributes: 0x81a40000,
        },
      ])
    );
    const backendUnixDir = path.join(workDir, 'unix-extract-backend');
    extractArchiveSafely(unixRegularZipPath, 'zip', backendUnixDir, process.platform);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(backendUnixDir, 'agy-colab', 'plugin.json'), 'utf8')).version,
      '1.2.1'
    );

    const cliUnixDir = path.join(workDir, 'unix-extract-cli');
    cliMod.extractArchiveSafely(unixRegularZipPath, 'zip', cliUnixDir, process.platform);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(cliUnixDir, 'agy-colab', 'plugin.json'), 'utf8')).version,
      '1.2.1'
    );

    const unixSymlinkZipPath = path.join(workDir, 'unix-symlink.zip');
    fs.writeFileSync(
      unixSymlinkZipPath,
      createRawZipBuffer([
        {
          name: 'agy-colab/evil-link',
          content: '/etc/passwd',
          versionMadeBy: (3 << 8) | 20,
          externalAttributes: 0xa1ff0000,
        },
      ])
    );
    assert.throws(
      () => extractArchiveSafely(unixSymlinkZipPath, 'zip', path.join(workDir, 'unix-sym-backend'), process.platform),
      /symbolic link/i
    );
    assert.throws(
      () => cliMod.extractArchiveSafely(unixSymlinkZipPath, 'zip', path.join(workDir, 'unix-sym-cli'), process.platform),
      /symbolic link/i
    );

    // 10. Standalone CLI scripts/update-plugin.mjs check + apply against mock server
    const cliTargetDir = path.join(workDir, 'cli-installed-agy-colab');
    writeFakePluginTree(cliTargetDir, '1.0.0', 'cli-initial');
    const cliScript = path.join(repoRoot, 'scripts', 'update-plugin.mjs');

    const { stdout: cliCheckOut } = await execFileAsync(
      process.execPath,
      [cliScript, '--check', '--json', '--no-proxy', '--target', cliTargetDir, '--api-base', apiBaseUrl],
      { encoding: 'utf8' }
    );
    const cliCheckJson = JSON.parse(cliCheckOut);
    assert.equal(cliCheckJson.currentVersion, '1.0.0');
    assert.equal(cliCheckJson.latestVersion, '1.2.0');
    assert.equal(cliCheckJson.updateAvailable, true);

    const { stdout: cliApplyOut } = await execFileAsync(
      process.execPath,
      [cliScript, '--json', '--no-proxy', '--target', cliTargetDir, '--api-base', apiBaseUrl],
      { encoding: 'utf8' }
    );
    const cliApplyJson = JSON.parse(cliApplyOut);
    assert.equal(cliApplyJson.updated, true);
    assert.equal(cliApplyJson.toVersion, '1.2.0');
    assert.equal(JSON.parse(fs.readFileSync(path.join(cliTargetDir, 'plugin.json'), 'utf8')).version, '1.2.0');

    // 11. GitHub API HTTP 403 rate-limit -> automatic web-redirect + SHA256SUMS.txt fallback (both backend & CLI)
    mode = 'rate-limit';
    const rlTargetDir = path.join(workDir, 'rate-limit-installed-agy-colab');
    writeFakePluginTree(rlTargetDir, '1.0.0', 'rl-initial');
    const rlUpdater = new PluginUpdater({
      pluginRoot: rlTargetDir,
      currentVersion: '1.0.0',
      apiBaseUrl,
      webBaseUrl: apiBaseUrl,
    });
    const rlCheck = await rlUpdater.checkForUpdate({ force: true });
    assert.equal(rlCheck.updateAvailable, true);
    assert.equal(rlCheck.latestVersion, '1.2.0');
    assert.equal(rlCheck.hasChecksum, true);
    const rlApplied = await rlUpdater.applyUpdate();
    assert.equal(rlApplied.updated, true);
    assert.equal(rlApplied.toVersion, '1.2.0');
    assert.equal(JSON.parse(fs.readFileSync(path.join(rlTargetDir, 'plugin.json'), 'utf8')).version, '1.2.0');

    const rlCliDir = path.join(workDir, 'rate-limit-cli-agy-colab');
    writeFakePluginTree(rlCliDir, '1.0.0', 'rl-cli-initial');
    const { stdout: rlCliOut } = await execFileAsync(
      process.execPath,
      [cliScript, '--json', '--no-proxy', '--target', rlCliDir, '--api-base', apiBaseUrl, '--web-base', apiBaseUrl],
      { encoding: 'utf8' }
    );
    const rlCliJson = JSON.parse(rlCliOut);
    assert.equal(rlCliJson.updated, true);
    assert.equal(rlCliJson.toVersion, '1.2.0');
    assert.equal(JSON.parse(fs.readFileSync(path.join(rlCliDir, 'plugin.json'), 'utf8')).version, '1.2.0');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    removeEntrySafe(workDir);
  }
});
