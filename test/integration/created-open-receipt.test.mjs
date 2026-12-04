import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { Created, Dac } from '../../src/fs/dac.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { userCred } from '../../src/kernel/cred.ts';
import { HeldPaths } from '../../src/mount/mount-fs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { OFLAGS, RIGHTS } from '../../src/process/wasi/wasi-abi.ts';
import { WasiFds } from '../../src/process/wasi/wasi-fds.ts';
import { dispatchSyncFs } from '../../src/realm/sync-fs-dispatch.ts';
import { mintSyncFsToken, revokeSyncFsToken } from '../../src/realm/sync-fs-token-registry.ts';
import { HOLD_CREATED, HOLD_READ, HOLD_WRITE } from '../../src/realm/sync-fs-wire.ts';
import { skip as skipJspi } from './cf/async-wasi-harness.mjs';

for (const sync of [false, true])
  for (const exclusive of [false, true])
    test(
      'JS ' +
        (sync ? 'sync' : 'async') +
        ' ' +
        (exclusive ? 'exclusive' : 'ordinary') +
        ' creation refuses a different entry before installing the fd',
      async (t) => {
        const root = memoryRoot(),
          meta = new MemoryMeta(),
          kernel = await createNodeKernel({ root, meta, users: 'enforce', warmWorker: false });
        t.after(() => kernel.terminate());
        const dir = await root.getDirectoryHandle('receipts', { create: true });
        await kernel.writeFile(
          '/node_modules/claimed/package.json',
          JSON.stringify({ slicc: { commands: { claimed: { abi: 'js', module: 'main.mjs' } } } })
        );
        await kernel.writeFile(
          '/node_modules/claimed/main.mjs',
          "export default async ctx=>{const api=ctx.argv[1]==='sync'?ctx.sync:ctx;try{const fd=await api.open('/receipts/new',{create:true,exclusive:ctx.argv[2]==='exclusive',write:true,mode:0o600});await fd.write(0,Uint8Array.of(8));await fd.close();await ctx.write(1,'ok');}catch(e){await ctx.write(1,e.code);}}"
        );
        let replaced = false;
        const update = meta.update.bind(meta);
        t.mock.method(meta, 'update', async (path, change) => {
          await update(path, change);
          if (path === '/receipts/new' && !replaced) {
            replaced = true;
            await (await dir.getFileHandle('new')).move(dir, 'original');
            const next = await dir.getFileHandle('new', { create: true }),
              stream = await next.createWritable();
            await stream.write('replacement');
            await stream.close();
          }
        });
        const r = await kernel.run([
          'claimed',
          sync ? 'sync' : 'async',
          exclusive ? 'exclusive' : 'ordinary',
        ]);
        assert.ok(replaced);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout, 'ESTALE');
        assert.equal(
          await (await (await dir.getFileHandle('new')).getFile()).text(),
          'replacement'
        );
        assert.equal((await (await dir.getFileHandle('original')).getFile()).size, 0);
      }
    );

for (const [emscripten, blocking] of [
  ['glue', 'sync'],
  ['kernel', 'sync'],
  ['kernel', 'async'],
])
  test('Emscripten ' +
    emscripten +
    ' (' +
    blocking +
    ') refuses a replacement at initial O_RDONLY|O_CREAT open', {
    skip: blocking === 'async' && skipJspi,
  }, async (t) => {
    const root = memoryRoot(),
      meta = new MemoryMeta(),
      kernel = await createNodeKernel({
        root,
        meta,
        emscripten,
        ...(blocking === 'async' && { blocking }),
        users: 'enforce',
        warmWorker: false,
      });
    t.after(() => kernel.terminate());
    const dir = await root.getDirectoryHandle('receipts', { create: true });
    const pkg = new URL('fixtures/fdtail/', import.meta.url);
    for (const name of ['package.json', 'bin/fdtail', 'bin/fdtail.wasm'])
      await kernel.writeFile('/node_modules/fdtail/' + name, await readFile(new URL(name, pkg)));
    const update = meta.update.bind(meta);
    let replaced = false;
    t.mock.method(meta, 'update', async (p, fn) => {
      await update(p, fn);
      if (p !== '/receipts/ro' || replaced) return;
      replaced = true;
      await (await dir.getFileHandle('ro')).move(dir, 'first');
      await dir.getFileHandle('ro', { create: true });
    });
    const r = await kernel.run(['fdtail', 'umask'], { cwd: '/receipts' });
    assert.ok(replaced);
    assert.equal(r.status, 5, r.stderr);
    assert.equal((await (await dir.getFileHandle('first')).getFile()).size, 0);
    assert.equal((await (await dir.getFileHandle('ro')).getFile()).size, 0);
  });

