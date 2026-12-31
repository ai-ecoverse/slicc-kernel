import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allThere, clock, journal, prepared, whole } from './rename-cut-short.mjs';
import {
  BOB,
  due,
  guarded,
  journaled,
  ROUTES,
  refused,
  rights,
  TARGETS,
} from './rename-keeps-rights.mjs';

const AS_BOB = { ...BOB, mode: 0o644 };
const BOBS = { owner: { ...BOB, mode: 0o755 } };

const MAKES = {
  'a folder': {
    make: async (fs, at) => {
      await fs.mkdir(at, BOBS);
      await fs.writeFile(`${at}/theirs`, "bob's", AS_BOB);
    },
    kept: async (fs, at) => {
      assert.equal(await rights(fs, at), '1001:1001 755');
      assert.deepEqual(await fs.readdir(at), ['theirs']);
      assert.equal(await fs.readFile(`${at}/theirs`), "bob's");
    },
  },
  'a file': {
    make: (fs, at) => fs.writeFile(at, "bob's", AS_BOB),
    kept: async (fs, at) => {
      assert.equal(await rights(fs, at), '1001:1001 644');
      assert.equal(await fs.readFile(at), "bob's");
    },
  },
  'a file that must be new': {
    make: (fs, at) => fs.createExclusive(at, AS_BOB),
    kept: async (fs, at) => assert.equal(await rights(fs, at), '1001:1001 644'),
  },
  'a symlink': {
    make: (fs, at) => fs.symlink('/theirs', at, BOB),
    kept: async (fs, at) => assert.equal(await fs.readlink(at), '/theirs'),
  },
  'a folder of another name, renamed': {
    make: (fs, at) => fs.rename('/srv/bobs', at),
    kept: async (fs, at) => {
      assert.equal(await rights(fs, at), '1001:1001 755');
      assert.equal(await fs.readFile(`${at}/theirs`), "bob's");
    },
  },
};

async function topOf(fs) {
  const tops = [];
  for (const name of await fs.readdir('/srv'))
    if (await fs.exists(`/srv/${name}/below`)) tops.push(`/srv/${name}`);
  assert.equal(tops.length, 1, String(tops));
  return tops[0];
}

async function cutAt(all, write) {
  const { srv, meta, start } = all;
  const first = start();
  await first.mkdir('/srv/bobs', BOBS);
  await first.writeFile('/srv/bobs/theirs', "bob's", AS_BOB);
  let writes = 0;
  let full = true;
  const fs = start(
    guarded(meta, () => {
      if (++writes >= write && full) throw refused();
    })
  );
  await fs.rename('/srv/old', '/srv/new').catch((err) => assert.equal(err.code, 'ENOSPC'));
  const allow = () => {
    full = false;
  };
  const there = new Set(await Array.fromAsync(srv.keys()));
  const free = ['old', 'new'].filter((name) => !there.has(name));
  return { fs, allow, reached: writes >= write, free, left: (await journal(meta)).length > 0 };
}

const TAKEN = ['EEXIST', 'EISDIR', 'ENOTEMPTY'];
const ROOMS = [false, true].flatMap((started) => [
  [started, false],
  [started, true],
]);

const JOURNALED = ROUTES.flatMap(([where, route]) =>
  TARGETS.filter(([, existing]) => journaled(route, existing)).map(([target, existing]) => [
    `${target}: ${where}`,
    route,
    existing,
  ])
).filter(([, { channel, moves }, existing]) => channel || moves !== 'none' || !existing);

for (const [how, route, existing] of JOURNALED)
  for (const [what, { make, kept }] of Object.entries(MAKES))
    test(`the symlinks, owners and modes of a folder whose rename was refused part way stay with it when a program makes one of its names again, as ${what}, renamed to ${how}`, async (t) => {
      clock(t);
      const codes = new Set();
      for (let write = 1, hit = true; hit; write++) {
        assert.ok(write < 60);
        for (const name of ['old', 'new'])
          for (const [started, room] of ROOMS) {
            const all = await prepared(t, route, { existing });
            const { srv, meta, start, ino } = all;
            const cut = await cutAt(all, write);
            hit = cut.reached;
            if (!cut.left || !cut.free.includes(name)) continue;
            const when = `write ${write}, ${name}${started ? ', after a refused start' : ''}${room ? ', with room again' : ''}`;
            let { fs, allow } = cut;
            if (started) {
              let full = true;
              fs = start(
                guarded(meta, () => {
                  if (full) throw refused();
                })
              );
              await fs.reconcile();
              allow = () => {
                full = false;
              };
            }
            if (room) allow();
            const at = `/srv/${name}`;
            const code = await make(fs, at).then(
              () => 'made',
              (err) => err.code ?? err
            );
            const right = room ? ['made', ...(name === 'new' ? TAKEN : [])] : ['ENOSPC'];
            assert.ok(right.includes(code), `${when}: ${code}`);
            codes.add(code);
            allow();
            await allThere(srv, when);
            await due(meta);
            const later = start();
            await later.reconcile();
            await whole(later, await topOf(later), ino);
            if (code === 'made') await kept(later, at);
            assert.deepEqual(await journal(meta), [], when);
          }
      }
      assert.ok(codes.has('ENOSPC') && codes.size > 1, String([...codes]));
    });

for (const [how, route, existing] of JOURNALED.filter(([, { moves }]) => moves === 'all'))
  test(`a program that can't make one of the names again without room makes it as soon as there is room, and the rename is finished by then: ${how}`, async (t) => {
    clock(t);
    let tried = 0;
    for (let write = 1, hit = true; hit; write++) {
      const all = await prepared(t, route, { existing });
      const { meta, ino } = all;
      const cut = await cutAt(all, write);
      hit = cut.reached;
      if (!cut.left || !cut.free.includes('old')) continue;
      const first = await cut.fs.mkdir('/srv/old', BOBS).then(
        () => 'made',
        (err) => err.code
      );
      tried++;
      assert.equal(first, 'ENOSPC');
      cut.allow();
      await cut.fs.mkdir('/srv/old', BOBS);
      await whole(cut.fs, '/srv/new', ino);
      assert.deepEqual(await cut.fs.readdir('/srv/old'), []);
      await due(meta);
      await all.start().reconcile();
      assert.deepEqual(await journal(meta), []);
    }
    assert.ok(tried > 0);
  });
