import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLiveVfsPlugin } from '../../src/realm/live-vfs-fs.ts';
import { glueFs } from './glue-fs.mjs';

test('a glue O_APPEND uses its own hold and does not buffer a failed root append (#2449)', async () => {
  const fs = await glueFs();
  let next = 0;
  const used = [];
  const st = (p) => ({
    isFile: p !== '/work',
    isDirectory: p === '/work',
    ino: 7,
    mode: 0o777,
    size: 1,
  });
  const bridge = {
    stat: st,
    lstat: st,
    readFile: () => Uint8Array.of(65),
    writeFile: assert.fail,
    hold: (_p, on, open) => (on && open ? ++next : undefined),
    append: assert.fail,
    pinned: (handle) => ({
      readFile: () => Uint8Array.of(65),
      writeFile: assert.fail,
      append: () => {
        used.push(handle);
        throw Object.assign(new Error('unable to verify the append'), { code: 'EIO' });
      },
    }),
  };
  fs.mkdir('/work');
  fs.mount(createLiveVfsPlugin(fs), { root: '/work', bridge }, '/work');
  const a = fs.open('/work/file', 0o2001),
    b = fs.open('/work/file', 0o2001);
  assert.notEqual(a.sliccHold.handle, b.sliccHold.handle);
  assert.throws(() => fs.write(b, Uint8Array.of(33), 0, 1), { errno: 29 });
  assert.deepEqual(used, [b.sliccHold.handle]);
  assert.equal(b.node.live.dirty, false);
  bridge.pinned = undefined;
  assert.throws(() => fs.write(b, Uint8Array.of(33), 0, 1), { errno: 72 });
  bridge.pinned = () => ({});
  assert.throws(() => fs.write(b, Uint8Array.of(33), 0, 1), { errno: 72 });
  assert.equal(b.node.live.dirty, false);
  fs.close(b);
  fs.close(a);
});
