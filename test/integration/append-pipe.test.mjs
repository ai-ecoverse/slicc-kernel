import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const JSPI = typeof WebAssembly.Suspending === 'function';
const ROUTES = [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (!e.isFile() || /^lib\/libpython[^/]*\.a$/.test(file)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

async function program(kernel, abi, name, wat, glue) {
  const wabt = await wabtInit();
  const mod = wabt.parseWat(`${name}.wat`, wat);
  const wasm = new Uint8Array(mod.toBinary({}).buffer);
  mod.destroy();
  await kernel.writeFile(`/node_modules/${name}/main.wasm`, wasm);
  if (glue) await kernel.writeFile(`/node_modules/${name}/main.js`, glue);
  const command = { ...(glue && { glue: 'main.js' }), wasm: 'main.wasm' };
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ slicc: { abi, commands: { [name]: command } } })
  );
}

async function boot(t, options, packages = []) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  return kernel;
}

async function outputs(kernel, cases) {
  const got = {};
  for (const [name, script] of Object.entries(cases)) {
    const cwd = `/tmp/${name.replaceAll(/\W+/g, '-')}`;
    const r = await kernel.run(['bash', '-c', `mkdir ${cwd}; cd ${cwd}; ${script}`], { cwd: '/' });
    got[name] = r.stdout + r.stderr + (r.status === 0 ? '' : `rc ${r.status}\n`);
  }
  return got;
}

async function screen(kernel, script, typed = '') {
  let shown = '';
  const dec = new TextDecoder();
  const term = await kernel.openTerminal(['bash', '-c', script], {
    cwd: '/',
    onData: (bytes) => {
      shown += dec.decode(bytes, { stream: true });
    },
  });
  term.write(typed);
  const status = await term.exited;
  return shown.replaceAll('\r\n', '\n') + (status === 0 ? '' : `rc ${status}\n`);
}

const APPENDS = {
  'dd sets it on a pipe': "set -o pipefail; printf 'hi\\n' | dd oflag=append status=none | cat",
  'a builtin opens a FIFO': 'mkfifo p; cat p & echo hi >> p; echo "rc $?" >&2; wait',
  'a group opens a FIFO': 'mkfifo p; cat p & { echo one; echo two; } >> p; wait',
  'exec, a dup and children': [
    'mkfifo p; cat p & exec 3>>p 4>&3',
    'echo parent >&3; echo dup >&4; (echo forked >&3); bash -c "echo spawned >&4"',
    'echo set | dd oflag=append status=none >&3; echo again >&3; exec 3>&- 4>&-; wait',
  ].join('; '),
  tee: 'mkfifo p; cat p > got & echo hi | tee -a p; echo "rc $?"; wait; cat got',
  'a reopened pipe': '{ echo hi >> /dev/fd/1; echo again >> /dev/stdout; } | cat',
  'a pty': 'echo hi >> /dev/ptmx; echo "rc $?"',
  'a device': 'echo hi >> /dev/clipboard; cat /dev/clipboard',
};

const TERMINAL =
  'echo tty >> /dev/tty; echo named >> "$(tty)"; echo reopened >> /dev/stdout; echo set | dd oflag=append status=none; echo again';

const APPENDED = {
  'dd sets it on a pipe': 'hi\n',
  'a builtin opens a FIFO': 'hi\nrc 0\n',
  'a group opens a FIFO': 'one\ntwo\n',
  'exec, a dup and children': 'parent\ndup\nforked\nspawned\nset\nagain\n',
  tee: 'hi\nrc 0\nhi\n',
  'a reopened pipe': 'hi\nagain\n',
  'a pty': 'rc 0\n',
  'a device': 'hi\n',
};

for (const [name, options] of ROUTES) {
  test(`a write to a pipe, a FIFO or a terminal ignores O_APPEND in ${name} mode (#2770)`, {
    skip: !!options.blocking && !JSPI,
    timeout: 120_000,
  }, async (t) => {
    let copied = '';
    const clipboard = {
      read: async () => copied,
      write: async (text) => {
        copied = text;
      },
    };
    const kernel = await boot(t, { ...options, clipboard });
    const got = { ...(await outputs(kernel, APPENDS)), terminal: await screen(kernel, TERMINAL) };
    assert.deepEqual(got, { ...APPENDED, terminal: 'tty\nnamed\nreopened\nset\nagain\n' });
  });
}

