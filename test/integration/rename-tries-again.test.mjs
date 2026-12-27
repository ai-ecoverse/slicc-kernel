import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allThere, clock, FILES, journal, prepared, SHARED, whole } from './rename-cut-short.mjs';
import {
  ALICE,
  BOB,
  guarded,
  journaled,
  ROUTES,
  refused,
  rights,
  TARGETS,
} from './rename-keeps-rights.mjs';

const EVERY = 3000;
const JOURNALED = ROUTES.flatMap(([where, route]) =>
  TARGETS.filter(([, existing]) => journaled(route, existing)).map(([target, existing]) => [
    `${target}: ${where}`,
    route,
    existing,
  ])
);
const LOOKS = {
  'ls old': (fs) => fs.readdir('/srv/old'),
  'ls new': (fs) => fs.readdir('/srv/new'),
  ls: (fs) => fs.readdir('/srv'),
  'stat old': (fs) => fs.lstat('/srv/old'),
  'cat new/a': (fs) => fs.readFile('/srv/new/a'),
  'cat old/below/b': (fs) => fs.readFile('/srv/old/below/b'),
};
const look = (fs, how) => LOOKS[how](fs).catch((err) => err.code);

function store(meta, write = 1) {
  const state = { full: true, write, writes: 0, tried: 0 };
  state.meta = guarded(meta, () => {
    state.writes++;
    if (state.writes < state.write || !state.full) return;
    state.tried++;
    throw refused();
  });
  return state;
}

const shown = async (fs) => {
  const names = {};
  for (const name of ['old', 'new'])
    names[name] = await fs.readdir(`/srv/${name}`).catch((err) => err.code);
  return names;
};

async function failed(t, route, options, write) {
  const all = await prepared(t, route, options);
  const disk = store(all.meta, write);
  const fs = all.start(disk.meta);
  const code = await fs.rename('/srv/old', '/srv/new').then(
    () => 'moved',
    (err) => err.code
  );
  assert.ok(['moved', 'ENOSPC'].includes(code), code);
  return { ...all, disk, fs, left: code !== 'moved' && (await journal(all.meta)).length > 0 };
}

for (const [how, route, existing] of JOURNALED)
  test(`a rename that failed part way is finished when a program looks for the files once there is room again, a few seconds after the last try and without a new start: ${how}`, async (t) => {
    const { skip } = clock(t);
    const ways = Object.keys(LOOKS);
    let seen = 0;
    for (let write = 1, hit = true; hit; write++) {
      assert.ok(write < 60);
      const { srv, meta, disk, fs, ino, left } = await failed(t, route, { existing }, write);
      hit = disk.writes >= write;
      if (!hit || !left) continue;
      const when = `write ${write}`;
      const before = await shown(fs);
      disk.tried = 0;
      for (const way of ways) await look(fs, way);
      assert.equal(disk.tried, 0, `${when}: no try right after the last one`);
      for (let i = 0; i < 2; i++) {
        skip(EVERY);
        await look(fs, ways[(seen + i) % ways.length]);
        const { tried } = disk;
        assert.ok(tried > 0, when);
        for (const way of ways) await look(fs, way);
        assert.equal(disk.tried, tried, `${when}: one try in a few seconds`);
        const now = await shown(fs);
        for (const [name, files] of Object.entries(before))
          for (const file of [files].flat().filter((f) => f !== 'ENOENT'))
            assert.ok(now[name].includes(file), `${when}: a try that fails hides ${name}/${file}`);
        await allThere(srv, when);
      }
      disk.full = false;
      for (const way of ways) await look(fs, way);
      assert.ok((await journal(meta)).length > 0, when);
      skip(EVERY);
      await look(fs, ways[seen % ways.length]);
      assert.deepEqual(await journal(meta), [], `${when}, ${ways[seen % ways.length]}`);
      const names = await fs.readdir('/srv');
      const moved = !names.includes('old');
      if (moved) assert.deepEqual(names, ['new'], when);
      else assert.deepEqual(before.old, ['a', 'below', 'link'], when);
      await whole(fs, moved ? '/srv/new' : '/srv/old', ino);
      seen++;
    }
    assert.ok(seen > 0);
  });

for (const [where, route] of SHARED)
  test(`a rename that a start could not finish is finished by a look too, whatever the start was told to wait, also with another tab on the root: ${where}`, async (t) => {
    const { skip } = clock(t);
    const all = await failed(t, route, { peers: true }, 4);
    const disk = store(all.meta);
    const fs = all.start(disk.meta);
    await fs.reconcile();
    const other = all.start(disk.meta);
    for (let i = 0; i < 6; i++) {
      skip(EVERY);
      await look(fs, 'ls new');
    }
    disk.full = false;
    skip(EVERY);
    assert.deepEqual(await look(fs, 'ls new'), ['a', 'below', 'link']);
    for (const tab of [fs, other]) {
      assert.deepEqual(await tab.readdir('/srv'), ['new']);
      await whole(tab, '/srv/new', all.ino);
    }
    assert.deepEqual(await journal(all.meta), []);
  });

