import assert from 'node:assert/strict';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const GET = 3;
const SET = 4;
const OUT = 16;
const call = (name, ...args) => `(call $${name} ${args.map((n) => `(i32.const ${n})`).join(' ')})`;
const result = `(i32.load (i32.const ${OUT}))`;
const checks = [
  [call('slicc', GET, 0, OUT), 0],
  [result, 1],
  [call('groups', 0, 0), 0],
  [call('ids', -1, -1, 19, -1, -1, -1), 0],
  [call('slicc', GET, 0, OUT), 0],
  [result, 1],
  [call('ids', 19, 19, 19, -1, -1, -1), 0],
  [call('wasix', GET, 0, OUT), 0],
  [result, 0],
  [call('wasix', SET, 1, OUT), 0],
  [call('slicc', GET, 0, OUT), 0],
  [result, 1],
  [call('slicc', SET, 0, OUT), 0],
  [result, 0],
  [call('wasix', SET, 2, OUT), 28],
  [call('wasix', 999, 0, OUT), 28],
  [call('slicc', SET, 1, 65535), 21],
  [call('wasix', GET, 0, OUT), 0],
  [result, 0],
];

const PROBE = `(module
  (import "slicc" "prctl" (func $slicc (param i32 i32 i32) (result i32)))
  (import "wasix_32v1" "prctl" (func $wasix (param i32 i32 i32) (result i32)))
  (import "slicc" "cred_set" (func $ids (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "slicc" "groups_set" (func $groups (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    ${checks.map(([value, want], i) => `(if (i32.ne ${value} (i32.const ${want})) (then ${call('exit', i + 1)}))`).join('\n')}))`;

for (const blocking of ['sync', 'async']) {
  test(`slicc and WASIX prctl share dumpability across credential changes (${blocking})`, {
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', blocking });
    t.after(() => kernel.terminate());
    const wat = (await wabtInit()).parseWat('prctl.wat', PROBE);
    try {
      await kernel.writeFile('/tmp/prctl.wasm', wat.toBinary({}).buffer, { mode: 0o755 });
    } finally {
      wat.destroy();
    }
    const r = await kernel.run(['/tmp/prctl.wasm']);
    assert.deepEqual(
      r,
      { status: 0, stdout: '', stderr: '' },
      JSON.stringify(checks[r.status - 1] ?? r)
    );
  });
}
