import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { DirectoryTickets } from '../../src/kernel/directory-tickets.ts';
import { FdTable, heldFile } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function setup(t) {
  const fs = new OpfsFs(memoryRoot());
  await fs.mkdir('/original');
  const st = await fs.stat('/original');
  const id = `${st.dev ?? 0}:${st.ino}`;
  const fds = new FdTable();
  const proc = new WasmProcess(7, fds, {
    fs,
    reservePid: () => 8,
    directoryTickets: DirectoryTickets.forGlue({}, fds),
  });
  t.after(() => proc.exit());
  const ask = (r) => proc.syscall(r);
  return {
    fds,
    proc,
    ask,
    track: (slot) => ask({ op: 'fd-directory-track', slot, path: '/original', id }),
    promote: (slot, ticket) => ask({ op: 'fd-directory-promote-route', slot, ticket }),
  };
}

test('a glue directory open fails at the kernel limit rather than at first use', async (t) => {
  const { fds, track, promote } = await setup(t);
  for (let n = 0; n < FdTable.MAX_FDS; n++) fds.installAt(n, heldFile());
  assert.equal((await track(0)).errno, 'EMFILE');
  await fds.close(0);
  assert.equal((await track(0)).errno, 'EMFILE');
  await fds.close(753);
  const ticket = await track(0);
  assert.equal(ticket.ok, true);
  assert.equal(fds.has(753), false);
  assert.equal(fds.install(heldFile()), 0);
  assert.equal((await promote(0, ticket.json)).json.fd, 753);
});

test('ordinary allocations cannot spend capacity promised to an open directory', async (t) => {
  const { fds, proc, ask, track, promote } = await setup(t);
  for (let n = 0; n < FdTable.MAX_FDS - 2; n++) fds.installAt(n, heldFile());
  const a = await track(0),
    b = await track(1);
  assert.ok(a.ok && b.ok);
  assert.equal((await ask({ op: 'fd-reserve' })).errno, 'EMFILE');
  await fds.close(FdTable.MAX_FDS - 3);
  const beforeGroup = fds.numbers();
  const detached = await ask({
    op: 'fd-detached-group',
    path: '/file',
    orphan: { uid: 0, gid: 0, mode: 0o600, readonly: false },
    contents: new Uint8Array(),
    descriptions: [
      { flags: 0, position: 0 },
      { flags: 0, position: 0 },
    ],
  });
  assert.equal(detached.errno, 'EMFILE');
  assert.deepEqual(fds.numbers(), beforeGroup);
  fds.installAt(FdTable.MAX_FDS - 3, heldFile());
  assert.throws(() => fds.dup2(0, FdTable.MAX_FDS - 1), { code: 'EMFILE' });
  await assert.rejects(fds.dup2Clipboard(0, FdTable.MAX_FDS - 1), { code: 'EMFILE' });
  assert.equal(fds.dup2(0, 1), 1);
  const slots = new Int32Array(proc.directorySlots);
  Atomics.compareExchange(slots, 0, a.json, 0);
  Atomics.notify(slots, 0);
  const fresh = fds.install(heldFile(), 3);
  assert.equal(fresh, FdTable.MAX_FDS - 2);
  assert.equal((await promote(0, a.json)).errno, 'EBADF');
  const bound = await promote(1, b.json);
  assert.deepEqual([bound.json.root, bound.json.fd], ['/original', FdTable.MAX_FDS - 1]);
  assert.equal((await ask({ op: 'fd-reserve' })).errno, 'EMFILE');
});

test('a spawn setup process cannot inspect or retire the caller’s directory tickets', async (t) => {
  const { proc, ask, track } = await setup(t);
  const { json: ticket } = await track(0);
  const frame = proc.spawnFrame({}, '/');
  try {
    assert.equal(frame.child.directorySlots, undefined);
    assert.equal(
      (await frame.child.syscall({ op: 'fd-directory-inspect', slot: 0, ticket })).errno,
      'EBADF'
    );
    await frame.child.exit();
    assert.equal(
      (await ask({ op: 'fd-directory-inspect', slot: 0, ticket })).json.path,
      '/original'
    );
  } finally {
    await frame.close();
  }
});
