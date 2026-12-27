import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allThere, journal, never, prepared, refuse, SHARED, whole } from './rename-cut-short.mjs';
import { BOB, due, guarded, leave, refused, rights } from './rename-keeps-rights.mjs';

const STAGED = /^\.new\.[0-9a-f-]{36}$/;
const AS_BOB = { ...BOB, mode: 0o644 };
const NOW = new Date();

const LOOKS = {
  readFile: (fs, at) => fs.readFile(`${at}/a`),
  readFileBuffer: (fs, at) => fs.readFileBuffer(`${at}/below/b`),
  pread: (fs, at) => fs.pread(`${at}/a`, 0, 6),
  readVersioned: (fs, at) => fs.readVersioned(`${at}/a`),
  version: (fs, at) => fs.version(`${at}/a`),
  stat: (fs, at) => fs.stat(at),
  lstat: (fs, at) => fs.lstat(`${at}/a`),
  linkEntryStat: (fs, at) => fs.linkEntryStat(`${at}/a`, true),
  readdir: (fs, at) => fs.readdir(at),
  readdirStat: (fs, at) => fs.readdirStat(`${at}/below`),
  realpath: (fs, at) => fs.realpath(`${at}/a`, true),
  readlink: (fs, at) => fs.readlink(`${at}/link`),
  fileId: (fs, at) => fs.fileId(`${at}/a`),
};

const CHANGES = {
  'copyFile out': (fs, at) => fs.copyFile(`${at}/a`, '/srv/stolen', { owner: AS_BOB }),
  'copyFile in': (fs, at) => fs.copyFile('/srv/bobs', `${at}/a`, { owner: AS_BOB }),
  'rename out': (fs, at) => fs.rename(`${at}/a`, '/srv/stolen'),
  'rename away': (fs, at) => fs.rename(at, '/srv/stolen'),
  'rename in': (fs, at) => fs.rename('/srv/bobs', `${at}/a`),
  writeFile: (fs, at) => fs.writeFile(`${at}/a`, 'x', AS_BOB),
  'writeFile new': (fs, at) => fs.writeFile(`${at}/new`, 'x', AS_BOB),
  pwrite: (fs, at) => fs.pwrite(`${at}/a`, 0, new Uint8Array(1)),
  truncate: (fs, at) => fs.truncate(`${at}/a`, 0),
  createExclusive: (fs, at) => fs.createExclusive(`${at}/new`, AS_BOB),
  mkdir: (fs, at) => fs.mkdir(`${at}/new`, { owner: AS_BOB }),
  'mkdir at its name': (fs, at) => fs.mkdir(at, { owner: AS_BOB }),
  symlink: (fs, at) => fs.symlink('a', `${at}/new`, BOB),
  'symlink at its name': (fs, at) => fs.symlink('a', at, BOB),
  'writeFile at its name': (fs, at) => fs.writeFile(at, 'x', AS_BOB),
  chmod: (fs, at) => fs.chmod(at, 0o777),
  chown: (fs, at) => fs.chown(`${at}/a`, BOB),
  utimes: (fs, at) => fs.utimes(`${at}/a`, NOW, NOW),
  rm: (fs, at) => fs.rm(`${at}/a`),
  'rm -r': (fs, at) => fs.rm(at, { recursive: true }),
};

const REFUSED = new Set(['ENOENT', 'EBUSY', 'EEXIST']);

async function reached(fs, at, tries) {
  const found = [];
  for (const [what, op] of Object.entries(tries)) {
    const code = await op(fs, at).then(
      () => 'done',
      (err) => err.code ?? String(err)
    );
    if (!REFUSED.has(code)) found.push(`${what}: ${code}`);
  }
  if (await fs.exists(`${at}/a`)) found.push('exists');
  return found;
}

async function staged(srv) {
  for await (const [name, dir] of srv.entries())
    if (STAGED.test(name) && (await Array.fromAsync(dir.keys())).length > 0) return `/srv/${name}`;
  return undefined;
}

const unlisted = async (fs, when) =>
  assert.deepEqual(
    (await fs.readdir('/srv')).filter((name) => STAGED.test(name)),
    [],
    when
  );

