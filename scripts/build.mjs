import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { rmSync, mkdirSync, cpSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.cwd());

rmSync(resolve(root, 'dist'), { recursive: true, force: true });
rmSync(resolve(root, 'dist-test'), { recursive: true, force: true });
mkdirSync(resolve(root, 'dist/host'), { recursive: true });
mkdirSync(resolve(root, 'dist/client'), { recursive: true });
mkdirSync(resolve(root, 'dist/shared'), { recursive: true });

// 1. Bundle Host plugin entry (ESM for Node 22/24, externalize zod)
await build({
  entryPoints: [resolve(root, 'src/host/index.ts')],
  outfile: resolve(root, 'dist/host/index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  external: ['zod'],
  banner: {
    js: '// dsh-okx-autopilot host bundle',
  },
});

// 2. Bundle Client plugin entry in DSH window.__ModuleLoader__ CJS wrapper format
await build({
  entryPoints: [resolve(root, 'src/client/index.ts')],
  outfile: resolve(root, 'dist/client/index.js'),
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  sourcemap: true,
  jsx: 'transform',
  external: ['react', 'react-dom'],
  banner: {
    js: 'window.__ModuleLoader__.load({id:`dsh-okx-autopilot`,factory:require=>{var module={exports:{}};var exports=module.exports;',
  },
  footer: {
    js: ';return module.exports;}});',
  },
});

// 3. Emit shared JS + declaration files via tsc
const tscBin = resolve(root, 'node_modules/typescript/bin/tsc');
execFileSync(process.execPath, [tscBin, '--emitDeclarationOnly'], {
  cwd: root,
  stdio: 'inherit',
});

// Copy prompt markdown beside dist/host so runtime can always locate default prompt
const promptSrc = resolve(root, 'MASTER_SESSION_PROMPT.md');
if (existsSync(promptSrc)) {
  cpSync(promptSrc, resolve(root, 'dist/MASTER_SESSION_PROMPT.md'));
}

// 4. Build tests into dist-test if tests/ exists
const testsDir = resolve(root, 'tests');
if (existsSync(testsDir)) {
  const { readdirSync } = await import('node:fs');
  const testFiles = readdirSync(testsDir)
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => resolve(testsDir, f));
  if (testFiles.length > 0) {
    await build({
      entryPoints: testFiles,
      outdir: resolve(root, 'dist-test/tests'),
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      sourcemap: true,
      external: ['zod'],
    });
  }
}

console.log('[dsh-okx-autopilot] Build succeeded.');
