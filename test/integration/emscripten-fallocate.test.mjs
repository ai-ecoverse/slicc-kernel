import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { install } from './cut-guests.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const MODES = [
  ['the kernel runs itself', {}],
  ['on the async (JSPI) host', { blocking: 'async' }],
];

const [FD, SIZE] = [7, 9];
const [PROT_READ, PROT_WRITE, MAP_SHARED, MAP_PRIVATE] = [1, 2, 1, 2];
const FALLOC_FL_KEEP_SIZE = 1;
const FALLOC_FL_PUNCH_HOLE = 2;
const [ENODEV, ENOTSUP] = [43, 138];

const i32 = (n) => `(i32.const ${n})`;
const i64 = (n) => `(i64.const ${n})`;
const AT = '(i32.load (i32.const 2052))';
const fallocate = (mode, at, length) =>
  `(call $fallocate ${i32(FD)} ${i32(mode)} ${i64(at)} ${i64(length)})`;
const mmap = (prot, flags) =>
  `(call $mmap ${i32(4)} ${i32(prot)} ${i32(flags)} ${i32(FD)} ${i64(0)} (i32.const 2048) (i32.const 2052))`;
const unmap = (call, prot, flags) =>
  `(call $${call} ${AT} ${i32(4)} ${i32(prot)} ${i32(flags)} ${i32(FD)} ${i64(0)})`;

const ABCD = 0x64636261;
const PRIVATE = [PROT_READ | PROT_WRITE, MAP_PRIVATE];
const SHARED = [PROT_READ, MAP_SHARED];
const sized = `(drop (call $seek ${i32(FD)} ${i64(0)} (i32.const 2) (i32.const 2056))) (i32.load (i32.const 2056))`;

const STEPS = [
  [fallocate(FALLOC_FL_KEEP_SIZE, 0, 50), -ENOTSUP],
  [fallocate(FALLOC_FL_KEEP_SIZE | FALLOC_FL_PUNCH_HOLE, 0, 2), -ENOTSUP],
  [mmap(PROT_READ | PROT_WRITE, MAP_SHARED), -ENODEV],
  [sized, 6],
  [mmap(...SHARED), 0],
  [`(i32.load ${AT})`, ABCD],
  [unmap('msync', ...SHARED), 0],
  [unmap('munmap', ...SHARED), 0],
  [mmap(...PRIVATE), 0],
  [`(i32.load ${AT})`, ABCD],
  [`(i32.store8 ${AT} (i32.const 88)) (i32.const 0)`, 0],
  [unmap('msync', ...PRIVATE), 0],
  [unmap('munmap', ...PRIVATE), 0],
  [mmap(...PRIVATE), 0],
  [`(i32.load ${AT})`, ABCD],
  [sized, 6],
  [fallocate(0, 2, SIZE - 2), 0],
  [sized, SIZE],
  [fallocate(0, 0, 3), 0],
  [sized, SIZE],
];

const WAT = `(module
  (import "env" "__syscall_fallocate" (func $fallocate (param i32 i32 i64 i64) (result i32)))
  (import "env" "_mmap_js" (func $mmap (param i32 i32 i32 i32 i64 i32 i32) (result i32)))
  (import "env" "_msync_js" (func $msync (param i32 i32 i32 i32 i32 i64) (result i32)))
  (import "env" "_munmap_js" (func $munmap (param i32 i32 i32 i32 i32 i64) (result i32)))
  (import "wasi_snapshot_preview1" "fd_seek" (func $seek (param i32 i64 i32 i32) (result i32)))
  (memory (export "memory") 4)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (func (export "emscripten_builtin_memalign") (param i32 i32) (result i32) (i32.const 131072))
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func (export "__main_argc_argv") (param i32 i32) (result i32)
    ${STEPS.map(([step, want], i) => `(if (i32.ne (block (result i32) ${step}) ${i32(want)}) (then (return ${i32(i + 1)})))`).join('\n    ')}
    (i32.const 0)))`;

const ERRORS = [
  ['fallocfd 7 0 3 7<f', 'Bad file descriptor'],
  ['fallocfd 7 0 1 7<f', 'Bad file descriptor'],
  ['printf x | fallocfd 0 0 3', 'Bad file descriptor'],
  ['fallocfd 99 0 3', 'Bad file descriptor'],
  ['fallocfd 7 0 3 7<.', 'Bad file descriptor'],
  ['fallocfd 7 -1 3 7<>f', 'Invalid argument'],
  ['fallocfd 7 0 0 7<>f', 'Invalid argument'],
  ['fallocfd 7 1 9223372036854775807 7<>f', 'File too large'],
  ['fallocfd 7 0 3 7<>/dev/null', 'No such device'],
  ['{ fallocfd 7 0 3 7>&1 >&2 | cat; } 2>&1', 'Invalid seek'],
];

