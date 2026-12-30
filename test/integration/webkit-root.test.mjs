import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { reach } from '../../src/fs/types.ts';
import { IN_PLACE_BYTES } from '../../src/fs/write-aside.ts';
import { createKernelOn, webkitDisk } from './webkit-opfs.mjs';

const HIDDEN = '/.slicc-unlinked';
const SMALL = 'n'.repeat(2000);
const LARGE = 'n'.repeat(IN_PLACE_BYTES + 1);
const OLD = 'o'.repeat(3000);
const text = (bytes) => new TextDecoder().decode(bytes);

function kernels(disk, { peers = false, users = false } = {}) {
  const channel = `slicc-kernel-dirs:webkit-${crypto.randomUUID()}`;
  const meta = new MemoryMeta();
  return async (options) => {
    const tab = disk.tab(options);
    const fs = new OpfsFs(tab.root, meta, channel, {
      ranged: true,
      aside: true,
      holdFiles: true,
      locks: tab.locks,
    });
    if (users) fs.trackOwners();
    if (peers) await fs.peers().joined();
    return { fs, tab, meta };
  };
}

test('every kind of write on the root leaves nothing behind, and no stream is opened', async () => {
  const disk = webkitDisk();
  const { fs, tab } = await kernels(disk)();
  await fs.mkdir('/d');
  await fs.writeFile('/d/f', SMALL);
  await fs.writeFile('/d/f', LARGE);
  await fs.writeFile('/d/f', 'short');
  await fs.copyFile('/d/f', '/d/copy', {});
  await fs.copyFile('/d/f', '/d/new', { exclusive: true });
  await fs.writeFile('/d/large', LARGE);
  await fs.copyFile('/d/large', '/d/copy', {});
  await fs.pwrite('/d/f', 5, new TextEncoder().encode(' and more'));
  await fs.append('/d/f', new TextEncoder().encode('.'), { alone: true });
  await fs.truncate('/d/f', 9);
  await fs.rename('/d/f', '/d/new');
  await fs.rm('/d/large');
  assert.equal(text(await fs.readFileBuffer('/d/new')), 'short and');
  assert.equal(text(await fs.readFileBuffer('/d/copy')), LARGE);
  assert.deepEqual(disk.names('/d'), ['/d/copy', '/d/new'].sort());
  assert.deepEqual(disk.names(HIDDEN), []);
  assert.deepEqual(disk.streams(), []);
  assert.equal(await fs.holdWrite('/d/new'), undefined);
  assert.ok(tab.state.names.includes('move'));
});

test('an overwritten file keeps its number, owner and mode', async () => {
  const disk = webkitDisk();
  const { fs } = await kernels(disk, { users: true })();
  await fs.writeFile('/f', OLD, { uid: 1000, gid: 1000, mode: 0o640 });
  const was = await fs.stat('/f');
  await fs.writeFile('/f', LARGE, { uid: 0, gid: 0, mode: 0o666 });
  const now = await fs.stat('/f');
  for (const field of ['ino', 'uid', 'gid', 'mode']) assert.equal(now[field], was[field], field);
  assert.equal(now.size, LARGE.length);
  assert.ok(now.mtime > was.mtime);
  assert.equal((await fs.stat(HIDDEN)).mode & 0o777, 0o700);
});

const PEERS = {
  removes: [(fs) => fs.rm('/d/f'), [undefined]],
  'renames it away': [(fs) => fs.rename('/d/f', '/d/g'), [undefined], '/d/g'],
  'renames another onto it': [(fs) => fs.rename('/d/x', '/d/f'), ['theirs', 'NEW']],
  'writes it whole': [(fs) => fs.writeFile('/d/f', 'peer'), ['peer', 'NEW']],
  'appends to it': [(fs) => fs.append('/d/f', new TextEncoder().encode('+')), ['NEW', 'NEW+']],
  'writes over its start': [
    (fs) => fs.pwrite('/d/f', 0, new TextEncoder().encode('+'), false, { create: false }),
    ['NEW', '+EW'],
  ],
  'reads it': [async (fs) => text(await fs.readFileBuffer('/d/f')), ['NEW']],
};
const WRITES = {
  'a small write over a file': [OLD, SMALL],
  'a large write over a file': [OLD, LARGE],
  'a write into an empty file': ['', SMALL],
};

