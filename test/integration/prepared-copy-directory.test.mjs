import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

async function topology(t, backend, coordinated = false) {
  const sql = backend === 'SQLite' ? sqlStorage() : undefined;
  if (sql) t.after(() => sql.close());
  const memory = sql ? undefined : { root: memoryRoot(), meta: new MemoryMeta() },
    channel = coordinated ? crypto.randomUUID() : undefined;
  const open = () => {
    const next = sql && { ...sql },
      root = next ? sqliteRoot(next) : memory.root,
      meta = next ? sqliteMeta(next) : memory.meta;
    return { root, meta, fs: new OpfsFs(root, meta, channel) };
  };
  const live = open();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const advance = async (meta) => {
    const [intent] = await meta.under('/.slicc-renames');
    assert.ok(intent?.rename?.retry?.until > now);
    now = intent.rename.retry.until;
    return intent;
  };
  await live.fs.mkdir('/old/nested', { recursive: true });
  await live.fs.writeFile('/old/nested/leaf', 'bytes');
  await live.fs.chmod('/old/nested/leaf', 0o640);
  const proto = Object.getPrototypeOf(live.root);
  const move = Object.getOwnPropertyDescriptor(proto, 'move');
  Object.defineProperty(proto, 'move', { ...move, value: undefined });
  t.after(() => Object.defineProperty(proto, 'move', move));
  return { live, open, advance };
}
function interrupt(t, store, target, point) {
  const transition = point.startsWith('activation') || point === 'active',
    before = point === 'before prepare' || point === 'activation quota';
  let hit = false;
  const fault = () => {
    hit = true;
    throw new DOMException(
      'interruption',
      point === 'activation quota' ? 'QuotaExceededError' : 'AbortError'
    );
  };
  if (transition) {
    const method = store.meta.updateDurably ? 'updateDurably' : 'update',
      write = store.meta[method];
    const mock = t.mock.method(store.meta, method, async function (path, change) {
      let cut = false;
      await write.call(this, path, (old) => {
        const next = change(old);
        cut =
          !hit &&
          old?.directoryPreparing &&
          next?.replayDirectory &&
          !next.directoryPreparing &&
          path.startsWith('rename-target:') &&
          (target === 'root' ? !path.endsWith('/nested') : path.endsWith('/nested'));
        if (cut && before) fault();
        return next;
      });
      if (cut) fault();
    });
    return () => {
      mock.mock.restore();
      assert.ok(hit, 'activation interruption reached');
    };
  }
  const proto = Object.getPrototypeOf(store.root),
    prepare = proto.prepareExclusiveDirectory;
  const expected = target === 'root' ? 'new' : 'nested';
  const mock = t.mock.method(
    proto,
    'prepareExclusiveDirectory',
    async function (name, bind, valid) {
      if (hit || name !== expected) return prepare.call(this, name, bind, valid);
      if (before) fault();
      const dir = await prepare.call(
        this,
        name,
        async (id) => {
          const saved = await bind(id);
          if (saved && point === 'prepared') fault();
          return saved;
        },
        valid
      );
      if (dir && point === 'published') fault();
      return dir;
    }
  );
  return () => {
    mock.mock.restore();
    assert.ok(hit, 'publication interruption reached');
  };
}
const named = async (root, target) => {
  const dest = await root.getDirectoryHandle('new');
  return target === 'root' ? dest : dest.getDirectoryHandle('nested');
};
for (const backend of ['memory', 'SQLite'])
  for (const coordinated of [false, true])
    for (const target of ['root', 'nested'])
      for (const point of ['before prepare', 'prepared', 'published', 'activation quota', 'active'])
        test(
          backend +
            ' ' +
            (coordinated ? 'coordinated' : 'private') +
            ' ' +
            target +
            ' interrupted at ' +
            point,
          async (t) => {
            const { live, open, advance } = await topology(t, backend, coordinated),
              stop = interrupt(t, live, target, point);
            await assert.rejects(live.fs.rename('/old', '/new'), {
              code: point === 'activation quota' ? 'ENOSPC' : 'ECANCELED',
            });
            stop();
            const cold = open(),
              intent = await advance(cold.meta),
              key = 'rename-target:' + intent.path + (target === 'root' ? '' : '/nested'),
              [rec] = await cold.meta.get([key]);
            if (point === 'before prepare') assert.equal(rec, undefined);
            else {
              assert.equal(!!rec.directoryPreparing, point !== 'active');
              assert.ok(rec.replayDirectory);
            }
            if (point === 'before prepare' || point === 'prepared')
              await assert.rejects(named(cold.root, target), { name: 'NotFoundError' });
            else {
              const dir = await named(cold.root, target);
              assert.equal(await dir.getUniqueId(), rec.replayDirectory);
              assert.deepEqual(await Array.fromAsync(dir.keys()), []);
            }
            await cold.fs.reconcile();
            const final = open();
            await final.fs.reconcile();
            assert.equal(await final.fs.readFile('/new/nested/leaf'), 'bytes');
            assert.equal((await final.fs.stat('/new/nested/leaf')).mode & 0o777, 0o640);
            assert.equal(await final.fs.exists('/old'), false);
            assert.deepEqual(await final.meta.under(intent.path), []);
            assert.deepEqual(await final.meta.under('rename-target:' + intent.path), []);
          }
        );