function watchingFiles(t, file, moves, look) {
  const files = Object.getPrototypeOf(file);
  const method = moves === 'none' ? 'createWritable' : 'move';
  const own = files[method];
  t.after(() => {
    files[method] = own;
  });
  files[method] = async function (...args) {
    await look();
    return own.apply(this, args);
  };
}

for (const [where, route] of SHARED)
  for (const [rows, tight] of [
    ['whose rights are only in memory', true],
    ['with room for its rights', false],
  ])
    for (const refuses of [true, false])
      test(`no other tab reads anything through the temporary folder of a rename ${rows}, ${refuses ? 'that the store refuses' : 'from its first file to its end'}, nor lists it: ${where}`, async (t) => {
        const all = await prepared(t, route, { peers: true });
        const { srv, meta, file, start, ino } = all;
        const peer = start();
        await peer.writeFile('/srv/bobs', "bob's", AS_BOB);
        if (tight) await peer.rm('/srv/old/link');
        const later = [];
        let looks = 0;
        const look = async () => {
          const at = await staged(srv);
          if (at === undefined) return;
          looks++;
          later.push(reached(peer, at, LOOKS));
          assert.deepEqual(
            await reached(all.alone(), at, LOOKS),
            [],
            'a tab that has just started'
          );
        };
        let queue = Promise.resolve();
        const looking = () => {
          queue = queue.then(look);
          return queue;
        };
        watchingFiles(t, file, route.moves, looking);
        const fs = start(
          guarded(meta, async (name) => {
            await looking();
            if (refuses && name === 'move') throw refused();
          })
        );
        if (tight) await leave(meta, 2);
        const renamed = fs.rename('/srv/old', '/srv/new');
        if (refuses) await assert.rejects(renamed, { code: 'ENOSPC' });
        else await renamed;
        assert.ok(looks > 3, String(looks));
        const at = await staged(srv);
        if (refuses) {
          assert.ok(at);
          for (const each of [fs, all.alone()]) {
            assert.deepEqual(await reached(each, at, LOOKS), []);
            await unlisted(each);
          }
        }
        for (const found of await Promise.all(later)) assert.deepEqual(found, [], 'another tab');
        await unlisted(peer);
        meta.limit = Number.POSITIVE_INFINITY;
        await due(meta);
        await start().reconcile();
        await allThere(srv, 'at the end');
        const last = start();
        assert.deepEqual(await last.readdir('/srv'), ['bobs', 'new']);
        if (!tight) await whole(last, '/srv/new', ino);
        assert.deepEqual(await journal(meta), []);
      });

for (const [where, route] of SHARED)
  test(`no program changes anything through the temporary folder of a rename that has failed, in the tab that renamed or in one that has just started: ${where}`, async (t) => {
    const { srv, meta, start, ino } = await prepared(t, route);
    const fs = start(
      guarded(meta, (name) => {
        if (name === 'move') throw refused();
      })
    );
    await fs.writeFile('/srv/bobs', "bob's", AS_BOB);
    await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
    const at = await staged(srv);
    for (const each of [fs, start()]) {
      assert.deepEqual(await reached(each, at, { ...LOOKS, ...CHANGES }), []);
      await unlisted(each);
    }
    await due(meta);
    const later = start();
    await later.reconcile();
    assert.deepEqual(await later.readdir('/srv'), ['bobs', 'new']);
    await whole(later, '/srv/new', ino);
    assert.equal(await later.readFile('/srv/bobs'), "bob's");
  });

for (const [where, route] of SHARED)
  test(`the temporary folder stays closed wherever a rename over an empty folder ends, also through symlinks and after a refused start: ${where}`, async (t) => {
    let seen = 0;
    for (let write = 1, hit = true; hit; write++) {
      assert.ok(write < 60);
      const all = await prepared(t, route);
      const { srv, meta, start } = all;
      let writes = 0;
      const ended = Promise.withResolvers();
      const store = guarded(meta, () => {
        if (++writes < write) return;
        ended.resolve();
        return never();
      });
      await Promise.race([start(store).rename('/srv/old', '/srv/new'), ended.promise]);
      hit = writes >= write;
      const at = await staged(srv);
      if (at === undefined) continue;
      seen++;
      const next = start();
      await next.symlink(at.slice('/srv/'.length), '/srv/shortcut');
      await next.symlink(`..${at}`, '/srv/detour');
      const cleaning = (await journal(meta)).some(({ rename: r }) => r.sourceCleanup !== undefined);
      const full = start(guarded(meta, refuse));
      if (!cleaning) await full.reconcile();
      for (const each of [next, full])
        for (const path of [at, '/srv/shortcut', '/srv/detour']) {
          assert.deepEqual(await reached(each, path, LOOKS), [], `write ${write}: ${path}`);
          await unlisted(each, `write ${write}`);
        }
      await allThere(srv, `write ${write}`);
    }
    assert.ok(seen >= 5, String(seen));
  });

