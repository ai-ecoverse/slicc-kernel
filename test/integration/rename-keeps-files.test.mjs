import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import {
  ALICE,
  BOB,
  due,
  guarded,
  movable,
  ownLocks,
  ROUTES,
  refused,
  rights,
  WholeMeta,
} from './rename-keeps-rights.mjs';

const SHARED = ROUTES.filter(([, { channel }]) => channel);
const FILES = { a: 'file a', 'below/b': 'file b', 'below/c': 'file c' };
const RIGHTS = {
  '': '1000:1000 755',
  '/a': '1000:1000 600',
  '/below': '1000:1000 700',
  '/below/b': '1000:1000 600',
  '/below/c': '1000:1000 644',
};
const JOURNAL = '/.slicc-renames';
const never = () => new Promise(() => {});
const refuse = () => Promise.reject(refused());
const alices = (mode) => ({ owner: { ...ALICE, mode } });

async function prepared(t, { moves }) {
  t.mock.method(console, 'warn', () => {});
  const root = memoryRoot();
  const meta = new WholeMeta();
  const start = (store = meta) => {
    const fs = new OpfsFs(root, store, crypto.randomUUID(), { locks: ownLocks() });
    fs.trackOwners();
    return fs;
  };
  const fs = start();
  await fs.mkdir('/srv', { owner: { uid: 0, gid: 0, mode: 0o777 } });
  await fs.mkdir('/srv/old', alices(0o755));
  await fs.mkdir('/srv/old/below', alices(0o700));
  for (const [file, text] of Object.entries(FILES)) {
    await fs.writeFile(`/srv/old/${file}`, text);
    await fs.chown(`/srv/old/${file}`, { ...ALICE, mode: file === 'below/c' ? 0o644 : 0o600 });
  }
  await fs.symlink('a', '/srv/old/link');
  await fs.mkdir('/srv/new', { owner: { ...BOB, mode: 0o777 } });
  const srv = await root.getDirectoryHandle('srv');
  const old = await srv.getDirectoryHandle('old');
  movable(old, moves === 'all');
  const file = await old.getFileHandle('a');
  movable(file, moves !== 'none');
  return { srv, file, meta, start, ino: (await fs.stat('/srv/old')).ino };
}

async function found(dir, at = '') {
  const files = [];
  for await (const child of dir.values())
    if (child.kind === 'file')
      files.push([`${at}${child.name}`, await (await child.getFile()).text()]);
    else files.push(...(await found(child, `${at}${child.name}/`)));
  return files;
}

async function allThere(srv, when, more = {}) {
  const files = await found(srv);
  for (const [name, text] of Object.entries({ ...FILES, ...more }))
    assert.ok(
      files.some(([path, content]) => path.endsWith(`/${name}`) && content === text),
      `${when}: ${name} is gone, left are ${files.map(([path]) => path)}`
    );
}

async function whole(fs, at, ino) {
  for (const [below, expected] of Object.entries(RIGHTS))
    assert.equal(await rights(fs, `${at}${below}`), expected, `${at}${below}`);
  for (const [file, text] of Object.entries(FILES))
    assert.equal(await fs.readFile(`${at}/${file}`), text);
  assert.equal(await fs.readlink(`${at}/link`), 'a');
  assert.equal((await fs.stat(at)).ino, ino);
}

const journal = async (meta) => (await meta.under(JOURNAL)).filter(({ rename }) => rename);

async function finished({ srv, meta, start, ino }, when) {
  await due(meta);
  const fs = start();
  await fs.reconcile();
  await allThere(srv, when);
  const names = await fs.readdir('/srv');
  assert.ok(['new', 'new,old'].includes(names.join()), `${when}: ${names}`);
  await whole(fs, names.includes('old') ? '/srv/old' : '/srv/new', ino);
  if (names.includes('old')) {
    assert.equal(await rights(fs, '/srv/new'), '1001:1001 777', when);
    assert.deepEqual(await fs.readdir('/srv/new'), [], when);
  }
  assert.deepEqual(await journal(meta), [], when);
  return names.includes('old') ? 'old' : 'new';
}

function counting(meta, from, cut, only = false) {
  const state = { writes: 0, reached: Promise.withResolvers() };
  state.store = guarded(meta, () => {
    state.writes++;
    if (only ? state.writes !== from : state.writes < from) return;
    state.reached.resolve();
    return cut();
  });
  return state;
}

const renamed = (fs) =>
  fs.rename('/srv/old', '/srv/new').catch((err) => assert.equal(err.code, 'ENOSPC', err.stack));

async function leftAt(all, write, cut) {
  const state = counting(all.meta, write, cut);
  const renaming = renamed(all.start(state.store));
  await (cut === never ? Promise.race([state.reached.promise, renaming]) : renaming);
  if (state.writes < write) return undefined;
  const records = await journal(all.meta);
  return cut === never && records.some(({ rename }) => rename.sourceCleanup !== undefined)
    ? 'cleaning'
    : 'unfinished';
}

