import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { kernelFsHandlers } from '../../src/mount/fsa.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function fixture(kind, failure, channel) {
  const root = memoryRoot();
  const fs = new OpfsFs(root, undefined, channel);
  const from = kind === 'file' ? '/from' : '/from/f';
  const to = kind === 'file' ? '/to' : '/to/f';
  if (kind === 'directory') await fs.mkdir('/from');
  await fs.writeFile(from, 'a');
  const dir = kind === 'directory' ? await root.getDirectoryHandle('from') : root;
  const file = await dir.getFileHandle(kind === 'file' ? 'from' : 'f');
  const src = kind === 'directory' ? dir : file;
  Object.defineProperty(src, 'move', {
    value:
      failure === 'missing'
        ? undefined
        : async () => {
            throw new DOMException('unsupported', 'NotSupportedError');
          },
  });
  return { fs, root, dir, file, from, to };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

for (const kind of ['file', 'directory'])
  for (const failure of ['missing', 'unsupported']) {
    test(`a private root copies a ${kind} whose native move is ${failure}`, async () => {
      const { fs, from, to } = await fixture(kind, failure);
      await fs.rename('/from', '/to');
      assert.equal(await fs.readFile(to), 'a');
      assert.equal(await fs.exists(from), false);
    });
    test(`a private ${kind} fallback drains an open write session and orders a later append (${failure})`, {
      timeout: 10_000,
    }, async (t) => {
      const { fs, file, from, to } = await fixture(kind, failure);
      const session = await fs.writeSession(from, false);
      await session.write(1, Uint8Array.of(98));
      const entered = Promise.withResolvers(),
        resume = Promise.withResolvers();
      t.after(resume.resolve);
      let copying = false;
      const get = file.getFile.bind(file);
      t.mock.method(file, 'getFile', async () => {
        const snap = await get();
        if (copying) {
          entered.resolve();
          await resume.promise;
        }
        return snap;
      });
      let ended = false;
      const move = fs.rename('/from', '/to').finally(() => {
        ended = true;
      });
      void move.catch(() => {});
      await turn();
      assert.equal(ended, false, 'rename waited for the write session');
      copying = true;
      await session.close();
      await Promise.race([entered.promise, move.then(() => assert.fail('copy not observed'))]);
      let wrote = false;
      const later = fs.append(to, Uint8Array.of(99), { alone: true }).then((n) => {
        wrote = true;
        return n;
      });
      void later.catch(() => {});
      await turn();
      assert.equal(wrote, false);
      resume.resolve();
      await move;
      assert.equal(await later, 3);
      assert.equal(await fs.readFile(to), 'abc');
      assert.equal(await fs.exists(from), false);
    });
  }

for (const kind of ['file', 'directory'])
  for (const existing of [false, true]) {
    test(`a failed private ${kind} copy preserves both names, existing destination=${existing}`, async (t) => {
      const { fs, from, file } = await fixture(kind, 'unsupported');
      if (kind === 'directory') {
        await fs.writeFile('/from/sibling', 'stays');
        if (existing) await fs.mkdir('/to');
      } else if (existing) await fs.writeFile('/to', 'old');
      const get = file.getFile.bind(file);
      t.mock.method(file, 'getFile', async () => {
        const snap = await get();
        return new Proxy(snap, {
          get(target, p) {
            if (p === 'arrayBuffer')
              return async () => {
                throw new DOMException('copy quota', 'QuotaExceededError');
              };
            const v = Reflect.get(target, p, target);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      });
      await assert.rejects(fs.rename('/from', '/to'), { code: 'ENOSPC' });
      t.mock.restoreAll();
      assert.equal(await fs.readFile(from), 'a');
      if (kind === 'directory') assert.equal(await fs.readFile('/from/sibling'), 'stays');
      if (!existing) assert.equal(await fs.exists('/to'), false);
      else if (kind === 'file') assert.equal(await fs.readFile('/to'), 'old');
      else assert.deepEqual(await fs.readdir('/to'), []);
      assert.deepEqual(await fs.readdir('/'), existing ? ['from', 'to'] : ['from']);
    });
  }

test('a local-folder writer can attempt its own directory rename without waiting on its handle', {
  timeout: 5000,
}, async () => {
  const { fs } = await fixture('directory', 'missing');
  const drive = kernelFsHandlers(fs);
  const fh = await drive.open('/from/f', { write: true });
  try {
    await drive.write(fh, 1, Uint8Array.of(98));
    await assert.rejects(drive.rename('/from', '/to'), { code: 'EBUSY' });
    await fs.writeFile('/other', 'alive');
    assert.equal(await fs.readFile('/other'), 'alive');
    assert.equal(await fs.exists('/to'), false);
    await drive.write(fh, 2, Uint8Array.of(99));
  } finally {
    await drive.release(fh);
  }
  await drive.rename('/from', '/to');
  assert.equal(await fs.readFile('/to/f'), 'abc');
});

test('an unrelated open folder handle and unrelated I/O do not wait for a private copy', {
  timeout: 5000,
}, async (t) => {
  const { fs, file } = await fixture('directory', 'missing');
  await fs.mkdir('/to');
  await fs.writeFile('/outside', 'o');
  await fs.symlink('/to', '/alias');
  const drive = kernelFsHandlers(fs);
  const fh = await drive.open('/outside', { write: true });
  const resume = Promise.withResolvers();
  const copying = Promise.withResolvers();
  const get = file.getFile.bind(file);
  t.mock.method(file, 'getFile', async () => {
    const snap = await get();
    copying.resolve();
    await resume.promise;
    return snap;
  });
  try {
    await drive.write(fh, 1, Uint8Array.of(112));
    const move = fs.rename('/from', '/to');
    await Promise.race([copying.promise, move.then(() => assert.fail('no copy'))]);
    let wrote = false;
    const later = fs.append('/alias/f', Uint8Array.of(98), { alone: true }).then(() => {
      wrote = true;
    });
    await fs.writeFile('/beside', 'live');
    assert.equal(await fs.readFile('/beside'), 'live');
    assert.equal(wrote, false);
    resume.resolve();
    await Promise.all([move, later]);
    assert.equal(await fs.readFile('/to/f'), 'ab');
    await drive.write(fh, 2, Uint8Array.of(113));
  } finally {
    resume.resolve();
    await drive.release(fh);
  }
  assert.equal(await fs.readFile('/outside'), 'opq');
});

test('a root configured for peers does not use private admission even with no other tab currently present', async () => {
  const { fs, from } = await fixture('file', 'missing', crypto.randomUUID());
  await fs.peers().joined();
  await assert.rejects(fs.rename('/from', '/to'), { code: 'EBUSY' });
  assert.equal(await fs.readFile(from), 'a');
});

test('a private file renamed to itself through another directory name remains in place', async () => {
  const { fs } = await fixture('file', 'missing');
  await fs.symlink('/', '/alias');
  await fs.rename('/from', '/alias/from');
  assert.equal(await fs.readFile('/from'), 'a');
});