for (const [write, [old, content]] of Object.entries(WRITES))
  for (const [does, [act, wanted, aside]] of Object.entries(PEERS))
    test(`${write} while another tab ${does}, at every step (#3093)`, async () => {
      for (let at = 1; ; at++) {
        const disk = webkitDisk();
        const start = kernels(disk, { peers: true });
        const other = await start();
        await other.fs.mkdir('/d');
        await other.fs.writeFile('/d/x', 'theirs');
        await other.fs.writeFile('/d/f', old);
        let peer;
        let armed = false;
        let steps = 0;
        let made = false;
        const { fs } = await start({
          before: async (name, path) => {
            if (!armed) return;
            made ||= name === 'make' && path === '/d/f';
            if (++steps !== at) return;
            peer = Promise.resolve(act(other.fs)).catch((err) => err);
            await new Promise((resolve) => setTimeout(resolve, 2));
          },
        });
        await other.fs.peers().joined();
        armed = true;
        const wrote = await fs.writeFile('/d/f', content).catch((err) => err);
        armed = false;
        if (!peer) {
          assert.equal(disk.text('/d/f'), content);
          assert.ok(at > 3);
          return;
        }
        const said = await peer;
        const step = `step ${at}: ${wrote?.message}, ${said?.message}`;
        if (wrote) assert.fail(wrote.stack);
        if (said instanceof Error) assert.fail(said.stack);
        const found = disk.text('/d/f');
        const all = wanted.map((one) =>
          one?.replace('NEW', content).replace('+EW', `+${content.slice(1)}`)
        );
        if (does === 'reads it') {
          assert.ok([old, content].includes(said), `${step}: read ${said.length} bytes`);
          assert.equal(found, content);
        } else if (made) assert.equal(found, content, step);
        else assert.ok(all.includes(found), `${step}: ${found?.length} ${found?.slice(0, 9)}`);
        if (aside) assert.ok([old, content].includes(disk.text(aside)), step);
        assert.deepEqual(disk.names(HIDDEN), [], step);
      }
    });

const REPLACED = {
  'a whole write': (fs) => fs.writeFile('/f', LARGE),
  'a rename': (fs) => fs.rename('/x', '/f'),
};
for (const [what, act] of Object.entries(REPLACED))
  for (const same of [true, false])
    test(`${what} in ${same ? 'the same' : 'another'} tab waits for a read that has begun`, async () => {
      const disk = webkitDisk();
      const start = kernels(disk, { peers: true });
      const other = await start();
      await other.fs.writeFile('/f', OLD);
      await other.fs.writeFile('/x', LARGE);
      let acting;
      let armed = false;
      const { fs } = await start({
        before: async (name) => {
          if (!armed || name !== 'bytes') return;
          armed = false;
          acting = act(same ? fs : other.fs);
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      });
      await other.fs.peers().joined();
      armed = true;
      assert.equal(text(await fs.readFileBuffer('/f')), OLD);
      await acting;
      assert.equal(text(await fs.readFileBuffer('/f')), LARGE);
    });

const PARTS = 'p'.repeat(9_000_000);
const COPIES = {
  'a small file': SMALL,
  'a file of several parts': PARTS,
};

for (const [what, content] of Object.entries(COPIES))
  test(`a copy of ${what} whose time changes once at any step, though nobody writes it, succeeds (#3168)`, async () => {
    for (const options of [{}, { exclusive: true }])
      for (let at = 1; ; at++) {
        const disk = webkitDisk();
        let steps;
        const { fs } = await kernels(disk)({
          before: async (name, path) => {
            if (steps !== undefined && path === '/f' && name === 'getFile' && ++steps === at)
              disk.later('/f');
          },
        });
        await fs.writeFile('/f', content);
        steps = 0;
        await fs.copyFile('/f', '/copy', options);
        assert.ok(disk.text('/copy') === content, `step ${at}`);
        assert.deepEqual(disk.names().sort(), ['/copy', '/f'], `step ${at}`);
        if (steps < at) {
          assert.ok(at > 2);
          break;
        }
      }
  });

test('a copy whose source another tab replaces at any step is the old file or the new one, whole (#3168)', async () => {
  const next = 'q'.repeat(7_000_000);
  for (let at = 1; ; at++) {
    const disk = webkitDisk();
    const start = kernels(disk, { peers: true });
    let steps;
    let writing;
    const { fs } = await start({
      before: async (name, path) => {
        if (steps === undefined || path !== '/f' || name !== 'getFile' || ++steps !== at) return;
        writing = other.fs.writeFile('/f', next);
        await Promise.race([writing, new Promise((resolve) => setTimeout(resolve, 5))]);
      },
    });
    const other = await start();
    await other.fs.writeFile('/f', PARTS);
    steps = 0;
    await fs.copyFile('/f', '/copy', {});
    await writing;
    assert.ok([PARTS, next].includes(disk.text('/copy')), `step ${at}`);
    if (steps < at) {
      assert.ok(at > 2);
      return;
    }
  }
});

test('a copy whose source changes at every look fails in the end and leaves no copy (#3168)', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const disk = webkitDisk();
  let looks = 0;
  let changing = false;
  const { fs } = await kernels(disk)({
    before: async (name, path) => {
      if (!changing || path !== '/f' || name !== 'getFile') return;
      looks++;
      disk.later('/f');
    },
  });
  await fs.writeFile('/f', LARGE);
  changing = true;
  await assert.rejects(fs.copyFile('/f', '/copy', {}), { code: 'EIO' });
  assert.ok(looks < 20, `${looks}`);
  assert.deepEqual(disk.names(), ['/f']);
});

