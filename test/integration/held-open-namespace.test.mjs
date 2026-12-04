import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function fixture(t, alias = false) {
  const name = crypto.randomUUID(),
    key = `slicc-directory-namespace:${name}`;
  const root = memoryRoot(),
    meta = new MemoryMeta();
  const exclusive = Promise.withResolvers(),
    shared = Promise.withResolvers();
  const locks = {
    query: () => navigator.locks.query(),
    request: (k, ...args) => {
      const run = navigator.locks.request(k, ...args);
      if (k === key) (args[0].mode === 'exclusive' ? exclusive : shared).resolve();
      return run;
    },
  };
  const fs = new OpfsFs(root, meta, name, { locks });
  const peer = new OpfsFs(root, meta, name, { locks });
  assert.ok(await fs.peers().joined());
  assert.ok(await peer.peers().joined());
  await fs.mkdir('/held');
  if (alias) {
    await fs.mkdir('/outside');
    await fs.symlink('/outside', '/held/link');
  }
  const target = alias ? '/outside/x' : '/held/x';
  const operand = alias ? 'link/x' : 'x';
  await fs.writeFile(target, 'original');
  await fs.writeFile('/incoming', 'replacement');
  const host = new Launcher({ fs, users: 'off', createWorker: assert.fail });
  t.after(() => host.unmountAll());
  const slot = await host.cwds.hold('/');
  t.after(() => host.cwds.release(slot));
  const parent = new WasmProcess(8, new FdTable(), {
    fs: host.processFs,
    nodes: host.nodes,
    reservePid: () => 9,
    ...host.heldFor(8, slot),
  });
  t.after(() => parent.fds.closeAll());
  const dir = parent.reserveDirectory(undefined, 3, { dir: '/held' }, await fs.stat('/held'));
  const frame = parent.spawnFrame({}, '/');
  t.after(() => frame.close());
  await frame.directory({ path: '/held', fd: dir });
  await frame.operand(operand, 'open');
  const open = () =>
    frame.child.syscall({
      op: 'fd-open-vfs',
      spawnOperand: operand,
      path: `/held/${operand}`,
      create: alias,
      flags: 0,
      position: 0,
    });
  const queue = async () => {
    const { held, pending } = await locks.query();
    const modes = (locks) => locks.filter((l) => l.name === key).map((l) => l.mode);
    return { held: modes(held), pending: modes(pending) };
  };
  const read = async (fd) => {
    const r = await frame.child.syscall({ op: 'fd-read', fd, max: 64 });
    assert.equal(r.ok, true, r.message);
    return new TextDecoder().decode(r.bytes);
  };
  return { fs, host, peer, key, queue, open, read, exclusive, shared, target };
}

for (const side of ['same-tab', 'peer', 'same-tab same-name'])
  test(`a held open queued before a ${side} rename installs the original file (#2440)`, {
    timeout: 10000,
  }, async (t) => {
    const alias = side === 'same-tab same-name';
    const { fs, host, peer, key, queue, open, read, exclusive, shared, target } = await fixture(
      t,
      alias
    );
    const granted = Promise.withResolvers(),
      release = Promise.withResolvers();
    const holder = navigator.locks.request(key, { mode: 'shared' }, () => {
      granted.resolve();
      return release.promise;
    });
    await granted.promise;
    let marker;
    const registered = Promise.withResolvers();
    const naming = host.pathMarks.namingOperation.bind(host.pathMarks);
    t.mock.method(host.pathMarks, 'namingOperation', (paths, replace) => {
      const result = naming(paths, () => {
        assert.equal(marker, 'original', 'local replacement entered before fd installation');
        return replace();
      });
      registered.resolve();
      return result;
    });
    const without = fs.withoutDirectoryChanges.bind(fs);
    t.mock.method(fs, 'withoutDirectoryChanges', (op) =>
      without(async () => {
        const fd = await op();
        marker = await read(fd);
        return fd;
      })
    );
    const opened = open();
    let renamed;
    try {
      await exclusive.promise;
      assert.deepEqual(await queue(), { held: ['shared'], pending: ['exclusive'] });
      const same = side !== 'peer';
      renamed = (same ? host.fs : peer).rename(alias ? target : '/incoming', target);
      await Promise.race([...(same ? [registered.promise] : []), shared.promise, renamed]);
      assert.deepEqual(await queue(), {
        held: ['shared'],
        pending: same ? ['exclusive'] : ['exclusive', 'shared'],
      });
    } finally {
      release.resolve();
    }
    const [r] = await Promise.all([opened, renamed, holder]);
    assert.equal(r.ok, true, r.message);
    assert.equal(marker, 'original');
    assert.equal(await peer.readFile(target), alias ? 'original' : 'replacement');
    assert.deepEqual(await queue(), { held: [], pending: [] });
  });

test('a relative open arriving during same-tab replacement waits outside the namespace (#2440)', {
  timeout: 10000,
}, async (t) => {
  const { fs, host, open, queue } = await fixture(t);
  const replacing = Promise.withResolvers(),
    release = Promise.withResolvers();
  const rm = fs.rm.bind(fs);
  t.mock.method(fs, 'rm', async (...args) => {
    replacing.resolve();
    await release.promise;
    return rm(...args);
  });
  const removed = host.fs.rm('/held/x');
  await replacing.promise;
  const registered = Promise.withResolvers();
  const metadata = host.pathMarks.metadata.bind(host.pathMarks);
  t.mock.method(host.pathMarks, 'metadata', (...args) => {
    const result = metadata(...args);
    registered.resolve();
    return result;
  });
  const opened = open();
  try {
    await registered.promise;
    assert.deepEqual(await queue(), { held: [], pending: [] });
  } finally {
    release.resolve();
  }
  const [r] = await Promise.all([opened, removed]);
  assert.equal(r.errno, 'ENOENT');
  assert.equal(await fs.exists('/held/x'), false);
  assert.deepEqual(await queue(), { held: [], pending: [] });
});
