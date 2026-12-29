import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  changedMeanwhile,
  changesOf,
  cutAt,
  lockTabs,
  MINE,
  memoryStore,
  mountedAgain,
  ORDERS,
  prepared,
  renameCut,
  SHAPES,
  save,
  tab,
  watchedDisk,
} from './cut-rename.mjs';

const TIMEOUT = { timeout: 170_000 };
const text = (bytes) => new TextDecoder().decode(bytes);

function silent(t) {
  const said = [];
  t.mock.method(console, 'warn', (line) => {
    if (!/logged once per error/.test(line)) said.push(line);
  });
  return said;
}

for (const [what, shape] of Object.entries(SHAPES)) {
  for (const order of shape.wide ? Object.keys(ORDERS) : ['as they were made'])
    test(
      `a rename of ${what} in a picked folder that is cut off at any step is finished or undone when the folder is mounted again, also when that is cut off too, with the files listed ${order} (#3007)`,
      TIMEOUT,
      async (t) => {
        const said = silent(t);
        const wide = { ...shape, files: shape.wide ?? shape.files };
        const whole = await prepared(wide, order);
        const before = whole.disk.tree();
        assert.equal(await renameCut(whole, Infinity), 'done');
        const after = whole.disk.tree();
        assert.deepEqual(await whole.store.list(), []);
        const ends = { undone: 0, finished: 0 };
        let cut = 0;
        for (let done = false; !done; cut++) {
          for (let twice = 0; ; twice++) {
            const it = await prepared(wide, order);
            done = (await renameCut(it, cut)) === 'done';
            if (done) break;
            const stop = cutAt(it.disk, it.store, twice);
            const second = tab(it.disk, it.tabs, stop.store);
            const over = () => 'over';
            const how = await Promise.race([second.fs.getattr(it.to).then(over, over), stop.over]);
            it.disk.step = undefined;
            second.close();
            const { left } = await mountedAgain(it);
            const tree = it.disk.tree();
            const end = JSON.stringify(tree) === JSON.stringify(before) ? 'undone' : 'finished';
            const at = `cut at ${cut}, then ${twice}`;
            assert.deepEqual(tree, end === 'undone' ? before : after, at);
            assert.deepEqual([left(), await it.store.list()], [[], []], at);
            ends[end]++;
            if (how === 'over') break;
          }
        }
        assert.ok(cut > 4 && ends.undone > 0 && ends.finished > 0, JSON.stringify({ cut, ends }));
        assert.deepEqual(said, []);
      }
    );

  test(
    `whatever somebody else changes while a cut-off rename of ${what} is finished or undone, no file and no change is lost (#3007)`,
    TIMEOUT,
    async (t) => {
      silent(t);
      const seen = { runs: 0, left: 0, tooLate: 0 };
      const small = { ...shape, files: shape.few ?? shape.files };
      for (let cut = 0; ; cut++) {
        const probe = await prepared(small, 'in another order every time');
        if ((await renameCut(probe, cut)) === 'done') break;
        for (const change of changesOf(probe))
          for (let at = 0, steps = 0; at <= steps; at++) {
            const it = await prepared(small, 'in another order every time');
            await renameCut(it, cut);
            const { needed, found, tooLate, left, records, ...more } = await changedMeanwhile(
              it,
              change,
              at
            );
            steps = more.steps;
            if (needed === undefined) break;
            if (tooLate) {
              seen.tooLate++;
              continue;
            }
            const how = `cut at ${cut}, ${change.join(' ')} at step ${at}`;
            for (const value of needed)
              assert.ok(found.includes(value), `${how}: ${value} is lost`);
            assert.equal(records, 0, how);
            seen.runs++;
            if (left.length > 0) seen.left++;
          }
      }
      t.diagnostic(JSON.stringify(seen));
      assert.ok(seen.runs > 50 && seen.left > 0, JSON.stringify(seen));
    }
  );
}

const FOLDER = SHAPES['a folder'];
const steps = async (shape) => {
  for (let cut = 0; ; cut++)
    if ((await renameCut(await prepared(shape), cut)) === 'done') return cut;
};

test(
  'when both folders have to stay, the mount and the console say so (#3007)',
  TIMEOUT,
  async (t) => {
    const said = silent(t);
    const it = await prepared(FOLDER);
    await renameCut(it, 5);
    await it.disk.write('/b/sub/2', MINE);
    const { left } = await mountedAgain(it);
    assert.deepEqual(it.disk.tree(), {
      a: { 1: 'one', sub: { 2: 'two' } },
      b: { sub: { 2: MINE } },
    });
    assert.deepEqual(left(), [{ from: '/a', to: '/b', left: ['/a', '/b'] }]);
    assert.equal(said.length, 1);
    assert.match(
      said[0],
      /rename of \/a to \/b .* is not complete, and \/a and \/b are left as found/
    );
    assert.deepEqual((await mountedAgain(it)).left(), []);
  }
);

