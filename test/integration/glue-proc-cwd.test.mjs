import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

const ENOENT = 'No such file or directory';

const STEPS = [
  ['plain', 'readlink -v /proc/self/cwd', '@/w'],
  ['pid', 'exec readlink -v /proc/$BASHPID/cwd', '@/w'],
  ['type', 'stat -c %F /proc/self/cwd', 'symbolic link'],
  ['owner', 'stat -c %U /proc/self/cwd', 'cone'],
  ['listed', 'echo $(ls /proc/self)', 'cmdline comm cwd exe fd root stat statm status'],
  ['follow', 'stat -L -c %F /proc/self/cwd', ENOENT, 'directory'],
  ['peer', 'readlink -v /proc/$$/cwd', '@/w'],
  ['peertype', 'stat -c %F /proc/$$/cwd', 'symbolic link'],
  ['peerlisted', 'for n in $(ls /proc/$$); do [ $n = cwd ] && echo $n; done', 'cwd'],
  ['peerfollow', 'stat -L -c %F /proc/$$/cwd', ENOENT, 'directory'],
  ['peerinto', 'ls -d /proc/$$/cwd/. >/dev/null && echo ok', ENOENT, 'ok'],
  'mv ../w ../x && mkdir -m 700 ../w',
  ['moved', 'readlink -v /proc/self/cwd', '@/x'],
  ['peermoved', 'readlink -v /proc/$$/cwd', '@/x'],
  ['pwd', '/bin/pwd', '@/x'],
  'rmdir ../x && mkdir -m 700 ../x',
  ['removed', 'readlink -v /proc/self/cwd', '@/x (deleted)'],
  ['peerremoved', 'readlink -v /proc/$$/cwd', '@/x (deleted)'],
  ['gone', 'stat -L -c %F /proc/self/cwd', ENOENT, 'directory'],
];

const SCRIPT = [
  'base=$(mktemp -d /home/cone/cwd.XXXXXX) && cd "$base" && mkdir -m 700 w && cd w || exit 9',
  't() { out=$(eval "$2" 2>&1); out=${out//"$base"/@}; echo "$1 ${out##*: }"; }',
  ...STEPS.map((step) =>
    typeof step === 'string' ? `${step} || exit 9` : `t ${step[0]} '${step[1]}'`
  ),
].join('\n');

const JSPI = typeof WebAssembly.Suspending === 'function';

for (const [emscripten, blocking] of [
  ['glue', 'sync'],
  ['kernel', 'sync'],
  ['kernel', 'async'],
]) {
  test(`readlink of /proc/self/cwd names the process's own working directory while live, moved and removed (${emscripten}/${blocking}, #2147)`, {
    timeout: 120_000,
    skip: blocking === 'async' && !JSPI,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', emscripten, blocking });
    t.after(() => kernel.terminate());
    await kernel.users.add({ name: 'cone' });
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    const r = await kernel.run(['bash', '-c', SCRIPT], { cwd: '/home/cone', user: 'cone' });
    const rows = STEPS.filter((step) => typeof step !== 'string').map(
      ([label, , glue, other = glue]) => `${label} ${emscripten === 'glue' ? glue : other}\n`
    );
    assert.deepEqual(r, { status: 0, stdout: rows.join(''), stderr: '' });
  });
}

const JS_PROGRAM = `export default async function (ctx) {
  const out = [];
  const read = async (label) => {
    try {
      out.push(label + ' ' + (await ctx.fs.readlink('/proc/self/cwd')));
    } catch (e) {
      out.push(label + ' ' + e.code);
    }
  };
  const home = ctx.cwd.slice(0, ctx.cwd.lastIndexOf('/'));
  await read('plain');
  await ctx.fs.rename(ctx.cwd, home + '/x');
  await ctx.fs.mkdir(ctx.cwd);
  await read('moved');
  await ctx.fs.rm(home + '/x');
  await ctx.fs.mkdir(home + '/x');
  await read('removed');
  await ctx.write(1, out.join('\\n') + '\\n');
}`;

test('a JS program reads the same /proc/self/cwd while live, moved and removed (#2147)', {
  timeout: 60_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  await kernel.writeFile(
    '/node_modules/jscwd/package.json',
    JSON.stringify({ slicc: { commands: { jscwd: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/jscwd/main.mjs', JS_PROGRAM);
  const dir = `/home/cone/js.${randomUUID().slice(0, 8)}`;
  const r = await kernel.run(['jscwd'], { cwd: dir, user: 'cone' });
  assert.deepEqual(r, {
    status: 0,
    stdout: `plain ${dir}\nmoved /home/cone/x\nremoved /home/cone/x (deleted)\n`,
    stderr: '',
  });
});
