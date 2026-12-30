import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leavesCopies } from '../../src/fs/leaves-copies.ts';
import {
  bytesSource,
  fileSource,
  IN_PLACE_BYTES,
  ReadGate,
  WriteAside,
} from '../../src/fs/write-aside.ts';
import { ended, webkitDisk } from './webkit-opfs.mjs';

const HIDDEN = '/.slicc-unlinked';
const SMALL = 'n'.repeat(2000);
const LARGE = 'n'.repeat(IN_PLACE_BYTES + 1);
const STEPS = { shown: (op) => op(), step: () => {} };

async function opened(disk, options) {
  const tab = disk.tab(options);
  const folder = () => tab.root.getDirectoryHandle(HIDDEN.slice(1), { create: true });
  const aside = new WriteAside({ locks: tab.locks, folder });
  const place = { dir: await tab.root.getDirectoryHandle('d', { create: true }), name: 'f' };
  return { tab, place, write: (text) => aside.whole(place, bytesSource(text), STEPS) };
}

async function put(disk, text) {
  const { place } = await opened(disk);
  const access = await (
    await place.dir.getFileHandle('f', { create: true })
  ).createSyncAccessHandle();
  access.write(new TextEncoder().encode(text), { at: 0 });
  access.close();
}

const CASES = [
  ['a new small file, in place', '', SMALL, false],
  ['a new large file, aside', '', LARGE, true],
  ['a small file over one with bytes, aside', 'old', SMALL, true],
  ['a large file over one with bytes, aside', 'old', LARGE, true],
  ['nothing over a file with bytes, in place', 'old', '', false],
];

for (const [what, old, text, aside] of CASES) {
  test(`${what}: whole, and nothing is left`, async () => {
    const disk = webkitDisk();
    await put(disk, old);
    const { tab, write } = await opened(disk);
    await write(text);
    assert.equal(disk.text('/d/f'), text);
    assert.deepEqual(disk.names(), ['/d/f']);
    assert.equal(tab.state.names.includes('move'), aside);
    assert.equal(tab.state.names.filter((name) => name === 'write').length, text ? 1 : 0);
    assert.deepEqual(disk.streams(), []);
  });

  test(`${what}: a tab that ends at any step leaves the old file or the new one (#3093)`, async () => {
    for (let dies = 2; ; dies++) {
      const disk = webkitDisk();
      await put(disk, old);
      const { tab, write } = await opened(disk, { dies });
      const over = Promise.withResolvers();
      const watch = setInterval(() => tab.state.dead && over.resolve(false), 1);
      const done = await Promise.race([
        write(text).then(
          () => true,
          (err) => {
            assert.ok(ended(err), err?.stack);
            return false;
          }
        ),
        over.promise,
      ]);
      clearInterval(watch);
      const found = disk.text('/d/f');
      const at = `step ${dies}, ${tab.state.names.at(-1)}: ${found?.length} bytes`;
      assert.ok(found === old || found === text, at);
      const left = disk.names(HIDDEN);
      const held = await disk.held();
      for (const path of left) {
        const id = path.slice(HIDDEN.length + 1, path.lastIndexOf('.'));
        assert.match(id, /^[0-9a-f-]{36}$/);
        assert.ok(!held.includes(`slicc-unlinked:${id}`), `${at}: nobody may sweep ${path}`);
      }
      if (!done) continue;
      assert.ok(dies > tab.state.steps);
      assert.deepEqual(left, []);
      return;
    }
  });
}

test('the lock on the hidden names is held before the first of them is there', async () => {
  const disk = webkitDisk();
  await put(disk, 'old');
  const seen = [];
  const { write } = await opened(disk, {
    before: async (name, path) => {
      if (name === 'make' && path.startsWith(HIDDEN)) seen.push(...(await disk.held()));
    },
  });
  await write(SMALL);
  assert.match(seen.join(), /^slicc-unlinked:[0-9a-f-]{36}$/);
});

test('a file that another tab has removed is not made again', async () => {
  for (const [text, when] of [
    [SMALL, 'getFileHandle'],
    [LARGE, 'make'],
  ]) {
    const disk = webkitDisk();
    await put(disk, 'old');
    const other = await opened(disk);
    let armed = false;
    const { write } = await opened(disk, {
      before: async (name) => {
        if (!armed || name !== when) return;
        armed = false;
        await other.place.dir.removeEntry('f');
      },
    });
    armed = true;
    await assert.rejects(write(text), { name: 'NotFoundError' });
    assert.deepEqual(disk.names(), []);
  }
});

