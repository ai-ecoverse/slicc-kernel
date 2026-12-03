import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { build } from 'esbuild';

const root = process.cwd();
const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
const builds = {
  main: 'f983bd818089c007bbb09a907e937915653ca9ed',
  perop: '5b2e440082b19cb84cb4282862f74850d38a963d',
  group: '5d1136735e609b5c3366dd4cab63b0bbd74522c1',
};
const hook = 'const fs = new OpfsFs(root, meta, dirsChannelOf(name), { ranged });';
const probe = '(await import("./bench-probe.js")).attach(fs,meta);';
export function sameLock(sha, variant, read = git) {
  if (
    read('rev-parse', sha + ':package-lock.json').trim() !==
    read('rev-parse', 'HEAD:package-lock.json').trim()
  )
    throw Error('different dependencies: ' + variant);
}

export function instrument(contents) {
  if (contents.split(hook).length !== 2) throw Error('missing benchmark hook');
  return contents.replace(hook, hook + '\n' + probe);
}

for (const [variant, sha] of Object.entries(builds)) {
  sameLock(sha, variant);
  const outdir = 'dist/bench-2364/' + variant;
  await build({
    entryPoints: ['src/kernel-worker.ts'],
    outdir,
    format: 'esm',
    platform: 'browser',
    target: 'es2024',
    bundle: true,
    define: { SLICC_VERSION: JSON.stringify('0.0.0-benchmark') },
    plugins: [
      {
        name: 'pinned-kernel',
        setup(b) {
          b.onResolve({ filter: /^\.\/bench-probe\.js$/ }, () => ({
            path: resolve('tools/bench-2364-probe.mjs'),
          }));
          b.onLoad({ filter: /[.]ts$/ }, (args) => {
            const file = relative(root, args.path);
            if (!file.startsWith('src/')) return;
            let contents = git('show', sha + ':' + file);
            if (file === 'src/serve.ts') contents = instrument(contents);
            return { contents, loader: 'ts', resolveDir: resolve(args.path, '..') };
          });
        },
      },
    ],
  });
  for (const name of ['driver-worker.js', 'process-worker.js'])
    await copyFile('dist/' + name, outdir + '/' + name);
  console.log('BENCH_BUILD', variant, sha);
}
await mkdir('dist/bench-2364', { recursive: true });
await writeFile('dist/bench-2364/refs.json', JSON.stringify(builds));
