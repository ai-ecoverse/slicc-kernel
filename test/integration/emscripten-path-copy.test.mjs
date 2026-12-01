import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const probe = `(module
  (import "env" "__syscall_faccessat" (func $access (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (global $allocs (mut i32) (i32.const 0))
  (global $word (mut i32) (i32.const 0))
  (global $budget (mut i32) (i32.const 1024))
  (global $padding (mut i32) (i32.const -1))
  (data (i32.const 1024) "x\\e9\\00\\00")
  (func (export "emscripten_stack_get_free") (result i32) (global.get $budget))
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32)
    (global.set $word (i32.load (global.get $sp)))
    (global.set $padding (i32.load offset=2 (global.get $sp)))
    (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (memory.fill (global.get $sp) (i32.const 91) (local.get 0))
    (global.set $allocs (i32.add (global.get $allocs) (i32.const 1)))
    (global.get $sp))
  (func (export "__main_argc_argv") (param i32 i32) (result i32) (local $saved i32)
    (local.set $saved (global.get $sp))
    (global.set $allocs (i32.const 0))
    (if (i32.ne (call $access (i32.const -100) (i32.const 1024) (i32.const 0) (i32.const 0)) (i32.const -28)) (then (return (i32.const 3))))
    (if (global.get $padding) (then (return (i32.const 4))))
    (if (i32.ne (call $access (i32.const -100) (i32.const 0) (i32.const 0) (i32.const 0)) (i32.const -44)) (then (return (i32.const 5))))
    (global.set $budget (i32.const 1))
    (if (i32.ne (call $access (i32.const -100) (i32.const 1024) (i32.const 0) (i32.const 0)) (i32.const -48)) (then (return (i32.const 6))))
    (if (i32.ne (global.get $allocs) (i32.const 1)) (then (return (i32.const 1))))
    (if (i32.ne (global.get $sp) (local.get $saved)) (then (return (i32.const 2))))
    (i32.ne (global.get $word) (i32.load (i32.const 1024)))))`;

test('a checked Emscripten path reserves and restores one stack slot containing the original bytes and NUL', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  const wabt = await wabtInit();
  const mod = wabt.parseWat('path-copy.wat', probe);
  await kernel.writeFile('/node_modules/copy/probe.wasm', mod.toBinary({}).buffer);
  mod.destroy();
  const glue = await readFile(new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url), 'utf8');
  const key = '__syscall_faccessat:___syscall_faccessat';
  assert.ok(glue.includes(key));
  await kernel.writeFile(
    '/node_modules/copy/probe.js',
    glue.replace(
      key,
      '__syscall_faccessat:(fd,p)=>p===0?-44:p===wasmExports.emscripten_stack_get_current()?-28:-29'
    )
  );
  await kernel.writeFile(
    '/node_modules/copy/package.json',
    JSON.stringify({
      slicc: {
        abi: 'emscripten',
        commands: { pathcopy: { glue: 'probe.js', wasm: 'probe.wasm' } },
      },
    })
  );
  const r = await kernel.run(['pathcopy'], { cwd: '/tmp' });
  assert.equal(r.status, 0, `status ${r.status}: ${r.stderr}`);
});
