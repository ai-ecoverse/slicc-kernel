import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dac } from '../../src/fs/dac.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { userCred } from '../../src/kernel/cred.ts';
import { FdTable, heldFile } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

test('promotion without a writable hold leaves a root-owned file unchanged', async (t) => {
  const fs = new OpfsFs(memoryRoot());
  fs.trackOwners();
  const path = '/sample';
  const before = Uint8Array.of(65, 66, 67);
  await fs.writeFile(path, before, { uid: 0, gid: 0, mode: 0o644 });
  const st = await fs.stat(path);
  assert.deepEqual([st.uid, st.mode & 0o777], [0, 0o644]);
  const write = t.mock.method(fs, 'writeFile', () => assert.fail('unexpected write-back'));
  const fds = new FdTable();
  const proc = new WasmProcess(7, fds, {
    fs,
    cred: userCred(1000, 1000),
    guard: { fs, dac: new Dac('enforce') },
  });
  t.after(() => proc.exit());
  const slot = heldFile();
  const fd = fds.install(slot, 3);
  const result = await proc.syscall({
    op: 'fd-promote',
    fd,
    path,
    flags: 0,
    dirty: true,
    contents: before.slice(),
  });
  assert.equal(result.errno, 'EBADF');
  assert.equal(fds.get(fd), slot);
  await fds.close(fd);
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(new Uint8Array(await fs.readFileBuffer(path)), before);
});
