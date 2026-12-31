import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { clock } from './rename-cut-short.mjs';
import {
  ALICE,
  BOB,
  due,
  journaled,
  movable,
  ownLocks,
  ROOT,
  ROUTES,
  refused,
  rights,
  sharedLocks,
  TARGETS,
  WholeMeta,
} from './rename-keeps-rights.mjs';

const TREE = {
  key: 0o600,
  open: 0o644,
  'empty/key': 0o600,
  'sub/deep/key': 0o600,
  'sub/deep/run': 0o750,
  'sub/key': 0o640,
};
const ENDED = '?ended';
const PARTS = ['sub/deep/key', 'key'];
const FOLDERS = ['sub', 'sub/deep', 'empty'];
const LOSES = new Set(['copies', 'removes files', 'removes the old one', 'takes apart']);

class TightMeta extends WholeMeta {
  on = false;
  most = Number.POSITIVE_INFINITY;
  from = Number.POSITIVE_INFINITY;
  only = 0;
  writes = 0;
  refusals = 0;
  inside = false;

  ends = 0;
  ended = Promise.withResolvers();

  take(rows) {
    if (!this.on || this.inside) return undefined;
    this.writes++;
    if (this.writes === this.ends) {
      this.ended.resolve();
      return new Promise(() => {});
    }
    if (rows <= this.most && this.writes < this.from && this.writes !== this.only) return undefined;
    this.refusals++;
    throw refused();
  }

  async update(path, change) {
    await this.take(1);
    return super.update(path, change);
  }

  async updateMany(changes) {
    await this.take(changes.length);
    this.inside = true;
    try {
      return await super.updateMany(changes);
    } finally {
      this.inside = false;
    }
  }

  async move(from, to, ...rest) {
    await this.take((await this.under(from)).length);
    return super.move(from, to, ...rest);
  }

  async remove(paths, left) {
    await this.take(1);
    return super.remove(paths, left);
  }
}

async function prepared(t, { channel, moves }, existing, owner, peers = false) {
  t.mock.method(console, 'warn', () => {});
  const root = memoryRoot();
  const meta = new TightMeta();
  const shared = peers && { name: crypto.randomUUID(), locks: sharedLocks() };
  const start = (Fs = OpfsFs) => {
    const own = { name: channel ? crypto.randomUUID() : undefined, locks: ownLocks() };
    const { name, locks } = shared || own;
    const fs = new Fs(root, meta, name, { locks });
    fs.trackOwners();
    return fs;
  };
  const fs = start();
  await fs.mkdir('/srv', { owner: { ...ROOT, mode: 0o777 } });
  await fs.mkdir('/srv/old', { owner: { ...owner, mode: 0o755 } });
  for (const at of FOLDERS) await fs.mkdir(`/srv/old/${at}`, { owner: { ...owner, mode: 0o755 } });
  for (const [file, mode] of Object.entries(TREE))
    await fs.writeFile(`/srv/old/${file}`, file, { ...owner, mode });
  if (existing) await fs.mkdir('/srv/new', { owner: { ...BOB, mode: 0o777 } });
  const old = await (await root.getDirectoryHandle('srv')).getDirectoryHandle('old');
  movable(old, moves === 'all');
  movable(await old.getFileHandle('key'), moves !== 'none');
  await fs.stat('/srv/old');
  await fs.flushing.dir;
  return { old, meta, start, fs };
}

async function files(fs, at = '/srv') {
  const found = [];
  for (const name of await fs.readdir(at)) {
    const path = `${at}/${name}`;
    if ((await fs.lstat(path)).isDirectory) found.push(...(await files(fs, path)));
    else found.push(path);
  }
  return found;
}

async function kept(fs, { uid, gid }, when) {
  const wrong = [];
  for (const path of await files(fs)) {
    const name = await fs.readFile(path);
    const now = await rights(fs, path);
    if (now !== `${uid}:${gid} ${TREE[name].toString(8)}`) wrong.push(`${path}: ${now}`);
  }
  assert.deepEqual(wrong, [], when);
}

const quietly = (op) =>
  op.catch((err) => assert.match(err.code, /^(ENOENT|EBUSY|ENOSPC|ENOTEMPTY)$/));
