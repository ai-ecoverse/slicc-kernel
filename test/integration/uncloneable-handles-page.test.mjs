import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const WORKER = '/uncloneable-kernel-worker.js';

async function uncloneable(t) {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => typeof window.boot === 'function');
  await page.evaluate(() => import('/uncloneable-handles.js'));
  await page.evaluate((worker) => window.boot({ worker }), WORKER);
  return page;
}

const bash = (page, name, script) =>
  page.evaluate((n, s) => window[n].run(['bash', '-c', s]), name, script);

const folder = async (path) => {
  let dir = await navigator.storage.getDirectory();
  for (const part of path) dir = await dir.getDirectoryHandle(part, { create: true });
  return dir;
};

const nested = (page, name, path) =>
  page.evaluate(
    async (f, n, p, worker) => {
      const pick = new Function(`return (${f})`)();
      return window.secondKernel({ root: await pick(p), worker }, n);
    },
    folder.toString(),
    name,
    path,
    WORKER
  );

test('a browser that cannot clone a handle still boots on the private top', async (t) => {
  const page = await uncloneable(t);
  const clone = await page.evaluate(async () => {
    try {
      new MessageChannel().port1.postMessage(await navigator.storage.getDirectory());
      return 'cloned';
    } catch (err) {
      return err.name;
    }
  });
  assert.equal(clone, 'DataCloneError');
  const r = await bash(page, 'kernel', 'echo up > /f; cat /f');
  assert.deepEqual([r.status, r.stdout], [0, 'up\n']);
});

test('a nested root is reopened by path, with metadata of its own that lasts', async (t) => {
  const page = await uncloneable(t);
  const copied = await bash(
    page,
    'kernel',
    'mkdir -p /a/b /a/c && cp -r /node_modules /a/b/ && cp -r /node_modules /a/c/'
  );
  assert.equal(copied.status, 0, copied.stderr);
  await nested(page, 'first', ['a', 'b']);
  const set = await bash(page, 'first', 'echo one > /p && chmod 640 /p && stat -c %a /p');
  assert.deepEqual([set.status, set.stdout], [0, '640\n']);
  await page.evaluate(() => window.first.terminate());
  await nested(page, 'again', ['a', 'b']);
  assert.equal((await bash(page, 'again', 'stat -c %a /p')).stdout, '640\n');
  await page.evaluate(() => window.again.terminate());
  await nested(page, 'other', ['a', 'c']);
  const sibling = await bash(
    page,
    'other',
    'test ! -e /p && echo two > /p && chmod 600 /p && stat -c %a /p'
  );
  assert.deepEqual([sibling.status, sibling.stdout], [0, '600\n']);
  await page.evaluate(() => window.other.terminate());
  await nested(page, 'back', ['a', 'b']);
  const kept = await bash(page, 'back', 'cat /p && stat -c %a /p');
  assert.deepEqual([kept.status, kept.stdout], [0, 'one\n640\n']);
  await page.evaluate(() => window.back.terminate());
});

test('a nested root saved by path keeps its metadata in a tab that can clone handles', async (t) => {
  const page = await uncloneable(t);
  const copied = await bash(page, 'kernel', 'mkdir -p /a/d && cp -r /node_modules /a/d/');
  assert.equal(copied.status, 0, copied.stderr);
  await nested(page, 'first', ['a', 'd']);
  const set = await bash(page, 'first', 'echo one > /p && chmod 640 /p && stat -c %a /p');
  assert.deepEqual([set.status, set.stdout], [0, '640\n']);
  await page.evaluate(() => window.first.terminate());
  const later = await page.tab();
  await later.goto('/');
  await later.until(() => typeof window.secondKernel === 'function');
  const clone = await later.evaluate(async (f) => {
    const pick = new Function(`return (${f})`)();
    const root = await pick(['a', 'd']);
    new MessageChannel().port1.postMessage(root);
    return window.secondKernel({ root }, 'later');
  }, folder.toString());
  assert.equal(clone, true);
  const kept = await bash(later, 'later', 'stat -c %a /p');
  assert.deepEqual([kept.status, kept.stdout], [0, '640\n']);
  await later.evaluate(() => window.later.terminate());
});