test('a WASI exclusive create returns a storage refusal without issuing the create again', () => {
  let calls = 0;
  const absent = () => {
    throw Object.assign(new Error('absent'), { code: 'ENOENT' });
  };
  const fds = new WasiFds(
    { sys: {} },
    {
      stat: absent,
      lstat: absent,
      create() {
        calls++;
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      },
    }
  );
  assert.throws(() => fds.open('/new', OFLAGS.CREAT | OFLAGS.EXCL, RIGHTS.FD_WRITE, 0), {
    code: 'ENOSPC',
  });
  assert.equal(calls, 1);
});

function bridge(t, fs) {
  const holds = new HeldPaths(),
    created = new Created(),
    cred = userCred(10, 10);
  const token = mintSyncFsToken({
    fs,
    cwd: '/',
    cred: () => cred,
    dac: new Dac('enforce'),
    pid: 1,
    created,
    hold: holds.hold.bind(holds),
    accessOf: holds.accessOf.bind(holds),
    heldAt: holds.pathOf.bind(holds),
    createdAt: holds.createdAt?.bind(holds),
  });
  t.after(() => revokeSyncFsToken(token));
  const ask = (op, path, args = {}) => dispatchSyncFs({ op, path, token, ...args });
  return {
    ask,
    holds,
    make: async (path, access, exclusive = false) => {
      const r = await ask('create', path, {
        opening: true,
        createAccess: access,
        exclusive,
        identity: true,
        mode: 0,
      });
      assert.ok(r.ok, r.message);
      assert.equal(typeof r.json.creationId, 'string');
      return r.json.creationId;
    },
    hold: (path, access, creationId) =>
      ask('hold', path, { mode: 3 | HOLD_CREATED | access, ...(creationId && { creationId }) }),
  };
}

for (const exclusive of [true, false])
  test(
    'a ' +
      (exclusive ? 'new exclusive' : 'non-exclusive') +
      ' created-file grant is consumed once by that open, not by another open of the name',
    async (t) => {
      const fs = new OpfsFs(memoryRoot(), new MemoryMeta());
      fs.trackOwners();
      await fs.mkdir('/docs', { owner: { uid: 10, gid: 10, mode: 0o755 } });
      const b = bridge(t, fs);
      const at = '/docs/original',
        receipt = await b.make(at, HOLD_WRITE, exclusive);
      assert.equal((await b.hold(at, HOLD_WRITE)).errno, 'EACCES');
      const first = await b.hold(at, HOLD_WRITE, receipt);
      assert.ok(first.ok, first.message);
      assert.equal(b.holds.accessOf(first.json), HOLD_WRITE);
      assert.equal((await b.hold(at, HOLD_WRITE, receipt)).errno, 'ESTALE');
      const narrow = await b.make('/docs/reader', HOLD_READ, exclusive);
      assert.equal((await b.hold('/docs/reader', HOLD_WRITE, narrow)).errno, 'ESTALE');
      assert.equal(b.holds.holding('/docs/reader'), false);
      const only = await b.make('/docs/newname', HOLD_READ, exclusive);
      await fs.symlink('/docs/newname', '/docs/alias');
      assert.equal((await b.hold('/docs/alias', HOLD_READ, only)).errno, 'ESTALE');
      assert.equal((await b.hold('/docs/newname', HOLD_READ, only)).errno, 'ESTALE');
    }
  );

