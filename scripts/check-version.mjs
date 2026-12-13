import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function readText(relPath, rootDir = repoRoot) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

function readJson(relPath, rootDir = repoRoot) {
  return JSON.parse(readText(relPath, rootDir));
}

function parseTagArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing tag after --tag');
      }
      return val.trim();
    }
    if (arg.startsWith('--tag=')) {
      return arg.slice('--tag='.length).trim();
    }
  }
  return '';
}

function escapeBadgeVersion(version) {
  return version.replace(/-/g, '--');
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function checkVersionSync(expectedTag = '', rootDir = repoRoot) {
  const pkg = readJson('package.json', rootDir);
  const canonical = String(pkg.version || '').trim();
  const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  if (!semverPattern.test(canonical)) {
    throw new Error(`Invalid SemVer in package.json: "${canonical}"`);
  }

  const failures = [];
  const check = (label, actual, expected) => {
    if (actual !== expected) {
      failures.push(`${label}: expected "${expected}", got "${actual}"`);
    }
  };

  // 1. package-lock.json
  const lock = readJson('package-lock.json', rootDir);
  check('package-lock.json version', String(lock.version || ''), canonical);
  check(
    'package-lock.json packages[""].version',
    String(lock.packages?.['']?.version || ''),
    canonical
  );

  // 2. plugin.json
  const plugin = readJson('plugin.json', rootDir);
  check('plugin.json version', String(plugin.version || ''), canonical);

  // 3. src/server/index.ts McpServer version & resolveBootVersion fallback
  const serverSrc = readText('src/server/index.ts', rootDir);
  const serverMatch = serverSrc.match(/name:\s*'agy-colab',\s*\r?\n\s*version:\s*'([^']+)'/);
  check('src/server/index.ts McpServer version', serverMatch?.[1] || '<not found>', canonical);
  const bootVersionMatch = serverSrc.match(/resolveBootVersion\(\s*'([^']+)'\s*\)/);
  check(
    'src/server/index.ts resolveBootVersion fallback',
    bootVersionMatch?.[1] || '<not found>',
    canonical
  );

  // 4. src/ui/lib/mcp-client.ts App version
  const uiClientSrc = readText('src/ui/lib/mcp-client.ts', rootDir);
  const uiClientMatch = uiClientSrc.match(
    /new App\(\{\s*name:\s*'Colab GPU',\s*version:\s*'([^']+)'/
  );
  check('src/ui/lib/mcp-client.ts App version', uiClientMatch?.[1] || '<not found>', canonical);

  // 5. CITATION.cff
  const citation = readText('CITATION.cff', rootDir);
  const citationMatch = citation.match(/^version:\s*["']?([^\s"']+)["']?/m);
  check('CITATION.cff version', citationMatch?.[1] || '<not found>', canonical);

  // 6. CHANGELOG.md heading
  const changelog = readText('CHANGELOG.md', rootDir);
  const changelogRegex = new RegExp(`^## \\[(?:v)?${escapeRegex(canonical)}\\]`, 'm');
  if (!changelogRegex.test(changelog)) {
    failures.push(`CHANGELOG.md: missing section heading "## [${canonical}]"`);
  }

  // 7. README.md badge
  const readme = readText('README.md', rootDir);
  const badgeVer = escapeBadgeVersion(canonical);
  if (!readme.includes(`Version-${badgeVer}-`)) {
    failures.push(`README.md: missing Shields.io badge "Version-${badgeVer}-"`);
  }

  // 8. docs/README.zh-CN.md badge
  const readmeZh = readText('docs/README.zh-CN.md', rootDir);
  if (!readmeZh.includes(`Version-${badgeVer}-`)) {
    failures.push(`docs/README.zh-CN.md: missing Shields.io badge "Version-${badgeVer}-"`);
  }

  // 9. skills/colab-agent-workflow/SKILL.md header & baseline stamp
  const skillMd = readText('skills/colab-agent-workflow/SKILL.md', rootDir);
  const skillHeaderMatch = skillMd.match(
    /^# Colab GPU Zero-Waste Agent Workflow \(`agy-colab` v([^\s)`]+)\)/m
  );
  check(
    'skills/colab-agent-workflow/SKILL.md header version',
    skillHeaderMatch?.[1] || '<not found>',
    canonical
  );
  const skillStampMatch = skillMd.match(
    /# agy-colab-workflow: v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/
  );
  check(
    'skills/colab-agent-workflow/SKILL.md baseline stamp version',
    skillStampMatch?.[1] || '<not found>',
    canonical
  );

  // 10. Optional git release tag check
  if (expectedTag) {
    const cleanTag = expectedTag.replace(/^refs\/tags\//, '');
    check('git release tag', cleanTag, `v${canonical}`);
  }

  return { canonical, failures };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const tagArg = parseTagArg(process.argv.slice(2));
  const result = checkVersionSync(tagArg);
  if (result.failures.length > 0) {
    console.error(`[version:check] FAILED (canonical version: ${result.canonical}):`);
    for (const item of result.failures) {
      console.error(`  - ${item}`);
    }
    process.exit(1);
  }

  console.log(`[version:check] OK — all version anchors synced at v${result.canonical}`);
}
