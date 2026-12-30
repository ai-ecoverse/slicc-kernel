import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkLanding } from '../../src/fs/landing.ts';
import { LastingStorage } from '../../src/fs/lasting.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { webkitDisk } from './webkit-opfs.mjs';

const FILES = { '/d/f': 'f', '/d/g': 'g' };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tabs(disk, aside) {
  const meta = new MemoryMeta();
  const channel = `slicc-kernel-dirs:meets-${crypto.randomUUID()}`;
  return async (options) => {
    const { root, locks } = disk.tab(options);
    const storage = await LastingStorage.start({ top: async () => root, locks });
    const fs = new OpfsFs(storage.root(), meta, channel, { ranged: true, aside, locks });
    fs.trackOwners();
    await fs.peers().joined();
    return fs;
  };
}

const MEETS = [
  {
    what: 'renames the same file',
    act: (fs) => fs.rename('/d/f', '/d/other'),
    to: '/d/new',
    codes: ['ENOENT'],
    left: [{ '/d/other': 'f' }, { '/d/new': 'f' }],
  },
  {
    what: 'removes the same file',
    act: (fs) => fs.rm('/d/f'),
    to: '/d/new',
    codes: ['ENOENT'],
    left: [{}, { '/d/new': 'f' }],
  },
  {
    what: 'removes the file at the new name',
    act: (fs) => fs.rm('/d/g'),
    to: '/d/g',
    codes: [],
    gone: ['/d/g'],
    left: [{ '/d/g': 'f' }, {}],
  },
  {
    what: 'renames another file to the new name',
    act: (fs) => fs.rename('/d/g', '/d/new'),
    to: '/d/new',
    codes: [],
    gone: ['/d/g'],
    left: [{ '/d/new': 'f' }, { '/d/new': 'g' }],
  },
  {
    what: 'removes the folder of the new name',
    act: (fs) => fs.rm('/e', { recursive: true }),
    to: '/e/new',
    codes: ['ENOENT'],
    left: [{ '/d/f': 'f' }, {}],
  },
  {
    what: 'makes a folder at the new name',
    act: (fs) => fs.mkdir('/d/new'),
    to: '/d/new',
    codes: ['EISDIR'],
    left: [{ '/d/f': 'f' }, { '/d/new': 'f' }],
    folder: '/d/new',
  },
];

for (const { what, act, to, codes, left, gone = [], folder } of MEETS)
  test(`a rename while another tab ${what}, at every step, ends as on Linux (#3125)`, async () => {
    for (let at = 1; ; at++) {
      const disk = webkitDisk();
      const start = tabs(disk, true);
      const other = await start();
      await other.mkdir('/d');
      await other.mkdir('/e');
      for (const [path, text] of Object.entries(FILES)) await other.writeFile(path, text);
      await other.chown('/d/f', { uid: 1000, gid: 1000, mode: 0o600 });
      let armed = false;
      let steps = 0;
      let acting;
      const fs = await start({
        before: async () => {
          if (!armed || ++steps !== at) return;
          acting = act(other).then(
            () => undefined,
            (err) => err
          );
          await pause(3);
        },
      });
      await other.peers().joined();
      armed = true;
      const err = await fs.rename('/d/f', to).then(
        () => undefined,
        (failed) => failed
      );
      armed = false;
      if (!acting) {
        assert.ok(at > 4);
        return;
      }
      const met = await acting;
      const step = `step ${at}: ${err?.message}, ${met?.message}`;
      if (err) assert.ok(codes.includes(err.code), step);
      if (met) assert.ok(['ENOENT', 'EEXIST'].includes(met.code), step);
      const rest = Object.fromEntries(
        Object.entries(FILES).filter(([path]) => path !== '/d/f' && !gone.includes(path))
      );
      const found = Object.fromEntries(disk.names().map((path) => [path, disk.text(path)]));
      const ends = left.map((one) => JSON.stringify(Object.entries({ ...rest, ...one }).sort()));
      assert.ok(
        ends.includes(JSON.stringify(Object.entries(found).sort())),
        `${step}: ${JSON.stringify(found)}`
      );
      if (folder && err) assert.deepEqual(await fs.readdir(folder), [], step);
      for (const [path, text] of Object.entries(found)) {
        const { uid } = await fs.stat(path);
        assert.equal(uid, text === 'f' ? 1000 : 0, `${step}: ${path}`);
      }
    }
  });

