import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const JSPI = typeof WebAssembly.Suspending === 'function';
const ROUTES = [
  ['when the kernel runs it', {}],
  ['on the async (JSPI) host', { blocking: 'async' }],
];

const WAT = `(module
  (import "env" "emscripten_random" (func $random (result f32)))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func (export "__main_argc_argv") (param i32 i32) (result i32)
    (local $left i32) (local $value f32) (local $before f32) (local $changes i32)
    (local.set $left (i32.const 1000))
    (local.set $before (call $random))
    (loop $again
      (local.set $value (call $random))
      (if (i32.eqz (i32.and
            (f32.ge (local.get $value) (f32.const 0))
            (f32.le (local.get $value) (f32.const 1))))
        (then (return (i32.const 1))))
      (local.set $changes
        (i32.add (local.get $changes) (f32.ne (local.get $value) (local.get $before))))
      (local.set $before (local.get $value))
      (local.set $left (i32.sub (local.get $left) (i32.const 1)))
      (br_if $again (local.get $left)))
    (if (i32.lt_u (local.get $changes) (i32.const 900)) (then (return (i32.const 2))))
    (i32.const 0)))`;

for (const [where, options] of ROUTES)
  test(`emscripten_random gives an Emscripten program ${where} floats from 0 to 1 that vary (#2816)`, {
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'off', emscripten: 'kernel', ...options });
    t.after(() => kernel.terminate());
    const wabt = await wabtInit();
    const mod = wabt.parseWat('random.wat', WAT);
    const at = '/node_modules/random';
    await kernel.writeFile(`${at}/main.wasm`, new Uint8Array(mod.toBinary({}).buffer));
    mod.destroy();
    const glue = new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url);
    await kernel.writeFile(`${at}/main.js`, await readFile(glue));
    const commands = { random: { glue: 'main.js', wasm: 'main.wasm' } };
    const slicc = { abi: 'emscripten', commands };
    await kernel.writeFile(`${at}/package.json`, JSON.stringify({ slicc }));
    assert.deepEqual(await kernel.run(['random'], { cwd: '/' }), {
      status: 0,
      stdout: '',
      stderr: '',
    });
  });
