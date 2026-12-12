import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const outDir = resolve(rootDir, 'dist-electron');

mkdirSync(outDir, { recursive: true });

await Promise.all([
  build({
    entryPoints: [resolve(rootDir, 'src/main/index.ts')],
    outfile: resolve(outDir, 'main.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: true,
    external: ['electron', 'better-sqlite3'],
  }),
  build({
    entryPoints: [resolve(rootDir, 'src/preload/index.ts')],
    outfile: resolve(outDir, 'preload.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: true,
    external: ['electron'],
  }),
]);

console.log('[upload-desktop] Built dist-electron/main.cjs and dist-electron/preload.cjs');