test('a folder whose files have to be copied by a rename is there whole, and no stream is opened', async () => {
  const disk = webkitDisk();
  const { fs } = await kernels(disk)({
    before: async (name, path) => {
      if (name === 'move' && `${path}/`.startsWith('/old/'))
        throw new DOMException('refused', 'InvalidStateError');
    },
  });
  await fs.mkdir('/old');
  await fs.mkdir('/new');
  await fs.writeFile('/old/small', SMALL);
  await fs.writeFile('/old/large', LARGE);
  await fs.rename('/old', '/new');
  assert.equal(disk.text('/new/small'), SMALL);
  assert.equal(disk.text('/new/large'), LARGE);
  assert.deepEqual(disk.names('/old'), []);
  assert.deepEqual(disk.names(HIDDEN), []);
  assert.deepEqual(disk.streams(), []);
});

test('a root that no other tab can share takes the same turns', async () => {
  const disk = webkitDisk();
  const { root } = disk.tab();
  const fs = new OpfsFs(root, new MemoryMeta(), undefined, { ranged: true, aside: true });
  await fs.writeFile('/f', OLD);
  await Promise.all([
    fs.writeFile('/f', LARGE),
    fs.pwrite('/f', 0, new TextEncoder().encode('+')),
    fs.rename('/f', '/g'),
  ]);
  assert.ok([LARGE, `+${LARGE.slice(1)}`].includes(disk.text('/g')));
  assert.deepEqual(disk.names(), ['/g']);
});

const TAKES = {
  removes: ['removeEntry', (fs) => fs.rm('/f')],
  'renames away': ['move', (fs) => fs.rename('/f', '/g')],
};
for (const [does, [step, act]] of Object.entries(TAKES))
  for (const existing of [false, true])
    test(`a write that waits for a tab that ${does} the file ${existing ? 'and may not create it is ENOENT' : 'makes it again'}`, async () => {
      const disk = webkitDisk();
      const start = kernels(disk, { peers: true });
      const reached = Promise.withResolvers();
      const go = Promise.withResolvers();
      const other = await start({
        before: async (name) => {
          if (name !== step) return;
          reached.resolve();
          await go.promise;
        },
      });
      await other.fs.writeFile('/f', '');
      await other.fs.writeFile('/f', 'old');
      const { fs } = await start();
      await other.fs.peers().joined();
      const taking = act(other.fs);
      await reached.promise;
      const writing = fs.writeFile('/f', SMALL, { existing }).then(
        () => 'written',
        (err) => err.code
      );
      const waiting = async () => (await disk.pending()).some((name) => name.endsWith(':/f'));
      while (!(await waiting())) await new Promise((resolve) => setTimeout(resolve, 1));
      go.resolve();
      await taking;
      assert.equal(await writing, existing ? 'ENOENT' : 'written');
      assert.equal(disk.text('/f'), existing ? undefined : SMALL);
      assert.equal(disk.text('/g'), does === 'removes' ? undefined : 'old');
    });

test('a pwrite, an append and a truncate do not make a removed file again', async () => {
  const bytes = new TextEncoder().encode('back');
  for (const act of [
    (fs) => fs.pwrite('/f', 0, bytes),
    (fs) => fs.append('/f', bytes),
    (fs) => fs.truncate('/f', 2),
  ]) {
    const disk = webkitDisk();
    const start = kernels(disk, { peers: true });
    const other = await start();
    const { fs } = await start();
    await fs.writeFile('/f', 'old');
    await fs.pwrite('/f', 0, bytes);
    const page = disk.tab();
    await page.root.removeEntry('f');
    await assert.rejects(act(fs), { code: 'ENOENT' });
    assert.equal(disk.text('/f'), undefined);
    assert.ok(other);
  }
});

