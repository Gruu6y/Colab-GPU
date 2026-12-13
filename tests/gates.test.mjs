import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkVersionSync } from '../scripts/check-version.mjs';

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

  const liveResult = checkVersionSync();
  assert.deepEqual(liveResult.failures, [], `Expected zero version sync failures: ${liveResult.failures.join('; ')}`);

  const fixtureFiles = [
    'package.json',
    'package-lock.json',
    'plugin.json',
    'src/server/index.ts',
    'src/ui/lib/mcp-client.ts',
    'CITATION.cff',
    'CHANGELOG.md',
    'README.md',
    'docs/README.zh-CN.md',
    'skills/colab-agent-workflow/SKILL.md',
  ];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-version-ssot-'));
  try {
    for (const relPath of fixtureFiles) {
      const dest = path.join(tmpRoot, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, relPath), dest);
    }

    const cleanFixture = checkVersionSync('', tmpRoot);
    assert.deepEqual(cleanFixture.failures, []);

    const skillPath = path.join(tmpRoot, 'skills/colab-agent-workflow/SKILL.md');
    const originalSkill = fs.readFileSync(skillPath, 'utf8');

    // Mutating SKILL.md header version must fail
    const badHeaderSkill = originalSkill.replace(
      `(\`agy-colab\` v${liveResult.canonical})`,
      '(`agy-colab` v0.0.1)'
    );
    assert.notEqual(badHeaderSkill, originalSkill);
    fs.writeFileSync(skillPath, badHeaderSkill, 'utf8');
    const badHeaderRes = checkVersionSync('', tmpRoot);
    assert.ok(
      badHeaderRes.failures.some((msg) => /SKILL\.md header version/i.test(msg)),
      `Expected SKILL.md header failure, got: ${badHeaderRes.failures.join('; ')}`
    );

    // Mutating SKILL.md baseline stamp must fail
    const badStampSkill = originalSkill.replace(
      `# agy-colab-workflow: v${liveResult.canonical}`,
      '# agy-colab-workflow: v0.0.1'
    );
    assert.notEqual(badStampSkill, originalSkill);
    fs.writeFileSync(skillPath, badStampSkill, 'utf8');
    const badStampRes = checkVersionSync('', tmpRoot);
    assert.ok(
      badStampRes.failures.some((msg) => /SKILL\.md baseline stamp version/i.test(msg)),
      `Expected SKILL.md baseline stamp failure, got: ${badStampRes.failures.join('; ')}`
    );

    // Restore SKILL.md and mutate resolveBootVersion fallback in src/server/index.ts
    fs.writeFileSync(skillPath, originalSkill, 'utf8');
    const serverPath = path.join(tmpRoot, 'src/server/index.ts');
    const originalServer = fs.readFileSync(serverPath, 'utf8');
    const badBootServer = originalServer.replace(
      `resolveBootVersion('${liveResult.canonical}')`,
      "resolveBootVersion('0.0.1')"
    );
    assert.notEqual(badBootServer, originalServer);
    fs.writeFileSync(serverPath, badBootServer, 'utf8');
    const badBootRes = checkVersionSync('', tmpRoot);
    assert.ok(
      badBootRes.failures.some((msg) => /resolveBootVersion/i.test(msg)),
      `Expected resolveBootVersion failure, got: ${badBootRes.failures.join('; ')}`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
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
  assert.ok(
    skillMd.includes('## 0. Version Alignment & Incremental Workflow Iteration'),
    'SKILL.md must include Section 0 Version Alignment & Incremental Workflow Iteration'
  );
  assert.ok(
    skillMd.includes(`# agy-colab-workflow: v${plugin.version}`),
    `SKILL.md must include baseline stamp # agy-colab-workflow: v${plugin.version}`
  );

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
