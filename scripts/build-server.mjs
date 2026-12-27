import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseOutDir(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--outdir=')) {
      const value = arg.slice('--outdir='.length).trim();
      if (!value) throw new Error('Missing value after --outdir=');
      return value;
    }
    if (arg === '--outdir') {
      const value = argv[i + 1]?.trim();
      if (!value) throw new Error('Missing value after --outdir');
      return value;
    }
  }
  return 'dist';
}

async function main() {
  const startedAt = Date.now();
  const outDirArg = parseOutDir(process.argv.slice(2));
  const outDir = path.resolve(repoRoot, outDirArg);
  fs.mkdirSync(outDir, { recursive: true });

  const targets = [
    { entry: 'src/server/index.ts', outfile: 'server.mjs' },
    { entry: 'src/server/cli/task-ping.ts', outfile: 'task-ping.mjs' },
    { entry: 'src/server/cli/colab-run.ts', outfile: 'colab-run.mjs' },
  ];

  const sharedOptions = {
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    target: 'node22',
    minify: true,
    treeShaking: true,
    legalComments: 'none',
    charset: 'utf8',
  };

  await Promise.all(
    targets.map(({ entry, outfile }) =>
      esbuild.build({
        ...sharedOptions,
        entryPoints: [path.join(repoRoot, entry)],
        outfile: path.join(outDir, outfile),
      })
    )
  );

  const summary = targets
    .map(({ outfile }) => {
      const bytes = fs.statSync(path.join(outDir, outfile)).size;
      return `${outfile} (${(bytes / 1024).toFixed(1)} KiB)`;
    })
    .join(', ');
  console.log(`[build:server] Built ${summary} in ${Date.now() - startedAt} ms`);
}

main().catch((err) => {
  console.error('[build:server] Failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
