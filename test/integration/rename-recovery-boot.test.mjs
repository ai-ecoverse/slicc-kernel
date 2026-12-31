import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

test('two kernel boots survive a persistently full rename destination without releasing the source', async (t) => {
  const sql = sqlStorage();
  t.after(() => sql.close());
  const root = sqliteRoot(sql),
    meta = sqliteMeta(sql),
    fs = new OpfsFs(root, meta),
    path = '/.slicc-renames/' + crypto.randomUUID();
  await fs.mkdir('/old');
  await fs.writeFile('/old/f', 'source');
  await fs.writeFile('/healthy', 'healthy');
  await meta.update('/old', () => ({ path: '/old', vacated: true, ino: 73 }));
  await meta.update(path, () => ({
    path,
    rename: { from: '/old', to: '/new', root: { ino: 2 }, privateCopy: true, at: 1 },
  }));
  await root.getDirectoryHandle('later', { create: true });
  await meta.update('/later', () => ({ path: '/later', vacated: true, ino: 77 }));
  const next = '/.slicc-renames/second';
  await meta.update(next, () => ({
    path: next,
    rename: { at: 2, from: '/later', to: '/elsewhere', sourceCleanup: 77, unverifiedSource: true },
  }));
  let now = Date.now(),
    attempts = 0;
  const warnings = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'warn', (...args) => {
    if (String(args[0]).includes('rename recovery deferred')) warnings.push(args);
  });
  const fault = t.mock.method(Object.getPrototypeOf(root), 'copyFileExclusive', async () => {
    attempts++;
    throw new DOMException('full', 'QuotaExceededError');
  });
  const boot = async (code) => {
    const kernel = await createNodeKernel({ root, meta });
    try {
      assert.equal(new TextDecoder().decode(await kernel.readFile('/healthy')), 'healthy');
      await kernel.writeFile('/unrelated', 'ok');
      await assert.rejects(kernel.writeFile('/old/new', 'user'), { code });
    } finally {
      kernel.terminate();
    }
  };
  await boot('ENOSPC');
  const first = (await meta.get([path]))[0].rename;
  assert.equal(attempts, 1);
  assert.equal(first.retry.delay, 1000);
  assert.deepEqual(await meta.under(next), []);
  assert.ok(first.migration);
  now = first.retry.until;
  await boot('ENOSPC');
  assert.equal(attempts, 2);
  const again = (await meta.get([path]))[0].rename;
  assert.deepEqual(again.migration, first.migration);
  assert.equal(again.retry.delay, 2000);
  await boot('EBUSY');
  assert.equal(attempts, 2);
  assert.equal(warnings.length, 1);
  const raw = await root.getDirectoryHandle('old');
  assert.equal(await (await (await raw.getFileHandle('f')).getFile()).text(), 'source');
  fault.mock.restore();
  now = again.retry.until;
  const after = new OpfsFs(root, meta);
  await after.reconcile();
  assert.equal(await after.readFile('/new/f'), 'source');
  assert.equal(await after.exists('/old'), false);
  assert.deepEqual(await meta.under(path), []);
});