const FILES = {
  'two writers': [
    'echo first > f; exec 3>>f 4>>f; echo one >&3; echo two >&4; (echo three >&3)',
    'bash -c "echo four >&4"; echo five >&3; echo six | dd oflag=append conv=notrunc status=none >&4; cat f',
  ].join('; '),
  'after a truncate':
    'echo old > f; exec 3>>f; (echo more >&3); : > f; echo new >&3; (echo last >&3); cat f',
  seek: [
    'printf 012345 > f; printf XY | dd bs=1 seek=2 conv=notrunc status=none 1<>f; cat f; echo',
    "exec 3>f; printf 01 >&3; printf XY | dd bs=1 seek=2 status=none >&3; tr '\\0' . < f; echo",
  ].join('; '),
  read: 'printf 012345 > f; exec 3<f; (dd bs=1 skip=1 count=2 status=none <&3); dd bs=1 skip=1 count=1 status=none <&3; echo',
  truncate: 'printf 012345 > f; dd bs=1 seek=4 count=0 of=f status=none; cat f; echo',
};

const FILED = {
  'two writers': 'first\none\ntwo\nthree\nfour\nfive\nsix\n',
  'after a truncate': 'new\nlast\n',
  seek: '01XY45\n01..XY\n',
  read: '124\n',
  truncate: '0123\n',
};

for (const [name, options] of ROUTES) {
  test(`a file still appends at its end, seeks, reads and truncates in ${name} mode (#2770)`, {
    skip: !!options.blocking && !JSPI,
    timeout: 120_000,
  }, async (t) => {
    assert.deepEqual(await outputs(await boot(t, options), FILES), FILED);
  });
}

const PROBE = `(module
  (import "wasi_snapshot_preview1" "fd_seek" (func $seek (param i32 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pread" (func $pread (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pwrite" (func $pwrite (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "env" "__syscall_fcntl64" (func $fcntl (param i32 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (global $bad (mut i32) (i32.const 0))
  (data (i32.const 1024) "\\80\\04\\00\\00\\40\\00\\00\\00")
  (data (i32.const 1032) "\\01\\04\\00\\00")
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func $want (param $step i32) (param $errno i32) (param $got i32)
    (if (i32.ne (local.get $errno) (local.get $got))
      (then (global.set $bad (i32.or (global.get $bad) (local.get $step))))))
  (func (export "__main_argc_argv") (param i32 i32) (result i32)
    (call $want (i32.const 1) (i32.const 0) (call $fcntl (i32.const 1) (i32.const 4) (i32.const 1032)))
    (call $want (i32.const 2) (i32.const 70) (call $seek (i32.const 0) (i64.const 0) (i32.const 0) (i32.const 1040)))
    (call $want (i32.const 4) (i32.const 70) (call $seek (i32.const 1) (i64.const 0) (i32.const 2) (i32.const 1040)))
    (call $want (i32.const 8) (i32.const 70) (call $pread (i32.const 0) (i32.const 1024) (i32.const 1) (i64.const 0) (i32.const 1048)))
    (call $want (i32.const 16) (i32.const 70) (call $pwrite (i32.const 1) (i32.const 1024) (i32.const 1) (i64.const 0) (i32.const 1048)))
    (call $want (i32.const 32) (i32.const 0) (call $read (i32.const 0) (i32.const 1024) (i32.const 1) (i32.const 1048)))
    (i32.store (i32.const 1028) (i32.load (i32.const 1048)))
    (call $want (i32.const 64) (i32.const 0) (call $write (i32.const 1) (i32.const 1024) (i32.const 1) (i32.const 1048)))
    (global.get $bad)))`;