test(
  'a rename whose source changes while it runs says that both folders stay, and leaves no record (#3007)',
  TIMEOUT,
  async (t) => {
    const said = silent(t);
    const it = await prepared(FOLDER);
    const { fs, left } = tab(it.disk, it.tabs, it.store);
    let changed = false;
    it.disk.step = async ({ op, path }) => {
      if (changed || op !== 'close' || path !== '/b/1') return;
      changed = true;
      await it.disk.write('/a/1', MINE);
    };
    await fs.rename('/a', '/b');
    assert.deepEqual(it.disk.tree(), { a: { 1: MINE }, b: { 1: 'one', sub: { 2: 'two' } } });
    assert.deepEqual(left(), [{ from: '/a', to: '/b', left: ['/a', '/b'] }]);
    assert.deepEqual([said.length, await it.store.list()], [1, []]);
    assert.deepEqual((await fs.readdir('/')).map(({ name }) => name).sort(), ['a', 'b']);
    assert.equal((await fs.getattr('/a/1')).size, MINE.length);
    await fs.mkdir('/a/new');
    await fs.rename('/a', '/c');
    assert.deepEqual(it.disk.tree().c, { 1: MINE, new: {} });
  }
);

test(
  'while another tab still renames, its names wait in this tab and then answer EBUSY; everything else works, and nobody undoes the rename (#3007)',
  TIMEOUT,
  async () => {
    const it = await prepared(FOLDER);
    const first = tab(it.disk, it.tabs, it.store);
    await save(first.fs, '/other', 'other');
    const { promise: gate, resolve: go } = Promise.withResolvers();
    const { promise: held, resolve: stopped } = Promise.withResolvers();
    it.disk.step = async ({ op, path }) => {
      if (op !== 'close' || path !== '/b/1') return;
      stopped();
      await gate;
    };
    const renaming = first.fs.rename('/a', '/b');
    await held;
    const second = tab(it.disk, it.tabs, it.store);
    assert.equal((await second.fs.getattr('/other')).kind, 'file');
    assert.ok((await second.fs.readdir('/')).some(({ name }) => name === 'other'));
    const began = performance.now();
    await Promise.all(
      [
        second.fs.getattr('/a/1'),
        second.fs.readdir('/B'),
        second.fs.rename('/b', '/c'),
        second.fs.mkdir('/a/new'),
      ].map((call) => assert.rejects(call, { code: 'EBUSY' }))
    );
    const waited = performance.now() - began;
    assert.ok(waited > 9_000 && waited < 20_000, `${waited} ms`);
    const late = second.fs.getattr('/b/1');
    go();
    await renaming;
    assert.equal((await late).kind, 'file');
    assert.deepEqual(it.disk.tree(), { b: { 1: 'one', sub: { 2: 'two' } }, other: 'other' });
    assert.deepEqual([second.left(), await it.store.list()], [[], []]);
  }
);

test(
  'two tabs that mount the folder at once after a cut-off rename finish it once (#3007)',
  TIMEOUT,
  async (t) => {
    const said = silent(t);
    for (const shape of [FOLDER, SHAPES['the case of a folder']]) {
      const last = await steps(shape);
      for (let cut = 0; cut < last; cut++) {
        const it = await prepared(shape);
        await renameCut(it, cut);
        const tabs = [1, 2].map(() => tab(it.disk, it.tabs, it.store));
        await Promise.all(tabs.map(({ fs }) => fs.getattr(it.to).catch(() => {})));
        const names = Object.keys(it.disk.tree());
        assert.equal(names.length, 1, `cut at ${cut}: ${names}`);
        assert.deepEqual(it.disk.tree()[names[0]], { 1: 'one', sub: { 2: 'two' } });
        for (const { left } of tabs) assert.deepEqual(left(), []);
      }
    }
    assert.deepEqual(said, []);
  }
);

