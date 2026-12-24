import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const WRITES = new Set([
  'update',
  'updateDurably',
  'quietly',
  'updateMany',
  'move',
  'moveIfVacant',
  'remove',
  'removeFile',
]);

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`;
    await kernel.writeFile(path, await readFile(file));
  }
}

function refusing(meta, refused) {
  return new Proxy(meta, {
    get(target, name) {
      const value = target[name];
      if (typeof value !== 'function') return value;
      if (!WRITES.has(name)) return value.bind(target);
      return async () => {
        refused.push(name);
        throw Object.assign(new Error('no room for metadata'), { code: 'ENOSPC' });
      };
    },
  });
}

async function disk(t) {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const warnings = [];
  t.mock.method(console, 'warn', (text) => warnings.push(text));
  const start = async (store = meta) => {
    const kernel = await createNodeKernel({ root, meta: store });
    t.after(() => kernel.terminate());
    return kernel;
  };
  const tmp = async () => {
    const [entry] = await meta.get(['/tmp']);
    return { uid: entry?.uid, mode: entry?.mode };
  };
  const setTmp = (fields) => meta.update('/tmp', () => ({ path: '/tmp', ...fields }));
  return { meta, warnings, start, tmp, setTmp };
}

for (const [what, before, warned] of [
  ['1777', { uid: 0, gid: 0, mode: 0o1777 }, 0],
  ['1703, which root and others can use', { uid: 0, gid: 0, mode: 0o1703 }, 0],
  ['755, which others cannot write', { uid: 0, gid: 0, mode: 0o755 }, 1],
  ['777, which is not sticky', { uid: 0, gid: 0, mode: 0o777 }, 1],
  ['stored without an owner', { mode: 0o755 }, 1],
]) {
  test(`a kernel starts with every metadata write refused and removes a file: /tmp ${what}`, async (t) => {
    const { meta, warnings, start, tmp, setTmp } = await disk(t);
    const first = await start();
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(first, name);
    await first.writeFile('/work/old', 'x');
    first.terminate();
    (await start()).terminate();
    await setTmp(before);

    const refused = [];
    const kernel = await start(refusing(meta, refused));
    assert.equal(warnings.length, warned, warnings.join('\n'));
    for (const text of warnings)
      assert.match(text, /the mode of \/tmp could not be stored: .*no room for metadata/);
    assert.equal(refused.length, warned);
    assert.deepEqual(await tmp(), { uid: before.uid, mode: before.mode });
    assert.deepEqual(
      await kernel.run(['bash', '-c', 'rm /work/old && ! test -e /work/old && echo gone']),
      { status: 0, stdout: 'gone\n', stderr: '' }
    );
  });
}

test('a start leaves the mode of a /tmp that root and others can use, and sets any other to 1777', async (t) => {
  const { warnings, start, tmp, setTmp } = await disk(t);
  (await start()).terminate();
  for (const [uid, mode, after] of [
    [0, 0o1777, 0o1777],
    [0, 0o1773, 0o1773],
    [0, 0o1703, 0o1703],
    [0, 0o777, 0o1777],
    [0, 0o1775, 0o1777],
    [0, 0o1776, 0o1777],
    [0, 0o1577, 0o1777],
    [0, 0o1677, 0o1777],
    [1000, 0o1703, 0o1777],
    [undefined, 0o1703, 0o1777],
  ]) {
    await setTmp({ ...(uid === undefined ? {} : { uid, gid: uid }), mode });
    (await start()).terminate();
    assert.deepEqual(await tmp(), { uid: uid ?? 0, mode: after }, `${uid} ${mode.toString(8)}`);
  }
  assert.deepEqual(warnings, []);
});

for (const [path, fields] of [
  ['/node_modules', undefined],
  ['/usr/local', undefined],
  ['/root', { mode: 0o700 }],
]) {
  test(`a kernel starts with every metadata write refused and removes a file: ${path} has no owner`, async (t) => {
    const { meta, warnings, start } = await disk(t);
    const first = await start();
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(first, name);
    await first.writeFile('/work/old', 'x');
    first.terminate();
    (await start()).terminate();
    await meta.update(path, () => fields && { path, ...fields });

    const kernel = await start(refusing(meta, []));
    assert.deepEqual(
      await kernel.run(['bash', '-c', 'rm /work/old && ! test -e /work/old && echo gone']),
      { status: 0, stdout: 'gone\n', stderr: '' }
    );
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.match(warnings[0], /the owner of \S+ could not be stored: .*no room for metadata/);
    assert.ok(warnings[0].includes(`owner of ${path} could`));
    kernel.terminate();

    (await start()).terminate();
    assert.equal((await meta.get([path]))[0]?.uid, 0);
    assert.equal(warnings.length, 1);
  });
}

test('a start that cannot make /root private fails', async (t) => {
  const fresh = await disk(t);
  await assert.rejects(fresh.start(refusing(fresh.meta, [])), { code: 'ENOSPC' });

  const { meta, start } = await disk(t);
  (await start()).terminate();
  (await start()).terminate();
  await meta.update('/root', () => undefined);
  await assert.rejects(start(refusing(meta, [])), { code: 'ENOSPC' });
  (await start()).terminate();
  assert.equal((await meta.get(['/root']))[0]?.mode, 0o700);
});