const ACTS = {
  'does nothing': async () => {},
  'tries again, as into the new folder': (fs) => quietly(fs.rename('/srv/old', '/srv/new/old')),
  'opens both folders': async (fs) => {
    for (const at of ['new', 'old']) await quietly(fs.chmod(`/srv/${at}`, 0o755));
  },
  copies: async (fs) => {
    for (const at of ['new', 'old'])
      for (const file of PARTS) {
        const st = await fs.stat(`/srv/${at}/${file}`).catch(() => undefined);
        const owner = st && { uid: st.uid, gid: st.gid, mode: st.mode & 0o777 };
        const to = `/srv/${at}-${file.replaceAll('/', '-')}`;
        if (st) await quietly(fs.copyFile(`/srv/${at}/${file}`, to, { exclusive: true, owner }));
      }
  },
  'moves files out': async (fs) => {
    for (const at of ['new', 'old'])
      for (const file of PARTS)
        await quietly(fs.rename(`/srv/${at}/${file}`, `/srv/${at}-${file.replaceAll('/', '-')}`));
  },
  'moves the new folder': (fs) => quietly(fs.rename('/srv/new', '/srv/other')),
  'moves a folder out of it': (fs) => quietly(fs.rename('/srv/new/sub', '/srv/other')),
  'moves the old folder': (fs) => quietly(fs.rename('/srv/old', '/srv/other')),
  'replaces the old folder': async (fs) => {
    await quietly(fs.mkdir('/srv/empty'));
    await quietly(fs.rename('/srv/empty', '/srv/old'));
  },
  'removes files': async (fs) => {
    for (const file of PARTS) await quietly(fs.rm(`/srv/new/${file}`));
  },
  'removes the old one': (fs) => quietly(fs.rm('/srv/old', { recursive: true })),
  'takes apart': async (fs) => {
    for (const at of ['/sub/deep', '/sub', '/empty', '']) {
      const names = await fs.readdir(`/srv/old${at}`).catch(() => []);
      for (const name of names) await quietly(fs.rm(`/srv/old${at}/${name}`));
      await quietly(fs.rm(`/srv/old${at}`));
    }
  },
};
const HOW = {
  'everything from one write on': (meta, at) => {
    meta.from = at;
  },
  'one write': (meta, at) => {
    meta.only = at;
  },
  'every write of more than a few rows': (meta, at) => {
    meta.most = at;
  },
};

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS)
    test(`a folder rename without room for its records keeps the modes of its files, whatever is refused and whatever somebody does with either name then, also after a start that is refused too: ${target}, ${where}`, {
      timeout: 300_000,
    }, async (t) => {
      let failures = 0;
      for (const [how, refuse] of Object.entries(HOW))
        for (const [i, [act, run]] of Object.entries(ACTS).entries())
          for (let at = 1, hit = true; hit; at++) {
            assert.ok(at < 60);
            const owner = (at + i) % 2 ? ALICE : ROOT;
            const { meta, start, fs } = await prepared(t, route, existing, owner);
            refuse(meta, at);
            meta.on = true;
            const failed = await fs.rename('/srv/old', '/srv/new').then(
              () => false,
              (err) => err.code === 'ENOSPC' || assert.fail(err)
            );
            hit = meta.refusals > 0;
            if (!failed) continue;
            failures++;
            const when = `${how} (${at}), somebody ${act}`;
            await kept(fs, owner, when);
            if ((at + i) % 3) meta.on = false;
            await run(fs);
            await kept(fs, owner, `${when}, afterwards`);

            Object.assign(meta, { on: true, most: 0 });
            const full = start();
            await full.reconcile();
            await kept(full, owner, `${when}, after a refused start`);

            meta.on = false;
            await due(meta);
            const later = start();
            await later.reconcile();
            await kept(later, owner, `${when}, after a start`);
            if (LOSES.has(act)) continue;
            const names = await Promise.all(
              (await files(later)).map((path) => later.readFile(path))
            );
            for (const file of Object.keys(TREE))
              assert.ok(names.includes(file), `${when}: ${file}`);
          }
      assert.ok(failures > 20, `${failures}`);
    });