for (const [where, route] of SHARED)
  for (const [how, cut] of [
    ['a tab that ends before', never],
    ['a tab whose store refuses everything from', refuse],
  ])
    test(`${how} any one metadata write of a rename over an empty folder after its journal, and then a start that is refused any one write or all from there, lose no file, and the next start with room finishes the move: ${where}`, async (t) => {
      for (let write = 3, left = 'unfinished'; left; write++) {
        assert.ok(write < 60);
        for (const only of [false, true])
          for (let at = 1, hit = true; hit; at++) {
            assert.ok(at < 60);
            const all = await prepared(t, route);
            left = await leftAt(all, write, cut);
            if (left !== 'unfinished') break;
            const when = `write ${write}, the start's ${at}${only ? ' only' : ''}`;
            const state = counting(all.meta, at, refuse, only);
            await all.start(state.store).reconcile();
            hit = state.writes >= at;
            await allThere(all.srv, `${when}, after a refused start`);
            await due(all.meta);
            await all.start(counting(all.meta, at, refuse, only).store).reconcile();
            await allThere(all.srv, `${when}, after two`);
            assert.equal(await finished(all, when), 'new', when);
          }
      }
    });

for (const [where, route] of SHARED)
  test(`starts that each end before any one file has moved lose no file of a rename over an empty folder: ${where}`, async (t) => {
    const method = route.moves === 'none' ? 'createWritable' : 'move';
    for (let at = 1, hit = true; hit; at++) {
      assert.ok(at < 40);
      const all = await prepared(t, route);
      assert.equal(await leftAt(all, 4, never), 'unfinished');
      const files = Object.getPrototypeOf(all.file);
      for (const start of ['the first', 'the second']) {
        let steps = 0;
        const reached = Promise.withResolvers();
        const own = files[method];
        files[method] = function (...args) {
          if (++steps < at) return own.apply(this, args);
          reached.resolve();
          return never();
        };
        await due(all.meta);
        await Promise.race([all.start().reconcile(), reached.promise]);
        files[method] = own;
        if (start === 'the first') hit = steps >= at;
        await allThere(all.srv, `${start} start ended before file step ${at}`);
      }
      await finished(all, `file step ${at}`);
    }
  });

async function toReplay(t, route) {
  const all = await prepared(t, route);
  assert.equal(await leftAt(all, 4, never), 'unfinished');
  const store = guarded(all.meta, (_, [at]) => {
    if (typeof at === 'string' && at === last?.path) throw refused();
  });
  const last = (await journal(all.meta)).find(({ rename }) => rename.to === '/srv/new');
  const fs = all.start(store);
  await fs.reconcile();
  return { ...all, fs, last: last.path };
}