async function booted(t, options, ...packages) {
  const kernel = await createNodeKernel({ emscripten: 'kernel', users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of packages) await install(kernel, name);
  for (const file of ['package.json', 'bin/fallocfd', 'bin/fallocfd.wasm'])
    await kernel.writeFile(
      `/node_modules/fallocfd/${file}`,
      await readFile(new URL(`fixtures/fallocfd/${file}`, import.meta.url))
    );
  return kernel;
}

async function program(kernel) {
  const wabt = await wabtInit();
  const mod = wabt.parseWat('allocates.wat', WAT);
  const at = '/node_modules/allocates';
  await kernel.writeFile(`${at}/main.wasm`, new Uint8Array(mod.toBinary({}).buffer));
  mod.destroy();
  const glue = new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url);
  await kernel.writeFile(`${at}/main.js`, await readFile(glue));
  const commands = { allocates: { glue: 'main.js', wasm: 'main.wasm' } };
  const slicc = { abi: 'emscripten', commands };
  await kernel.writeFile(`${at}/package.json`, JSON.stringify({ slicc }));
}

for (const [where, options] of MODES) {
  const how = {
    timeout: 120_000,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  };

  test(
    `an Emscripten program ${where} that imports fallocate, msync and munmap starts: fallocate grows the file with zeros and never shortens it, its other modes are ENOTSUP and a writable shared mapping ENODEV, both without changing size or bytes, and msync and munmap of a private or read-only mapping succeed and leave the file alone (#2780)`,
    how,
    async (t) => {
      const kernel = await booted(t, options, 'wasm-bash');
      await program(kernel);
      const r = await kernel.run(['bash', '-c', 'printf abcdef > f; allocates 7<>f'], {
        cwd: '/tmp',
      });
      const step = STEPS[r.status - 1] ?? r.status;
      assert.deepEqual([step, r.stderr], [0, '']);
      const bytes = await kernel.readFile('/tmp/f');
      assert.equal(new TextDecoder().decode(bytes), 'abcdef\0\0\0');
    }
  );

  test(
    `posix_fallocate in an Emscripten program ${where} keeps what another process wrote past the new end while the call was on its way (#2780)`,
    how,
    async (t) => {
      const kernel = await booted(t, options, 'wasm-bash');
      setTestSyscallHook(async ({ op }) => {
        if (op !== 'fd-resize') return;
        setTestSyscallHook(undefined);
        await kernel.writeFile('/tmp/held', '');
        const wrote = () => kernel.readFile('/tmp/wrote').catch(() => undefined);
        while (!(await wrote())) await new Promise((r) => setTimeout(r, 5));
      });
      t.after(() => setTestSyscallHook(undefined));
      const script = [
        'printf ab > f; exec 7<>f; fallocfd 7 0 9 &',
        'until [ -e held ]; do :; done',
        'printf 0123456789AB >&7; : > wrote; wait',
      ].join('\n');
      const r = await kernel.run(['bash', '-c', script], { cwd: '/tmp' });
      assert.deepEqual(r, { status: 0, stdout: 'ok\n', stderr: '' });
      const bytes = await kernel.readFile('/tmp/f');
      assert.equal(new TextDecoder().decode(bytes), '0123456789AB');
    }
  );
}

for (const [where, options] of [['in its glue', { emscripten: 'glue' }], ...MODES])
  test(`posix_fallocate in an Emscripten program ${where} answers Linux's errors and changes nothing: EBADF, EINVAL, EFBIG, ENODEV and ESPIPE (#2780, #2781)`, {
    timeout: 120_000,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const kernel = await booted(t, options, 'wasm-bash', 'wasm-coreutils');
    const script = [
      'printf ab > f',
      ...ERRORS.map(([line]) => `${line}; stat -c %s f; cat f; echo`),
    ].join('\n');
    const r = await kernel.run(['bash', '-c', script], { cwd: '/tmp' });
    assert.equal(r.stderr, '');
    const want = ERRORS.flatMap(([, error]) => [error, '2', 'ab']);
    assert.deepEqual(r.stdout.trimEnd().split('\n'), want);
  });
