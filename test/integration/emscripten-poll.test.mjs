import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const MODES = [
  ['the kernel runs itself', {}],
  ['on the async (JSPI) host', { blocking: 'async' }],
];

const [IN, OUT, NVAL] = [1, 4, 32];
const WAIT_MS = 200;
const FDS = 1024;

const i32 = (n) => `(i32.const ${n})`;
const ask = (...asked) =>
  asked
    .map(
      ([fd, events], i) =>
        `(i32.store ${i32(FDS + 8 * i)} ${i32(fd)}) (i32.store ${i32(FDS + 8 * i + 4)} ${i32(events)})`
    )
    .join(' ');
const wait = (ms, ...asked) =>
  `${ask(...asked)} (call $poll ${i32(FDS)} ${i32(asked.length)} ${i32(ms)})`;
const look = (...asked) => `${ask(...asked)} (call $look ${i32(FDS)} ${i32(asked.length)})`;
const revents = (i) => `(i32.load16_u ${i32(FDS + 8 * i + 6)})`;
const slept = (...asked) => `(global.set $since (call $now)) ${wait(WAIT_MS, ...asked)}
  (i32.shl (f64.lt (f64.sub (call $now) (global.get $since)) (f64.const ${WAIT_MS})) (i32.const 8)) (i32.or)`;

const STEPS = [
  ['a look at an empty pipe', look([0, IN]), 0],
  ['its answer', revents(0), 0],
  ['a wait on an empty pipe lasts its timeout', slept([0, IN]), 0],
  ['its answer', revents(0), 0],
  ['a wait on nothing lasts its timeout', slept(), 0],
  ['a negative descriptor is left out', slept([-1, IN]), 0],
  ['a wait with timeout 0', wait(0, [0, IN]), 0],
  ['a closed descriptor ends a wait at once', wait(-1, [0, IN], [99, IN]), 1],
  ['the empty pipe beside it', revents(0), 0],
  ['the closed descriptor', revents(1), NVAL],
  ['a look at a closed descriptor', look([99, IN]), 1],
  ['its answer', revents(0), NVAL],
  ['a pipe with room ends a wait at once', wait(-1, [0, IN], [1, OUT]), 1],
  ['the empty pipe beside it', revents(0), 0],
  ['the pipe with room', revents(1), OUT],
  ['a file ends a wait at once', wait(-1, [0, IN], [7, IN | OUT]), 1],
  ['the file', revents(1), IN | OUT],
  [
    'a line before the last wait',
    '(call $write (i32.const 1) (i32.const 2048) (i32.const 1) (i32.const 2060))',
    0,
  ],
  ['a wait without a timeout ends when the pipe has data', wait(-1, [0, IN]), 1],
  ['its answer', revents(0), IN],
  ['a look at the pipe with data', look([0, IN]), 1],
  ['its answer', `(i32.and ${revents(0)} ${i32(IN)})`, IN],
];

const WAT = `(module
  (import "env" "__syscall_poll" (func $poll (param i32 i32 i32) (result i32)))
  (import "env" "__syscall_poll_nonblocking" (func $look (param i32 i32) (result i32)))
  (import "env" "emscripten_get_now" (func $now (result f64)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (data (i32.const 2048) "\\08\\08\\00\\00\\08\\00\\00\\00waiting\\0a")
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (global $since (mut f64) (f64.const 0))
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func (export "__main_argc_argv") (param i32 i32) (result i32)
    ${STEPS.map(([, step, want], i) => `(if (i32.ne (block (result i32) ${step}) ${i32(want)}) (then (return ${i32(i + 1)})))`).join('\n    ')}
    (i32.const 0)))`;

async function booted(t, options) {
  const kernel = await createNodeKernel({ emscripten: 'kernel', users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  const wabt = await wabtInit();
  const mod = wabt.parseWat('polls.wat', WAT);
  const at = '/node_modules/polls';
  await kernel.writeFile(`${at}/main.wasm`, new Uint8Array(mod.toBinary({}).buffer));
  mod.destroy();
  const glue = new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url);
  await kernel.writeFile(`${at}/main.js`, await readFile(glue));
  const commands = { polls: { glue: 'main.js', wasm: 'main.wasm' } };
  const slicc = { abi: 'emscripten', commands };
  await kernel.writeFile(`${at}/package.json`, JSON.stringify({ slicc }));
  return kernel;
}

for (const [where, options] of MODES)
  test(`an Emscripten program ${where} that imports __syscall_poll and __syscall_poll_nonblocking starts: the first waits until a descriptor is ready or its timeout has passed, and the second only looks (#2848)`, {
    timeout: 120_000,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const kernel = await booted(t, options);
    const script = [
      'printf abc > f; mkfifo p; exec 8<>p',
      'polls <p 7<>f 8>&- | { read -r line; echo "$line"; sleep 0.3; printf x >&8; }',
      'echo "status ${PIPESTATUS[0]}"',
    ].join('\n');
    const r = await kernel.run(['bash', '-c', script], { cwd: '/tmp' });
    const failed = STEPS[Number(/status (\d+)/.exec(r.stdout)?.[1]) - 1]?.[0];
    assert.equal(failed, undefined);
    assert.deepEqual(r, { status: 0, stdout: 'waiting\nstatus 0\n', stderr: '' });
  });