for (const [where, route] of SHARED) {
  test(`a start keeps the files that an older kernel's start has moved to the new name while its journal still says to replace what is there: ${where}`, async (t) => {
    const all = await toReplay(t, route);
    const { srv, meta, last } = all;
    const [{ rename }] = await meta.under(last);
    const { home: _, retry: __, ...older } = rename;
    await meta.update(last, () => ({ path: last, rename: { ...older, replace: true } }));
    const staged = await srv.getDirectoryHandle(rename.from.slice('/srv/'.length));
    const target = await srv.getDirectoryHandle('new');
    const { move } = Object.getPrototypeOf(await staged.getFileHandle('a'));
    const copy = async (from, to) => {
      for (const child of await Array.fromAsync(from.values())) {
        if (child.kind === 'directory')
          await copy(child, await to.getDirectoryHandle(child.name, { create: true }));
        else if (move) await child.move(to, child.name);
        else {
          const into = await (
            await to.getFileHandle(child.name, { create: true })
          ).createWritable();
          await into.write(await child.getFile());
          await into.close();
        }
      }
    };
    await copy(staged, target);
    assert.equal(await finished(all, 'after an update'), 'new');
  });

  for (const [what, put, seen] of [
    [
      'a file that bob has put into his folder',
      (fs) => fs.writeFile('/srv/new/theirs', "bob's", { ...BOB, mode: 0o600 }),
      async (fs) => {
        assert.equal(await rights(fs, '/srv/new'), '1001:1001 777');
        assert.equal(await rights(fs, '/srv/new/theirs'), '1001:1001 600');
        assert.equal(await fs.readFile('/srv/new/theirs'), "bob's");
      },
    ],
    [
      'a symlink that bob has put into his folder',
      (fs) => fs.symlink('/theirs', '/srv/new/theirs', BOB),
      async (fs) => assert.equal(await fs.readlink('/srv/new/theirs'), '/theirs'),
    ],
    [
      'a file that bob has made in its place',
      async (fs) => {
        await fs.rm('/srv/new', { recursive: true });
        await fs.writeFile('/srv/new', "bob's", { ...BOB, mode: 0o600 });
      },
      async (fs) => {
        assert.equal(await rights(fs, '/srv/new'), '1001:1001 600');
        assert.equal(await fs.readFile('/srv/new'), "bob's");
      },
    ],
  ])
    test(`a start does not delete ${what} since the rename was cut short: the renamed folder goes back to its old name, whatever write is refused on the way: ${where}`, async (t) => {
      for (let at = 1, hit = true; hit; at++) {
        assert.ok(at < 60);
        const { fs, srv, meta, start, ino } = await toReplay(t, route);
        await put(fs);
        await due(meta);
        const state = counting(meta, at, refuse);
        const cut = start(state.store);
        await cut.reconcile();
        hit = state.writes >= at;
        await allThere(srv, `write ${at}`);
        await seen(cut);
        await due(meta);
        const later = start();
        await later.reconcile();
        assert.deepEqual(await later.readdir('/srv'), ['new', 'old'], `write ${at}`);
        await whole(later, '/srv/old', ino);
        await seen(later);
        assert.deepEqual(await journal(meta), []);
      }
    });

  test(`a renamed folder whose old and new names are both taken since waits until one of them is free: ${where}`, async (t) => {
    const { fs, srv, meta, start, ino } = await toReplay(t, route);
    await fs.writeFile('/srv/new/theirs', "bob's", { ...BOB, mode: 0o600 });
    await fs.mkdir('/srv/old', { owner: { ...BOB, mode: 0o755 } });
    await fs.writeFile('/srv/old/other', "bob's too", { ...BOB, mode: 0o600 });
    const more = { theirs: "bob's", other: "bob's too" };
    for (let i = 0; i < 2; i++) {
      await due(meta);
      const waits = start();
      await waits.reconcile();
      await allThere(srv, `start ${i}`, more);
      assert.deepEqual(await waits.readdir('/srv'), ['new', 'old']);
      assert.equal((await journal(meta)).length, 1);
      if (i > 0) await waits.rm('/srv/new', { recursive: true });
    }
    await due(meta);
    const later = start();
    await later.reconcile();
    assert.deepEqual(await later.readdir('/srv'), ['new', 'old']);
    await whole(later, '/srv/new', ino);
    assert.equal(await later.readFile('/srv/old/other'), "bob's too");
    assert.deepEqual(await journal(meta), []);
  });

  test(`nobody can make the new name while a start has moved only the metadata there, so the files keep their owners and links: ${where}`, async (t) => {
    const all = await toReplay(t, route);
    const { srv, meta, start } = all;
    const make = srv.getDirectoryHandle;
    Object.defineProperty(srv, 'getDirectoryHandle', {
      configurable: true,
      value: (name, options) => {
        if (name === 'new' && options?.create)
          throw new DOMException('no space left', 'QuotaExceededError');
        return make.call(srv, name, options);
      },
    });
    await due(meta);
    const waits = start();
    await waits.reconcile();
    delete srv.getDirectoryHandle;
    assert.deepEqual(await waits.readdir('/srv'), []);
    const claim = waits.mkdir('/srv/new', { owner: { ...BOB, mode: 0o777 } });
    await assert.rejects(claim, { code: 'EBUSY' });
    assert.equal(await finished(all, 'after a refused mkdir'), 'new');
  });
}

for (const [where, route] of SHARED)
  test(`the files stay together, with their owners, when a program has made the new name again after the metadata had moved there and the next start ends after the first file: ${where}`, async (t) => {
    const all = await prepared(t, route);
    const { srv, meta, start } = all;
    let moved = false;
    let full = true;
    const fs = start(
      guarded(meta, (name) => {
        if (moved && full) throw refused();
        moved ||= name === 'move';
      })
    );
    await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
    full = false;
    await fs.mkdir('/srv/new', { owner: { ...BOB, mode: 0o777 } });
    const method = route.moves === 'none' ? 'createWritable' : 'move';
    const files = Object.getPrototypeOf(all.file);
    const own = files[method];
    const reached = Promise.withResolvers();
    let steps = 0;
    files[method] = function (...args) {
      if (++steps < 2) return own.apply(this, args);
      reached.resolve();
      return never();
    };
    await Promise.race([start().reconcile(), reached.promise]);
    files[method] = own;
    assert.equal(steps, 2);
    await allThere(srv, 'after a start that ended');
    await due(meta);
    const later = start();
    await later.reconcile();
    assert.deepEqual(await later.readdir('/srv'), ['new']);
    for (const [below, expected] of Object.entries(RIGHTS))
      assert.equal(await rights(later, `/srv/new${below}`), expected, below);
    for (const [file, text] of Object.entries(FILES))
      assert.equal(await later.readFile(`/srv/new/${file}`), text);
    assert.deepEqual(await journal(meta), []);
  });

for (const [where, route] of SHARED)
  test(`a rename whose journal the store takes only half leaves the old folder where it is: ${where}`, async (t) => {
    for (const cut of [never, refuse]) {
      const all = await prepared(t, route);
      assert.equal(await leftAt(all, 2, cut), 'unfinished');
      assert.equal(await finished(all, 'half a journal'), 'old');
    }
  });
