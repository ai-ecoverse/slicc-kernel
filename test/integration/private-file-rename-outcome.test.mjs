import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

const intents = '/.slicc-renames';
async function fixture(t, backend, existing) {
  const sql = backend === 'SQLite' ? sqlStorage() : null;
  if (sql) t.after(() => sql.close());
  const root = sql ? undefined : memoryRoot(),
    meta = sql ? undefined : new MemoryMeta();
  const open = () => {
    const cold = sql && { ...sql },
      r = cold ? sqliteRoot(cold) : root,
      m = cold ? sqliteMeta(cold) : meta;
    return { fs: new OpfsFs(r, m), root: r, meta: m };
  };
  const live = open(),
    { fs } = live;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await fs.mkdir('/a');
  await fs.mkdir('/b');
  await fs.writeFile('/a/old', 'A');
  await fs.chmod('/a/old', 0o640);
  if (existing) await fs.writeFile('/b/new', 'B');
  await fs.symlink('/a', '/alias-a');
  await fs.symlink('/b', '/alias-b');
  const dir = await live.root.getDirectoryHandle('a'),
    file = await dir.getFileHandle('old');
  t.mock.method(Object.getPrototypeOf(file), 'move', async () => {
    throw new DOMException('copy required', 'NotSupportedError');
  });
  const advance = async (m) => {
    const [record] = await m.under(intents);
    assert.ok(record?.rename?.retry?.until >= now);
    now = record.rename.retry.until + 1;
    return record;
  };
  return { live, open, advance };
}
function moveFailure(t, meta, committed = false) {
  const move = meta.move.bind(meta);
  return t.mock.method(meta, 'move', async (...args) => {
    if (committed) await move(...args);
    throw Error(committed ? 'commit reply lost' : 'commit refused');
  });
}
async function blocked(fs) {
  for (const [p, call] of [
    ['old', () => fs.writeFile('/a/old', 'W')],
    ['new', () => fs.writeFile('/b/new', 'W')],
    ['target alias', () => fs.append('/alias-b/new', Uint8Array.of(87), { alone: true })],
    ['old alias', () => fs.chmod('/alias-a/old', 0o777)],
    ['source parent', () => fs.rename('/a', '/moved-a')],
    ['target parent', () => fs.rm('/b', { recursive: true })],
  ])
    await assert.rejects(call(), { code: 'EBUSY' }, p);
  await fs.writeFile('/independent', 'works');
  assert.equal(await fs.readFile('/independent'), 'works');
}
for (const backend of ['memory', 'SQLite']) {
  test(
    backend + ' failed private file commit reserves both names before a later writer enters',
    async (t) => {
      const { live, open, advance } = await fixture(t, backend, false);
      const hit = moveFailure(t, live.meta);
      await assert.rejects(live.fs.rename('/a/old', '/b/new'), { code: 'EINPROGRESS' });
      assert.equal(hit.mock.callCount(), 1);
      hit.mock.restore();
      await blocked(live.fs);
      assert.equal(await live.fs.readFile('/a/old'), 'A');
      assert.equal(await live.fs.readFile('/b/new'), 'A');
      const cold = open();
      await advance(cold.meta);
      await cold.fs.reconcile();
      assert.equal(await cold.fs.readFile('/b/new'), 'A');
      assert.equal(await cold.fs.exists('/a/old'), false);
      assert.equal((await cold.fs.stat('/b/new')).mode & 0o777, 0o640);
      await cold.fs.writeFile('/b/new', 'W');
      await open().fs.reconcile();
      assert.equal(await cold.fs.readFile('/b/new'), 'W');
    }
  );
  test(
    backend + ' reserves a private intent whose initial write landed before the reply failed',
    async (t) => {
      const { live, open, advance } = await fixture(t, backend, false),
        update = live.meta.update.bind(live.meta);
      let cut = false;
      const fault = t.mock.method(live.meta, 'update', async (path, change) => {
        await update(path, change);
        if (!cut && path.startsWith(intents + '/')) {
          cut = true;
          throw Error('after durable intent');
        }
      });
      await assert.rejects(live.fs.rename('/a/old', '/b/new'), { code: 'EINPROGRESS' });
      assert.ok(cut);
      fault.mock.restore();
      await assert.rejects(live.fs.writeFile('/b/new', 'W'), { code: 'EBUSY' });
      await assert.rejects(live.fs.writeFile('/a/old', 'W'), { code: 'EBUSY' });
      const cold = open();
      await advance(cold.meta);
      await cold.fs.reconcile();
      assert.equal(await cold.fs.readFile('/b/new'), 'A');
      assert.equal(await cold.fs.exists('/a/old'), false);
    }
  );
  test(
    backend +
      ' a queued alias writer cannot enter between a failed metadata move and publication of its retry reservation',
    async (t) => {
      const { live } = await fixture(t, backend, false),
        entered = Promise.withResolvers(),
        release = Promise.withResolvers();
      t.after(release.resolve);
      t.mock.method(live.meta, 'move', async () => {
        entered.resolve();
        await release.promise;
        throw Error('not committed');
      });
      const rename = live.fs.rename('/a/old', '/b/new');
      const outcome = assert.rejects(rename, { code: 'EINPROGRESS' });
      await entered.promise;
      const writer = assert.rejects(live.fs.writeFile('/alias-b/new', 'W'), { code: 'EBUSY' });
      release.resolve();
      await Promise.all([outcome, writer]);
      assert.equal(await live.fs.readFile('/a/old'), 'A');
      assert.equal(await live.fs.readFile('/b/new'), 'A');
    }
  );
  test(
    backend + ' failed copy and failed retirement never adopt the original replacement',
    async (t) => {
      const { live, open, advance } = await fixture(t, backend, true),
        dir = await live.root.getDirectoryHandle('b'),
        proto = Object.getPrototypeOf(dir),
        get = proto.getFileHandle,
        rm = live.meta.remove.bind(live.meta);
      const cut = t.mock.method(proto, 'getFileHandle', async function (name, opts) {
        if (name === 'new' && opts?.create) throw new DOMException('refused', 'NotReadableError');
        return get.call(this, name, opts);
      });
      let retired = 0;
      const retire = t.mock.method(live.meta, 'remove', async (paths, ...rest) => {
        if (paths.some((p) => p.startsWith(intents + '/'))) {
          retired++;
          throw Error('retirement refused');
        }
        return rm(paths, ...rest);
      });
      await assert.rejects(live.fs.rename('/a/old', '/b/new'), { code: 'EINPROGRESS' });
      assert.equal(retired, 1);
      cut.mock.restore();
      retire.mock.restore();
      await blocked(live.fs);
      for (const cold of [open(), open()]) {
        await advance(cold.meta);
        await cold.fs.reconcile();
        assert.ok((await cold.meta.under(intents))[0].rename.retry);
        assert.equal(await cold.fs.readFile('/a/old'), 'A');
        assert.equal(await cold.fs.readFile('/b/new'), 'B');
        await blocked(cold.fs);
      }
    }
  );
  test(
    backend +
      ' a second replay after retry.until cannot overwrite a returned write on a deferred old-format file intent',
    async (t) => {
      const { live, open, advance } = await fixture(t, backend, false),
        record = intents + '/legacy';
      await live.fs.writeFile('/b/new', 'A');
      await live.meta.update(record, () => ({
        path: record,
        rename: { from: '/a/old', to: '/b/new', privateCopy: true, at: 1, root: { ino: 17 } },
      }));
      const cold = open(),
        file = await (await cold.root.getDirectoryHandle('a')).getFileHandle('old'),
        proto = Object.getPrototypeOf(file),
        get = proto.getFile;
      let failures = 0;
      const fault = t.mock.method(proto, 'getFile', async function () {
        if (this.name === 'old') {
          failures++;
          throw new DOMException('source unavailable', 'NotReadableError');
        }
        return get.call(this);
      });
      await cold.fs.reconcile();
      assert.ok(failures > 0);
      fault.mock.restore();
      await blocked(cold.fs);
      const next = open();
      await advance(next.meta);
      await next.fs.reconcile();
      assert.equal(await next.fs.readFile('/b/new'), 'A');
      assert.equal(await next.fs.exists('/a/old'), false);
      assert.deepEqual(await next.meta.under(intents), []);
    }
  );
  test(backend +
    ' repeated cleanup checkpoint failures during boot and a nudged replay never re-reserve the committed target', {
    timeout: 10000,
  }, async (t) => {
    const { live, open, advance } = await fixture(t, backend, false);
    let failures = 0;
    const refuse = (m) => {
      const update = m.update.bind(m);
      return t.mock.method(m, 'update', async (p, fn) =>
        update(p, (e) => {
          const next = fn(e);
          if (next?.rename?.sourceCleanup !== undefined) {
            failures++;
            throw Error('cleanup unavailable');
          }
          return next;
        })
      );
    };
    const prior = refuse(live.meta);
    await live.fs.rename('/a/old', '/b/new');
    prior.mock.restore();
    const boot = open(),
      fault = refuse(boot.meta);
    await boot.fs.reconcile();
    assert.equal(failures, 2);
    const again = open();
    const againFault = again.meta === boot.meta ? null : refuse(again.meta);
    await again.fs.reconcile();
    assert.equal(failures, 2);
    await advance(again.meta);
    const rootProto = Object.getPrototypeOf(again.root),
      get = rootProto.getFileHandle,
      entered = Promise.withResolvers(),
      allow = Promise.withResolvers();
    let held = false;
    t.after(allow.resolve);
    const gate = t.mock.method(rootProto, 'getFileHandle', async function (n, ...rest) {
      if (!held && this.name === 'b' && n === 'new') {
        held = true;
        entered.resolve();
        await allow.promise;
      }
      return get.call(this, n, ...rest);
    });
    const writing = again.fs.writeFile('/b/new', 'W');
    await Promise.race([
      entered.promise,
      writing.then(() => assert.fail('write completed before file lookup')),
    ]);
    try {
      await again.fs.reconcile();
      assert.ok(failures >= 3);
    } finally {
      allow.resolve();
    }
    await writing;
    gate.mock.restore();
    assert.deepEqual(await again.fs.readdir('/a'), []);
    await assert.rejects(again.fs.writeFile('/a/old', 'forbidden'), { code: 'EBUSY' });
    await again.fs.writeFile('/b/new', 'Z');
    assert.equal(await again.fs.readFile('/b/new'), 'Z');
    fault.mock.restore();
    againFault?.mock.restore();
    const final = open();
    await advance(final.meta);
    await final.fs.reconcile();
    assert.equal(await final.fs.readFile('/b/new'), 'Z');
    assert.equal(await final.fs.exists('/a/old'), false);
    assert.deepEqual(await final.meta.under(intents), []);
  });
  for (const witness of ['foreign marker', 'wrong generation', 'wrong destination inode'])
    test(backend + ' does not report a live file commit from ' + witness, async (t) => {
      const { live } = await fixture(t, backend, true),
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
      const failure = t.mock.method(meta, 'move', async (f, d, carry, left) => {
        moves++;
        if (witness !== 'foreign marker') {
          await meta.update(f, () => ({
            ...left,
            ino: witness === 'wrong generation' ? left.ino + 1 : left.ino,
          }));
          await meta.update(d, (r) => ({
            ...r,
            path: d,
            ino: witness === 'wrong destination inode' ? ino + 1 : ino,
          }));
        }
        throw Error('unconfirmed metadata move');
      });
      await assert.rejects(fs.rename(from, to), { code: 'EINPROGRESS' });
      assert.equal(moves, 1);
      failure.mock.restore();
      assert.ok((await meta.under(intents))[0].rename);
      if (witness === 'foreign marker') {
        await assert.rejects(fs.writeFile(from, 'forbidden'), { code: 'EBUSY' });
        await assert.rejects(fs.writeFile(to, 'forbidden'), { code: 'EBUSY' });
      }
      assert.equal(
        await (
          await (await (await live.root.getDirectoryHandle('a')).getFileHandle('old')).getFile()
        ).text(),
        'A'
      );
    });
  for (const cleanup of ['complete', 'pending'])
    test(
      backend +
        ' does not reopen the outcome when restamping fails after commit and cleanup is ' +
        cleanup,
      async (t) => {
        const { live, open } = await fixture(t, backend, false),
          meta = live.meta,
          move = meta.move.bind(meta),
          get = meta.get.bind(meta),
          update = meta.update.bind(meta);
        let committed = false,
          stamps = 0,
          cleanupRefusals = 0;
        t.mock.method(meta, 'move', async (...args) => {
          await move(...args);
          committed = true;
          if (cleanup === 'pending') throw Error('commit reply lost before restamping');
        });
        const block = t.mock.method(meta, 'update', async (path, change) =>
          update(path, (entry) => {
            const next = change(entry);
            if (cleanup === 'pending' && next?.rename?.sourceCleanup !== undefined) {
              cleanupRefusals++;
              throw Error('cleanup checkpoint refused');
            }
            return next;
          })
        );
        t.mock.method(meta, 'get', async (paths) => {
          if (committed && !stamps && paths.length === 1 && paths[0] === '/b/new') {
            stamps++;
            throw Error('restamp read failed');
          }
          return get(paths);
        });
        await live.fs.rename('/a/old', '/b/new');
        assert.equal(stamps, 1);
        assert.equal(cleanupRefusals, cleanup === 'pending' ? 1 : 0);
        const records = await meta.under(intents);
        assert.equal(records.length, cleanup === 'pending' ? 1 : 0);
        if (records.length) assert.equal(records[0].rename.retry, undefined);
        assert.equal(await live.fs.exists('/a/old'), false);
        assert.equal(await live.fs.readFile('/b/new'), 'A');
        await live.fs.writeFile('/b/new', 'W');
        block.mock.restore();
        const cold = open();
        await cold.fs.reconcile();
        assert.equal(await cold.fs.readFile('/b/new'), 'W');
        assert.equal(await cold.fs.exists('/a/old'), false);
        assert.deepEqual(await cold.meta.under(intents), []);
      }
    );
  for (const failure of ['lost commit reply', 'cleanup checkpoint'])
    test(backend + ' releases only the destination after ' + failure, async (t) => {
      const { live, open } = await fixture(t, backend, false);
      let hits = 0,
        fault;
      if (failure === 'lost commit reply') fault = moveFailure(t, live.meta, true);
      else {
        const update = live.meta.update.bind(live.meta);
        fault = t.mock.method(live.meta, 'update', async (path, change) =>
          update(path, (entry) => {
            const next = change(entry);
            if (next?.rename?.sourceCleanup !== undefined) {
              hits++;
              throw Error('cleanup checkpoint');
            }
            return next;
          })
        );
      }
      await live.fs.rename('/a/old', '/b/new');
      if (failure === 'cleanup checkpoint') assert.ok(hits);
      assert.equal(await live.fs.exists('/a/old'), false);
      await live.fs.writeFile('/b/new', 'W');
      fault.mock.restore();
      const cold = open();
      await cold.fs.reconcile();
      assert.equal(await cold.fs.readFile('/b/new'), 'W');
      assert.equal(await cold.fs.exists('/a/old'), false);
      assert.deepEqual(await cold.meta.under(intents), []);
    });
}