test('a write whose folder for hidden files is removed by another tab, being empty, makes it again', async () => {
  const disk = webkitDisk();
  const start = kernels(disk);
  let gone = 0;
  const { fs } = await start({
    before: async (name, path) => {
      if (gone > 0 && name === 'make' && path.startsWith(`${HIDDEN}/`)) {
        gone--;
        await disk.tab().root.removeEntry(HIDDEN.slice(1));
      }
    },
  });
  await fs.writeFile('/f', OLD);
  await fs.writeFile('/f', SMALL);
  gone = 2;
  await fs.writeFile('/f', LARGE);
  assert.equal(gone, 0);
  assert.equal(disk.text('/f'), LARGE);
});

const REACHED = {
  'a small write into an empty file': ['', (fs, how) => fs.writeFile('/f', SMALL, undefined, how)],
  'a write over a file': [OLD, (fs, how) => fs.writeFile('/f', LARGE, undefined, how)],
  'a pwrite': [OLD, (fs, how) => fs.pwrite('/f', 1, new Uint8Array(3), false, how)],
  'an append': [OLD, (fs, how) => fs.append('/f', new Uint8Array(3), how)],
  'a truncate': [OLD, (fs, how) => fs.truncate('/f', 1, how)],
  'a copy': [OLD, (fs, how) => fs.copyFile('/x', '/f', { exclusive: false, over: how[reach] })],
};
for (const [what, [old, act]] of Object.entries(REACHED))
  test(`${what} looks at the rights of the file it has opened, and leaves one it may not write as it was`, async () => {
    const disk = webkitDisk();
    const start = kernels(disk, { peers: true, users: true });
    const other = await start();
    await other.fs.writeFile('/x', LARGE);
    await other.fs.writeFile('/f', old);
    const { fs } = await start();
    await other.fs.peers().joined();
    const asked = [];
    const may = (yes) => (_perms, path) => {
      asked.push(path);
      return yes;
    };
    await assert.rejects(act(fs, { [reach]: may(false) }), { outdated: true });
    assert.deepEqual(asked, ['/f']);
    assert.equal(disk.text('/f'), old);
    assert.deepEqual(disk.names(HIDDEN), []);
    await act(fs, { [reach]: may(true) });
    assert.notEqual(disk.text('/f'), old);
  });

test('a new file is written only if its record is still the one that this tab gave it', async () => {
  for (const replaced of [false, true]) {
    const disk = webkitDisk();
    const start = kernels(disk, { peers: true, users: true });
    const other = await start();
    const { fs, meta } = await start({
      before: async (name, path) => {
        if (replaced && name === 'createSyncAccessHandle' && path === '/f')
          await meta.update('/f', (row) => ({ ...row, made: 1, ino: 1 }));
      },
    });
    await other.fs.peers().joined();
    const owner = { uid: 1000, gid: 1000, mode: 0o600, fresh: true };
    const writing = fs.writeFile('/f', SMALL, owner, { [reach]: () => true });
    if (replaced) await assert.rejects(writing, { outdated: true });
    else await writing;
    assert.equal(disk.text('/f'), replaced ? '' : SMALL);
  }
});

test('the next start removes what an ended tab left, and never what a living one is writing', async () => {
  const disk = webkitDisk(navigator.locks);
  const start = kernels(disk);
  const { fs } = await start();
  await fs.writeFile('/f', OLD);
  const reached = Promise.withResolvers();
  const go = Promise.withResolvers();
  let armed = false;
  const writer = await start({
    before: async (name) => {
      if (!armed || name !== 'move') return;
      reached.resolve();
      await go.promise;
    },
  });
  armed = true;
  const writing = writer.fs.writeFile('/f', LARGE);
  await reached.promise;
  const [mine] = disk.names(HIDDEN);
  const dead = await start({ dies: 1000 });
  await dead.fs.writeFile('/g', OLD);
  dead.tab.state.steps = 990;
  void dead.fs.writeFile('/g', LARGE).catch(() => {});
  while (!dead.tab.state.dead) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(disk.names(HIDDEN).length, 2);
  const kernel = await createKernelOn(disk);
  while (disk.names(HIDDEN).length > 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(disk.names(HIDDEN), [mine]);
  go.resolve();
  await writing;
  assert.equal(disk.text('/f'), LARGE);
  assert.equal(disk.text('/g'), OLD);
  assert.deepEqual(disk.names(HIDDEN), []);
  await kernel.terminate();
});
