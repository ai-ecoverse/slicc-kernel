import { execFileSync } from 'node:child_process';
import { appendFile, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { buildAsyncProcess } from './tools/derive-async/build.mjs';
import { emscriptenImports } from './tools/emscripten-imports.mjs';
import { assertWorkerBuild } from './tools/worker-build.mjs';

const { version: declared } = JSON.parse(
  await readFile(new URL('./package.json', import.meta.url), 'utf8')
);
const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const quiet = (run) => {
  try {
    return run();
  } catch {
    return '';
  }
};
const RELEASE = /^v(\d+)\.(\d+)\.(\d+)$/;
const newest = (tags) =>
  tags
    .map((tag) => RELEASE.exec(tag))
    .filter(Boolean)
    .sort((a, b) => b[1] - a[1] || b[2] - a[2] || b[3] - a[3])[0]?.[0];
const releaseTag = () =>
  newest(quiet(() => git('tag', '--list', 'v*')).split('\n')) ??
  newest(
    quiet(() => git('ls-remote', '--tags', '--refs', 'origin', 'v*'))
      .split('\n')
      .map((line) => line.split('refs/tags/')[1] ?? '')
  );
const dev = declared === '0.0.0' || declared.startsWith('0.0.0-');
const tag = dev ? releaseTag() : undefined;
const version = tag ? `${tag.slice(1)}+dev` : declared;
const define = { SLICC_VERSION: JSON.stringify(version) };
await rm(new URL('./dist/', import.meta.url), { recursive: true, force: true });
await build({
  entryPoints: [
    'src/index.ts',
    'src/kernel-worker.ts',
    'src/driver-worker.ts',
    'src/driver.ts',
    'src/testing.ts',
    'src/meta.ts',
  ],
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2024',
  sourcemap: 'linked',
  define,
  logLevel: 'warning',
});
await build({
  entryPoints: ['src/node.ts', 'src/node-driver-worker.ts'],
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: 'linked',
  define,
  logLevel: 'warning',
});
for (const [entry, platform] of [
  ['src/process-worker.ts', 'browser'],
  ['src/node-process-worker.ts', 'node'],
]) {
  await build({
    entryPoints: [entry],
    outdir: 'dist',
    bundle: true,
    format: 'esm',
    platform,
    target: platform === 'node' ? 'node22' : 'es2024',
    sourcemap: 'linked',
    define,
    inject: ['src/captured-globals.ts'],
    logLevel: 'warning',
  });
}
await build({
  entryPoints: ['src/node-process-worker.ts'],
  outfile: 'dist/node-process-worker.cjs',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  sourcemap: 'linked',
  define: { ...define, 'import.meta.url': 'importMetaUrl' },
  inject: ['src/captured-globals.ts'],
  logLevel: 'warning',
});
assertWorkerBuild(
  await readFile(new URL('./dist/node-process-worker.cjs', import.meta.url), 'utf8')
);
for (const file of ['node-process-worker.js', 'node-process-worker.cjs']) {
  await appendFile(
    new URL(`./dist/${file}`, import.meta.url),
    '//# sourceURL=slicc-kernel:/node-process-worker.js\n'
  );
}
await buildAsyncProcess({
  root: fileURLToPath(new URL('.', import.meta.url)),
  outfile: 'dist/async-process.js',
  define,
});
const externalAs = (map) => ({
  name: 'cloudflare-externals',
  setup(on) {
    on.onResolve({ filter: /^(slicc|cloudflare):/ }, ({ path }) => ({
      path: map[path] ?? path,
      external: true,
    }));
  },
});
const host = await build({
  entryPoints: ['src/cloudflare/process-host.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2024',
  define,
  plugins: [
    externalAs({
      'slicc:process': './process.js',
      'slicc:program': './program.wasm',
      'slicc:imports': './imports.js',
    }),
  ],
  logLevel: 'warning',
});
const asyncProcess = await readFile(
  new URL('./dist/async-process.js', import.meta.url),
  'utf8'
).catch(() => undefined);
await writeFile(
  new URL('./dist/cloudflare-sources.js', import.meta.url),
  `export const HOST_SOURCE = ${JSON.stringify(host.outputFiles[0].text)};\nexport const PROCESS_SOURCE = ${asyncProcess === undefined ? 'undefined' : JSON.stringify(asyncProcess.replace(/\n\/\/# sourceMappingURL=.*\n?$/, '\n'))};\n`
);
await build({
  entryPoints: ['src/cloudflare.ts'],
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2024',
  sourcemap: 'linked',
  define,
  plugins: [externalAs({ 'slicc:cloudflare-sources': './cloudflare-sources.js' })],
  logLevel: 'warning',
});
await writeFile(
  new URL('./dist/emscripten-imports.json', import.meta.url),
  `${JSON.stringify(emscriptenImports(), null, 2)}\n`
);
execFileSync(
  process.execPath,
  [
    fileURLToPath(new URL('./node_modules/typescript/bin/tsc', import.meta.url)),
    '-p',
    'tsconfig.types.json',
  ],
  {
    stdio: 'inherit',
  }
);
const types = fileURLToPath(new URL('./dist/types/', import.meta.url));
for (const entry of await readdir(types, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.d.ts')) continue;
  const file = join(entry.parentPath, entry.name);
  const text = await readFile(file, 'utf8');
  await writeFile(file, text.replace(/((?:from|import\()\s*')(\.{1,2}\/[^']*)\.ts'/g, "$1$2.js'"));
}