test(
  'a cut-off rename is found when the folder above or a folder below is picked, and not in another folder (#3007)',
  TIMEOUT,
  async () => {
    const cut = async () => {
      const disk = await watchedDisk({ moves: false });
      const store = memoryStore();
      const tabs = lockTabs();
      const { fs, close } = tab(disk, tabs, store);
      for (const path of ['/top', '/top/kb', '/top/kb/in', '/top/kb/in/a', '/else'])
        await fs.mkdir(path);
      await save(fs, '/top/kb/in/a/1', 'one');
      close();
      const at = async (path) => {
        let dir = disk.handle;
        for (const name of path.split('/').filter(Boolean))
          dir = await dir.getDirectoryHandle(name);
        return { ...disk, handle: dir };
      };
      const kb = { disk: await at('/top/kb'), store, tabs, from: '/in/a', to: '/in/b' };
      const stop = cutAt(disk, store, 3);
      const one = tab(kb.disk, tabs, stop.store);
      await Promise.race([one.fs.rename(kb.from, kb.to), stop.over]);
      disk.step = undefined;
      one.close();
      assert.deepEqual(disk.tree().top.kb.in, { a: { 1: 'one' }, b: { 1: '' } });
      return { at, store, tabs, look: () => disk.tree().top.kb.in };
    };
    for (const [picked, name, undone] of [
      ['/top', '/kb/in/b', true],
      ['/', '/top/kb/in/b', true],
      ['/top/kb', '/in/b', true],
      ['/top/kb/in', '/b', true],
      ['/top/kb/in/a', '/1', false],
      ['/else', '/b', false],
    ]) {
      const { at, store, tabs, look } = await cut();
      const { fs } = tab(await at(picked), tabs, store);
      await fs.getattr(name).catch(() => {});
      assert.deepEqual(look(), { a: { 1: 'one' }, ...(undone ? {} : { b: { 1: '' } }) }, picked);
      assert.equal((await store.list()).length, undone ? 0 : 1, picked);
    }
  }
);

test(
  'a cut-off rename older than 30 days is forgotten and its folders stay (#3007)',
  TIMEOUT,
  async () => {
    const it = await prepared(FOLDER);
    await renameCut(it, 5);
    const tree = it.disk.tree();
    const [record] = await it.store.list();
    await it.store.put({ ...record, at: Date.now() - 31 * 24 * 60 * 60 * 1000 });
    await mountedAgain(it);
    assert.deepEqual([it.disk.tree(), await it.store.list()], [tree, []]);
  }
);

test('a file that the last page still writes is waited for (#3007)', TIMEOUT, async (t) => {
  const said = silent(t);
  const it = await prepared(FOLDER);
  await renameCut(it, 6);
  assert.deepEqual(it.disk.tree().b, { 1: '', sub: { 2: 'two' } });
  const folder = Object.getPrototypeOf(it.disk.handle);
  const { removeEntry } = folder;
  let writing = true;
  let refused = 0;
  folder.removeEntry = async function (name) {
    if (writing && this.path[0] === 'b' && name === '1') {
      refused++;
      throw new DOMException('locked', 'NoModificationAllowedError');
    }
    return removeEntry.call(this, name);
  };
  const again = mountedAgain(it);
  await sleep(100);
  assert.ok(refused > 0);
  await it.disk.write('/b/1', 'one');
  writing = false;
  await again;
  assert.deepEqual(it.disk.tree(), { a: { 1: 'one', sub: { 2: 'two' } } });
  assert.deepEqual([said, await it.store.list()], [[], []]);
});

test(
  'recovery that fails keeps the record, says so, and the next mount tries again (#3007)',
  TIMEOUT,
  async (t) => {
    const said = silent(t);
    const it = await prepared(FOLDER);
    await renameCut(it, 5);
    it.disk.step = ({ op, path }) => {
      if (op === 'removeEntry' && path.startsWith('/b/'))
        throw new DOMException('no', 'UnknownError');
    };
    const { left, fs } = await mountedAgain(it);
    it.disk.step = undefined;
    assert.deepEqual(left(), [{ from: '/a', to: '/b', left: ['/a', '/b'] }]);
    assert.match(said[0], /UnknownError|no$/);
    assert.equal((await fs.getattr('/a/1')).kind, 'file');
    assert.equal((await it.store.list()).length, 1);
    await mountedAgain(it);
    assert.deepEqual(it.disk.tree(), { a: { 1: 'one', sub: { 2: 'two' } } });
    assert.deepEqual(await it.store.list(), []);
  }
);

test(
  'a file that can’t be read while a cut-off rename is undone makes both folders stay; without permission the record stays too (#3007)',
  TIMEOUT,
  async (t) => {
    const said = silent(t);
    for (const [error, kept] of [
      ['NotReadableError', 0],
      ['NotAllowedError', 1],
    ]) {
      const it = await prepared(FOLDER);
      await renameCut(it, 5);
      const { slice } = Blob.prototype;
      const mocked = t.mock.method(Blob.prototype, 'slice', function (...args) {
        const part = slice.apply(this, args);
        part.arrayBuffer = async () => {
          throw new DOMException('no', error);
        };
        return part;
      });
      const { left } = await mountedAgain(it);
      mocked.mock.restore();
      assert.deepEqual(Object.keys(it.disk.tree()), ['a', 'b']);
      assert.deepEqual(it.disk.tree().a, { 1: 'one', sub: { 2: 'two' } });
      assert.deepEqual([left().length, (await it.store.list()).length], [1, kept], error);
    }
    assert.equal(said.length, 2);
  }
);

