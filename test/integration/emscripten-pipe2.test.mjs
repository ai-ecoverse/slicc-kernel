import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const JSPI = typeof WebAssembly.Suspending === 'function';
const O_CLOEXEC = 0o2000000;
const O_NONBLOCK = 0o4000;
const O_APPEND = 0o2000;
const O_DIRECT = 0o40000;
const [EAGAIN, EFAULT, EINVAL] = [6, 21, 28];
const [F_GETFD, F_GETFL] = [1, 3];

const i32 = (n) => `(i32.const ${n})`;
const READ_END = '(i32.load (i32.const 2048))';
const WRITE_END = '(i32.load (i32.const 2052))';
const pipe2 = (flags, at = 2048) => `(call $pipe2 ${i32(at)} ${i32(flags)})`;
const fcntl = (fd, cmd) => `(call $fcntl ${fd} ${i32(cmd)} (i32.const 0))`;
const flag = (fd, mask) => `(i32.and ${fcntl(fd, F_GETFL)} ${i32(mask)})`;
const io = (call, fd) => `(call $${call} ${fd} (i32.const 2064) (i32.const 1) (i32.const 2072))`;

const made = (flags) => [
  [pipe2(flags), 0],
  ...[READ_END, WRITE_END].flatMap((fd) => [
    [fcntl(fd, F_GETFD), flags & O_CLOEXEC ? 1 : 0],
    [flag(fd, O_NONBLOCK), flags & O_NONBLOCK],
  ]),
  [flag(READ_END, 3), 0],
  [flag(WRITE_END, 3), 1],
];

const STEPS = [
  ...made(O_CLOEXEC | O_NONBLOCK),
  [io('read', READ_END), EAGAIN],
  [io('write', WRITE_END), 0],
  [io('read', READ_END), 0],
  ['(i32.load (i32.const 2072))', 2],
  ...made(O_CLOEXEC),
  ...made(O_NONBLOCK),
  ...made(0),
  ['(global.set $last (i32.load (i32.const 2052))) (i32.const 0)', 0],
  [pipe2(O_DIRECT), -EINVAL],
  [pipe2(O_CLOEXEC | O_APPEND), -EINVAL],
  [pipe2(0, 0), -EFAULT],
  [`(i32.sub ${WRITE_END} (global.get $last))`, 0],
  [pipe2(0), 0],
  [`(i32.sub ${READ_END} (global.get $last))`, 1],
];

const WAT = `(module
  (import "env" "__syscall_pipe2" (func $pipe2 (param i32 i32) (result i32)))
  (import "env" "__syscall_fcntl64" (func $fcntl (param i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (global $last (mut i32) (i32.const 0))
  (data (i32.const 2064) "\\00\\10\\00\\00\\02\\00\\00\\00")
  (data (i32.const 4096) "hi")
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

for (const [where, options] of [
  ['the kernel runs itself', {}],
  ['on the async (JSPI) host', { blocking: 'async' }],
])
  test(`pipe2 in an Emscripten program ${where} sets O_CLOEXEC and O_NONBLOCK on both ends, and any other flag is EINVAL and opens nothing (#2786)`, {
    timeout: 120_000,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const kernel = await createNodeKernel({ emscripten: 'kernel', users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    const wabt = await wabtInit();
    const mod = wabt.parseWat('pipetwo.wat', WAT);
    const at = '/node_modules/pipetwo';
    await kernel.writeFile(`${at}/main.wasm`, new Uint8Array(mod.toBinary({}).buffer));
    mod.destroy();
    const glue = new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url);
    await kernel.writeFile(`${at}/main.js`, await readFile(glue));
    const commands = { pipetwo: { glue: 'main.js', wasm: 'main.wasm' } };
    await kernel.writeFile(
      `${at}/package.json`,
      JSON.stringify({ slicc: { abi: 'emscripten', commands } })
    );
    const r = await kernel.run(['pipetwo'], { cwd: '/' });
    const step = r.status > 0 && r.status <= STEPS.length ? STEPS[r.status - 1] : r.status;
    assert.deepEqual([step, r.stderr], [0, '']);
  });