for (const backend of ['memory', 'SQLite'])
  for (const published of [false, true])
    test(backend + ' retries preparation across two cold interruptions', async (t) => {
      const { live, open, advance } = await topology(t, backend),
        cut = interrupt(t, live, 'nested', published ? 'published' : 'prepared');
      await assert.rejects(live.fs.rename('/old', '/new'));
      cut();
      const again = open(),
        intent = await advance(again.meta),
        key = 'rename-target:' + intent.path + '/nested',
        id = (await again.meta.get([key]))[0].replayDirectory;
      const stop = interrupt(t, again, 'nested', published ? 'activation quota' : 'published');
      await again.fs.reconcile();
      stop();
      const last = open();
      await advance(last.meta);
      const planned = (await last.meta.get([key]))[0];
      assert.equal(planned.directoryPreparing, true);
      assert.equal(planned.replayDirectory === id, published);
      assert.equal(await (await named(last.root, 'nested')).getUniqueId(), planned.replayDirectory);
      await last.fs.reconcile();
      assert.equal(await last.fs.readFile('/new/nested/leaf'), 'bytes');
      assert.deepEqual(await last.meta.under(intent.path), []);
    });

for (const backend of ['memory', 'SQLite'])
  test(
    backend +
      ' cannot move a prepared child into a substituted parent even if its child name is vacant',
    async (t) => {
      const { live, open, advance } = await topology(t, backend);
      await live.fs.mkdir('/p');
      const cut = interrupt(t, live, 'root', 'prepared');
      await assert.rejects(live.fs.rename('/old', '/p/new'), { code: 'ECANCELED' });
      cut();
      const cold = open(),
        entry = await advance(cold.meta);
      await cold.root.removeEntry('p');
      const replacement = await cold.root.getDirectoryHandle('p', { create: true });
      await replacement.getFileHandle('peer', { create: true });
      await cold.fs.reconcile();
      assert.deepEqual(await Array.fromAsync(replacement.keys()), ['peer']);
      assert.equal(await cold.fs.readFile('/old/nested/leaf'), 'bytes');
      assert.ok((await cold.meta.under(entry.path))[0].rename.retry);
    }
  );

for (const backend of ['memory', 'SQLite'])
  for (const substitute of [true, false])
    test(
      backend +
        ' existing empty private destination ' +
        (substitute ? 'is not replaced by a lookalike' : 'keeps its original ID'),
      async (t) => {
        const { live, open, advance } = await topology(t, backend);
        await live.fs.mkdir('/new');
        await live.fs.chmod('/new', 0o755);
        const id = await (await live.root.getDirectoryHandle('new')).getUniqueId();
        const stop = interrupt(t, live, 'nested', 'published');
        await assert.rejects(live.fs.rename('/old', '/new'));
        stop();
        const cold = open(),
          entry = await advance(cold.meta);
        assert.equal(entry.rename.replaceId, id);
        if (substitute) {
          await cold.root.removeEntry('new', { recursive: true });
          const occupant = await cold.root.getDirectoryHandle('new', { create: true });
          await occupant.getFileHandle('peer', { create: true });
        }
        await cold.fs.reconcile();
        if (substitute) {
          const occupant = await cold.root.getDirectoryHandle('new');
          assert.notEqual(await occupant.getUniqueId(), id);
          assert.deepEqual(await Array.fromAsync(occupant.keys()), ['peer']);
          assert.equal(await cold.fs.readFile('/old/nested/leaf'), 'bytes');
          assert.ok((await cold.meta.under(entry.path))[0].rename.retry);
        } else {
          assert.equal(await (await cold.root.getDirectoryHandle('new')).getUniqueId(), id);
          assert.equal(await cold.fs.readFile('/new/nested/leaf'), 'bytes');
          assert.deepEqual(await cold.meta.under(entry.path), []);
        }
      }
    );

for (const backend of ['memory', 'SQLite'])
  for (const target of ['root', 'nested'])
    for (const kind of ['file', 'directory'])
      test(backend + ' prepared ' + target + ' never adopts a conflicting ' + kind, async (t) => {
        const { live, open, advance } = await topology(t, backend),
          stop = interrupt(t, live, target, 'prepared');
        await assert.rejects(live.fs.rename('/old', '/new'), { code: 'ECANCELED' });
        stop();
        const cold = open(),
          intent = await advance(cold.meta),
          parent = target === 'root' ? cold.root : await cold.root.getDirectoryHandle('new'),
          name = target === 'root' ? 'new' : 'nested';
        const victim =
            kind === 'directory'
              ? await parent.getDirectoryHandle(name, { create: true })
              : await parent.getFileHandle(name, { create: true }),
          id = await victim.getUniqueId();
        const file =
            kind === 'file' ? victim : await victim.getFileHandle('peer', { create: true }),
          w = await file.createWritable();
        await w.write('peer bytes');
        await w.close();
        await cold.fs.reconcile();
        const next = open();
        await advance(next.meta);
        await next.fs.reconcile();
        assert.ok((await next.meta.under(intent.path))[0].rename.retry);
        assert.equal(await next.fs.readFile('/old/nested/leaf'), 'bytes');
        assert.equal(await (await file.getFile()).text(), 'peer bytes');
        assert.equal(
          await (kind === 'file'
            ? await parent.getFileHandle(name)
            : await parent.getDirectoryHandle(name)
          ).getUniqueId(),
          id
        );
      });
