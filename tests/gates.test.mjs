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
  const taskPingPath = path.join(repoRoot, 'dist', 'task-ping.mjs');
  const requireDist = process.env.AGY_REQUIRE_DIST === '1';

  if (!requireDist && (!fs.existsSync(uiHtmlPath) || !fs.existsSync(serverPath))) {
    return;
  }

  assert.ok(fs.existsSync(uiHtmlPath), 'dist/ui/index.html must exist after build');
  assert.ok(fs.existsSync(serverPath), 'dist/server.mjs must exist after build');
  assert.ok(fs.existsSync(colabRunPath), 'dist/colab-run.mjs must exist after build');
  assert.ok(fs.existsSync(taskPingPath), 'dist/task-ping.mjs must exist after build');

  const uiBytes = fs.statSync(uiHtmlPath).size;
  const serverBytes = fs.statSync(serverPath).size;
  const colabRunBytes = fs.statSync(colabRunPath).size;
  const taskPingBytes = fs.statSync(taskPingPath).size;
  assert.ok(uiBytes < 2 * 1024 * 1024, `dist/ui/index.html too large: ${uiBytes} B`);
  assert.ok(serverBytes < 1024 * 1024, `dist/server.mjs too large: ${serverBytes} B`);
  assert.ok(colabRunBytes < 512 * 1024, `dist/colab-run.mjs too large: ${colabRunBytes} B`);
  assert.ok(taskPingBytes < 256 * 1024, `dist/task-ping.mjs too large: ${taskPingBytes} B`);

  const serverCode = fs.readFileSync(serverPath, 'utf8');
  assert.ok(serverCode.includes('__AGY_DISK_BUILD_ID__'), 'dist/server.mjs must inject __AGY_DISK_BUILD_ID__');
});

