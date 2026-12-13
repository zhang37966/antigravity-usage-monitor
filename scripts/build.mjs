import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const pluginTemplateDir = path.join(rootDir, 'plugin');
const deployTargetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'usage-monitor');

async function build() {
  await fs.mkdir(distDir, { recursive: true });

  // 1. Bundle MCP server into a single ESM file
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'server', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile: path.join(distDir, 'server.mjs'),
    banner: {
      js: `import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);`,
    },
    minify: false,
    sourcemap: false,
  });

  // 2. Bundle frontend JS in-memory and inline into single HTML
  const uiResult = await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'ui', 'app.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    write: false,
    minify: true,
  });

  const bundledJs = uiResult.outputFiles[0].text;
  const css = await fs.readFile(path.join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');
  const template = await fs.readFile(path.join(rootDir, 'src', 'ui', 'template.html'), 'utf8');

  const safeJs = bundledJs.replace(/<\/script>/gi, '<\\/script>');
  const html = template
    .replace('/* __INLINE_CSS__ */', () => css)
    .replace('/* __INLINE_JS__ */', () => safeJs);

  await fs.writeFile(path.join(distDir, 'app.html'), html, 'utf8');
  console.log(`[build] dist/server.mjs and dist/app.html (${Buffer.byteLength(html, 'utf8')} bytes) generated.`);

  if (process.argv.includes('--deploy')) {
    await deploy();
  }
}

async function copyDir(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDir(s, d);
    } else {
      await fs.copyFile(s, d);
    }
  }
}

async function deploy() {
  await fs.mkdir(deployTargetDir, { recursive: true });
  await copyDir(pluginTemplateDir, deployTargetDir);
  await copyDir(distDir, path.join(deployTargetDir, 'dist'));
  console.log(`[deploy] Deployed usage-monitor plugin to ${deployTargetDir}`);
}

build().catch((err) => {
  console.error('[build] failed:', err);
  process.exit(1);
});