test('mode-zero initial rights do not transfer to a new hold; an already-held description follows a kernel rename', async (t) => {
  const root = memoryRoot(),
    fs = new OpfsFs(root, new MemoryMeta());
  fs.trackOwners();
  await fs.mkdir('/docs', { owner: { uid: 10, gid: 10, mode: 0o755 } });
  const b = bridge(t, fs),
    path = '/docs/file';
  const grant = await b.make(path, HOLD_WRITE);
  const { json: handle } = await b.hold(path, HOLD_WRITE, grant);
  assert.equal((await b.ask('pread', path, { handle, offset: 0, length: 1 })).errno, 'EBADF');
  assert.ok((await b.ask('pwrite', path, { handle, offset: 0, body: Uint8Array.of(1) })).ok);
  await fs.rename(path, '/docs/moved');
  b.holds.renamed(path, '/docs/moved');
  await fs.writeFile(path, 'replacement');
  assert.ok((await b.ask('pwrite', path, { handle, offset: 1, body: Uint8Array.of(2) })).ok);
  assert.deepEqual(await fs.readFileBuffer('/docs/moved'), Uint8Array.of(1, 2));
  assert.equal(await fs.readFile(path), 'replacement');
  assert.ok((await b.ask('hold', path, { handle, mode: 2 })).ok);
  assert.equal(b.holds.createdAt(handle), undefined);
});

for (const blocking of ['sync', 'async'])
  test('a WASI path_open (' +
    blocking +
    ') cannot return a replacement as the file it just created', {
    skip: blocking === 'async' && skipJspi,
  }, async (t) => {
    const root = memoryRoot(),
      meta = new MemoryMeta(),
      k = await createNodeKernel({
        root,
        meta,
        ...(blocking === 'async' && { blocking }),
        users: 'enforce',
        warmWorker: false,
      });
    t.after(() => k.terminate());
    const dir = await root.getDirectoryHandle('receipts', { create: true });
    const pkg = '/node_modules/made-fd';
    const wabt = await wabtInit();
    const mod = wabt.parseWat(
      'made.wat',
      `(module
 (import "wasi_snapshot_preview1" "path_open" (func $open(param i32 i32 i32 i32 i32 i64 i64 i32 i32)(result i32)))
 (import "wasi_snapshot_preview1" "fd_close" (func $close(param i32)(result i32)))
 (import "wasi_snapshot_preview1" "proc_exit" (func $exit(param i32)))
 (memory(export "memory")1)(data(i32.const 16) "new")
 (func(export "_start")(local $r i32)(local.set $r(call $open(i32.const 3)(i32.const 0)(i32.const 16)(i32.const 3)(i32.const 1)(i64.const 64)(i64.const 0)(i32.const 0)(i32.const 40)))
 (if(i32.eqz(local.get $r))(then(drop(call $close(i32.load(i32.const 40))))))(call $exit(local.get $r))))`
    );
    try {
      await k.writeFile(pkg + '/main.wasm', mod.toBinary({}).buffer);
    } finally {
      mod.destroy();
    }
    await k.writeFile(
      pkg + '/package.json',
      JSON.stringify({ slicc: { abi: 'wasi', commands: { 'made-fd': { wasm: 'main.wasm' } } } })
    );
    const update = meta.update.bind(meta);
    let replaced = false;
    t.mock.method(meta, 'update', async (path, change) => {
      await update(path, change);
      if (!replaced && path === '/receipts/new') {
        replaced = true;
        await (await dir.getFileHandle('new')).move(dir, 'first');
        const h = await dir.getFileHandle('new', { create: true });
        const w = await h.createWritable();
        await w.write('next');
        await w.close();
      }
    });
    const result = await k.run(['made-fd'], { cwd: '/receipts' });
    assert.ok(replaced);
    assert.equal(result.status, 72, result.stderr);
    assert.equal(await (await (await dir.getFileHandle('new')).getFile()).text(), 'next');
  });

test('replacing a normally created entry before the local hold does not bind the later occupant, even with the same path inode', async (t) => {
  const root = memoryRoot(),
    fs = new OpfsFs(root, new MemoryMeta());
  fs.trackOwners();
  await fs.mkdir('/docs', { owner: { uid: 10, gid: 10, mode: 0o755 } });
  const b = bridge(t, fs),
    at = '/docs/plain',
    receipt = await b.make(at, HOLD_READ);
  const dir = await root.getDirectoryHandle('docs');
  await dir.removeEntry('plain');
  await dir.getFileHandle('plain', { create: true });
  const held = await b.hold(at, HOLD_READ, receipt);
  assert.equal(held.errno, 'ESTALE');
  assert.equal(b.holds.holding(at), false);
  assert.equal(await fs.readFile(at), '');
});
