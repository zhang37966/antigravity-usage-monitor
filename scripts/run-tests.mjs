import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const outFile = path.join(rootDir, 'dist', 'tests.mjs');

await esbuild.build({
  entryPoints: [path.join(rootDir, 'tests', 'usageMonitor.test.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: outFile,
});

const res = spawnSync(process.execPath, ['--test', outFile], { stdio: 'inherit' });
process.exit(res.status ?? 1);
