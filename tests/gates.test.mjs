import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function walkFiles(dirPath) {
  const results = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

test('Gate 1: Single version SSOT sync passes across all manifests, code, and docs', () => {
  const output = execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'check-version.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.match(output, /OK/);
});

test('Gate 2: Plugin manifest, MCP config, SKILL frontmatter, and assets budget (< 256 KiB)', () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'agy-colab', 'Internal plugin ID must remain agy-colab for data compatibility');
  assert.ok(plugin.displayName && plugin.version && plugin.logo);
  assert.ok(fs.existsSync(path.join(repoRoot, plugin.logo)), 'plugin.json logo must exist');

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'mcp_config.json'), 'utf8'));
  const serverCfg = mcpConfig.mcpServers?.['agy-colab'];
  assert.ok(serverCfg, 'mcp_config.json must configure agy-colab server');
  assert.deepEqual(serverCfg.args, ['${PLUGIN_ROOT}/dist/server.mjs']);
  assert.equal(serverCfg.env?.AGY_COLAB_DATA_DIR, '${PLUGIN_DATA}');

  const skillMd = fs.readFileSync(
    path.join(repoRoot, 'skills', 'colab-agent-workflow', 'SKILL.md'),
    'utf8'
  );
  assert.match(skillMd, /^---\r?\nname:\s*colab-agent-workflow\r?\n/);

  const assetFiles = walkFiles(path.join(repoRoot, 'assets'));
  const totalAssetBytes = assetFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);
  assert.ok(
    totalAssetBytes < 256 * 1024,
    `assets/ total size (${totalAssetBytes} B) exceeds 256 KiB; keep heavy docs images in docs/images/`
  );
});

test('Gate 3: Zero Demo mode entrypoints or mock data residuals remain in src/ or skills/', () => {
  const roots = [path.join(repoRoot, 'src'), path.join(repoRoot, 'skills')];
  const forbidden = /\bDemoScenario\b|demo-data|演示模式|uiMode\s*:\s*['"]demo['"]/;
  for (const root of roots) {
    for (const filePath of walkFiles(root)) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.ok(
        !forbidden.test(content),
        `Forbidden Demo mode residual found in ${path.relative(repoRoot, filePath)}`
      );
    }
  }
});

test('Gate 4: Zero innerHTML/XSS sinks and zero private secrets or local machine paths', () => {
  for (const filePath of walkFiles(path.join(repoRoot, 'src', 'ui'))) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(
      !/dangerouslySetInnerHTML|\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(/.test(content),
      `Unsafe DOM HTML sink detected in ${path.relative(repoRoot, filePath)}`
    );
  }

  const secretPatterns = [
    /\bhf_[A-Za-z0-9]{20,}\b/,
    /\bsk-[A-Za-z0-9_-]{20,}\b/,
    /\bAIza[A-Za-z0-9_-]{20,}\b/,
    /\bghp_[A-Za-z0-9]{20,}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    /\bGOCSPX-[A-Za-z0-9_-]{12,}\b/,
    /C:\\Users\\Administrator/i,
    /yydazahuei/i,
  ];
  const scanRoots = ['src', 'scripts', 'skills', '.github'].map((dir) => path.join(repoRoot, dir));
  for (const root of scanRoots) {
    for (const filePath of walkFiles(root)) {
      const content = fs.readFileSync(filePath, 'utf8');
      for (const re of secretPatterns) {
        assert.ok(
          !re.test(content),
          `Sensitive pattern ${re} matched in ${path.relative(repoRoot, filePath)}`
        );
      }
    }
  }
});

test('Gate 5: Built MCP bundle sizes stay compact and inject build-id handshake', () => {
  const uiHtmlPath = path.join(repoRoot, 'dist', 'ui', 'index.html');
  const serverPath = path.join(repoRoot, 'dist', 'server.mjs');
  const colabRunPath = path.join(repoRoot, 'dist', 'colab-run.mjs');
  if (!fs.existsSync(uiHtmlPath) || !fs.existsSync(serverPath)) {
    return;
  }
  const uiBytes = fs.statSync(uiHtmlPath).size;
  const serverBytes = fs.statSync(serverPath).size;
  assert.ok(uiBytes < 2 * 1024 * 1024, `dist/ui/index.html too large: ${uiBytes} B`);
  assert.ok(serverBytes < 1024 * 1024, `dist/server.mjs too large: ${serverBytes} B`);
  assert.ok(fs.existsSync(colabRunPath), 'dist/colab-run.mjs must exist after build');
  const colabRunBytes = fs.statSync(colabRunPath).size;
  assert.ok(colabRunBytes < 512 * 1024, `dist/colab-run.mjs too large: ${colabRunBytes} B`);

  const serverCode = fs.readFileSync(serverPath, 'utf8');
  assert.ok(serverCode.includes('__AGY_DISK_BUILD_ID__'), 'dist/server.mjs must inject __AGY_DISK_BUILD_ID__');
});