const SECOND = {
  'a look a few seconds later': async ({ fs }, skip) => {
    skip(60_000);
    await fs.exists('/srv/new/key');
    return fs;
  },
  'the next start': async ({ start }) => {
    const fs = start();
    await fs.reconcile();
    return fs;
  },
};

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS.filter(([, over]) => journaled(route, over)))
    for (const [second, tries] of Object.entries(SECOND))
      test(`the files of a folder whose rename had no room for its records keep their modes when ${second} is refused some of its writes too: ${target}, ${where}`, {
        timeout: 300_000,
      }, async (t) => {
        const { skip } = clock(t);
        const refusals = Object.entries(HOW);
        let failures = 0;
        for (const first of [1, 3, 4, 5, 8])
          for (const [how, refuse] of refusals)
            for (let at = 1, hit = true; hit; at++) {
              assert.ok(at < 60);
              const all = await prepared(t, route, existing, ALICE);
              const { meta } = all;
              Object.assign(meta, first === 1 ? { on: true, most: 1 } : { on: true, only: first });
              await all.fs.rename('/srv/old', '/srv/new').catch(() => {});
              const free = { from: Number.POSITIVE_INFINITY, only: 0, writes: 0, refusals: 0 };
              Object.assign(meta, free, { most: Number.POSITIVE_INFINITY });
              refuse(meta, at);
              const fs = await tries(all, skip);
              hit = meta.refusals > 0;
              failures += Number(hit);
              const when = `write ${first}, then ${how} (${at})`;
              await kept(fs, ALICE, when);
              await ACTS['opens both folders'](fs);
              await kept(fs, ALICE, `${when}, afterwards`);
              Object.assign(meta, { most: 0 });
              const full = all.start();
              await full.reconcile();
              await kept(full, ALICE, `${when}, after a refused start`);
              meta.on = false;
              await due(meta);
              const later = all.start();
              await later.reconcile();
              await kept(later, ALICE, `${when}, after a start`);
            }
        assert.ok(failures > 3, `${failures}`);
      });

registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    const own = context.parentURL?.endsWith(ENDED) && found.url.includes('/src/');
    return own ? { ...found, url: found.url + ENDED } : found;
  },
});
const { OpfsFs: EndedFs } = await import(`../../src/fs/opfs.ts${ENDED}`);

for (const [where, route] of ROUTES)
  for (const [target, existing] of TARGETS)
    test(`the files of a folder keep their modes when a tab ends in the middle of its rename and the next start has no room for its records: ${target}, ${where}`, {
      timeout: 300_000,
    }, async (t) => {
      let failures = 0;
      for (let ends = 1, over = false; !over; ends++)
        for (const [how, refuse] of Object.entries(HOW).filter(([how]) => how !== 'one write'))
          for (let at = 1, hit = true; hit && !over; at++) {
            assert.ok(ends < 60 && at < 60);
            const { meta, start } = await prepared(t, route, existing, ALICE);
            const fs = start(EndedFs);
            await fs.stat('/srv/old');
            Object.assign(meta, { on: true, ends });
            const done = fs.rename('/srv/old', '/srv/new').then(() => true);
            over = await Promise.race([done, meta.ended.promise.then(() => false)]);
            Object.assign(meta, { ends: 0, writes: 0 });
            refuse(meta, at);
            const next = start();
            await next.reconcile();
            hit = meta.refusals > 0;
            failures += Number(hit);
            const when = `it ends at write ${ends}, then ${how} (${at})`;
            await kept(next, ALICE, when);
            await ACTS['opens both folders'](next);
            await kept(next, ALICE, `${when}, afterwards`);
            Object.assign(meta, { most: 0 });
            const full = start();
            await full.reconcile();
            await kept(full, ALICE, `${when}, after a refused start`);
          }
      assert.ok(failures > 3, `${failures}`);
    });

for (const [where, route] of ROUTES.filter(([, { channel }]) => channel))
  for (const [tab, joins] of [
    ['a tab that was there', false],
    ['a tab that comes later', true],
  ])
    test(`${tab} sees the modes of the files of a folder whose rename had no room for its records, whatever is done there: ${where}`, {
      timeout: 300_000,
    }, async (t) => {
      const cases = [];
      for (let at = 1; at < 8; at++)
        cases.push(['everything from one write on', at, 'opens both folders']);
      for (const act of ['opens both folders', 'moves files out', 'takes apart'])
        cases.push(['every write of more than a few rows', 1, act]);
      for (const [how, at, act] of cases) {
        const { meta, start, fs } = await prepared(t, route, false, ALICE, true);
        let other = joins ? undefined : start();
        await other?.exists('/srv/old/key');
        HOW[how](meta, at);
        meta.on = true;
        const failed = await fs.rename('/srv/old', '/srv/new').then(
          () => false,
          () => true
        );
        if (!failed) continue;
        other ??= start();
        if (joins) await other.reconcile();
        const when = `${how} (${at}), somebody ${act}`;
        await kept(other, ALICE, when);
        await ACTS[act](other);
        await kept(other, ALICE, `${when}, afterwards`);
        await kept(fs, ALICE, `${when}, in the first tab`);
      }
    });

