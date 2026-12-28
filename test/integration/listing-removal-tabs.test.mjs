import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';

const JSPI = typeof WebAssembly.Suspending === 'function';
const DIR = '/work/d';
const KEPT = Array.from({ length: 30 }, (_, i) => `k${100 + i}`);
const GONE = [...'abcdefghij'].map((c) => `k105${c}`);

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (e.isFile() && !file.endsWith('.a'))
      await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

async function tabs(t, options, packages) {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const channel = crypto.randomUUID();
  setTestRootChannel(channel);
  const kernel = await createNodeKernel({ root, meta, ...options }).finally(() =>
    setTestRootChannel(undefined)
  );
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  await kernel.writeFile(
    '/node_modules/names/package.json',
    JSON.stringify({
      name: 'names',
      slicc: { commands: { names: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile(
    '/node_modules/names/main.mjs',
    `export default async (ctx) => {
      const { fs } = ctx.argv[1] === 'sync' ? ctx.sync : ctx;
      await ctx.write(1, (await fs.readdir(${JSON.stringify(DIR)})).join('\\n'));
    };`
  );
  const other = new OpfsFs(root, meta, channel, { ranged: true });
  await other.exists('/');
  assert.ok(await other.peers().joined());
  await other.mkdir(DIR, { recursive: true });
  for (const name of KEPT) await other.writeFile(`${DIR}/${name}`, name);
  const dir = await (await root.getDirectoryHandle('work')).getDirectoryHandle('d');
  let armed = false;
  let listed = 0;
  const { values } = dir;
  dir.values = async function* () {
    listed++;
    yield* values.call(this);
    if (!armed) return;
    armed = false;
    for (const name of GONE) await other.rm(`${DIR}/${name}`);
  };
  const during = async (argv, options = {}) => {
    for (const name of GONE) await other.writeFile(`${DIR}/${name}`, name);
    listed = 0;
    armed = true;
    const r = await kernel.run(argv, { cwd: DIR, ...options });
    assert.equal(armed, false, 'the other tab removed its files meanwhile');
    return { ...r, listed };
  };
  return { kernel, other, during };
}

const kept = (stdout) =>
  stdout
    .split(/\s+/)
    .map((path) => path.slice(path.lastIndexOf('/') + 1))
    .filter((name) => KEPT.includes(name))
    .sort();

const LISTERS = [
  ['a glob', ['bash', '-c', 'printf "%s\\n" *']],
  ['ls', ['ls']],
  ['ls -U', ['ls', '-U']],
];
const PYTHON = `import os, sys, threading
names = lambda: print(*os.listdir('${DIR}'), sep='\\n')
if sys.argv[1:]:
    t = threading.Thread(target=names); t.start(); t.join()
else: names()`;
const WASI = [
  ['WASI rg --files', ['rg', '--files', DIR]],
  ['WASIX os.listdir', ['python3', '-c', PYTHON]],
  ['WASIX os.listdir on a pthread', ['python3', '-c', PYTHON, 'thread']],
];

for (const [route, options, listers] of [
  ['Emscripten glue', {}, [...LISTERS, ...WASI]],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }, LISTERS],
  ['the async host', { emscripten: 'kernel', blocking: 'async' }, [...LISTERS, ...WASI]],
  ['enforced users in Emscripten glue', { users: 'enforce' }, LISTERS],
])
  test(`a listing names every file that stays while another tab removes others from the folder, once each (${route}, #2864)`, {
    timeout: 170_000,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const { during } = await tabs(
      t,
      options,
      listers.length > 3 ? ['wasi-ripgrep', 'wasix-python'] : []
    );
    for (const [label, argv] of listers) {
      const cwd = argv[0] === 'ls' || argv[0] === 'bash' ? DIR : '/';
      const r = await during(argv, { cwd });
      assert.deepEqual(kept(r.stdout), KEPT, `${label}: ${r.stderr}`);
      assert.equal(r.listed, 1, `${label} reads the folder once`);
    }
  });

test('JS programs list every file that stays while another tab removes others from the folder (#2864)', {
  timeout: 170_000,
}, async (t) => {
  const { during } = await tabs(t, {}, []);
  for (const how of ['async', 'sync']) {
    const r = await during(['names', how]);
    assert.deepEqual(kept(r.stdout), KEPT, `${how}: ${r.stderr}`);
  }
});

for (const [route, options] of [
  ['Emscripten glue', {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
])
  test(`cp -r, tar and rm -r of a folder leave none of its files out while another tab removes others from it (${route}, #2864)`, {
    timeout: 170_000,
  }, async (t) => {
    const { kernel, other, during } = await tabs(t, options, ['wasm-tar']);
    await during(['cp', '-r', '.', '/work/copy']);
    assert.deepEqual(
      (await other.readdir('/work/copy')).filter((n) => KEPT.includes(n)),
      KEPT
    );
    await during(['tar', 'cf', '/work/d.tar', '.']);
    assert.deepEqual(kept((await kernel.run(['tar', 'tf', '/work/d.tar'])).stdout), KEPT);
    const r = await during(['rm', '-rf', DIR], { cwd: '/' });
    assert.deepEqual([r.status, r.stderr], [0, '']);
    assert.equal(await other.exists(DIR), false);
  });
