import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const wat = `(module
  (import "env" "m" (func $mkdir (param i32 i32 i32) (result i32)))
  (import "env" "begin" (func $begin))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (data (i32.const 1024) "example\\00")
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func (export "__main_argc_argv") (param i32 i32) (result i32)
    (call $begin)
    (call $mkdir (i32.const -100) (i32.const 1024) (i32.const 511))))`;

async function probe(t, missing) {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  const wabt = await wabtInit();
  const mod = wabt.parseWat('composed.wat', wat);
  await kernel.writeFile('/node_modules/compose/main.wasm', mod.toBinary({}).buffer);
  mod.destroy();
  const base = await readFile(new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url), 'utf8');
  const marker = 'var wasmImports={';
  assert.ok(base.includes(marker));
  const body = [
    'var reads=0;',
    'function begin(){const cwd=FS.cwd.bind(FS);FS.cwd=()=>{reads++;return cwd()};reads=0}',
    'function ___syscall_mkdirat(fd,path,mode){return reads===0?1:mode!==493?2:typeof path!=="object"||SYSCALLS.getStr(path)!=="example"?3:0}',
    ...(missing ? [`function ___syscall_${missing}(){return 0}`] : []),
    `${marker}m:___syscall_mkdirat,begin,`,
  ].join('\n');
  await kernel.writeFile('/node_modules/compose/main.js', base.replace(marker, body));
  await kernel.writeFile(
    '/node_modules/compose/package.json',
    JSON.stringify({
      slicc: { abi: 'emscripten', commands: { compose: { glue: 'main.js', wasm: 'main.wasm' } } },
    })
  );
  return kernel.run(['compose'], { cwd: '/tmp' });
}

test('a minified creation import keeps both the mode mask and the checked relative-path lookup', async (t) => {
  const r = await probe(t, false);
  assert.equal(r.status, 0, `status ${r.status}: ${r.stderr}`);
});

for (const missing of ['symlinkat', 'linkat']) {
  test(`a declared ${missing} handler with no matching import prevents startup`, async (t) => {
    const r = await probe(t, missing);
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes(`cannot find the glue's __syscall_${missing}`), r.stderr);
  });
}