test('two folder renames in a row whose old names could not be cleared show neither of them, also after a start that is refused too', async (t) => {
  const { meta, start, fs } = await prepared(t, ROUTES[2][1], false, ALICE);
  let commits = 0;
  const move = meta.move.bind(meta);
  meta.move = async (...args) => {
    await move(...args);
    commits++;
    meta.on = true;
    meta.most = 0;
  };
  for (const [from, to] of [
    ['old', 'new'],
    ['new', 'last'],
  ]) {
    meta.on = false;
    await assert.rejects(fs.rename(`/srv/${from}`, `/srv/${to}`), { code: 'ENOSPC' });
  }
  assert.equal(commits, 2);
  const full = start();
  await full.reconcile();
  for (const each of [fs, full]) {
    assert.deepEqual(await each.readdir('/srv'), ['last']);
    await kept(each, ALICE);
    for (const name of ['old', 'new'])
      await assert.rejects(each.mkdir(`/srv/${name}`), { code: 'ENOSPC' });
  }
  meta.on = false;
  await due(meta);
  const later = start();
  await later.reconcile();
  assert.deepEqual(await later.readdir('/srv'), ['last']);
  await later.mkdir('/srv/old');
  await kept(later, ALICE);
});

const NO_ROOM = {
  'nothing but single records': { most: 1 },
  'everything once the records have moved': { most: 0, moved: true },
};
const NEXT = {
  'moves another folder there': [
    (fs) => fs.rename('/srv/x', '/srv/old'),
    undefined,
    ['new', 'old'],
  ],
  'moves it somewhere else': [(fs) => fs.rename('/srv/old', '/srv/other'), 'ENOENT', ['new', 'x']],
  'removes it': [(fs) => fs.rm('/srv/old', { recursive: true }), 'ENOENT', ['new', 'x']],
  'renames it again': [(fs) => fs.rename('/srv/old', '/srv/new'), undefined, ['new', 'x']],
  'renames it again, as mv does': [
    (fs) => fs.rename('/srv/old', '/srv/new/old'),
    undefined,
    ['new', 'x'],
  ],
  'makes it again': [(fs) => fs.mkdir('/srv/old'), undefined, ['new', 'old', 'x']],
};

for (const [where, route] of ROUTES.filter(([, each]) => journaled(each, false)))
  for (const [what, { most, moved }] of Object.entries(NO_ROOM))
    test(`somebody who uses the old name of a folder whose rename is unfinished hears that there is no room, and once there is, the rename is finished first and then that is done: a store that takes ${what}, ${where}`, async (t) => {
      clock(t);
      for (const [act, [run, code, left]] of Object.entries(NEXT)) {
        const { meta, start, fs } = await prepared(t, route, false, ALICE);
        await fs.mkdir('/srv/x', { owner: { ...BOB, mode: 0o755 } });
        await fs.flushing.dir;
        const move = meta.move.bind(meta);
        if (moved)
          meta.move = async (...args) => {
            await move(...args);
            Object.assign(meta, { on: true, most });
          };
        else Object.assign(meta, { on: true, most });
        await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
        const there = !moved && act === 'makes it again';
        for (let i = 0; i < 2; i++)
          await assert.rejects(run(fs), { code: there ? 'EEXIST' : 'ENOSPC' }, act);
        await kept(fs, ALICE, act);
        meta.move = move;
        meta.on = false;
        if (there) continue;
        if (code) await assert.rejects(run(fs), { code }, act);
        else await run(fs);
        assert.deepEqual(await fs.readdir('/srv'), left, act);
        const later = start();
        await later.reconcile();
        assert.deepEqual(await later.readdir('/srv'), left, act);
        assert.deepEqual(await meta.under('/.slicc-renames'), [], act);
        await kept(later, ALICE, act);
      }
    });

for (const [where, route] of ROUTES.filter(([, { moves }]) => moves === 'all'))
  test(`the files of a folder that has moved in one step and can't move back when there is no room for their records keep their modes, and the next start finishes the rename: ${where}`, async (t) => {
    const { old, meta, start, fs } = await prepared(t, route, false, ALICE);
    const { move } = old;
    let moves = 0;
    old.move = async (...args) => {
      if (++moves > 1) throw new DOMException('no move', 'UnknownError');
      return move.apply(old, args);
    };
    Object.assign(meta, { on: true, most: 1 });
    await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
    delete old.move;
    assert.equal(moves, 2);
    assert.deepEqual(await fs.readdir('/srv'), ['new']);
    await kept(fs, ALICE);
    const refusedStart = start();
    await refusedStart.reconcile();
    await kept(refusedStart, ALICE, 'after a refused start');
    meta.on = false;
    const later = start();
    await later.reconcile();
    assert.deepEqual(await later.readdir('/srv'), ['new']);
    await kept(later, ALICE, 'after a start');
  });
