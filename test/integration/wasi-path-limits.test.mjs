import assert from 'node:assert/strict';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

test('WASI path lookup counts the stored UTF-8 spelling before normalization (#2035)', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  const wasm = await wabtInit();
  const statuses = [];
  for (const [name, bytes] of [
    ['max-name', Buffer.alloc(85, 0xff)],
    ['long-invalid-name', Buffer.alloc(86, 0xff)],
    ['missing-parent', Buffer.from(`/absent/${'x'.repeat(256)}`)],
    ['long-name', Buffer.from('é'.repeat(128))],
    ['long-parent', Buffer.from(`${'x'.repeat(256)}/../tmp`)],
    ['max-path', Buffer.alloc(4095, 47)],
    ['long-path', Buffer.alloc(4096, 47)],
  ]) {
    const data = Array.from(bytes, (b) => `\\${b.toString(16).padStart(2, '0')}`).join('');
    const mod = wasm.parseWat(
      `${name}.wat`,
      `(module
        (import "wasi_snapshot_preview1" "path_filestat_get" (func $stat (param i32 i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
        (memory (export "memory") 1)
        (data (i32.const 0) "${data}")
        (func (export "_start") (call $exit (call $stat (i32.const 3) (i32.const 1) (i32.const 0) (i32.const ${bytes.length}) (i32.const 8192)))))`
    );
    await kernel.writeFile(`/node_modules/${name}/probe.wasm`, mod.toBinary({}).buffer);
    mod.destroy();
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ slicc: { abi: 'wasi', commands: { [name]: { wasm: 'probe.wasm' } } } })
    );
    statuses.push((await kernel.run([name], { cwd: '/' })).status);
  }
  assert.deepEqual(statuses, [44, 37, 44, 37, 37, 0, 37]);
});
