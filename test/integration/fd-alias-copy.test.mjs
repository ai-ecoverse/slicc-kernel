import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const wasi = 'wasi_snapshot_preview1';
const path = (offset, s) => `(i32.const ${offset}) (i32.const ${s.length})`;
const cwd = '(i32.const 3)';
const msg = (offset, text) => `(data (i32.const ${offset}) "${text}")`;

test('slicc_fs copy resolves its source and destination through their own live directory descriptors', async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  for (const pkg of ['wasm-bash', 'wasm-coreutils']) {
    const base = new URL(`../../node_modules/@ai-ecoverse/${pkg}/`, import.meta.url);
    for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue;
      const f = join(e.parentPath, e.name);
      await kernel.writeFile(
        `/node_modules/@ai-ecoverse/${pkg}/${relative(fileURLToPath(base), f)}`,
        await readFile(f)
      );
    }
  }
  const as = { user: 'cone', cwd: '/home/cone' };
  const from = '/proc/self/fd/80/file',
    to = '/proc/self/fd/81/result';
  const wat = `(module
    (import "${wasi}" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasix_32v1" "fd_dup2" (func $dup (param i32 i32 i32 i32) (result i32)))
    (import "${wasi}" "proc_exit" (func $exit (param i32)))
    (import "slicc_fs" "path_chmod" (func $chmod (param i32 i32 i32 i32 i32) (result i32)))
    (import "slicc_fs" "path_copy_file" (func $copy (param i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    ${msg(0, 'p/a')} ${msg(8, 'p/b')} ${msg(16, 'p')} ${msg(32, from)} ${msg(96, to)}
    (func $check (param $err i32) (if (local.get $err) (then (call $exit (local.get $err)))))
    (func $dir (param $at i32) (param $fd i32)
      (call $check (call $open ${cwd} (i32.const 1) (local.get $at) (i32.const 3) (i32.const 2) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 200)))
      (call $check (call $dup (i32.load (i32.const 200)) (local.get $fd) (i32.const 0) (i32.const 204)))
      (if (i32.ne (i32.load (i32.const 204)) (local.get $fd)) (then (call $exit (i32.const 70)))))
    (func (export "_start")
      (call $dir (i32.const 0) (i32.const 80)) (call $dir (i32.const 8) (i32.const 81))
      (call $check (call $chmod ${cwd} ${path(16, 'p')} (i32.const 384) (i32.const 0)))
      (call $check (call $copy ${cwd} ${path(32, from)} ${cwd} ${path(96, to)} (i32.const 420) (i32.const 1)))))`;
  const wabt = await wabtInit();
  const mod = wabt.parseWat('dircopy.wat', wat);
  await kernel.writeFile(
    '/node_modules/dircopy/package.json',
    JSON.stringify({ slicc: { abi: 'wasi', commands: { dircopy: { wasm: 'main.wasm' } } } })
  );
  await kernel.writeFile('/node_modules/dircopy/main.wasm', mod.toBinary({}).buffer);
  mod.destroy();
  const made = await kernel.run(
    ['bash', '-c', 'mkdir -p p/a p/b && printf payload > p/a/file'],
    as
  );
  assert.equal(made.status, 0, made.stderr);
  const result = await kernel.run(['dircopy'], as);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(new TextDecoder().decode(await kernel.readFile('/home/cone/p/b/result')), 'payload');
});
