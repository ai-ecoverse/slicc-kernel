import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { attachKernel, createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';

async function installCopy(kernel) {
  const wabt = await wabtInit();
  const probe = wabt.parseWat(
    'copy-miss.wat',
    `(module
    (import "wasi_snapshot_preview1" "path_filestat_get" (func $stat (param i32 i32 i32 i32 i32) (result i32)))
    (import "wasix_32v1" "proc_raise_interval" (func $alarm (param i32 i64 i32) (result i32)))
    (import "slicc_fs" "path_copy_file" (func $copy (param i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (data (i32.const 0) "src") (data (i32.const 16) "parent/leaf")
    (func $expect (param $got i32) (param $want i32)
      (if (i32.ne (local.get $got) (local.get $want)) (then (call $exit (i32.add (i32.const 100) (local.get $got))))))
    (func $miss (call $expect (call $stat (i32.const 3) (i32.const 0) (i32.const 16) (i32.const 6) (i32.const 128)) (i32.const 44)))
    (func (export "_start")
      (call $expect (call $stat (i32.const 3) (i32.const 0) (i32.const 0) (i32.const 3) (i32.const 128)) (i32.const 0))
      (call $miss)
      (call $expect (call $alarm (i32.const 14) (i64.const 0) (i32.const 0)) (i32.const 0))
      (call $miss)
      (call $exit (call $copy (i32.const 3) (i32.const 0) (i32.const 3) (i32.const 3) (i32.const 16) (i32.const 11) (i32.const 420) (i32.const 1)))))`
  );
  try {
    await kernel.writeFile(
      '/node_modules/copymiss/package.json',
      JSON.stringify({ slicc: { abi: 'wasi', commands: { copymiss: { wasm: 'main.wasm' } } } })
    );
    await kernel.writeFile('/node_modules/copymiss/main.wasm', probe.toBinary({}).buffer);
  } finally {
    probe.destroy();
  }
}

const creates = ['mkdir', 'symlink', 'mknod', 'mkfifo', 'open', 'rename-slash'];
const rows = [
  ...['copy', 'rename', 'link', ...creates].map((op) => ({ op, mode: 0o733 })),
  ...[0o700, 0o711].flatMap((mode) => creates.map((op) => ({ op, mode }))),
];
for (const { op, mode } of rows) {
  const allowed = mode === 0o733;
  test(`${op === 'copy' ? 'WASI copy' : 'glue ' + op} ${allowed ? 'uses' : 'refuses'} a peer-created ${mode.toString(8)} parent which the process still sees as missing`, async (t) => {
    const root = memoryRoot(),
      meta = new MemoryMeta(),
      peer = new OpfsFs(root, meta);
    peer.trackOwners();
    const kernel = await createNodeKernel({ root, meta, users: 'enforce' });
    t.after(() => kernel.terminate());
    const cwd = '/home/cone';
    await kernel.users.add({ name: 'cone' });
    if (op === 'copy') await installCopy(kernel);
    else {
      for (const f of ['package.json', 'bin/slashcalls', 'bin/slashcalls.wasm'])
        await kernel.writeFile(
          '/node_modules/slashcalls/' + f,
          await readFile(new URL('fixtures/slashcalls/' + f, import.meta.url))
        );
    }
    await kernel.writeFile(`${cwd}/src`, 'kept\n', { mode: 0o666 });
    if (op === 'rename-slash') {
      await kernel.writeFile(`${cwd}/tree/marker`, 'moved');
      await kernel.chmod(`${cwd}/tree`, 0o777);
    }
    if (op !== 'copy') await kernel.chmod(cwd, 0o300);
    let pid,
      made = false;
    t.mock.method(performance, 'now', () => 1234);
    setTestSyscallHook(async (c) => {
      if (c.pid !== pid || c.op !== 'proc-alarm' || made) return;
      await peer.mkdir(`${cwd}/parent`, {
        owner: { uid: 0, gid: 0, mode },
      });
      if (mode === 0o711)
        await peer.writeFile(`${cwd}/parent/marker`, 'searchable', { uid: 0, gid: 0, mode: 0o444 });
      made = true;
    });
    t.after(() => setTestSyscallHook(undefined));
    const r = await kernel.run(op === 'copy' ? ['copymiss'] : ['slashcalls', 'parent-miss', op], {
      cwd,
      user: 'cone',
      onStarted: (p) => {
        pid = p;
      },
    });
    assert.equal(made, true, JSON.stringify(r));
    assert.deepEqual(r, { status: allowed ? 0 : 2, stdout: '', stderr: '' });
    const leaf = `${cwd}/parent/leaf`;
    if (!allowed) {
      await assert.rejects(peer.lstat(leaf), { code: 'ENOENT' });
      if (mode === 0o711) {
        const client = await attachKernel(await kernel.connect({ user: 'cone' }));
        t.after(() => client.close());
        assert.equal(
          new TextDecoder().decode(await client.fs.readFile(`${cwd}/parent/marker`)),
          'searchable'
        );
      }
      assert.equal(await peer.readFile(`${cwd}/src`), 'kept\n');
      if (op === 'rename-slash') assert.equal(await peer.readFile(`${cwd}/tree/marker`), 'moved');
      return;
    }
    if (op === 'link') assert.equal(await peer.exists(leaf), false);
    else if (op === 'mkdir') assert.equal((await peer.stat(leaf)).isDirectory, true);
    else if (op === 'symlink') assert.equal(await peer.readlink(leaf), '../src');
    else if (op === 'mkfifo') assert.equal((await peer.lstat(leaf)).isFifo, true);
    else if (op === 'mknod') assert.equal((await peer.lstat(leaf)).isFile, true);
    else if (op === 'rename-slash') {
      assert.equal(await peer.readFile(`${leaf}/marker`), 'moved');
      assert.equal(await peer.exists(`${cwd}/tree`), false);
    } else assert.equal(await peer.readFile(leaf), op === 'open' ? 'created' : 'kept\n');
    if (op !== 'rename') assert.equal(await peer.readFile(`${cwd}/src`), 'kept\n');
    else assert.equal(await peer.exists(`${cwd}/src`), false);
  });
}
