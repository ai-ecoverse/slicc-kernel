import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';

const TIMEOUT = { timeout: 60_000 };
const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const HOLD = `export default async function main(ctx) {
  await ctx.write(1, 'up');
  await new Promise(() => {});
}`;

let roots = 0;
async function two(t) {
  const [root, meta] = [memoryRoot(), new MemoryMeta()];
  const name = `slicc-kernel-dirs:closed-${process.pid}-${roots++}`;
  const open = async () => {
    setTestRootChannel(name);
    try {
      const kernel = await createNodeKernel({ root, meta });
      t.after(() => kernel.terminate());
      return kernel;
    } finally {
      setTestRootChannel(undefined);
    }
  };
  const first = await open();
  for (const user of ['cone', 'dot']) await first.users.add({ name: user });
  return { first, open, name, meta };
}

async function locksOf(name, kind) {
  const plain = name.replaceAll(':', '%3A');
  const { held } = await navigator.locks.query();
  return held
    .map((lock) => lock.name)
    .filter((lock) => lock.startsWith(kind) && (lock.includes(name) || lock.includes(plain)));
}

async function until(done) {
  for (const end = Date.now() + 10_000; !(await done()); ) {
    assert.ok(Date.now() < end, 'it did not happen in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test(
  'a terminated kernel leaves the program count and takes up no later ceiling',
  TIMEOUT,
  async (t) => {
    const closed = [];
    const Channel = globalThis.BroadcastChannel;
    globalThis.BroadcastChannel = class extends Channel {
      close() {
        closed.push(this.name);
        super.close();
      }
    };
    t.after(() => {
      globalThis.BroadcastChannel = Channel;
    });
    const { first, open, name } = await two(t);
    const marks = () => locksOf(name, 'slicc-nproc');
    await until(async () => (await marks()).length === 1);
    const [mine] = await marks();
    const second = await open();
    await second.users.setNproc('cone', 3);
    assert.equal((await marks()).length, 2);
    second.terminate();
    await until(async () => (await marks()).length === 1);
    assert.deepEqual(closed, [`slicc-users:v1:${name}`, `slicc-nproc:v1:${name}`]);
    await first.users.setNproc('dot', 2);
    await first.users.setNproc('cone', 1);
    const kernel = mine.split(':').at(-2);
    assert.deepEqual(
      (await marks()).map((mark) => mark.split(':').slice(-2)),
      [[kernel, '3']]
    );
    assert.deepEqual(await first.users.nproc('cone'), { limit: 1, used: 0 });
    assert.deepEqual(await first.users.nproc('dot'), { limit: 2, used: 0 });
  }
);

for (const at of ['reads it', 'waits for its lock'])
  test(
    `a kernel terminated while it takes up a ceiling holds no lock afterwards: it ${at}`,
    TIMEOUT,
    async (t) => {
      const { first, open, name, meta } = await two(t);
      await first.users.setNproc('cone', 1);
      const gate = Promise.withResolvers();
      const read = meta.fresh.bind(meta);
      const { request } = navigator.locks;
      let [waiting, passed] = [0, 0];
      const gated = async () => {
        waiting++;
        await gate.promise;
        passed++;
      };
      t.after(() => {
        navigator.locks.request = request;
      });
      if (at === 'reads it')
        meta.fresh = async (paths) => {
          const rows = await read(paths);
          if (paths.includes('nproc:')) await gated();
          return rows;
        };
      else
        navigator.locks.request = async function (lock, ...rest) {
          if (lock.startsWith('slicc-nproc') && lock.includes(':tab:')) await gated();
          return request.call(this, lock, ...rest);
        };
      const second = await open();
      await until(() => waiting > 0);
      second.terminate();
      gate.resolve();
      await until(() => passed === waiting);
      await new Promise((resolve) => setTimeout(resolve, 50));
      meta.fresh = read;
      navigator.locks.request = request;
      assert.equal((await locksOf(name, 'slicc-nproc')).length, 1);
      await first.users.setNproc('dot', 1);
      assert.equal((await locksOf(name, 'slicc-nproc')).length, 1);
    }
  );

test(
  'a kernel terminated while it sets a ceiling lets go at once and undoes nothing later',
  TIMEOUT,
  async (t) => {
    const { first, open, name, meta } = await two(t);
    await first.users.setNproc('dot', 5);
    const second = await open();
    await second.users.nproc('dot');
    const deaf = Promise.withResolvers();
    t.after(deaf.resolve);
    const plain = name.replaceAll(':', '%3A');
    void navigator.locks.request(`slicc-nproc-v1:${plain}:tab:deaf:1`, () => deaf.promise);
    const setting = assert.rejects(second.users.setNproc('cone', 3), /terminated/);
    const stored = async () => Object.values((await meta.fresh(['nproc:']))[0].nproc.users);
    await until(async () => (await stored()).length === 2);
    second.terminate();
    await setting;
    await until(async () => (await locksOf(name, 'slicc-users:')).length === 0);
    assert.deepEqual((await stored()).map(({ limit }) => limit).sort(), [3, 5]);
    deaf.resolve();
    assert.deepEqual(await first.users.nproc('cone'), { limit: 3, used: 0 });
    await first.users.setNproc('cone', 1);
    assert.deepEqual(await first.users.nproc('cone'), { limit: 1, used: 0 });
  }
);

test(
  'a terminated kernel is not taken for an older one when a user is removed',
  TIMEOUT,
  async (t) => {
    const { first, open, name } = await two(t);
    const second = await open();
    assert.equal((await locksOf(name, 'slicc-locks-alive')).length, 2);
    second.terminate();
    assert.equal(await first.users.remove('cone'), true);
    assert.equal((await locksOf(name, 'slicc-locks-alive')).length, 1);
  }
);

test('the file locks of a terminated kernel come free', TIMEOUT, async (t) => {
  const { first, open } = await two(t);
  for (const pkg of ['wasm-bash', 'wasm-util-linux', 'wasm-coreutils']) {
    const base = new URL(`${pkg}/`, modules);
    for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
      const file = join(e.parentPath, e.name);
      const to = `/node_modules/@ai-ecoverse/${pkg}/${relative(fileURLToPath(base), file)}`;
      if (e.isFile()) await first.writeFile(to, await readFile(file));
    }
  }
  const commands = { hold: { abi: 'js', module: 'hold.mjs' } };
  await first.writeFile('/node_modules/hold/package.json', JSON.stringify({ slicc: { commands } }));
  await first.writeFile('/node_modules/hold/hold.mjs', HOLD);
  const second = await open();
  const up = Promise.withResolvers();
  const holding = second.run(['flock', '/tmp/lock', 'hold'], {
    cwd: '/',
    onStdout: (text) => text && up.resolve(),
  });
  holding.catch(() => undefined);
  await Promise.race([up.promise, holding.then((r) => assert.fail(JSON.stringify(r)))]);
  const take = async () =>
    (await first.run(['flock', '-n', '/tmp/lock', 'true'], { cwd: '/' })).status;
  assert.equal(await take(), 1);
  second.terminate();
  await until(async () => (await take()) === 0);
});
