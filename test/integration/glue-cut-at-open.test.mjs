import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import { createLiveVfsPlugin } from '../../src/realm/live-vfs-fs.ts';
import { ReplacedLookup } from '../../src/realm/sync-fs-wire.ts';

const RELOOKUPS = 16;
const O_RDWR = 2;
const O_TRUNC = 0o1000;

async function mounted(over = {}) {
  const glue = await readFile(new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url), 'utf8');
  const load = compileFunction(`${glue}\nreturn FS;`, ['Module', 'require', '__dirname']);
  const fs = load({ instantiateWasm: () => ({}) }, createRequire(import.meta.url), '.');
  const did = [];
  let size = 9;
  let handles = 0;
  const directory = { isDirectory: true, isFile: false, size: 0, mode: 0o755, ino: 1 };
  const file = () => ({
    isDirectory: false,
    isFile: true,
    size,
    mode: 0o644,
    ino: 2,
    ranged: true,
  });
  const stat = (path) => (path === '/w' ? directory : file());
  const io = {
    pread: () => new Uint8Array(0),
    pwrite: () => did.push('write'),
    truncate: (_path, to) => {
      did.push(`cut ${to}`);
      over.cut?.();
      size = to;
    },
  };
  const bridge = {
    ...io,
    stat,
    lstat: stat,
    keptStat: file,
    pinned: () => io,
    openedStat: () => over.current?.() && file(),
    hold: (_path, on, open) => {
      if (!open) return undefined;
      if (on) over.hold?.();
      did.push(on ? 'hold' : 'let go');
      return on ? ++handles : undefined;
    },
  };
  fs.mkdir('/w');
  fs.mount(createLiveVfsPlugin(fs), { root: '/w', bridge }, '/w');
  return { fs, did, size: () => size };
}

test('the glue holds a file before it empties it, so that the kernel knows who will save it (#3110)', async () => {
  const { fs, did, size } = await mounted();
  const file = fs.open('/w/f', O_RDWR | O_TRUNC);
  assert.deepEqual(did, ['hold', 'cut 0']);
  assert.equal(size(), 0);
  assert.equal(fs.fstat(file.fd).size, 0);
  fs.close(file);
  assert.deepEqual(did, ['hold', 'cut 0', 'let go']);
});

test('a file that cannot be emptied is not opened, and nothing stays held (#3110)', async () => {
  const { fs, did } = await mounted({
    cut: () => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    },
  });
  const before = fs.streams.filter(Boolean).length;
  assert.throws(() => fs.open('/w/f', O_RDWR | O_TRUNC), { errno: 29 });
  assert.deepEqual(did, ['hold', 'cut 0', 'let go']);
  assert.equal(fs.streams.filter(Boolean).length, before);
});

test('an open to read that empties a file which is open already empties it at once (#3110)', async () => {
  const { fs, did } = await mounted();
  const reader = fs.open('/w/f', 0);
  fs.open('/w/f', O_TRUNC);
  assert.deepEqual(did, ['hold', 'cut 0', 'hold']);
  assert.equal(fs.fstat(reader.fd).size, 0);
});

test('a file that is replaced again and again while it is opened is emptied once (#3110)', async () => {
  let tries = 0;
  const { fs, did } = await mounted({
    hold: () => {
      if (++tries <= RELOOKUPS) throw new ReplacedLookup('/w/f');
    },
    current: () => tries > RELOOKUPS,
  });
  fs.open('/w/f', O_RDWR | O_TRUNC);
  assert.deepEqual(did, ['hold', 'cut 0']);
});