test('a rename whose file the browser puts into a folder that was just made is EISDIR, and the file is back (#3125)', async () => {
  for (const kind of ['file', 'folder']) {
    const disk = webkitDisk();
    const page = disk.tab().root;
    const start = tabs(disk, true);
    let meets = false;
    const fs = await start({
      before: async (name, path) => {
        if (!meets || name !== 'move' || path !== '/d/f') return;
        meets = false;
        const dir = await page.getDirectoryHandle('d');
        if (kind === 'folder') await dir.getDirectoryHandle('new', { create: true });
        else await dir.getFileHandle('new', { create: true });
      },
    });
    await fs.mkdir('/d');
    await fs.writeFile('/d/f', 'mine');
    await fs.chown('/d/f', { uid: 1000, gid: 1000, mode: 0o600 });
    meets = true;
    if (kind === 'folder') {
      await assert.rejects(fs.rename('/d/f', '/d/new'), { code: 'EISDIR' });
      assert.deepEqual(await fs.readdir('/d/new'), []);
    } else await fs.rename('/d/f', '/d/new');
    const at = kind === 'folder' ? '/d/f' : '/d/new';
    assert.deepEqual(disk.names(), [at]);
    assert.equal(disk.text(at), 'mine');
    assert.equal((await fs.stat(at)).uid, 1000);
    assert.equal(meets, false);
  }
});

test('a file of the same name that another tab has put into a folder at the new name stays there (#3125)', async () => {
  const disk = webkitDisk();
  const page = disk.tab().root;
  let moved = false;
  const fs = await tabs(
    disk,
    true
  )({
    before: async (name, path) => {
      if (name === 'move' && path === '/d/f') moved = true;
      if (!moved || name !== 'getFileHandle' || path !== '/d/new') return;
      moved = false;
      const dir = await page.getDirectoryHandle('d');
      await dir.removeEntry('new');
      const folder = await dir.getDirectoryHandle('new', { create: true });
      const file = await folder.getFileHandle('f', { create: true });
      const access = await file.createSyncAccessHandle();
      access.write(new TextEncoder().encode('theirs'), { at: 0 });
      access.close();
    },
  });
  await fs.mkdir('/d');
  await fs.writeFile('/d/f', 'mine');
  await fs.rename('/d/f', '/d/new');
  assert.deepEqual(disk.names(), ['/d/new/f']);
  assert.equal(disk.text('/d/new/f'), 'theirs');
});

test('a file that another tab writes just before the rename has its turn comes back out of a folder too (#3125)', async () => {
  for (let at = 1; ; at++) {
    const disk = webkitDisk();
    const page = disk.tab().root;
    const start = tabs(disk, true);
    const other = await start();
    await other.mkdir('/d');
    await other.writeFile('/d/f', 'old');
    let looks;
    let writing;
    const fs = await start({
      before: async (name, path) => {
        if (looks === undefined) return;
        if (name === 'move' && path === '/d/f') {
          looks = undefined;
          const dir = await page.getDirectoryHandle('d');
          await dir.getDirectoryHandle('new', { create: true });
        } else if (++looks === at) {
          writing = other.writeFile('/d/f', 'written since');
          await Promise.race([writing, pause(5)]);
        }
      },
    });
    looks = 0;
    await assert.rejects(fs.rename('/d/f', '/d/new'), { code: 'EISDIR' }, `step ${at}`);
    await writing;
    assert.deepEqual(disk.names(), ['/d/f'], `step ${at}`);
    if (!writing) {
      assert.ok(at > 2);
      return;
    }
    assert.equal(disk.text('/d/f'), 'written since', `step ${at}`);
  }
});

