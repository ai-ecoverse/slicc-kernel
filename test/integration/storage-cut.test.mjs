import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { LastingStorage } from '../../src/fs/lasting.ts';
import { lastingRoot } from '../../src/fs/lasting-meta.ts';
import { openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { IN_PLACE_BYTES } from '../../src/fs/write-aside.ts';
import { WakingLimits } from '../../src/waking-limit.ts';
import { cutStorage } from './cut-storage.mjs';
import { sharedLocks } from './rename-keeps-rights.mjs';
import { clock } from './waking-clock.mjs';
import { webkitDisk } from './webkit-opfs.mjs';

const HIDDEN = '/.slicc-unlinked';
const OLD = 'old '.repeat(100);
const SMALL = 'small '.repeat(50);
const LARGE = 'large '.repeat(IN_PLACE_BYTES / 4);
const bytes = (text) => new TextEncoder().encode(text);
const text = (data) => new TextDecoder().decode(data);

async function tabOn(disk, name, channel = `slicc-kernel-dirs:${name}`) {
  const tab = disk.tab({ before: (name, path) => tab.before?.(name, path) });
  const { query } = tab.locks;
  tab.locks.query = async () => {
    await tab.background;
    return query();
  };
  const storage = cutStorage(tab.root, { factory: disk.idb });
  const { storage: lasting, meta } = await lastingRoot(
    { top: storage.top, locks: tab.locks, factory: storage.factory },
    name,
    channel
  );
  const fs = new OpfsFs(lasting.root(), meta, channel, {
    ranged: true,
    aside: true,
    locks: tab.locks,
  });
  fs.trackOwners();
  await fs.peers().joined();
  return { fs, storage, lasting, tab, meta };
}

async function seen(disk, name) {
  const meta = await openMeta(name, disk.idb);
  const fs = new OpfsFs(disk.tab().root, meta);
  fs.trackOwners();
  const found = {};
  const walk = async (dir) => {
    for (const [each, st] of await fs.readdirStat(dir)) {
      const path = `${dir === '/' ? '' : dir}/${each}`;
      if (path === HIDDEN && (await fs.readdir(path)).length === 0) continue;
      const what = st.isDirectory ? 'folder' : text(await fs.readFileBuffer(path));
      found[path] = `${st.uid} ${(st.mode & 0o777).toString(8)} ${what}`;
      if (st.isDirectory) await walk(path);
    }
  };
  await walk('/');
  meta.close();
  return found;
}

const OWNER = { uid: 1000, gid: 1000, mode: 0o640 };

async function prepared() {
  const disk = webkitDisk(sharedLocks(), { seconds: true });
  disk.idb = new (await import('fake-indexeddb')).IDBFactory();
  const name = `cut-${crypto.randomUUID()}`;
  const tab = await tabOn(disk, name);
  const { fs } = tab;
  await fs.mkdir('/d');
  await fs.writeFile('/d/old', OLD, OWNER);
  await fs.writeFile('/d/other', SMALL, { ...OWNER, uid: 1001 });
  await fs.mkdir('/tree');
  await fs.mkdir('/tree/in');
  await fs.writeFile('/tree/in/f', SMALL, OWNER);
  await fs.writeFile('/tree/g', OLD, OWNER);
  await fs.mkdir('/empty');
  await new Promise((resolve) => setTimeout(resolve, 30));
  disk.age(5000);
  return { ...tab, disk, name };
}

const CALLS = {
  'reads a file': async (fs) => assert.equal(text(await fs.readFileBuffer('/d/old')), OLD),
  'reads a file and its size': async (fs) => {
    const { size } = await fs.stat('/d/old');
    assert.equal(size, OLD.length);
  },
  'reads a part': async (fs) =>
    assert.equal(text(await fs.pread('/d/old', 4, 8)), OLD.slice(4, 12)),
  'lists a folder': async (fs) =>
    assert.deepEqual((await fs.readdirStat('/tree')).map(([name]) => name).sort(), ['g', 'in']),
  'writes a new file': (fs) => fs.writeFile('/d/new', SMALL, OWNER),
  'writes a new large file': (fs) => fs.writeFile('/d/new', LARGE, OWNER),
  'replaces the content': (fs) => fs.writeFile('/d/old', SMALL),
  'empties a file': (fs) => fs.writeFile('/d/old', ''),
  'writes inside a file': (fs) => fs.pwrite('/d/old', 4, bytes('NEW!')),
  'writes past the end': (fs) => fs.pwrite('/d/old', OLD.length - 2, bytes('and more')),
  appends: (fs) => fs.append('/d/old', bytes('.'), { alone: true }),
  'cuts a file': (fs) => fs.truncate('/d/old', 10),
  'copies a file': (fs) => fs.copyFile('/d/old', '/d/copy', {}),
  'makes a folder': (fs) => fs.mkdir('/d/made'),
  'makes a file only once': (fs) => fs.createExclusive('/d/once', OWNER),
  'renames a file': (fs) => fs.rename('/d/old', '/moved'),
  'renames a file onto another': (fs) => fs.rename('/d/old', '/d/other'),
  'renames a folder': (fs) => fs.rename('/tree', '/d/tree'),
  'renames a folder onto an empty one': (fs) => fs.rename('/tree', '/empty'),
  'removes a file': (fs) => fs.rm('/d/old'),
  'removes a folder': (fs) => fs.rm('/empty', { recursive: false }),
  'removes a tree': (fs) => fs.rm('/tree', { recursive: true }),
  'changes the mode': (fs) => fs.chmod('/d/old', 0o600),
  'makes a link': (fs) => fs.symlink('old', '/d/link'),
};

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

async function once(call, plan) {
  const { fs, storage, disk, name, tab } = await prepared();
  storage.plan(...plan);
  let error;
  try {
    await call(fs);
  } catch (err) {
    error = err;
  }
  const { steps, names, cuts } = storage.state;
  assert.deepEqual(storage.state.uncaught, [], `step ${plan[0]?.at} (${names[plan[0]?.at - 1]})`);
  await settled();
  storage.plan();
  tab.end();
  return { error, steps, names, cuts, after: await seen(disk, name) };
}

const CUTS = [{ done: false }, { done: true }, { done: false, late: 5 }, { done: true, late: 5 }];

for (const [what, call] of Object.entries(CALLS))
  test(`${what}: the storage breaks at every step, and the call still does the whole work once`, {
    timeout: 120_000,
  }, async () => {
    const plain = await once(call, []);
    assert.ifError(plain.error);
    assert.ok(plain.steps > 0);
    for (const cut of CUTS)
      for (let at = 1; at <= plain.steps; at++) {
        const run = await once(call, [{ at, ...cut }]);
        const where = `step ${at} (${plain.names[at - 1]}) ${JSON.stringify(cut)}`;
        assert.ifError(run.error && new Error(where, { cause: run.error }));
        assert.equal(run.cuts, 1, where);
        assert.deepEqual(run.after, plain.after, where);
      }
  });

async function pair() {
  const first = await prepared();
  const second = await tabOn(first.disk, first.name);
  await first.fs.peers().joined();
  const cut = async (options = {}) => {
    second.storage.cut();
    await second.lasting.live();
    return options;
  };
  return { ...first, peer: second, cut };
}

const stepNamed = async (call, wanted, count = 1) => {
  const { fs, storage, tab, peer } = await pair();
  storage.plan();
  await call(fs);
  const { names } = storage.state;
  for (const each of [tab, peer.tab]) each.end();
  let at = -1;
  for (let n = 0; n < count; n++) at = names.indexOf(wanted, at + 1);
  assert.notEqual(at, -1, `${wanted} in ${names}`);
  return at + 1;
};

const content = (disk, path) => disk.text(path);

async function put({ tab }, path, data) {
  const [dir, name] = path.slice(1).split('/');
  const folder = await tab.root.getDirectoryHandle(dir);
  const access = await (
    await folder.getFileHandle(name, { create: true })
  ).createSyncAccessHandle();
  access.write(bytes(data), { at: 0 });
  access.close();
}

const PEER = [
  [
    'a file that another tab makes at the name of a removed one stays',
    (fs) => fs.rm('/d/old'),
    'removeEntry',
    async ({ peer, disk }) => {
      await put(peer, '/d/old', 'from the peer');
      disk.age(-1000, '/d/old');
    },
    async ({ disk, fs }) => {
      assert.equal(content(disk, '/d/old'), 'from the peer');
      assert.equal(text(await fs.readFileBuffer('/d/old')), 'from the peer');
    },
  ],
  [
    'a file that another tab makes at the name of a removed one within the same second stays, and the removal fails with EIO',
    (fs) => fs.rm('/d/old'),
    'removeEntry',
    async ({ peer }) => put(peer, '/d/old', 'from the peer'),
    async ({ disk }) => assert.equal(content(disk, '/d/old'), 'from the peer'),
    'EIO',
  ],
  [
    'a file of the same size and second that another tab makes at the old name of a renamed one stays, and the rename fails with EIO',
    async (fs, disk) => {
      disk?.age(-5000);
      await fs.rename('/d/old', '/moved');
    },
    'move',
    async ({ peer }) => put(peer, '/d/old', 'new '.repeat(100)),
    async ({ disk }) => {
      assert.equal(content(disk, '/d/old'), 'new '.repeat(100));
      assert.equal(content(disk, '/moved'), OLD);
    },
    'EIO',
  ],
  [
    'a file that another tab makes at the old name of a renamed one stays, and the rename is done',
    (fs) => fs.rename('/d/old', '/moved'),
    'move',
    async ({ peer }) => peer.fs.createExclusive('/d/old', { uid: 7, gid: 7, mode: 0o600 }),
    async ({ disk, name }) => {
      assert.equal(content(disk, '/d/old'), '');
      const found = await seen(disk, name);
      assert.equal(found['/moved'], `1000 640 ${OLD}`);
      assert.equal(found['/d/old'], '7 600 ');
    },
  ],
  [
    'if a page has put other files at both names of a renamed file by then, the rename fails with EIO and leaves them',
    (fs) => fs.rename('/d/old', '/moved'),
    'move',
    async ({ peer }) => {
      const { root } = peer.tab;
      await (await root.getDirectoryHandle('d')).getFileHandle('old', { create: true });
      const access = await (await root.getFileHandle('moved')).createSyncAccessHandle();
      access.write(bytes('page'), { at: 0 });
      access.close();
    },
    async ({ disk }) => {
      assert.equal(content(disk, '/d/old'), '');
      assert.equal(content(disk, '/moved'), `page${OLD.slice(4)}`);
    },
    'EIO',
  ],
  [
    'a tree that is still there is not removed again',
    (fs) => fs.rm('/tree', { recursive: true }),
    'removeEntry',
    async ({ peer }) => {
      await peer.fs.mkdir('/tree');
      await peer.fs.writeFile('/tree/peer', 'from the peer');
    },
    async ({ disk }) => assert.equal(content(disk, '/tree/peer'), 'from the peer'),
    'EIO',
  ],
  [
    'a mode that another tab sets after the cut is not set back',
    (fs) => fs.chmod('/d/old', 0o600),
    'readwrite done',
    async ({ peer }) => peer.fs.chmod('/d/old', 0o644),
    async ({ disk, name }) =>
      assert.equal((await seen(disk, name))['/d/old'].slice(0, 9), '1000 644 '),
  ],
];

for (const [what, call, step, act, check, code] of PEER)
  test(`with a second tab: ${what}`, { timeout: 60_000 }, async () => {
    const at = await stepNamed(call, step);
    const tabs = await pair();
    const { fs, storage, tab, peer, cut } = tabs;
    storage.plan({ at, done: true, down: 150 });
    const running = call(fs, tabs.disk);
    while (storage.state.cuts === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    await cut();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await act(tabs);
    if (code) await assert.rejects(running, { code });
    else await running;
    await settled();
    await check(tabs);
    for (const each of [tab, peer.tab]) each.end();
  });

test('with a second tab, a save whose own file is as new as its move is done once, also if the storage breaks at the move', {
  timeout: 60_000,
}, async (t) => {
  for (const what of ['replaces the content', 'writes a new large file']) {
    const at = await stepNamed(CALLS[what], 'move');
    const plain = await once(CALLS[what], []);
    for (const done of [false, true]) {
      const { fs, storage, tab, peer, disk, name } = await pair();
      const now = Date.now();
      const clock = t.mock.method(Date, 'now', () => now);
      storage.plan({ at, done });
      await CALLS[what](fs);
      clock.mock.restore();
      assert.equal(storage.state.cuts, 1);
      await settled();
      for (const each of [tab, peer.tab]) each.end();
      assert.deepEqual(await seen(disk, name), plain.after, `${what}, done: ${done}`);
    }
  }
});

const SILENT = [
  'reads a file',
  'lists a folder',
  'replaces the content',
  'writes a new large file',
  'renames a file',
  'removes a tree',
  'changes the mode',
];

async function silently(what, prepare) {
  const { fs, storage, disk, name, tab } = await prepared();
  await prepare(storage, tab);
  const began = performance.now();
  await CALLS[what](fs);
  const took = performance.now() - began;
  const { silent, cuts, names } = storage.state;
  await settled();
  storage.plan();
  tab.end();
  return { silent, cuts, names, took, after: await seen(disk, name) };
}

test('the browser never answers the call that was under way when the storage broke, and the call still does the whole work once', {
  timeout: 120_000,
}, async () => {
  for (const what of SILENT) {
    const plain = await once(CALLS[what], []);
    for (const done of [false, true])
      for (let at = 1; at <= plain.steps; at++) {
        if (/^sync|^size$|^put$|^delete$/.test(plain.names[at - 1])) continue;
        const run = await silently(what, (storage) => storage.plan({ at, done, silent: true }));
        const where = `${what}, step ${at} (${plain.names[at - 1]}), done: ${done}`;
        assert.deepEqual([run.silent, run.cuts], [1, 1], where);
        assert.deepEqual(run.after, plain.after, where);
        assert.ok(run.took < 5000, `${where}: ${run.took} ms`);
      }
  }
});

test('one browser call after the loss never answers, whichever it is, and the call still does the whole work once', {
  timeout: 120_000,
}, async () => {
  const awake = setInterval(() => {}, 1000);
  const each = async (what) => {
    const plain = await once(CALLS[what], []);
    const at = Math.max(plain.names.indexOf('move'), plain.names.indexOf('removeEntry'), 0) + 1;
    const one = async (after) => {
      const run = await silently(what, (storage) =>
        storage.plan({ at, done: false }, { at: at + after, silent: 'only' })
      );
      const where = `${what}, ${after} after step ${at} (${run.names[at + after - 1]})`;
      assert.equal(run.cuts, 1, where);
      assert.deepEqual(run.after, plain.after, where);
      assert.ok(run.took < 30_000, `${where}: ${run.took} ms`);
      return run.silent;
    };
    const silent = await Promise.all(Array.from({ length: 24 }, (_, i) => one(i + 1)));
    assert.ok(silent.filter((n) => n === 1).length > 3, `${what}: ${silent}`);
  };
  await Promise.all(SILENT.map(each)).finally(() => clearInterval(awake));
});

test('an empty file is read as empty, also if the browser never answers the question that proves it', {
  timeout: 60_000,
}, async () => {
  const tab = webkitDisk().tab();
  const storage = cutStorage(tab.root);
  const lasting = await LastingStorage.start({ top: storage.top, locks: tab.locks });
  const file = await lasting.root().getFileHandle('f', { create: true });
  storage.cut();
  await lasting.sure();
  await file.getFile();
  storage.plan();
  assert.equal((await file.getFile()).size, 0);
  const at = storage.state.names.lastIndexOf('resolve') + 1;
  assert.ok(at > 0);
  storage.plan({ at, silent: 'only' });
  assert.equal((await file.getFile()).size, 0);
  assert.equal(storage.state.silent, 1);
});

test('opening the storage again does not wait for one browser call that never answers', {
  timeout: 60_000,
}, async () => {
  const plain = await once(CALLS['renames a file'], []);
  const at = plain.names.indexOf('move') + 1;
  const query = async (tab) => {
    const { query } = tab.locks;
    let asked = 0;
    tab.locks.query = () => (++asked === 1 ? new Promise(() => {}) : query());
  };
  const runs = [
    (storage) => {
      storage.plan({ at, done: true });
      storage.state.mute = { top: 1 };
    },
    (storage) => {
      storage.plan({ at, done: true });
      storage.state.mute = { open: 1 };
    },
    (storage, tab) => {
      storage.plan({ at, done: true });
      return query(tab);
    },
  ];
  for (const { took, cuts, after } of await Promise.all(
    runs.map((prepare) => silently('renames a file', prepare))
  )) {
    assert.equal(cuts, 1);
    assert.deepEqual(after, plain.after);
    assert.ok(took < 12_000, `${took} ms`);
  }
});

test('a file that WebKit moved into a folder goes back to its old name, whenever the storage breaks', {
  timeout: 120_000,
}, async () => {
  const landing = async (...plan) => {
    const { fs, storage, tab, peer, disk, name } = await pair();
    const page = disk.tab().root;
    tab.before = async (step, path) => {
      if (step === 'move' && path === '/d/old')
        await page.getDirectoryHandle('moved', { create: true });
    };
    storage.plan(...plan);
    const { code } = await fs.rename('/d/old', '/moved').then(
      () => ({ code: 'ok' }),
      (err) => err
    );
    const { names, steps, cuts } = storage.state;
    await settled();
    storage.plan();
    for (const each of [tab, peer.tab]) each.end();
    return { code, names, steps, cuts, after: await seen(disk, name) };
  };
  const plain = await landing();
  assert.equal(plain.code, 'EISDIR');
  assert.equal(plain.after['/d/old'], `1000 640 ${OLD}`);
  assert.ok(plain.after['/moved'].endsWith('folder'));
  assert.equal(plain.names.filter((name) => name === 'move').length, 2);
  for (const cut of CUTS)
    for (let at = 1; at <= plain.steps; at++) {
      const { code, cuts, after } = await landing({ at, ...cut });
      const where = `step ${at} (${plain.names[at - 1]}) ${JSON.stringify(cut)}`;
      assert.equal(cuts, 1, where);
      assert.deepEqual([code, after], ['EISDIR', plain.after], where);
    }
});

for (const what of [
  'writes a new large file',
  'renames a file',
  'renames a folder',
  'removes a file',
  'removes a tree',
])
  test(`${what}: a newer WebKit says that a cut move or removal failed, also if it was done, and the call still does the whole work once`, {
    timeout: 60_000,
  }, async () => {
    const plain = await once(CALLS[what], []);
    let cuts = 0;
    for (const done of [false, true])
      for (const [i, name] of plain.names.entries()) {
        if (name !== 'move' && name !== 'removeEntry') continue;
        const run = await once(CALLS[what], [{ at: i + 1, done, refuses: true }]);
        const where = `step ${i + 1} (${name}), done: ${done}`;
        assert.ifError(run.error && new Error(where, { cause: run.error }));
        assert.deepEqual(run.after, plain.after, where);
        cuts += run.cuts;
      }
    assert.ok(cuts >= 2);
  });

test('the storage breaks again and again, also while it is opened again', {
  timeout: 60_000,
}, async () => {
  const call = (fs) => fs.rename('/tree', '/empty');
  const plain = await once(call, []);
  for (const every of [17, 23, 29]) {
    const run = await once(call, [{ at: every, every, grows: 5, done: every === 23 }]);
    assert.ifError(run.error);
    assert.ok(run.cuts >= 2, `${run.cuts} losses`);
    assert.deepEqual(run.after, plain.after);
  }
  const rename = await once(CALLS['renames a file'], []);
  const moves = rename.names.indexOf('move') + 1;
  for (const done of [false, true])
    for (let next = 1; next <= 9; next++) {
      const run = await once(CALLS['renames a file'], [
        { at: moves, done },
        { at: moves + next, done: false },
        { at: moves + 2 * next, done: true },
      ]);
      assert.ifError(run.error);
      assert.equal(run.cuts, 3);
      assert.deepEqual(run.after, rename.after);
    }
  const { fs, storage, tab, disk } = await prepared();
  storage.plan();
  const writing = fs.writeFile('/d/new', LARGE);
  for (let n = 0; n < 5; n++) {
    storage.cut({ down: 5 });
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await writing;
  assert.equal(disk.text('/d/new'), LARGE);
  tab.end();
});

test('a program that is told ENOSPC because of the loss gets its bytes stored instead', async () => {
  const { fs, storage, tab, disk } = await prepared();
  storage.plan();
  await fs.pwrite('/d/old', OLD.length, bytes('+'));
  const at = storage.state.names.indexOf('sync write') + 1;
  storage.plan({ at, full: true });
  await fs.pwrite('/d/old', OLD.length + 1, bytes('+'));
  assert.equal(storage.state.cuts, 1);
  assert.equal(disk.text('/d/old'), `${OLD}++`);
  tab.end();
});

test('while the storage is away, calls wait, also for more than ten seconds, and are done when it is back', {
  timeout: 60_000,
}, async () => {
  const { fs, storage, tab, disk } = await prepared();
  await fs.stat('/tree/g');
  await fs.rm('/tree/g');
  storage.cut({ down: 12_000 });
  const began = Date.now();
  await Promise.all([fs.writeFile('/d/old', 'late'), fs.chmod('/d/other', 0o600)]);
  assert.ok(Date.now() - began >= 11_000);
  assert.equal(disk.text('/d/old'), 'late');
  assert.equal((await fs.stat('/d/other')).mode & 0o777, 0o600);
  await fs.writeFile('/tree/g', 'new');
  assert.equal((await fs.stat('/tree/g')).uid, 0);
  tab.end();
});

test('a call goes on however often the storage breaks under it', { timeout: 120_000 }, async () => {
  const each = async (what) => {
    const plain = await once(CALLS[what], []);
    const runs = Array.from({ length: 20 }, async (_, i) => {
      const cuts = Array.from({ length: 6 }, (_, n) => ({
        at: 1 + i + n * (i + 4),
        done: n % 2 === 0,
      }));
      const run = await once(CALLS[what], cuts);
      assert.ifError(run.error && new Error(`${what}, every ${i + 4}`, { cause: run.error }));
      assert.deepEqual(run.after, plain.after, `${what}, every ${i + 4}`);
      return run.cuts;
    });
    const cuts = await Promise.all(runs);
    assert.ok(cuts.filter((n) => n > 3).length > 2, `${what}: ${cuts}`);
  };
  for (const what of [
    'reads a file',
    'replaces the content',
    'writes a new large file',
    'writes inside a file',
    'renames a file',
    'removes a tree',
    'changes the mode',
  ])
    await each(what);
});

test('the storage breaks again while it is opened again, and the call under way then is never answered', {
  timeout: 120_000,
}, async () => {
  const plain = await once(CALLS['renames a file'], []);
  const at = plain.names.indexOf('move') + 1;
  const runs = Array.from({ length: 16 }, async (_, i) => {
    const run = await silently('renames a file', (storage) =>
      storage.plan(
        { at, done: true },
        ...[1, 2, 3].map((n) => ({ at: at + n * (i + 1), silent: true }))
      )
    );
    assert.deepEqual(run.after, plain.after, `every ${i + 1} steps`);
    return run.cuts;
  });
  const cuts = await Promise.all(runs);
  assert.ok(cuts.filter((n) => n > 2).length > 5, `${cuts}`);
});

async function awayStorage(locks, shown) {
  const { root, locks: real } = webkitDisk().tab();
  const back = Promise.withResolvers();
  const state = { away: false, ends: [] };
  const lasting = await LastingStorage.start({
    top: async () => {
      if (state.away) await back.promise;
      return root;
    },
    locks: {
      request: real.request.bind(real),
      query: async () => {
        if (state.away && locks === 'silent') await back.promise;
        return real.query();
      },
    },
    shown: () => shown,
  });
  state.away = true;
  lasting.lost(lasting.now());
  const say = (what) => (it) => state.ends.push(`${what}: ${it?.message ?? 'back'}`);
  void lasting.live().then(say('call'), say('call'));
  void lasting.gone.then(say('kernel'));
  const returns = () => {
    state.away = false;
    back.resolve();
  };
  return { lasting, state, returns };
}

for (const [how, locks, shown] of [
  ['with the page in front, though the browser no longer answers about its locks', 'silent', true],
  ['with a page that has not said whether it is in front', 'answers', undefined],
])
  test(`if the storage does not come back for five minutes, the kernel ends, ${how}`, async (t) => {
    const pass = clock(t);
    const { lasting, state } = await awayStorage(locks, shown);
    await pass(5);
    await pass(900, 900);
    await pass(295);
    assert.deepEqual(state.ends, []);
    await pass(10);
    const why = "the browser's storage has not come back, no answer about its folder";
    assert.deepEqual(state.ends.sort(), [`call: ${why}`, `kernel: ${why}`]);
    await assert.rejects(lasting.live(), { code: 'EIO' });
  });

test('a kernel whose storage stays away in the background does not end, however long that is', async (t) => {
  const pass = clock(t);
  const { state, returns } = await awayStorage('silent', false);
  await pass(900);
  assert.deepEqual(state.ends, []);
  returns();
  await pass(10);
  assert.deepEqual(state.ends, ['call: back']);
});

test('a storage that is busy for minutes is waited for, while it is opened again and after that', async (t) => {
  const pass = clock(t);
  const { root, locks } = webkitDisk().tab();
  let busy = Promise.resolve();
  let tops = 0;
  const removed = [];
  const queued = async (op) => {
    await busy;
    return op();
  };
  const top = () => ({
    kind: 'directory',
    resolve: () => queued(() => root.resolve(root)),
    removeEntry: () => queued(() => void removed.push('tree')),
  });
  const lasting = await LastingStorage.start({
    top: () => queued(() => tops++ && top()).then((it) => it || top()),
    locks,
    shown: () => true,
  });
  const ends = [];
  void lasting.gone.then(() => ends.push('kernel ended'));
  const first = Promise.withResolvers();
  busy = first.promise;
  lasting.lost(lasting.now());
  void lasting.live().then(() => ends.push('back'));
  await pass(120);
  assert.deepEqual(ends, []);
  first.resolve();
  await pass(10);
  assert.deepEqual(ends, ['back']);
  const second = Promise.withResolvers();
  busy = second.promise;
  const [link, opened] = [lasting.now(), tops];
  const removing = lasting.root().removeEntry('tree', { recursive: true });
  void removing.then(() => ends.push('removed'));
  await pass(120);
  assert.deepEqual([ends, lasting.now() === link, tops], [['back'], true, opened]);
  second.resolve();
  await pass(3);
  assert.deepEqual([ends, removed], [['back', 'removed'], ['tree']]);
});

test('a connection on which nothing answers for five minutes after a loss is given up, and the call is done on a new one', async (t) => {
  const pass = clock(t);
  const { root, locks } = webkitDisk().tab();
  const never = () => new Promise(() => {});
  let silent = false;
  let tops = 0;
  const lasting = await LastingStorage.start({
    top: async () => {
      const mine = ++tops;
      const mute = () => silent && mine === 2;
      return {
        kind: 'directory',
        resolve: () => (mute() ? never() : root.resolve(root)),
        getFileHandle: (...args) => (mute() ? never() : root.getFileHandle(...args)),
      };
    },
    locks,
    shown: () => true,
  });
  lasting.lost(lasting.now());
  await lasting.live();
  assert.equal(tops, 2);
  silent = true;
  let made;
  void lasting
    .root()
    .getFileHandle('f', { create: true })
    .then(({ name }) => {
      made = name;
    });
  await pass(290);
  assert.deepEqual([made, tops], [undefined, 2]);
  await pass(40);
  assert.deepEqual([made, tops], ['f', 3]);
});

test('the limits of reads and mounts do not count while the storage is away', async (t) => {
  const pass = clock(t);
  let late = false;
  new WakingLimits().limited(25_000, () => {
    late = true;
  });
  const { state, returns } = await awayStorage('silent', false);
  await pass(100);
  returns();
  await pass(24);
  assert.deepEqual([state.ends, late], [['call: back'], false]);
  await pass(4);
  assert.equal(late, true);
});

test('a storage that dies again and again while it is opened keeps the kernel for five minutes', async (t) => {
  const pass = clock(t);
  const { root, locks } = webkitDisk().tab();
  let dies = false;
  const lasting = await LastingStorage.start({ top: async () => root, locks, shown: () => true });
  lasting.check('dying', async () => {
    if (dies) throw new DOMException('Connection is lost', 'UnknownError');
  });
  dies = true;
  let ended;
  void lasting.gone.then(({ message }) => {
    ended = message;
  });
  lasting.lost(lasting.now());
  await pass(290);
  assert.equal(ended, undefined);
  await pass(15);
  assert.equal(ended, "the browser's storage has not come back, last error: UnknownError");
});

test('a kernel ends if a page deletes its metadata, and does not hold the page up', async () => {
  const { fs, storage, lasting, tab, name } = await prepared();
  await new Promise((resolve, reject) => {
    const request = storage.raw.deleteDatabase(name);
    request.onsuccess = resolve;
    request.onblocked = () => reject(new Error('blocked'));
  });
  await assert.rejects(fs.chmod('/d/old', 0o600), { code: 'EIO', message: /emptied/ });
  assert.match((await lasting.gone).message, /emptied/);
  tab.end();
});

test('a kernel without metadata of its own goes on too', async () => {
  const disk = webkitDisk();
  const storage = cutStorage(disk.tab().root);
  const { storage: lasting, meta } = await lastingRoot({ top: storage.top }, false);
  assert.equal(meta, undefined);
  const fs = new OpfsFs(lasting.root(), undefined, undefined, { ranged: true, aside: true });
  await fs.writeFile('/f', 'one');
  storage.cut();
  await fs.writeFile('/f', LARGE);
  storage.plan();
  await fs.rm('/f');
  await fs.writeFile('/f', LARGE);
  const at = storage.state.names.indexOf('removeEntry') + 1;
  storage.plan({ at, done: true });
  await fs.rm('/f');
  assert.equal(storage.state.cuts, 1);
  assert.deepEqual(disk.names(), []);
});

test('the handles of the root do what those of the browser do', async () => {
  const disk = webkitDisk();
  const storage = cutStorage(disk.tab().root, { streams: true });
  const { storage: lasting } = await lastingRoot({ top: storage.top }, false);
  const root = lasting.root();
  const dir = await root.getDirectoryHandle('d', { create: true });
  const file = await dir.getFileHandle('f', { create: true });
  const other = await dir.getFileHandle('g', { create: true });
  const write = async (to, ...chunks) => {
    const stream = await to.createWritable();
    for (const chunk of chunks) await stream.write(chunk);
    return stream;
  };
  await (await write(file, 'abcdef')).close();
  const found = await file.getFile();
  await (await write(other, found, { type: 'write', position: 1, data: found.slice(4) })).close();
  assert.equal(disk.text('/d/g'), 'aefdef');
  const cut = await write(other, 'xyz');
  await cut.truncate(1);
  await cut.close();
  assert.equal(disk.text('/d/g'), 'x');
  await (await write(other, 'no')).abort();
  assert.deepEqual(await Array.fromAsync(dir.keys()), ['f', 'g']);
  assert.deepEqual(
    (await Array.fromAsync(dir.entries())).map(([name, { kind }]) => [name, kind]),
    [
      ['f', 'file'],
      ['g', 'file'],
    ]
  );
  assert.equal(await file.isSameEntry(await dir.getFileHandle('f')), true);
  assert.equal(await file.isSameEntry(dir), false);
  assert.deepEqual(await root.resolve(file), ['d', 'f']);
  assert.equal(await dir.resolve(root), null);
  assert.equal((await lasting.adopt(await storage.top())).name, '');
  const stream = await write(other, 'lost');
  storage.cut();
  await assert.rejects(stream.write('more'), { name: 'NotReadableError' });
  await stream.abort();
  assert.equal(disk.text('/d/g'), 'x');
  await assert.rejects(dir.getFileHandle('none'), { name: 'NotFoundError' });
});

test('a kernel ends if its storage came back empty, or its locks are gone', async () => {
  const emptied = await prepared();
  emptied.storage.state.emptied = true;
  emptied.storage.cut();
  assert.match((await emptied.lasting.gone).message, /emptied this kernel's storage/);
  await assert.rejects(emptied.fs.readFileBuffer('/d/old'), { code: 'EIO', message: /emptied/ });
  emptied.tab.end();
  const unlocked = await prepared();
  unlocked.tab.end();
  await settled();
  unlocked.storage.cut();
  assert.match((await unlocked.lasting.gone).message, /locks/);
});

test('what another tab changed while the storage was away is seen, even if its message was lost', async () => {
  const { fs, storage, tab, disk, name } = await prepared();
  assert.equal((await fs.stat('/d/old')).mode & 0o777, 0o640);
  const heard = [];
  fs.remoteChanges((change) => heard.push(change));
  const meta = await openMeta(name, disk.idb);
  const silent = new OpfsFs(disk.tab().root, meta);
  await silent.chmod('/d/old', 0o604);
  await silent.rm('/d/other');
  meta.close();
  storage.cut();
  assert.equal((await fs.stat('/d/old')).mode & 0o777, 0o604);
  assert.equal(await fs.exists('/d/other'), false);
  assert.ok(heard.some(({ trees }) => trees.includes('/')));
  tab.end();
});

test('a file that was opened before the loss can be read, unless it has changed', async () => {
  const { fs, storage, lasting, tab } = await prepared();
  const file = await (
    await (await lasting.root().getDirectoryHandle('d')).getFileHandle('old')
  ).getFile();
  const part = file.slice(4, 8);
  storage.cut();
  assert.equal(text(await part.arrayBuffer()), OLD.slice(4, 8));
  assert.equal(await file.text(), OLD);
  storage.cut();
  await fs.writeFile('/d/old', 'other');
  await assert.rejects(part.arrayBuffer(), { name: 'NotReadableError' });
  tab.end();
});

for (const [what, call, moves] of [
  ['saves a large file', (fs) => fs.writeFile('/d/old', LARGE), { '/d/old': `1000 640 ${LARGE}` }],
  [
    'renames a file onto another',
    (fs) => fs.rename('/d/old', '/d/other'),
    { '/d/old': undefined, '/d/other': `1000 640 ${OLD}` },
  ],
])
  test(`${what}: if the tab ends too before the storage is back, the next start has the old or the new state`, {
    timeout: 120_000,
  }, async () => {
    const before = await once(() => undefined, []);
    const { steps } = await once(call, []);
    const wanted = { ...before.after, ...moves };
    for (const path of Object.keys(wanted)) if (wanted[path] === undefined) delete wanted[path];
    const found = new Set();
    for (const done of [false, true])
      for (let at = 1; at <= steps; at++) {
        const { fs, storage, tab, disk, name } = await prepared();
        storage.plan({ at, done, down: 1e9 });
        let ended = false;
        const running = call(fs).then(
          () => ended,
          () => ended
        );
        while (storage.state.cuts === 0) await new Promise((resolve) => setTimeout(resolve, 1));
        ended = true;
        tab.end();
        const next = await tabOn(disk, name);
        await next.fs.reconcile();
        const after = await seen(disk, name);
        for (const path of Object.keys(after)) if (path.startsWith(HIDDEN)) delete after[path];
        next.tab.end();
        const isOld = JSON.stringify(after) === JSON.stringify(before.after);
        if (!isOld) assert.deepEqual(after, wanted, `step ${at}, done: ${done}`);
        found.add(isOld);
        void running;
      }
    assert.deepEqual([...found].sort(), [false, true]);
  });

test('a guarded move of metadata is done once, whenever the storage breaks', async () => {
  const moved = async (plan) => {
    const { storage, meta, tab } = await prepared();
    storage.plan(...plan);
    const guard = { paths: ['/d'], accepts: ([row]) => row !== undefined };
    const left = { path: '/d/old', ino: 7, vacated: true };
    const done = await meta.moveIfVacant(
      '/d/old',
      '/moved',
      (row) => ({ ...row, path: '/moved' }),
      left,
      guard
    );
    const { steps, uncaught } = storage.state;
    assert.deepEqual(uncaught, []);
    storage.plan();
    const rows = await meta.fresh(['/moved', '/d/old']);
    tab.end();
    return { steps, done, rows: rows.map((row) => [row.uid, row.vacated]) };
  };
  const plain = await moved([]);
  assert.deepEqual(plain.rows, [
    [1000, undefined],
    [undefined, true],
  ]);
  for (const done of [false, true])
    for (let at = 1; at <= plain.steps; at++)
      assert.deepEqual((await moved([{ at, done }])).rows, plain.rows, `step ${at}`);
});