test('a folder that took the name keeps what is in it, and nothing is put inside', async () => {
  const disk = webkitDisk();
  await put(disk, 'old');
  const other = await opened(disk);
  const { write } = await opened(disk, {
    before: async (name) => {
      if (name !== 'make') return;
      await other.place.dir.removeEntry('f');
      await other.place.dir.getDirectoryHandle('f', { create: true });
    },
  });
  await assert.rejects(write(SMALL), { name: 'TypeMismatchError' });
  assert.deepEqual(disk.names(), []);
});

test('a file that is copied while it changes is an error, not a mix', async () => {
  const disk = webkitDisk();
  await put(disk, 'x'.repeat(5 * 1024 * 1024));
  const { tab, place } = await opened(disk);
  const source = await place.dir.getFileHandle('f');
  const from = fileSource(await source.getFile(), () => source.getFile());
  assert.equal((await from.part(0, 9)).length, 9);
  await put(disk, 'y');
  await assert.rejects(async () => from.part(0, 9), { name: 'NotReadableError' });
  assert.equal(tab.state.dead, false);
});

test('a reader and the write that replaces its file take turns, and readers do not', async () => {
  const gate = new ReadGate();
  const seen = [];
  const step = (name, ms) => async () => {
    seen.push(name);
    await new Promise((resolve) => setTimeout(resolve, ms));
    seen.push(`${name} ends`);
  };
  await Promise.all([
    gate.run('/f', 'shared', step('one', 20)),
    gate.run('/f', 'shared', step('two', 5)),
    gate.run('/f', 'exclusive', step('move', 5)),
    gate.run('/f', 'shared', step('three', 0)),
  ]);
  const order = ['one', 'two', 'two ends', 'one ends', 'move', 'move ends', 'three', 'three ends'];
  assert.deepEqual(seen, order);
});

test('without room, a new file is empty again, and one with bytes keeps them', async () => {
  for (const [old, text] of [
    ['', SMALL],
    ['', LARGE],
    ['old', SMALL],
  ]) {
    const disk = webkitDisk();
    await put(disk, old);
    const { write } = await opened(disk, { room: () => 1000 });
    await assert.rejects(write(text), { code: 'ENOSPC' });
    assert.equal(disk.text('/d/f'), old);
    assert.deepEqual(disk.names(), ['/d/f']);
  }
});

test('a file that got bytes since the look is replaced, not written over', async () => {
  const disk = webkitDisk();
  await put(disk, '');
  let armed = true;
  const { tab, write } = await opened(disk, {
    before: async (name) => {
      if (name !== 'createSyncAccessHandle' || !armed) return;
      armed = false;
      await put(disk, 'theirs, and longer than nothing');
    },
  });
  await write('ours');
  assert.equal(disk.text('/d/f'), 'ours');
  assert.ok(tab.state.names.includes('move'));
});

test('a file in use for long is EBUSY, and nothing is left', async () => {
  const disk = webkitDisk();
  await put(disk, '');
  const other = await opened(disk);
  const access = await (await other.place.dir.getFileHandle('f')).createSyncAccessHandle();
  const { write } = await opened(disk);
  await assert.rejects(write(SMALL), { code: 'EBUSY' });
  access.close();
  await write(SMALL);
  assert.equal(disk.text('/d/f'), SMALL);
});

test('only a browser whose handles have no mode, and that is not Firefox, writes aside', () => {
  const scope = (prototype) => ({ FileSystemSyncAccessHandle: { prototype } });
  const safari = 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0';
  const firefox = 'Mozilla/5.0 (Macintosh; rv:150.0) Gecko/20100101 Firefox/150.0';
  assert.equal(leavesCopies(scope({}), safari), true);
  assert.equal(leavesCopies(scope({ mode: 'readwrite' }), safari), false);
  assert.equal(leavesCopies(scope({}), firefox), false);
  assert.equal(leavesCopies({}, safari), false);
  assert.equal(leavesCopies(), false);
});