test('a file that landed in a folder goes back only to a name that is free (#3125)', async (t) => {
  const lines = [];
  t.mock.method(console, 'warn', (line) => lines.push(line));
  for (const taken of [false, true]) {
    const disk = webkitDisk();
    const dir = await disk.tab().root.getDirectoryHandle('d', { create: true });
    const file = await dir.getFileHandle('f', { create: true });
    const access = await file.createSyncAccessHandle();
    access.write(new TextEncoder().encode('mine'), { at: 0 });
    access.close();
    await dir.getDirectoryHandle('new', { create: true });
    await file.move(dir, 'new');
    assert.deepEqual(disk.names(), ['/d/new/f']);
    if (taken) await dir.getFileHandle('f', { create: true });
    const landing = checkLanding({ dir, name: 'f' }, { dir, name: 'new' });
    await assert.rejects(landing, { name: 'InvalidModificationError' });
    assert.equal(disk.text(taken ? '/d/new/f' : '/d/f'), 'mine');
    assert.equal(lines.length, taken ? 1 : 0);
  }
  const disk = webkitDisk();
  const dir = await disk.tab().root.getDirectoryHandle('d', { create: true });
  await dir.getDirectoryHandle('new', { create: true });
  await checkLanding({ dir, name: 'f' }, { dir, name: 'new' });
  await checkLanding({ dir, name: 'f' }, { dir, name: 'none' });
});

test('a look that breaks off at any step is finished by the next one, and only a file of the same size is taken back (#3125)', async () => {
  const placed = async (options) => {
    const disk = webkitDisk();
    const dir = await disk.tab().root.getDirectoryHandle('d', { create: true });
    const file = await dir.getFileHandle('f', { create: true });
    const { size } = await file.getFile();
    const folder = await dir.getDirectoryHandle('new', { create: true });
    await file.move(dir, 'new');
    const mine = await disk.tab(options).root.getDirectoryHandle('d');
    return {
      disk,
      folder,
      from: { dir: mine, name: 'f' },
      to: { dir: mine, name: 'new' },
      size,
    };
  };
  const refused = { name: 'InvalidModificationError' };
  for (let at = 2; ; at++) {
    let steps = 0;
    const { disk, from, to, size } = await placed({
      before: async () => {
        if (++steps === at) throw new DOMException('Connection is lost', 'UnknownError');
      },
    });
    const first = await checkLanding(from, to, size).catch((err) => err.name);
    const broke = steps >= at;
    steps = at;
    if (broke) assert.equal(first, 'UnknownError', `step ${at}`);
    await assert.rejects(checkLanding(from, to, size), refused, `step ${at}`);
    assert.deepEqual(disk.names(), ['/d/f'], `step ${at}`);
    if (!broke) break;
  }
  const other = await placed();
  await checkLanding(other.from, other.to, 7);
  assert.deepEqual(other.disk.names(), ['/d/new/f']);
});

test('a rename whose file comes back out of a folder is EISDIR, though the folder is always gone by then (#3125)', async () => {
  const disk = webkitDisk();
  const page = disk.tab().root;
  let landings = 0;
  const fs = await tabs(
    disk,
    true
  )({
    before: async (name, path) => {
      if (name !== 'move' && !(landings > 0 && name === 'getFileHandle' && path === '/d/f')) return;
      const dir = await page.getDirectoryHandle('d');
      if (path === '/d/f' && name === 'move') {
        landings++;
        await dir.getDirectoryHandle('new', { create: true });
      } else if (name === 'getFileHandle' && disk.names().includes('/d/f'))
        await dir.removeEntry('new', { recursive: true }).catch(() => {});
    },
  });
  await fs.mkdir('/d');
  await fs.writeFile('/d/f', 'mine');
  landings = 0;
  await assert.rejects(fs.rename('/d/f', '/d/new'), { code: 'EISDIR' });
  assert.equal(landings, 1);
  assert.deepEqual(disk.names(), ['/d/f']);
  assert.equal(await fs.exists('/d/new'), false);
});

test('a rename that keeps failing for no reason to be found is EIO in the end (#3125)', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const disk = webkitDisk();
  let tries = 0;
  const fs = await tabs(
    disk,
    true
  )({
    before: async (name) => {
      if (name !== 'move') return;
      tries++;
      throw new DOMException('the operation failed', 'UnknownError');
    },
  });
  await fs.mkdir('/d');
  await fs.writeFile('/d/f', 'f');
  await assert.rejects(fs.rename('/d/f', '/d/new'), { code: 'EIO' });
  assert.ok(tries > 1 && tries < 10, `${tries}`);
  assert.equal(disk.text('/d/f'), 'f');
});
