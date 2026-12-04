import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const FILES = 8;
const NAMES = Array.from({ length: FILES }, (_, i) => `f${i}`);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const ticks = async (n) => {
  for (let i = 0; i < n; i++) await tick();
};
const outcome = (p) =>
  p.then(
    (value) => value,
    (err) => err.code
  );

async function tree(t, { peer = false, links = [] } = {}) {
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    channel = crypto.randomUUID(),
    fs = new OpfsFs(root, meta, channel);
  if (peer) {
    const other = new OpfsFs(root, meta, channel);
    assert.ok(await other.peers().joined());
    assert.ok(await fs.peers().joined());
  }
  for (const dir of ['/st', '/st/big', '/st/big/lib', '/other']) await fs.mkdir(dir);
  for (const name of NAMES) await fs.writeFile(`/st/big/lib/${name}`, name);
  await fs.writeFile('/st/big/package.json', '{}');
  await fs.writeFile('/other/x', 'x');
  for (const [target, path] of links) await fs.symlink(target, path);
  const big = await (await root.getDirectoryHandle('st')).getDirectoryHandle('big');
  big.move = undefined;
  const lib = await big.getDirectoryHandle('lib');
  const file = Object.getPrototypeOf(await lib.getFileHandle('f0'));
  const state = { moves: 0, reader: undefined };
  const move = file.move;
  t.mock.method(file, 'move', async function (...args) {
    const moved = await move.apply(this, args);
    if (++state.moves === FILES / 2) {
      await state.half?.();
      await Promise.race([state.reader, ticks(50)]);
    }
    return moved;
  });
  return { fs, lib, state };
}

function holdAt(t, fs, path, failure) {
  const gate = Promise.withResolvers();
  const hold = { held: false, release: () => gate.resolve() };
  const locate = fs.locate;
  t.mock.method(fs, 'locate', async function (at, ...rest) {
    if (!hold.held && at === path) {
      hold.held = true;
      await gate.promise;
      if (failure) throw failure;
    }
    return locate.call(this, at, ...rest);
  });
  return hold;
}

function holdIterating(lib) {
  const gate = Promise.withResolvers();
  const hold = { held: false, release: () => gate.resolve() };
  const values = lib.values;
  lib.values = async function* () {
    if (!hold.held) {
      hold.held = true;
      await gate.promise;
    }
    yield* values.call(this);
  };
  return hold;
}

async function early(fs, state, hold, read) {
  state.half = hold.release;
  state.reader = outcome(read());
  while (!hold.held) await tick();
  let renamed = false;
  const renaming = fs.rename('/st/big', '/st/old').then(() => {
    renamed = true;
  });
  for (let i = 0; i < 50 && state.moves === 0 && !renamed; i++) await tick();
  const movedWhileHeld = state.moves;
  hold.release();
  const got = await state.reader;
  await renaming;
  return { got, movedWhileHeld };
}

const after = async (fs) => ({
  big: await outcome(fs.readdir('/st/big/lib')),
  old: await outcome(fs.readdir('/st/old/lib')),
  st: (await fs.readdir('/st')).filter((name) => name === 'big' || name === 'old'),
});
const moved = { big: 'ENOENT', old: NAMES, st: ['old'] };

for (const { label, path, read, want, peer, links, iterate } of [
  { label: 'a readdir of the moving tree', path: '/st/big/lib', want: NAMES },
  {
    label: 'a readdir of the moving tree held at its first values() step',
    path: '/st/big/lib',
    iterate: true,
    want: NAMES,
  },
  {
    label: 'a readdirStat of the moving tree',
    path: '/st/big/lib',
    read: (fs) =>
      fs
        .readdirStat('/st/big/lib')
        .then((entries) => entries.map(([name, st]) => (st?.isFile ? name : `${name}?`))),
    want: NAMES,
  },
  { label: 'a readdir of the parent of both names', path: '/st', want: ['big'] },
  { label: 'a readdir of the destination', path: '/st/old/lib', want: 'ENOENT' },
  { label: 'a readdir among peers', path: '/st/big/lib', peer: true, want: NAMES },
  {
    label: 'a readdir through a symlinked parent',
    path: '/st/link/lib',
    links: [['big', '/st/link']],
    want: NAMES,
  },
  {
    label: "a readdir through a link whose target walks '..' inside the moving tree",
    path: '/st/up/lib',
    links: [['big/../big', '/st/up']],
    want: NAMES,
  },
])
  test(`${label}, already running when a copy rename starts, finishes on the tree as it was and the rename moves nothing until then (#2466)`, {
    timeout: 20_000,
  }, async (t) => {
    const { fs, lib, state } = await tree(t, { peer, links });
    const hold = iterate ? holdIterating(lib) : holdAt(t, fs, path);
    const { got, movedWhileHeld } = await early(fs, state, hold, () =>
      read ? read(fs) : fs.readdir(path)
    );
    assert.deepEqual({ got, movedWhileHeld }, { got: want, movedWhileHeld: 0 });
    assert.deepEqual(await after(fs), moved);
  });

test('a readdir that arrives while a copy rename moves waits and sees the moved tree (#2466)', {
  timeout: 20_000,
}, async (t) => {
  const { fs, state } = await tree(t);
  let late;
  state.half = () => {
    late = Promise.all(['/st/big/lib', '/st/old/lib', '/st'].map((p) => outcome(fs.readdir(p))));
    state.reader = late;
  };
  await fs.rename('/st/big', '/st/old');
  const [big, old, st] = await late;
  assert.deepEqual({ big, old, st }, moved);
});

