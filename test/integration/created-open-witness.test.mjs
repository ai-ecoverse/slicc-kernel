import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dac } from '../../src/fs/dac.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { userCred } from '../../src/kernel/cred.ts';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

for (const exists of [false, true]) {
  test('a guarded shared-root append open ' +
    (exists
      ? 'authorizes the existing file without a creation grant'
      : 'installs the claimed handle and sidecar id before the launcher announces the hold'), {
    timeout: 10_000,
  }, async (t) => {
    const root = memoryRoot(),
      meta = new MemoryMeta(),
      channel = crypto.randomUUID();
    const fs = new OpfsFs(root, meta, channel),
      peer = new OpfsFs(root, meta, channel);
    assert.ok(await peer.peers().joined());
    assert.ok(await fs.peers().joined());
    const launcher = new Launcher({ fs, users: 'enforce', createWorker: assert.fail });
    t.after(() => launcher.unmountAll());
    assert.equal(launcher.locks.shared(), true);
    const { nodes } = launcher,
      path = '/log';
    if (exists) await fs.writeFile(path, 'old');
    const bind = t.mock.method(fs, 'bindId'),
      append = t.mock.method(fs, 'append');
    const opened = launcher.nodeOpened.bind(launcher),
      observed = [];
    t.mock.method(launcher, 'nodeOpened', (node) => {
      observed.push({ path: node.path, fid: node.fid, file: node.heldFile });
      opened(node);
    });
    const proc = new WasmProcess(7, new FdTable(), {
      fs: launcher.fs,
      nodes,
      owners: true,
      guard: { fs: launcher.fs, dac: launcher.dac },
    });
    t.after(() => proc.exit());
    const r = await proc.syscall({
      op: 'fd-open-vfs',
      path,
      flags: 0o2001,
      create: true,
      position: 0,
    });
    assert.ok(r.ok, r.message ?? r.errno);
    assert.equal(observed.length, 1);
    if (!exists) {
      assert.equal(typeof observed[0].fid, 'string');
      assert.equal(observed[0].fid, (await meta.get([path]))[0]?.fid);
      assert.equal(observed[0].file, await root.getFileHandle('log'));
      assert.equal(bind.mock.callCount(), 0);
    } else {
      assert.equal(nodes.holding(path).creation, undefined);
      assert.equal(bind.mock.callCount(), 1);
    }
    const wrote = await proc.syscall({ op: 'fd-write', fd: r.json, body: Uint8Array.of(33) });
    assert.ok(wrote.ok, wrote.message ?? wrote.errno);
    assert.equal(wrote.json, 1);
    if (!exists) {
      assert.equal(append.mock.callCount(), 1);
      const [, , witness] = append.mock.calls[0].arguments;
      assert.equal(witness.heldFile, observed[0].file);
      assert.equal(witness.heldFid, observed[0].fid);
    }
    await proc.syscall({ op: 'fd-close', fd: r.json });
    assert.equal(await fs.readFile(path), exists ? 'old!' : '!');
  });
}

test('a creation receipt is delivered once after the shared sidecar commits, never on collision or failed creation', async (t) => {
  const channel = crypto.randomUUID(),
    root = memoryRoot(),
    meta = new MemoryMeta();
  const disk = new OpfsFs(root, meta, channel),
    peer = new OpfsFs(root, meta, channel);
  assert.ok(await peer.peers().joined());
  assert.ok(await disk.peers().joined());
  const { promise, resolve } = Promise.withResolvers(),
    proceed = Promise.withResolvers();
  const update = meta.update.bind(meta);
  t.mock.method(meta, 'update', async (path, fn) => {
    if (path === '/new') {
      resolve();
      await proceed.promise;
    }
    if (path === '/full') throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    await update(path, fn);
  });
  const capture = t.mock.fn(),
    owner = { uid: 0, gid: 0, mode: 0o600 };
  const made = disk.createExclusive('/new', owner, undefined, capture);
  try {
    await promise;
    assert.equal(capture.mock.callCount(), 0);
  } finally {
    proceed.resolve();
  }
  await made;
  await assert.rejects(disk.createExclusive('/new', undefined, undefined, capture), {
    code: 'EEXIST',
  });
  await assert.rejects(disk.createExclusive('/full', owner, undefined, capture), {
    code: 'ENOSPC',
  });
  assert.equal(capture.mock.callCount(), 1);
  const [file] = capture.mock.calls[0].arguments;
  assert.equal(typeof file.fid, 'string');
  assert.equal(file.fid, (await meta.fresh(['/new']))[0].fid);
  assert.equal(file.heldFile, await root.getFileHandle('new'));
  assert.ok(await file.matches('/new'));
  await meta.update('/new', (row) => ({ ...row, fid: crypto.randomUUID() }));
  assert.equal(await file.matches('/new'), false);
  await disk.createExclusive('/not-opened');
  assert.equal(disk.fileIdWrites(), 1);
});

for (const exclusive of [false, true]) {
  test(
    'a direct ' +
      (exclusive ? 'exclusive' : 'ordinary') +
      ' open does not grant creator rights on collision',
    async (t) => {
      const disk = new OpfsFs(memoryRoot());
      disk.trackOwners();
      const path = '/work/entry',
        user = userCred(21, 21);
      await disk.mkdir('/work', { owner: { uid: 21, gid: 21, mode: 0o755 } });
      const proc = new WasmProcess(1, new FdTable(), {
        fs: disk,
        cred: user,
        owners: true,
        guard: { fs: disk, dac: new Dac('enforce') },
      });
      t.after(() => proc.exit());
      const create = disk.createExclusive.bind(disk);
      t.mock.method(disk, 'createExclusive', async (...args) => {
        await disk.writeFile(path, 'winner', { uid: 0, gid: 0, mode: 0o400 });
        return create(...args);
      });
      const result = await proc.syscall({
        op: 'fd-open-vfs',
        path,
        create: true,
        fifo: true,
        exclusive,
        truncate: true,
        flags: 1,
        position: 0,
      });
      assert.equal(result.errno, exclusive ? 'EEXIST' : 'EACCES');
      assert.equal(await disk.readFile(path), 'winner');
      assert.deepEqual(proc.fds.numbers(), []);
    }
  );
}

test('a solitary create hands over its handle without assigning a shared file id', async () => {
  const root = memoryRoot(),
    disk = new OpfsFs(root);
  let opened;
  await disk.createExclusive('/new', undefined, undefined, (file) => {
    opened = file;
  });
  assert.ok(opened);
  assert.equal(opened.heldFile, await root.getFileHandle('new'));
  assert.equal(opened.fid, undefined);
  assert.equal(disk.fileIdWrites(), 0);
});
