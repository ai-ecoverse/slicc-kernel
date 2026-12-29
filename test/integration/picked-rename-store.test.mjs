import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { Launcher } from '../../src/launcher.ts';
import { openMedia } from '../../src/mount/media.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { MINE, watchedDisk } from './cut-rename.mjs';

const TIMEOUT = { timeout: 60_000 };
const DRIVE = 'fsa:drive';

async function computer() {
  const disk = await watchedDisk();
  disk.handle.notClonable = () => {};
  const factory = new IDBFactory();
  const names = async () => (await factory.databases()).map(({ name }) => name).sort();
  return {
    disk,
    factory,
    names,
    media: () => openMedia('kb:media', factory, async () => disk.handle),
  };
}

async function booted(t, media) {
  const fs = new OpfsFs(memoryRoot());
  await fs.mkdir('/mnt');
  await fs.mkdir('/mnt/kb');
  const kernel = new Launcher({ fs, users: 'off', ...(media && { media }) });
  t.after(() => kernel.unmountAll());
  const { state } = await kernel.mount({ type: 'fsa', source: DRIVE, target: '/mnt/kb' });
  return { kernel, state };
}

async function renameUntil(kernel, disk, op, path) {
  const { promise, resolve } = Promise.withResolvers();
  disk.step = async (step) => {
    if (step.op !== op || step.path !== path) return;
    resolve();
    await new Promise(() => {});
  };
  void kernel.fs.rename('/mnt/kb/a', '/mnt/kb/b').catch(() => {});
  await promise;
  disk.step = undefined;
}

const pageGone = (t) => {
  const held = new Map();
  let page = 0;
  t.mock.getter(navigator, 'locks', () => {
    const mine = page;
    return {
      request: async (name, run) => {
        await held.get(name)?.over;
        const { promise, resolve } = Promise.withResolvers();
        held.set(name, { page: mine, over: promise, resolve });
        try {
          return await run();
        } finally {
          resolve();
        }
      },
    };
  });
  return () => {
    for (const lock of held.values()) if (lock.page === page) lock.resolve();
    page++;
  };
};

const listed = (kernel) => kernel.pageMounts().find(({ target }) => target === '/mnt/kb');
const FILES = { 1: 'one', 2: 'two' };

test(
  'a new kernel on the same databases finishes or undoes what the last one was cut off in, and says what it had to leave (#3007)',
  TIMEOUT,
  async (t) => {
    t.mock.method(console, 'warn', () => {});
    for (const [op, path, change, after] of [
      ['close', '/b/2', undefined, { a: FILES }],
      ['removeEntry', '/a/2', undefined, { b: FILES }],
      ['close', '/b/2', '/b/1', { a: FILES, b: { 1: MINE, 2: '' } }],
    ]) {
      const { disk, media, names } = await computer();
      const gone = pageGone(t);
      const first = await booted(t, await media());
      assert.equal(first.state, 'nomedium');
      assert.deepEqual(await names(), ['kb:media']);
      await first.kernel.insert('/mnt/kb', disk.handle);
      for (const [name, text] of Object.entries(FILES)) await disk.write(`/a/${name}`, text);
      await renameUntil(first.kernel, disk, op, path);
      assert.deepEqual(await names(), ['kb:media', 'kb:media:renames']);
      gone();
      if (change) await disk.write(change, MINE);
      const { kernel, state } = await booted(t, await media());
      assert.equal(state, 'ok');
      const there = await kernel.fs.readdir('/mnt/kb/a').catch((err) => err.code);
      assert.deepEqual(there, after.a ? ['1', '2'] : 'ENOENT');
      assert.deepEqual(disk.tree(), after);
      assert.deepEqual((await kernel.fs.readdir('/mnt/kb')).sort(), Object.keys(after));
      const [a, b] = ['/mnt/kb/a', '/mnt/kb/b'];
      assert.deepEqual(
        listed(kernel).leftRenames,
        change ? [{ from: a, to: b, left: [a, b] }] : undefined
      );
      assert.deepEqual(await (await media()).renames.list(), []);
      t.mock.restoreAll();
      t.mock.method(console, 'warn', () => {});
    }
  }
);

test(
  'without a store of its own a kernel remembers no rename, and touches nothing (#3007)',
  TIMEOUT,
  async (t) => {
    const { disk, names } = await computer();
    const gone = pageGone(t);
    const first = await booted(t);
    await first.kernel.insert('/mnt/kb', disk.handle);
    for (const [name, text] of Object.entries(FILES)) await disk.write(`/a/${name}`, text);
    await renameUntil(first.kernel, disk, 'close', '/b/2');
    gone();
    const { kernel } = await booted(t);
    await kernel.insert('/mnt/kb', disk.handle);
    assert.deepEqual((await kernel.fs.readdir('/mnt/kb')).sort(), ['a', 'b']);
    assert.deepEqual(disk.tree(), { a: FILES, b: { 1: 'one', 2: '' } });
    assert.deepEqual(await names(), []);
  }
);

test(
  'a rename that fails and can’t be undone is undone by the next mount, also without a store (#3007)',
  TIMEOUT,
  async (t) => {
    t.mock.method(console, 'warn', () => {});
    for (const stored of [true, false]) {
      const { disk, media } = await computer();
      const { kernel } = await booted(t, stored ? await media() : undefined);
      await kernel.insert('/mnt/kb', disk.handle);
      for (const [name, text] of Object.entries(FILES)) await disk.write(`/a/${name}`, text);
      disk.step = ({ op, path }) => {
        if (op === 'close' && path === '/b/2') throw new DOMException('full', 'QuotaExceededError');
        if (op === 'removeEntry') throw new DOMException('no', 'UnknownError');
      };
      await assert.rejects(kernel.fs.rename('/mnt/kb/a', '/mnt/kb/b'));
      disk.step = undefined;
      assert.deepEqual(disk.tree(), { a: FILES, b: { 1: 'one', 2: '' } });
      await kernel.umount('/mnt/kb');
      const { state } = await kernel.mount({ type: 'fsa', source: DRIVE, target: '/mnt/kb' });
      assert.equal(state, 'ok');
      assert.deepEqual(await kernel.fs.readdir('/mnt/kb/a'), ['1', '2']);
      await assert.rejects(kernel.fs.stat('/mnt/kb/b'), { code: 'ENOENT' });
      assert.deepEqual(disk.tree(), { a: FILES });
    }
  }
);

test(
  'a record whose folder is gone for good goes too after 30 days, and not before (#3007)',
  TIMEOUT,
  async () => {
    const { disk, factory, media } = await computer();
    const root = await disk.handle.getDirectoryHandle('gone', { create: true });
    root.notClonable = () => {};
    const { renames } = await media();
    const days = (count) => Date.now() - count * 24 * 60 * 60 * 1000;
    const record = { root, names: ['/a', '/b'], kind: 'directory', leg: 1, phase: 'copy' };
    for (const [id, at] of Object.entries({ old: days(31), recent: days(29) }))
      await renames.put({ ...record, id, at });
    assert.deepEqual((await renames.list()).map(({ id }) => id).sort(), ['old', 'recent']);
    await disk.remove('/gone');
    assert.deepEqual(await renames.list(), []);
    const kept = await new Promise((resolve, reject) => {
      const request = factory.open('kb:media:renames');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const keys = request.result.transaction('renames').objectStore('renames').getAllKeys();
        keys.onsuccess = () => resolve(keys.result);
      };
    });
    assert.deepEqual(kept, ['recent']);
  }
);