for (const [where, route] of SHARED)
  for (const [record, change] of [
    ['before the folder at the new name is gone', ({ home: _, ...r }) => ({ ...r, replace: true })],
    ['after that', ({ home: _, replace: __, ...r }) => r],
  ])
    test(`the temporary folder of a rename by an older kernel is closed too, ${record}: ${where}`, async (t) => {
      const { srv, meta, start } = await prepared(t, route);
      const fs = start(
        guarded(meta, (name) => {
          if (name === 'move') throw refused();
        })
      );
      await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
      const at = await staged(srv);
      const { path, rename } = (await journal(meta)).find(({ rename: r }) => r.from === at);
      await meta.update(path, () => ({ path, rename: change(rename) }));
      const tab = start();
      assert.deepEqual(await reached(tab, at, { ...LOOKS, ...CHANGES }), []);
      await unlisted(tab);
      await allThere(srv, 'afterwards');
    });

for (const [where, route] of SHARED.filter(([, { moves }]) => moves !== 'all'))
  test(`a rename over an empty folder that has no room for one of the files gives them all back from the temporary folder, and leaves none: ${where}`, async (t) => {
    for (let nth = 1; nth <= 3; nth++) {
      const { srv, file, meta, start, ino } = await prepared(t, route);
      const files = Object.getPrototypeOf(file);
      const { move, createWritable } = files;
      const failsAt = (own, at) => {
        let count = 0;
        return function (...args) {
          if (++count === at) throw new DOMException('no space left', 'QuotaExceededError');
          return own.apply(this, args);
        };
      };
      if (move) files.move = failsAt(move, nth);
      files.createWritable = failsAt(createWritable, move ? 1 : nth);
      const fs = start();
      await assert.rejects(fs.rename('/srv/old', '/srv/new'), { code: 'ENOSPC' });
      Object.assign(files, { move, createWritable });
      assert.deepEqual((await Array.fromAsync(srv.keys())).sort(), ['new', 'old']);
      await whole(fs, '/srv/old', ino);
      assert.deepEqual(await fs.readdir('/srv/new'), []);
      assert.equal(await rights(fs, '/srv/new'), '1001:1001 777');
      assert.deepEqual(await journal(meta), []);
    }
  });

test('a folder or a file of a program that has such a name works as any other, and its name is looked up in the journal once', async (t) => {
  const { meta, start } = await prepared(t, SHARED[0][1]);
  const fs = start();
  const under = t.mock.method(meta, 'under');
  const asked = () => under.mock.calls.filter(({ arguments: [at] }) => at === '/.slicc-renames');
  const folder = `/srv/.cache.${crypto.randomUUID()}`;
  await fs.mkdir(folder, { owner: { ...BOB, mode: 0o755 } });
  await fs.writeFile(`${folder}/f`, 'mine', AS_BOB);
  await fs.symlink('f', `${folder}/link`, BOB);
  for (let i = 0; i < 5; i++) assert.equal(await fs.readFile(`${folder}/link`), 'mine');
  assert.deepEqual(await fs.readdir(folder), ['f', 'link']);
  assert.ok((await fs.readdir('/srv')).includes(folder.slice(5)));
  assert.equal(await rights(fs, folder), '1001:1001 755');
  assert.equal(asked().length, 1);
  await fs.rename(folder, '/srv/cache');
  assert.equal(await fs.readFile('/srv/cache/link'), 'mine');
  const file = `/srv/.file.${crypto.randomUUID()}`;
  await fs.writeFile(file, 'new', AS_BOB);
  await fs.rename(file, '/srv/cache/f');
  assert.equal(await fs.readFile('/srv/cache/link'), 'new');
});
