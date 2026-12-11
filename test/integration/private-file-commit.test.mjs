import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

const intents = '/.slicc-renames';

async function fixture(t, backend, { existing = true, kind = 'file' } = {}) {
  const sql = backend === 'SQLite' ? sqlStorage() : null;
  if (sql) t.after(() => sql.close());
  const memory = sql ? undefined : { root: memoryRoot(), meta: new MemoryMeta() };
  const open = () => {
    const root = sql ? sqliteRoot({ ...sql }) : memory.root,
      meta = sql ? sqliteMeta({ ...sql }) : memory.meta;
    return { fs: new OpfsFs(root, meta), root, meta };
  };
  const live = open();
  await live.fs.mkdir('/a');
  await live.fs.mkdir('/b');
  if (kind === 'file') {
    await live.fs.writeFile('/a/old', 'A');
    if (existing) await live.fs.writeFile('/b/new', 'B');
  } else {
    await live.fs.mkdir('/a/old');
    await live.fs.writeFile('/a/old/f', 'A');
  }
  await live.fs.symlink('/a', '/alias-a');
  await live.fs.symlink('/b', '/alias-b');
  const dir = await live.root.getDirectoryHandle('a'),
    handle = kind === 'file' ? await dir.getFileHandle('old') : await dir.getDirectoryHandle('old');
  t.mock.method(Object.getPrototypeOf(handle), 'move', async () => {
    throw new DOMException('copy required', 'NotSupportedError');
  });
  return { live, open };
}

function lostReply(t, meta) {
  const move = meta.move.bind(meta);
  return t.mock.method(meta, 'move', async (...args) => {
    await move(...args);
    throw Error('commit reply lost');
  });
}

function refuseCleanup(t, meta, landed = false) {
  const update = meta.update.bind(meta);
  const counted = { hits: 0 };
  counted.fn = t.mock.method(meta, 'update', async (path, change) => {
    let hit = false;
    await update(path, (entry) => {
      const next = change(entry);
      hit = next?.rename?.sourceCleanup !== undefined;
      if (hit && !landed) throw Error('cleanup phase refused');
      return next;
    }).catch((err) => {
      if (hit) counted.hits++;
      throw err;
    });
    if (hit) {
      counted.hits++;
      throw Error('cleanup phase reply lost');
    }
  });
  counted.restore = () => counted.fn.mock.restore();
  return counted;
}

async function moved(fs) {
  assert.equal(await fs.readFile('/b/new'), 'A');
  assert.equal(await fs.exists('/a/old'), false);
}

async function hidden(fs) {
  await moved(fs);
  await fs.writeFile('/elsewhere', 'E');
  await fs.readdir('/');
  await moved(fs);
  assert.deepEqual(await fs.readdir('/a'), []);
}

async function writesStay(open, fs) {
  await fs.writeFile('/elsewhere', 'E');
  await fs.writeFile('/b/new', 'W');
  await fs.writeFile('/a/old', 'V');
  await fs.writeFile('/alias-a/old', 'V2');
  await fs.writeFile('/alias-b/new', 'W2');
  assert.equal(await fs.readFile('/a/old'), 'V2');
  assert.equal(await fs.readFile('/b/new'), 'W2');
  for (let i = 0; i < 2; i++) {
    const cold = open();
    await cold.fs.reconcile();
    assert.equal(await cold.fs.readFile('/b/new'), 'W2');
    assert.equal(await cold.fs.readFile('/a/old'), 'V2');
    assert.deepEqual(await cold.meta.under(intents), []);
  }
}

async function sourceBytes(root) {
  const dir = await root.getDirectoryHandle('a');
  return (await (await dir.getFileHandle('old')).getFile()).text();
}

