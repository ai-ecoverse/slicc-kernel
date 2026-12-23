import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const MODES = [
  ['in its glue', {}],
  ['the kernel runs itself', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];
const DENIED = 'Permission denied';
const INVALID = 'Invalid argument';

const HELD = [
  ['open for reading and writing', 'exec 7<>f; cut 2', 'ok [ab]'],
  ['open for reading only', 'exec 7<f; cut 2', 'ok [ab]'],
  ['open for appending', 'exec 7>>f; cut 2', 'ok [ab]'],
  ['through /proc/self/fd', 'exec 7<>f; cut 2 /proc/self/fd/7', 'ok [ab]'],
  ['through a symlink', 'exec 7<>f; ln -s /dev/fd/7 l; cut 2 l', 'ok [ab]'],
  ['through /dev/stdin', 'exec 7<>f; cut 2 /dev/stdin <&7', 'ok [ab]'],
  ['longer', 'exec 7<>f; cut 8', 'ok [abcdef..]'],
  ['unlinked, and its name taken', 'exec 7<>f; rm f; printf new > f; cut 2', 'ok [ab]', 'new'],
  [
    'open for reading, unlinked, and its name taken',
    'exec 7<f; rm f; printf new > f; cut 2',
    'ok [ab]',
    'new',
  ],
  ['renamed, and its name taken', 'exec 7<>f; mv f g; printf new > f; cut 2', 'ok [ab]', 'new'],
  ['not writable to its owner', 'exec 7<>f; chmod 444 f; cut 2', `${DENIED} [abcdef]`],
  [
    'not writable, and unlinked',
    'exec 7<>f; chmod 444 f; rm f; printf new > f; cut 2',
    `${DENIED} [abcdef]`,
    'new',
  ],
  ['to a negative size', 'exec 7<>f; cut -1', `${INVALID} [abcdef]`],
  ['past the largest size', 'exec 7<>f; cut 9223372036854775807', 'File too large [abcdef]'],
];
const OTHERS = [
  ['a pipe', 'printf x | { exec 7<&0; cut 0; }', INVALID],
  ['a directory', 'exec 7<.; cut 0', 'Is a directory'],
  ['/dev/null', 'exec 7<>/dev/null; cut 0', INVALID],
];

const OWN = `(module
  (import "env" "__syscall_openat" (func $open (param i32 i32 i32 i32) (result i32)))
  (import "env" "__syscall_unlinkat" (func $unlink (param i32 i32 i32) (result i32)))
  (import "env" "__syscall_truncate64" (func $truncate (param i32 i64) (result i32)))
  (import "wasi_snapshot_preview1" "fd_seek" (func $seek (param i32 i64 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (data (i32.const 1024) "f")
  (data (i32.const 1040) "/dev/fd/0")
  (global $sp (mut i32) (i32.const 65536))
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func (export "__main_argc_argv") (param $argc i32) (param i32) (result i32) (local $fd i32)
    (local.set $fd (call $open (i32.const -100) (i32.const 1024) (i32.const 0) (i32.const 0)))
    (if (i32.lt_s (local.get $fd) (i32.const 3)) (then (return (i32.const 1))))
    (if (i32.gt_s (local.get $argc) (i32.const 1))
      (then (if (call $unlink (i32.const -100) (i32.const 1024) (i32.const 0)) (then (return (i32.const 2))))))
    (i32.store8 (i32.const 1048) (i32.add (i32.const 48) (local.get $fd)))
    (if (call $truncate (i32.const 1040) (i64.const 2)) (then (return (i32.const 3))))
    (drop (call $seek (local.get $fd) (i64.const 0) (i32.const 2) (i32.const 2048)))
    (i32.add (i32.const 40) (i32.load (i32.const 2048)))))`;

async function booted(t, options, users = 'enforce') {
  const kernel = await createNodeKernel({ users, ...options });
  t.after(() => kernel.terminate());
  if (users === 'enforce') await kernel.users.add({ name: 'cone' });
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  const fixture = new URL('fixtures/pathtrunc/', import.meta.url);
  for (const file of ['package.json', 'bin/pathtrunc', 'bin/pathtrunc.wasm'])
    await kernel.writeFile(
      `/node_modules/pathtrunc/${file}`,
      await readFile(new URL(file, fixture))
    );
  const as = users === 'enforce' ? { cwd: '/home/cone', user: 'cone' } : { cwd: '/tmp' };
  const run = (script) => kernel.run(['bash', '-c', script], as);
  return { kernel, run };
}

const CUT = `cut() {
  said=$(pathtrunc "$1" "\${2-/dev/fd/7}" 2>&1); said=\${said#* }
  if [ -f /dev/fd/7 ]; then echo "$said [$(tr '\\0' . < /dev/fd/7)]"; else echo "$said"; fi
}`;

for (const [where, options] of MODES) {
  const how = {
    timeout: 120_000,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  };

  for (const users of ['enforce', 'off'])
    test(
      `truncate of /dev/fd/N by an Emscripten program ${where}, with users ${users}, cuts and grows the open file as on Linux, whatever way it is open and never the file now at its name, if the caller may write the file (#2781)`,
      how,
      async (t) => {
        const { run } = await booted(t, options, users);
        const got = {};
        const want = {};
        for (const [name, script, said, at] of [...HELD, ...OTHERS]) {
          const show = at === undefined ? '' : '; cat f';
          const r = await run(
            `${CUT}\nmkdir d; cd d; printf abcdef > f; ${script}${show}; cd ..; rm -rf d`
          );
          got[name] = (r.stdout + r.stderr).trimEnd();
          const free = users === 'off' && said.startsWith(DENIED);
          want[name] = (free ? 'ok [ab]' : said) + (at === undefined ? '' : `\n${at}`);
        }
        assert.deepEqual(got, want);
      }
    );

  test(
    `truncate of /dev/fd/N by an Emscripten program ${where} cuts a file only it has open, for reading, with its name or unlinked (#2781)`,
    how,
    async (t) => {
      const { kernel, run } = await booted(t, options);
      const at = '/node_modules/cutown';
      const wabt = await wabtInit();
      const mod = wabt.parseWat('cutown.wat', OWN);
      await kernel.writeFile(`${at}/main.wasm`, new Uint8Array(mod.toBinary({}).buffer));
      mod.destroy();
      const cut = '__syscall_truncate64:';
      const glue = await readFile(
        new URL('fixtures/pathtrunc/bin/pathtrunc', import.meta.url),
        'utf8'
      );
      assert.ok(glue.includes(cut));
      const unlink = '__syscall_unlinkat:(dir,path)=>{FS.unlink(UTF8ToString(path));return 0},';
      await kernel.writeFile(`${at}/main.js`, glue.replace(cut, unlink + cut));
      const slicc = {
        abi: 'emscripten',
        commands: { cutown: { glue: 'main.js', wasm: 'main.wasm' } },
      };
      await kernel.writeFile(`${at}/package.json`, JSON.stringify({ slicc }));
      const script =
        'printf abcdef > f; cutown; echo "$? $(cat f)"; cutown gone; echo $?; [ -e f ] || echo gone';
      assert.deepEqual(await run(script), { status: 0, stdout: '42 ab\n42\ngone\n', stderr: '' });
    }
  );

  test(
    `truncate of /dev/fd/N by an Emscripten program ${where} keeps the program's record lock on the file and needs no free descriptor (#2781)`,
    how,
    async (t) => {
      const { kernel, run } = await booted(t, options);
      for (const mode of ['truncate-locked', 'truncate-full']) {
        const ready = Promise.withResolvers();
        let said = '';
        const holder = kernel.run(
          ['bash', '-c', `printf abcdef > f; exec 7<>f; exec pathtrunc ${mode} /dev/fd/7`],
          {
            cwd: '/home/cone',
            user: 'cone',
            onStdout: (text) => {
              said += text;
              if (said.includes('truncated\n')) ready.resolve();
            },
          }
        );
        try {
          await Promise.race([ready.promise, holder.then((r) => assert.fail(JSON.stringify(r)))]);
          const query = await run('pathtrunc query-lock f; stat -c %s f');
          assert.match(query.stdout, /^write lock pid=\d+\n0\n$/, mode);
        } finally {
          await kernel.writeFile('/tmp/release', 'go');
        }
        assert.deepEqual(await holder, { status: 0, stdout: 'truncated\n', stderr: '' });
        await kernel.run(['bash', '-c', 'rm /tmp/release'], { cwd: '/' });
      }
    }
  );
}