for (const [name, options] of ROUTES) {
  test(`fcntl sets O_APPEND on a pipe, a FIFO and a terminal, which stay unseekable, in ${name} mode (#2770)`, {
    skip: !!options.blocking && !JSPI,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await boot(t, options);
    const glue = await readFile(new URL('fixtures/fdreopen/bin/fdreopen', import.meta.url));
    await program(kernel, 'emscripten', 'unseekable', PROBE, glue);
    const cases = {
      pipe: '(echo hi | unseekable; echo "rc $?" >&2) | cat',
      FIFO: 'mkfifo in out; echo hi > in & cat out & unseekable < in >> out; echo "rc $?" >&2; wait',
    };
    const terminal = await screen(kernel, 'unseekable; echo "rc $?"', 'hi\n');
    assert.deepEqual(
      { ...(await outputs(kernel, cases)), terminal },
      { pipe: 'hi\nrc 0\n', FIFO: 'hi\nrc 0\n', terminal: 'hi\nhi\nrc 0\n' }
    );
  });
}

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_fdstat_set_flags" (func $flags (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_seek" (func $seek (param i32 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 16) "p")
  (data (i32.const 32) "from wasi\\0a")
  (data (i32.const 48) "\\20\\00\\00\\00\\0a\\00\\00\\00")
  (func $want (param $errno i32) (param $got i32)
    (if (i32.ne (local.get $errno) (local.get $got)) (then (call $exit (local.get $got)))))
  (func (export "_start")
    (call $want (i32.const 0) (call $open (i32.const 3) (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 0) (i64.const 64) (i64.const 0) (i32.const 1) (i32.const 64)))
    (call $want (i32.const 0) (call $write (i32.load (i32.const 64)) (i32.const 48) (i32.const 1) (i32.const 72)))
    (call $want (i32.const 70) (call $seek (i32.load (i32.const 64)) (i64.const 0) (i32.const 2) (i32.const 80)))
    (call $want (i32.const 0) (call $flags (i32.const 1) (i32.const 1)))
    (call $want (i32.const 0) (call $write (i32.const 1) (i32.const 48) (i32.const 1) (i32.const 72)))))`;

const WASIX = `import errno, fcntl, os, threading
f = os.open('p', os.O_WRONLY | os.O_APPEND)
assert os.write(f, b'from wasix\\n') == 11
t = threading.Thread(target=lambda: os.write(f, b'from a thread\\n'))
t.start()
t.join()
fcntl.fcntl(1, fcntl.F_SETFL, os.O_APPEND)
os.write(1, b'set\\n')
for call in (lambda: os.lseek(f, 0, 2), lambda: os.pwrite(f, b'x', 0), lambda: os.pwrite(1, b'x', 0)):
    try: call()
    except OSError as e: assert e.errno == errno.ESPIPE
    else: raise AssertionError('seekable')
`;

const JS = `export default async function main(ctx) {
  const f = await ctx.open('p', { write: true, append: true });
  await f.write(0, new TextEncoder().encode('from js\\n'));
  await f.close();
  const [near, far] = await ctx.socketpair();
  const child = await ctx.spawn({
    argv: ['bash', '-c', 'echo to a socket | dd oflag=append status=none >&3; echo reopened >&3'],
    fds: { 3: far },
  });
  await ctx.close(far);
  let got = '';
  for (let b = await ctx.read(near); b.length > 0; b = await ctx.read(near))
    got += new TextDecoder().decode(b);
  await ctx.write(1, got);
  return (await child.wait()).status;
}`;

for (const [name, options] of [
  ['WASI, WASIX and JS programs', {}],
  ['WASI and WASIX programs on the async host', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`${name} append to a FIFO and a pipe (#2770)`, {
    skip: !!options.blocking && !JSPI,
    timeout: 180_000,
  }, async (t) => {
    const kernel = await boot(t, options, ['wasix-python']);
    await program(kernel, 'wasi', 'wasiappend', WASI);
    await kernel.writeFile('/tmp/append.py', WASIX);
    await kernel.writeFile('/node_modules/jsappend/main.mjs', JS);
    await kernel.writeFile(
      '/node_modules/jsappend/package.json',
      JSON.stringify({ slicc: { commands: { jsappend: { abi: 'js', module: 'main.mjs' } } } })
    );
    const through = (argv) => `mkfifo p; cat p > got & ${argv} | cat; wait; cat got`;
    const cases = {
      WASI: through('wasiappend'),
      WASIX: through('python3 /tmp/append.py'),
      ...(!options.blocking && { JS: through('jsappend') }),
    };
    assert.deepEqual(await outputs(kernel, cases), {
      WASI: 'from wasi\nfrom wasi\n',
      WASIX: 'set\nfrom wasix\nfrom a thread\n',
      ...(!options.blocking && { JS: 'to a socket\nreopened\nfrom js\n' }),
    });
  });
}