for (const backend of ['memory', 'SQLite']) {
  test(`${backend}: a file rename whose metadata move lands before its reply is lost succeeds`, async (t) => {
    const { live, open } = await fixture(t, backend);
    const fault = lostReply(t, live.meta);
    await live.fs.rename('/a/old', '/b/new');
    assert.equal(fault.mock.callCount(), 1);
    fault.mock.restore();
    await hidden(live.fs);
    await writesStay(open, live.fs);
  });

  test(`${backend}: a cleanup phase that lands before its reply is lost still reports the committed rename`, async (t) => {
    const { live, open } = await fixture(t, backend);
    const refused = refuseCleanup(t, live.meta, true);
    await live.fs.rename('/a/old', '/b/new');
    assert.equal(refused.hits, 1);
    refused.restore();
    assert.deepEqual(await live.meta.under(intents), []);
    await hidden(live.fs);
    await writesStay(open, live.fs);
  });

  test(`${backend}: a lost move reply and a lost cleanup phase reply still report the committed rename`, async (t) => {
    const { live, open } = await fixture(t, backend, { existing: false });
    const fault = lostReply(t, live.meta),
      refused = refuseCleanup(t, live.meta, true);
    await live.fs.rename('/a/old', '/b/new');
    assert.equal(refused.hits, 1);
    fault.mock.restore();
    refused.restore();
    await hidden(live.fs);
    await writesStay(open, live.fs);
  });

  test(`${backend}: a refused cleanup phase keeps the existing failure and later writes at both names`, async (t) => {
    const { live, open } = await fixture(t, backend);
    const refused = refuseCleanup(t, live.meta);
    await assert.rejects(live.fs.rename('/a/old', '/b/new'), { code: 'EIO' });
    assert.equal(refused.hits, 1);
    refused.restore();
    await writesStay(open, live.fs);
  });

  test(`${backend}: a lost move reply with a refused cleanup phase keeps the existing failure`, async (t) => {
    const { live, open } = await fixture(t, backend);
    const fault = lostReply(t, live.meta),
      refused = refuseCleanup(t, live.meta);
    await assert.rejects(live.fs.rename('/a/old', '/b/new'), { code: 'EIO' });
    fault.mock.restore();
    refused.restore();
    await writesStay(open, live.fs);
  });

  test(`${backend}: a landed cleanup phase whose record cannot be reread keeps the existing failure`, async (t) => {
    const { live, open } = await fixture(t, backend);
    const refused = refuseCleanup(t, live.meta, true),
      read = live.meta.recoveryRead ? 'recoveryRead' : 'fresh',
      original = live.meta[read].bind(live.meta);
    const proof = t.mock.method(live.meta, read, async (paths) => {
      if (refused.hits && paths.some((p) => p.startsWith(intents + '/')))
        throw Error('record unavailable');
      return original(paths);
    });
    await assert.rejects(live.fs.rename('/a/old', '/b/new'), { code: 'EIO' });
    assert.equal(refused.hits, 1);
    refused.restore();
    proof.mock.restore();
    await writesStay(open, live.fs);
  });

  test(`${backend}: a failed restamp after an acknowledged move keeps the existing failure`, async (t) => {
    const { live, open } = await fixture(t, backend);
    const move = live.meta.move.bind(live.meta),
      get = live.meta.get.bind(live.meta);
    let committed = false,
      stamps = 0;
    t.mock.method(live.meta, 'move', async (...args) => {
      await move(...args);
      committed = true;
    });
    const fault = t.mock.method(live.meta, 'get', async (paths) => {
      if (committed && !stamps && paths.length === 1 && paths[0] === '/b/new') {
        stamps++;
        throw Error('restamp read failed');
      }
      return get(paths);
    });
    await assert.rejects(live.fs.rename('/a/old', '/b/new'), { code: 'EIO' });
    assert.equal(stamps, 1);
    fault.mock.restore();
    await writesStay(open, live.fs);
  });

  for (const witness of [
    'foreign marker',
    'wrong generation',
    'wrong destination inode',
    'wrong destination path',
  ])
    test(`${backend}: a thrown file move is not reported as committed from a ${witness}`, async (t) => {
      const { live } = await fixture(t, backend),
        { meta, fs } = live,
        from = '/a/old',
        to = '/b/new',
        ino = (await fs.stat(from)).ino;
      if (witness === 'foreign marker') {
        await meta.update(from, (r) => ({
          ...r,
          path: from,
          ino,
          vacated: true,
          copyCommit: { intent: intents + '/another-rename', to, entries: [] },
        }));
        await meta.update(to, (r) => ({ ...r, path: to, ino }));
      }
      let moves = 0;
      t.mock.method(meta, 'move', async (f, d, _carry, left) => {
        moves++;
        if (witness !== 'foreign marker') {
          await meta.update(f, () => ({
            ...left,
            ino: witness === 'wrong generation' ? left.ino + 1 : left.ino,
            copyCommit: {
              ...left.copyCommit,
              to: witness === 'wrong destination path' ? '/b/other' : d,
            },
          }));
          await meta.update(d, (r) => ({
            ...r,
            path: d,
            ino: witness === 'wrong destination inode' ? ino + 1 : ino,
          }));
        }
        throw Error('unconfirmed metadata move');
      });
      await assert.rejects(fs.rename(from, to));
      assert.equal(moves, 1);
      assert.equal(await sourceBytes(live.root), 'A');
    });

  test(`${backend}: a file move that throws without landing still fails`, async (t) => {
    const { live } = await fixture(t, backend);
    const fault = t.mock.method(live.meta, 'move', async () => {
      throw Error('commit refused');
    });
    await assert.rejects(live.fs.rename('/a/old', '/b/new'));
    assert.equal(fault.mock.callCount(), 1);
    assert.equal(await sourceBytes(live.root), 'A');
    assert.ok((await live.meta.under(intents))[0]?.rename);
  });

  test(`${backend}: a landed file move whose proof cannot be read still fails`, async (t) => {
    const { live } = await fixture(t, backend);
    const fault = lostReply(t, live.meta),
      read = live.meta.recoveryRead ? 'recoveryRead' : 'fresh',
      proof = t.mock.method(live.meta, read, async () => {
        throw Error('proof unavailable');
      });
    await assert.rejects(live.fs.rename('/a/old', '/b/new'), { code: 'EIO' });
    assert.equal(fault.mock.callCount(), 1);
    fault.mock.restore();
    proof.mock.restore();
    assert.ok((await live.meta.under(intents))[0]?.rename);
  });

  test(`${backend}: a directory copy whose move reply is lost keeps its existing failure`, async (t) => {
    const { live } = await fixture(t, backend, { kind: 'directory' });
    const fault = lostReply(t, live.meta);
    await assert.rejects(live.fs.rename('/a/old', '/b/new'));
    assert.equal(fault.mock.callCount(), 1);
  });

  test(`${backend}: a committed file copy cut off before cleanup is finished by the next boot`, async (t) => {
    const { live, open } = await fixture(t, backend);
    const move = live.meta.move.bind(live.meta),
      landed = Promise.withResolvers(),
      never = new Promise(() => {});
    t.mock.method(live.meta, 'move', async (...args) => {
      await move(...args);
      landed.resolve();
      await never;
    });
    void live.fs.rename('/a/old', '/b/new');
    await landed.promise;
    const cold = open();
    await cold.fs.reconcile();
    await moved(cold.fs);
    assert.deepEqual(await cold.meta.under(intents), []);
    await writesStay(open, cold.fs);
  });

  test(`${backend}: a file copy rename with no faults succeeds`, async (t) => {
    const { live, open } = await fixture(t, backend);
    await live.fs.rename('/a/old', '/b/new');
    await moved(live.fs);
    await writesStay(open, live.fs);
  });
}