test(
  'a folder whose records can’t be read is mounted all the same, and the console says so (#3007)',
  TIMEOUT,
  async (t) => {
    const said = silent(t);
    const it = await prepared(FOLDER);
    const list = async () => {
      throw new Error('database is broken');
    };
    const { fs } = tab(it.disk, it.tabs, { ...it.store, list });
    assert.equal((await fs.getattr('/a/1')).kind, 'file');
    assert.match(said.join(), /cut-off renames: Error: database is broken/);
  }
);

test('a store that fails doesn’t stop a rename (#3007)', TIMEOUT, async () => {
  for (const works of [0, 1, 2]) {
    const it = await prepared(FOLDER);
    let calls = 0;
    const store = Object.fromEntries(
      Object.entries(it.store).map(([op, run]) => [
        op,
        async (...args) => {
          if (op !== 'list' && ++calls > works) throw new Error('no room');
          return run(...args);
        },
      ])
    );
    const { fs } = tab(it.disk, it.tabs, store);
    await fs.rename('/a', '/b');
    assert.deepEqual(it.disk.tree(), { b: { 1: 'one', sub: { 2: 'two' } } });
  }
});

test(
  'a change of case through a symlink has one record for both steps (#3007)',
  TIMEOUT,
  async () => {
    const it = await prepared(SHAPES['the case of a folder']);
    const { fs } = tab(it.disk, it.tabs, it.store);
    await fs.mkdir('/deep');
    await fs.rename('/Topic', '/deep/Topic');
    await fs.symlink('deep', '/link');
    const steps = [];
    const { put } = it.store;
    it.store.put = async (record) => {
      steps.push(`${record.names.length} ${record.phase} ${record.leg}`);
      return put(record);
    };
    await fs.rename('/link/Topic', '/link/topic');
    assert.deepEqual(it.disk.tree(), { deep: { topic: { 1: 'one', sub: { 2: 'two' } } } });
    assert.deepEqual(steps, ['3 copy 1', '3 remove 1', '3 copy 2', '3 remove 2']);
  }
);

test(
  'nobody finds a folder missing, or sees its other name, while only the case of its name changes (#3007)',
  TIMEOUT,
  async () => {
    const it = await prepared(SHAPES['the case of a folder']);
    const { fs } = tab(it.disk, it.tabs, it.store);
    for (let i = 0; i < 20; i++) await fs.mkdir(`/Topic/d${i}`);
    await save(fs, '/other', 'other');
    const open = await fs.open('/Topic/1', {});
    let renaming = true;
    const renamed = fs.rename('/Topic', '/topic').finally(() => {
      renaming = false;
    });
    let looks = 0;
    while (renaming) {
      assert.equal((await fs.getattr('/other')).kind, 'file');
      const [list, below, bytes] = await Promise.all([
        fs.readdir('/'),
        fs.readdir('/topic'),
        fs.read(open, 0, 10),
      ]);
      assert.deepEqual(list.map(({ name }) => name).sort(), ['other', 'topic']);
      assert.deepEqual([below.length, text(bytes)], [22, 'one']);
      looks++;
    }
    await renamed;
    assert.ok(looks > 0);
    assert.deepEqual(Object.keys(it.disk.tree()).sort(), ['other', 'topic']);
  }
);

test(
  'a change of case that fails leaves the folder whole under its old name, or, if it can’t go back, for the next mount (#3007)',
  TIMEOUT,
  async (t) => {
    const said = silent(t);
    for (const back of [true, false]) {
      const it = await prepared(SHAPES['the case of a folder']);
      const { fs, left } = tab(it.disk, it.tabs, it.store);
      const { ino } = await fs.getattr('/Topic/1');
      it.disk.step = ({ op, path, changes }) => {
        if (op !== 'getDirectoryHandle' || !changes) return;
        if (path === '/topic' || (path === '/Topic' && !back))
          throw new DOMException('full', 'QuotaExceededError');
      };
      await assert.rejects(fs.rename('/Topic', '/topic'), { code: 'ENOSPC' });
      it.disk.step = undefined;
      const [name, ...more] = Object.keys(it.disk.tree());
      assert.deepEqual(more, []);
      assert.deepEqual(it.disk.tree()[name], { 1: 'one', sub: { 2: 'two' } });
      assert.match(name, back ? /^Topic$/ : /^\.topic\.[0-9a-f]{8}$/);
      if (back) {
        assert.deepEqual(await it.store.list(), []);
        assert.equal((await fs.getattr('/topic/1')).ino, ino);
        assert.deepEqual([left(), said], [[], []]);
        continue;
      }
      assert.deepEqual(left(), [{ from: '/Topic', to: '/Topic', left: [`/${name}`] }]);
      assert.equal(said.length, 1);
      await mountedAgain(it);
      assert.deepEqual(it.disk.tree(), { Topic: { 1: 'one', sub: { 2: 'two' } } });
    }
  }
);