const rootsStore = async (op, arg) => {
  const settled = (req) =>
    new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  const db = await settled(indexedDB.open(op === 'meta' ? arg : 'slicc-kernel-roots'));
  try {
    const name = op === 'meta' ? 'entries' : 'roots';
    const tx = db.transaction(name, op === 'list' || op === 'meta' ? 'readonly' : 'readwrite');
    const store = tx.objectStore(name);
    const req =
      op === 'delete' ? store.delete(arg) : op === 'put' ? store.put(arg) : store.getAll();
    const out = await settled(req);
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    return op === 'list'
      ? out.map((row) => ({ id: row.id, path: row.path, by: row.handle ? 'handle' : 'path' }))
      : op === 'meta'
        ? (out.find((row) => row.path === '/p')?.mode ?? 0) & 0o777
        : out;
  } finally {
    db.close();
  }
};

const freshTab = async (page) => {
  const next = await page.tab();
  await next.goto('/');
  await next.until(() => typeof window.secondKernel === 'function');
  return next;
};

for (const [order, handleId] of [
  ['before', '00000000-0000-4000-8000-000000000000'],
  ['after', 'ffffffff-ffff-4fff-bfff-ffffffffffff'],
])
  test(`a root saved by path and later by handle keeps the handle's metadata after a cold restart when its ID sorts ${order}`, async (t) => {
    const page = await uncloneable(t);
    const copied = await bash(page, 'kernel', 'mkdir -p /a/g && cp -r /node_modules /a/g/');
    assert.equal(copied.status, 0, copied.stderr);
    await nested(page, 'first', ['a', 'g']);
    const set = await bash(page, 'first', 'echo one > /p && chmod 640 /p && stat -c %a /p');
    assert.deepEqual([set.status, set.stdout], [0, '640\n']);
    await page.evaluate(() => window.first.terminate());
    const old = await freshTab(page);
    const saved = await old.evaluate(
      async (f, s, id) => {
        const pick = new Function(`return (${f})`)();
        const store = new Function(`return (${s})`)();
        const root = await pick(['a', 'g']);
        const [record] = (await store('list')).filter((row) => row.path?.join('/') === 'a/g');
        await store('delete', record.id);
        await store('put', { id, handle: root });
        await window.secondKernel({ root }, 'old');
        return { id: record.id, path: record.path };
      },
      folder.toString(),
      rootsStore.toString(),
      handleId
    );
    const moved = await bash(old, 'old', 'chmod 600 /p && stat -c %a /p');
    assert.deepEqual([moved.status, moved.stdout], [0, '600\n']);
    await old.evaluate(
      async (s, record) => {
        window.old.terminate();
        await new Function(`return (${s})`)()('put', record);
      },
      rootsStore.toString(),
      saved
    );
    const cold = await freshTab(page);
    await cold.evaluate(
      async (f) =>
        window.secondKernel({ root: await new Function(`return (${f})`)()(['a', 'g']) }, 'cold'),
      folder.toString()
    );
    const kept = await bash(cold, 'cold', 'cat /p && stat -c %a /p');
    assert.deepEqual([kept.status, kept.stdout], [0, 'one\n600\n']);
    await cold.evaluate(() => window.cold.terminate());
    const after = await cold.evaluate(
      async (s, ids) => {
        const store = new Function(`return (${s})`)();
        const rows = (await store('list')).filter((row) => ids.includes(row.id));
        const modes = [];
        for (const id of ids) modes.push(await store('meta', `slicc-kernel:${id}`));
        return { rows: rows.map((row) => row.by).sort(), modes };
      },
      rootsStore.toString(),
      [saved.id, handleId]
    );
    assert.deepEqual(after, { rows: ['handle', 'path'], modes: [0o640, 0o600] });
  });

test('a folder inserted by path stays in the media store and returns on a remount after a restart', async (t) => {
  const page = await uncloneable(t);
  await page.evaluate(
    async (f, worker) => {
      const pick = new Function(`return (${f})`)();
      await window.kernel.run(['bash', '-c', 'mkdir -p /mnt/x']);
      const mounted = await window.kernel.mount({ type: 'fsa', source: 'none', target: '/mnt/x' });
      await window.kernel.insert('/mnt/x', await pick(['picked']));
      await window.kernel.run(['bash', '-c', 'echo in > /mnt/x/f']);
      await window.kernel.umount('/mnt/x');
      window.kernel.terminate();
      await window.secondKernel({ worker }, 'kernel');
      window.remounted = await window.kernel.mount({ ...mounted, source: mounted.source });
    },
    folder.toString(),
    WORKER
  );
  assert.equal(await page.evaluate(() => window.remounted.state), 'ok');
  assert.equal(await page.evaluate(() => window.opfs.read('picked/f')), 'in\n');
  assert.equal((await bash(page, 'kernel', 'cat /mnt/x/f')).stdout, 'in\n');
});
