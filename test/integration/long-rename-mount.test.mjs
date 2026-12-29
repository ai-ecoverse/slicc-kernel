import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { serveFilesystem } from '../../src/mount/driver.ts';
import { FSA_CAPABILITIES, removableMedium } from '../../src/mount/fsa.ts';
import { MountTable } from '../../src/mount/mount-fs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { diskFolder } from './disk-folder.mjs';

const LIMIT = 2500;
const SLOW = 450;
const PART = 4 * 1024 * 1024;

async function mounted(t, { rename } = {}) {
  const disk = diskFolder();
  const medium = removableMedium(() => {});
  medium.insert(disk.handle);
  const base = new OpfsFs(memoryRoot());
  await base.mkdir('/kb');
  const table = new MountTable({
    async open() {
      const { port1, port2 } = new MessageChannel();
      serveFilesystem(
        port2,
        rename ? { ...medium.handlers, rename } : medium.handlers,
        FSA_CAPABILITIES
      );
      return { port: port1, dispose: () => port1.close() };
    },
    busy: () => false,
    timeoutMs: LIMIT,
  });
  await table.mount({ type: 'picked', source: 'none', target: '/kb' }, base);
  t.after(() => table.umount('/kb', true));
  const fs = table.wrap(base);
  await fs.mkdir('/kb/big');
  await fs.writeFile('/kb/other.txt', 'other');
  const file = Object.getPrototypeOf(await disk.handle.getFileHandle('other.txt'));
  const { createWritable } = file;
  const slowly = (writable) => ({
    ...writable,
    async write(part) {
      await sleep(SLOW * Math.max(1, Math.ceil(part.size / PART)));
      return writable.write(part);
    },
  });
  const slow = {
    write: 0,
    start() {
      file.createWritable = async function (...args) {
        slow.write++;
        if (slow.write === slow.stopAt) return new Promise(() => {});
        return slowly(await createWritable.apply(this, args));
      };
    },
  };
  const state = () => table.list().find(({ target }) => target === '/kb').state;
  return { disk, fs, slow, state };
}

const names = (disk) => Object.keys(disk.tree()).sort();
const outcome = (p) =>
  p.then(
    () => 'ok',
    (err) => err.code
  );

test('a rename of a big folder that takes longer than a driver has to answer finishes, and the mount stays up for others (#3042)', {
  timeout: 60_000,
}, async (t) => {
  const { disk, fs, slow, state } = await mounted(t);
  for (let i = 0; i < 12; i++) await fs.writeFile(`/kb/big/f${i}`, `${i}`);
  slow.start();
  const began = performance.now();
  const renaming = outcome(fs.rename('/kb/big', '/kb/moved'));
  await sleep(LIMIT / 2);
  const inside = outcome(fs.readdir('/kb/big'));
  await sleep(LIMIT);
  assert.equal(new TextDecoder().decode(await fs.readFileBuffer('/kb/other.txt')), 'other');
  assert.equal(await renaming, 'ok');
  assert.ok(performance.now() - began > 2 * LIMIT, 'the rename took longer than two limits');
  assert.match(await inside, /^(EBUSY|ENOENT)$/);
  assert.equal(state(), 'ok');
  assert.deepEqual(names(disk), ['moved', 'other.txt']);
  assert.equal((await fs.readdir('/kb/moved')).length, 12);
});

test('one big file in a renamed folder counts as progress while its parts are written, and arrives whole (#3042)', {
  timeout: 60_000,
}, async (t) => {
  const { fs, slow, state } = await mounted(t);
  const bytes = new Uint8Array(8 * PART + 3).map((_, i) => (i * 31 + (i >> 16)) & 255);
  await fs.writeFile('/kb/big/film', bytes);
  slow.start();
  assert.equal(await outcome(fs.rename('/kb/big', '/kb/moved')), 'ok');
  assert.equal(slow.write, 1);
  assert.equal(state(), 'ok');
  assert.ok(Buffer.from(await fs.readFileBuffer('/kb/moved/film')).equals(Buffer.from(bytes)));
});

test('a rename that stops making progress still fails the mount after the limit, with every call that waits (#3042)', {
  timeout: 60_000,
}, async (t) => {
  const { disk, fs, slow, state } = await mounted(t);
  for (let i = 0; i < 8; i++) await fs.writeFile(`/kb/big/f${i}`, `${i}`);
  slow.stopAt = 3;
  slow.start();
  const began = performance.now();
  assert.equal(await outcome(fs.rename('/kb/big', '/kb/moved')), 'EIO');
  const took = performance.now() - began;
  assert.ok(took > LIMIT && took < 2 * SLOW + 2 * LIMIT, `${took} ms`);
  assert.equal(state(), 'failed');
  assert.equal(await outcome(fs.readdir('/kb')), 'EIO');
  assert.equal(Object.keys(disk.tree().big).length, 8);
});

test('a driver that says nothing while it renames has the limit it had (#3042)', {
  timeout: 60_000,
}, async (t) => {
  const { fs, state } = await mounted(t, { rename: () => sleep(3 * LIMIT) });
  const began = performance.now();
  assert.equal(await outcome(fs.rename('/kb/big', '/kb/moved')), 'EIO');
  assert.ok(performance.now() - began < 2 * LIMIT);
  assert.equal(state(), 'failed');
});