test('looking anywhere else, or when no rename is waiting, does not read the journal', async (t) => {
  const { skip } = clock(t);
  const [, route] = SHARED[0];
  const { meta, disk, fs } = await failed(t, route, {}, 9);
  await fs.exists('/srv');
  const under = t.mock.method(meta, 'under');
  let counted = 0;
  const asked = () => {
    const all = under.mock.calls.filter(({ arguments: [at] }) => at === '/.slicc-renames').length;
    const since = all - counted;
    counted = all;
    return since;
  };
  skip(EVERY);
  for (const at of ['/', '/srv/other', '/srv/older', '/srv/news/a'])
    for (const op of ['exists', 'readdir', 'lstat']) await fs[op](at).catch(() => {});
  assert.equal(asked(), 0);
  disk.full = false;
  await fs.exists('/srv/new');
  assert.ok(asked() > 0);
  skip(EVERY);
  for (const way of Object.keys(LOOKS)) await look(fs, way);
  assert.equal(asked(), 0);
});

test('a rename that was refused for another reason is asked about once, and then forgotten', async (t) => {
  const { skip } = clock(t);
  const { meta, start } = await prepared(t, SHARED[0][1]);
  const fs = start();
  await fs.writeFile('/srv/new/theirs', "bob's", { ...BOB, mode: 0o644 });
  await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOTEMPTY' });
  const under = t.mock.method(meta, 'under');
  for (let i = 0; i < 3; i++) {
    skip(EVERY);
    for (const way of Object.keys(LOOKS)) await look(fs, way);
  }
  const asked = under.mock.calls.filter(({ arguments: [at] }) => at === '/.slicc-renames');
  assert.equal(asked.length, 1);
});

for (const [where, route] of ROUTES.filter(([, { moves }]) => moves !== 'all'))
  test(`a program that still writes to a file under the old name loses nothing when a look finishes the rename: ${where}`, async (t) => {
    const { skip } = clock(t);
    const { meta, disk, fs, file, ino } = await failed(t, route, { existing: false }, 3);
    assert.ok((await journal(meta)).length > 0);
    disk.full = false;
    await fs.writeFile('/srv/old/below/b', 'written since');
    await fs.writeFile('/srv/old/more', 'made since', { ...ALICE, mode: 0o600 });
    const files = Object.getPrototypeOf(file);
    const own = files.createWritable;
    const started = Promise.withResolvers();
    const goes = Promise.withResolvers();
    files.createWritable = async function (...args) {
      if (this.name === 'c') {
        files.createWritable = own;
        started.resolve();
        await goes.promise;
      }
      return own.apply(this, args);
    };
    t.after(() => {
      files.createWritable = own;
    });
    const writing = fs.pwrite('/srv/old/below/c', 0, new TextEncoder().encode('FILE'));
    await started.promise;
    skip(EVERY);
    const looking = look(fs, 'ls new');
    await new Promise((resolve) => setTimeout(resolve, 20));
    goes.resolve();
    await writing;
    await looking;
    skip(EVERY);
    assert.deepEqual(await look(fs, 'ls new'), ['a', 'below', 'link', 'more']);
    assert.equal(await fs.readFile('/srv/new/a'), FILES.a);
    assert.equal(await fs.readFile('/srv/new/below/b'), 'written since');
    assert.equal(await fs.readFile('/srv/new/below/c'), 'FILE c');
    assert.equal(await fs.readFile('/srv/new/more'), 'made since');
    assert.equal(await rights(fs, '/srv/new/more'), '1000:1000 600');
    assert.equal((await fs.stat('/srv/new')).ino, ino);
    assert.deepEqual(await fs.readdir('/srv'), ['new']);
  });

test('a rename that can not be finished because both its names are taken does not keep another one from being finished', async (t) => {
  const { skip } = clock(t);
  const [, route] = SHARED[1];
  const { srv, meta, disk, fs } = await failed(t, route, {}, 9);
  for (const name of ['old', 'new']) {
    const dir = await srv.getDirectoryHandle(name, { create: true });
    const into = await (await dir.getFileHandle('x', { create: true })).createWritable();
    await into.write('not from here');
    await into.close();
  }
  disk.full = false;
  await fs.mkdir('/srv/one', { owner: { ...ALICE, mode: 0o755 } });
  await fs.writeFile('/srv/one/f', 'one', { ...ALICE, mode: 0o600 });
  Object.assign(disk, { full: true, write: 3, writes: 0 });
  await assert.rejects(fs.rename('/srv/one', '/srv/two'), { code: 'ENOSPC' });
  assert.ok((await journal(meta)).length > 1);
  disk.full = false;
  skip(EVERY);
  assert.equal(await fs.readFile('/srv/two/f'), 'one');
  assert.equal(await fs.exists('/srv/one'), false);
  await allThere(srv, 'afterwards');
});