function firstListingExit(t, fs, path, withPeer) {
  const exited = Promise.withResolvers();
  const lane = withPeer ? 'peerOp' : 'alonePlain';
  const run = fs[lane];
  t.mock.method(fs, lane, function (...args) {
    const pending = run.apply(this, args);
    const [name] = args;
    return args[withPeer ? 1 : 2][0] === path && (name === 'readdir' || name === 'readdirStat')
      ? pending.finally(exited.resolve)
      : pending;
  });
  return exited.promise;
}

for (const peer of [false, true])
  test(`after a copy rename registers, a listing of a final '..' link releases admission and finishes after the move (${peer ? 'joined peer' : 'alone'}, #2482)`, {
    timeout: 20_000,
  }, async (t) => {
    const { fs } = await tree(t, { peer, links: [['st/big/lib/..', '/up']] });
    const registered = Promise.withResolvers(),
      resume = Promise.withResolvers();
    const drain = fs.writesDrained;
    t.mock.method(fs, 'writesDrained', async function (path) {
      await drain.call(this, path);
      registered.resolve();
      await resume.promise;
    });
    const exited = firstListingExit(t, fs, '/up', peer);
    const rename = fs.rename('/st/big', '/st/old');
    await registered.promise;
    const listing = outcome(fs.readdir('/up'));
    try {
      await exited;
      assert.deepEqual(await fs.readdir('/other'), ['x']);
    } finally {
      resume.resolve();
    }
    assert.deepEqual(await Promise.all([rename, listing]), [undefined, 'ENOENT']);
    assert.deepEqual(await after(fs), moved);
  });

test('a final symlink to the receiving directory lists the whole destination after the move (#2482)', {
  timeout: 20_000,
}, async (t) => {
  const { fs, state } = await tree(t, { links: [['st/old/lib', '/incoming']] });
  const exited = firstListingExit(t, fs, '/incoming', false);
  let listing;
  state.half = () => {
    listing = fs.readdirStat('/incoming').then((entries) => entries.map(([name]) => name));
    return exited;
  };
  await fs.rename('/st/big', '/st/old');
  assert.deepEqual(await listing, NAMES);
});

test('a readdir whose check passed just before a copy rename registered checks again and waits for the rename (#2466)', {
  timeout: 20_000,
}, async (t) => {
  const { fs, state } = await tree(t);
  const checked = Promise.withResolvers(),
    go = Promise.withResolvers();
  const settled = fs.settledRename;
  let first = true;
  t.mock.method(fs, 'settledRename', async function (...args) {
    const forms = await settled.apply(this, args);
    if (first && args[0] === '/st/big/lib') {
      first = false;
      checked.resolve();
      await go.promise;
    }
    return forms;
  });
  state.reader = outcome(fs.readdir('/st/big/lib'));
  await checked.promise;
  const renaming = fs.rename('/st/big', '/st/old');
  while (fs.renamingDirs.size === 0) await tick();
  go.resolve();
  await renaming;
  assert.equal(await state.reader, 'ENOENT');
  assert.deepEqual(await after(fs), moved);
});

test('a copy rename does not wait for a readdir elsewhere that is still running, and does not fail for it (#2466)', {
  timeout: 20_000,
}, async (t) => {
  const { fs, state } = await tree(t);
  const hold = holdAt(t, fs, '/other');
  const reader = outcome(fs.readdir('/other'));
  while (!hold.held) await tick();
  let read = false;
  reader.then(() => {
    read = true;
  });
  await fs.rename('/st/big', '/st/old');
  assert.deepEqual({ moves: state.moves, read }, { moves: FILES + 1, read: false });
  hold.release();
  assert.deepEqual(await reader, ['x']);
  assert.deepEqual(await after(fs), moved);
});

test('a running readdir that fails lets the copy rename it held go on (#2466)', {
  timeout: 20_000,
}, async (t) => {
  const { fs, state } = await tree(t);
  const failure = Object.assign(new Error('injected listing failure'), { code: 'EIO' });
  const hold = holdAt(t, fs, '/st/big/lib', failure);
  const { got, movedWhileHeld } = await early(fs, state, hold, () => fs.readdir('/st/big/lib'));
  assert.deepEqual({ got, movedWhileHeld }, { got: 'EIO', movedWhileHeld: 0 });
  assert.deepEqual(await after(fs), moved);
});

test('a copy rename that fails after it drained the running readdirs lets the readdirs that waited for it go on (#2466)', {
  timeout: 20_000,
}, async (t) => {
  const { fs, state } = await tree(t);
  const intending = Promise.withResolvers(),
    fail = Promise.withResolvers();
  t.mock.method(fs, 'intend', async () => {
    intending.resolve();
    await fail.promise;
    throw Object.assign(new Error('injected intent failure'), { code: 'EIO' });
  });
  const renaming = outcome(fs.rename('/st/big', '/st/old'));
  await intending.promise;
  let read = false;
  const reader = outcome(fs.readdir('/st/big/lib')).then((got) => {
    read = true;
    return got;
  });
  await ticks(20);
  assert.equal(read, false);
  fail.resolve();
  assert.equal(await renaming, 'EIO');
  assert.deepEqual(await reader, NAMES);
  assert.deepEqual(
    { moves: state.moves, st: await outcome(fs.readdir('/st')) },
    { moves: 0, st: ['big'] }
  );
});
