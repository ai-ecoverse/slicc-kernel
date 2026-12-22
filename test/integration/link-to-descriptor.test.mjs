import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (!e.isFile() || /^lib\/libpython[^/]*\.a$/.test(file)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

const PY = `import sys
link, mode = sys.argv[1:]
with open(link, mode) as f:
    if mode == 'r': print(f.readline(), end='')
    else: f.write('new\\n')
`;

const JS = `export default async function main(ctx) {
  const [link, how] = ctx.argv.slice(1);
  if (how === 'r') {
    const f = await ctx.open(link, { read: true });
    await ctx.write(1, await ctx.read(f.fd, 64));
    return f.close();
  }
  const options = { write: true, create: true, append: how === 'a', truncate: how === 'w' };
  const f = await ctx.open(link, options);
  await ctx.write(f.fd, 'new\\n');
  await f.close();
}`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 16) "link")
  (data (i32.const 32) "new\\0a")
  (data (i32.const 48) "\\20\\00\\00\\00\\04\\00\\00\\00")
  (func $check (param $err i32) (if (local.get $err) (then (call $exit (local.get $err)))))
  (func (export "_start")
    (call $check (call $open (i32.const 3) (i32.const 1) (i32.const 16) (i32.const 4) (i32.const 1) (i64.const 64) (i64.const 0) (i32.const 1) (i32.const 64)))
    (call $check (call $write (i32.load (i32.const 64)) (i32.const 48) (i32.const 1) (i32.const 72)))))`;

const TARGETS = ['/dev/stdout', '/dev/fd/1', '/proc/self/fd/1'];

const WRITES = {
  '>': 'echo new > link',
  '>>': 'echo new >> link',
  dd: 'echo new | dd of=link conv=nocreat status=none',
  'python w': 'python3 /tmp/open.py link w',
  'python a': 'python3 /tmp/open.py link a',
  wasi: 'wasilink',
  'js w': 'jslink link w',
  'js a': 'jslink link a',
};
const APPENDS = new Set(['>>', 'python a', 'wasi', 'js a']);

const READS = {
  cat: 'cat link',
  python: 'python3 /tmp/open.py link r',
  js: 'jslink link r',
};

const OTHERS = {
  'two links': 'ln -s /dev/stdout a; ln -s a b; echo new > b',
  'a link to the directory':
    'ln -s /dev d; ln -s /proc/self/fd e; echo one > d/stdout; echo two >> e/1',
  stderr: 'ln -s /dev/stderr l; { echo new > l; } 2>&1',
  'a held file':
    'ln -s /proc/self/fd/7 l; echo old > f; exec 7<>f; echo new >> l; cat f; echo cut > l; cat f',
  'a removed file': 'ln -s /dev/fd/7 l; echo old > f; exec 7<>f; rm f; echo new >> l; cat l; ls',
  'a FIFO': 'ln -s /dev/fd/7 l; mkfifo p; exec 7<>p; echo new > l; read -t 9 -r x <&7; echo $x',
  null: 'ln -s /dev/null l; echo new > l && echo new >> l && cat l && echo "rc $?"',
  full: 'ln -s /dev/full l; { echo new > l; } 2>/dev/null || echo refused',
  'a closed descriptor': 'ln -s /proc/self/fd/90 l; { echo new > l; } 2>/dev/null || echo refused',
  'a directory': 'exec 7<.; ln -s /dev/fd/7 l; { echo new > l; } 2>/dev/null || echo refused',
  'an exclusive open':
    'ln -s /dev/stdout l; echo new | dd of=l conv=excl status=none 2>/dev/null || echo refused',
};
const EXPECTED = {
  'two links': 'new\n',
  'a link to the directory': 'one\ntwo\n',
  stderr: 'new\n',
  'a held file': 'old\nnew\ncut\n',
  'a removed file': 'old\nnew\nl\n',
  'a FIFO': 'new\n',
  null: 'rc 0\n',
  full: 'refused\n',
  'a closed descriptor': 'refused\n',
  'a directory': 'refused\n',
  'an exclusive open': 'refused\n',
};

for (const [mode, options] of [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
])
  for (const [who, users, user] of [
    ['root', 'enforce'],
    ['a user', 'enforce', 'cone'],
    ['anyone, users off', 'off'],
  ])
    test(`an open through a link to a descriptor reaches it, in ${mode} mode, as ${who} (#2778)`, {
      skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
      timeout: 240_000,
    }, async (t) => {
      const kernel = await createNodeKernel({ ...options, users });
      t.after(() => kernel.terminate());
      for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python'])
        await install(kernel, name);
      if (users !== 'off') await kernel.users.add({ name: 'cone' });
      const wabt = await wabtInit();
      const mod = wabt.parseWat('link.wat', WASI);
      const wasm = new Uint8Array(mod.toBinary({}).buffer);
      mod.destroy();
      await kernel.writeFile('/node_modules/links/main.wasm', wasm);
      await kernel.writeFile('/node_modules/links/main.mjs', JS);
      await kernel.writeFile(
        '/node_modules/links/package.json',
        JSON.stringify({
          slicc: {
            commands: {
              wasilink: { abi: 'wasi', wasm: 'main.wasm' },
              jslink: { abi: 'js', module: 'main.mjs' },
            },
          },
        })
      );
      await kernel.writeFile('/tmp/open.py', PY);
      let n = 0;
      const output = async (script) => {
        const cwd = `/tmp/w${n++}`;
        const as = { cwd: '/tmp', ...(user && { user }) };
        const r = await kernel.run(['bash', '-c', `mkdir ${cwd}; cd ${cwd}; ${script}`], as);
        return r.stdout + r.stderr;
      };
      const runs = ([how]) => !options.blocking || !how.startsWith('js');
      const got = {};
      const want = {};
      for (const target of TARGETS)
        for (const [how, write] of Object.entries(WRITES).filter(runs)) {
          const link = `ln -s ${target} link`;
          got[`${how} ${target} pipe`] = await output(`${link}; { ${write}; } | cat`);
          want[`${how} ${target} pipe`] = 'new\n';
          got[`${how} ${target} file`] = await output(
            `${link}; echo old > f; { ${write}; } >> f; cat f`
          );
          want[`${how} ${target} file`] = APPENDS.has(how) ? 'old\nnew\n' : 'new\n';
          if (how !== 'python w') continue;
          const direct = write.replace('link', target);
          want[`${how} ${target} file`] = await output(`echo old > f; { ${direct}; } >> f; cat f`);
          assert.match(want[`${how} ${target} file`], /^(?:old\n)?new\n$/);
        }
      for (const target of ['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'])
        for (const [how, read] of Object.entries(READS).filter(runs)) {
          got[`${how} ${target}`] = await output(`ln -s ${target} link; echo in | ${read}`);
          want[`${how} ${target}`] = 'in\n';
        }
      for (const [name, script] of Object.entries(OTHERS)) {
        got[name] = await output(`{ ${script}; } | cat`);
        want[name] = EXPECTED[name];
      }
      assert.deepEqual(got, want);
    });