test('Gate 6: GitHub Actions workflows enforce SHA pinning, timeouts, least-privilege permissions & safe triggers', () => {
  const workflowsDir = path.join(repoRoot, '.github', 'workflows');
  const expectedWorkflows = [
    'ci.yml',
    'codeql.yml',
    'labeler.yml',
    'release-drafter.yml',
    'release.yml',
    'stale.yml',
  ];
  const actualWorkflows = fs
    .readdirSync(workflowsDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  assert.deepEqual(actualWorkflows, expectedWorkflows.slice().sort());
  assert.ok(
    fs.existsSync(path.join(repoRoot, '.github', 'dependabot.yml')),
    '.github/dependabot.yml must exist to keep SHA-pinned GitHub Actions updated'
  );

  for (const fileName of actualWorkflows) {
    const content = fs.readFileSync(path.join(workflowsDir, fileName), 'utf8');
    const lines = content.split(/\r?\n/);

    // 1. Disallow pull_request_target (blocked on public repos by default & Pwn-Request hazard)
    assert.ok(
      !/^\s*pull_request_target\s*:/m.test(content),
      `${fileName}: forbidden pull_request_target trigger`
    );

    // 2. Disallow capacity-starved macos-latest arm64 runner label
    assert.ok(
      !/\bmacos-latest\b/.test(content),
      `${fileName}: avoid capacity-starved macos-latest arm64 runner; use explicit Intel/pinned label`
    );

    // 3. Require explicit top-level read-only permissions (elevated write grants belong strictly at job level)
    const permStart = lines.findIndex((line) => /^permissions:\s*$/.test(line));
    assert.notEqual(permStart, -1, `${fileName}: missing explicit top-level permissions block`);
    let permEnd = lines.length;
    for (let i = permStart + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim() === '' || /^\s*#/.test(line)) continue;
      if (/^\S/.test(line)) {
        permEnd = i;
        break;
      }
      assert.ok(
        !/:\s*write\b|write-all/.test(line),
        `${fileName}: top-level permissions must be read-only (move write grants to job level): "${line.trim()}"`
      );
    }
    assert.ok(permEnd > permStart + 1, `${fileName}: top-level permissions block cannot be empty`);

    // 4. Every job must specify an explicit timeout-minutes (1..30)
    const jobsStart = lines.findIndex((line) => /^jobs:\s*$/.test(line));
    assert.notEqual(jobsStart, -1, `${fileName}: missing jobs block`);
    const jobRanges = [];
    for (let i = jobsStart + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim() === '' || /^\s*#/.test(line)) continue;
      if (/^\S/.test(line)) break;
      const jobMatch = line.match(/^  ([A-Za-z0-9_-]+):\s*$/);
      if (jobMatch) {
        if (jobRanges.length > 0) {
          jobRanges[jobRanges.length - 1].end = i;
        }
        jobRanges.push({ id: jobMatch[1], start: i, end: lines.length });
      }
    }
    assert.ok(jobRanges.length > 0, `${fileName}: expected at least one job under jobs:`);
    for (const job of jobRanges) {
      const jobSlice = lines.slice(job.start, job.end);
      const timeoutLine = jobSlice.find((l) => /^    timeout-minutes:\s*(\d+)\s*$/.test(l));
      assert.ok(timeoutLine, `${fileName} (job "${job.id}"): missing explicit timeout-minutes`);
      const mins = Number(timeoutLine.match(/(\d+)/)[1]);
      assert.ok(
        mins >= 1 && mins <= 30,
        `${fileName} (job "${job.id}"): timeout-minutes (${mins}) must be within 1..30`
      );
    }

    // 5. Every external action must be pinned to an immutable 40-char commit SHA with a version comment
    for (let i = 0; i < lines.length; i += 1) {
      const usesMatch = lines[i].match(/^\s*(?:-\s*)?uses:\s*(.+)$/);
      if (!usesMatch) continue;
      const spec = usesMatch[1].trim();
      assert.match(
        spec,
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}\s+#\s*v\d+/,
        `${fileName}:${i + 1}: action must be pinned to a 40-char commit SHA with "# vX.Y.Z" comment, got "${spec}"`
      );
    }

    // 6. Zero ${{ ... }} template interpolation inside run: shell scripts (pass context strictly via env:)
    for (let i = 0; i < lines.length; i += 1) {
      const runMatch = lines[i].match(/^(\s*)(?:-\s*)?run:\s*(.*)$/);
      if (!runMatch) continue;
      const baseIndent = runMatch[1].length;
      const inlineBody = runMatch[2].trim();
      if (inlineBody && inlineBody !== '|' && inlineBody !== '>') {
        assert.ok(
          !inlineBody.includes('${{'),
          `${fileName}:${i + 1}: forbidden \${{ ... }} interpolation in inline run: command (use env:)`
        );
        continue;
      }
      for (let j = i + 1; j < lines.length; j += 1) {
        const sub = lines[j];
        if (sub.trim() === '') continue;
        const subIndent = sub.match(/^( *)/)[1].length;
        if (subIndent <= baseIndent) break;
        assert.ok(
          !sub.includes('${{'),
          `${fileName}:${j + 1}: forbidden \${{ ... }} interpolation inside multiline run: block (use env:)`
        );
      }
    }
  }

  // 7. Labeler <-> Release Drafter v8 schema & label parity
  const labelerYml = fs.readFileSync(path.join(repoRoot, '.github', 'labeler.yml'), 'utf8');
  const drafterYml = fs.readFileSync(path.join(repoRoot, '.github', 'release-drafter.yml'), 'utf8');
  assert.ok(
    drafterYml.includes('$CHANGE_TITLE') && !/\$(?:TITLE|NUMBER)\b/.test(drafterYml),
    '.github/release-drafter.yml must use release-drafter v8 $CHANGE_* variables (not removed v7 $TITLE/$NUMBER)'
  );
  assert.ok(
    !/^exclude-labels:|^version-resolver:/m.test(drafterYml),
    '.github/release-drafter.yml must use v8 categories[].when / semver-increment instead of deprecated v7 top-level keys'
  );
  const labelerLabels = [...labelerYml.matchAll(/^([A-Za-z0-9_/-]+):\s*$/gm)].map((m) => m[1]);
  assert.ok(labelerLabels.length >= 8, 'Expected area/* and type/* rules in .github/labeler.yml');
  for (const label of labelerLabels) {
    assert.ok(
      drafterYml.includes(`'${label}'`),
      `.github/release-drafter.yml is missing category/resolver mapping for label "${label}"`
    );
  }
});
