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

async function disk(t, options = {}) {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const warnings = [];
  t.mock.method(console, 'warn', (text) => warnings.push(text));
  const start = async (store = meta) => {
    const kernel = await createNodeKernel({ root, meta: store, ...options });
    t.after(() => kernel.terminate());
    return kernel;
  };
  const tmp = async () => {
    const [entry] = await meta.get(['/tmp']);
    return { uid: entry?.uid, mode: entry?.mode };
  };
  const setTmp = (fields) => meta.update('/tmp', () => ({ path: '/tmp', ...fields }));
  return { root, meta, warnings, start, tmp, setTmp };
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

for (const users of ['enforce', 'report', 'off']) {
  test(`the first start, with every metadata write refused, reaches a shell where rm works, and the next one makes /root private (users: ${users})`, async (t) => {
    const { meta, warnings, start } = await disk(t, { users });
    const modeOf = async (path) => (await meta.get([path]))[0]?.mode;
    const kernel = await start(refusing(meta, []));
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await kernel.writeFile('/work/old', 'x');
    const remove = 'cd && pwd && rm /work/old && ! test -e /work/old && echo gone';
    assert.deepEqual(await kernel.run(['bash', '-c', remove]), {
      status: 0,
      stdout: '/root\ngone\n',
      stderr: '',
    });
    assert.equal(await modeOf('/root'), undefined);
    assert.equal(new Set(warnings).size, warnings.length, warnings.join('\n'));
    assert.ok(warnings.some((text) => text.includes('the mode of /root could not be stored')));
    kernel.terminate();

    warnings.length = 0;
    (await start()).terminate();
    assert.equal(await modeOf('/root'), 0o700);
    if (users !== 'off') {
      assert.equal(await modeOf('/tmp'), 0o1777);
      assert.equal(await modeOf('/etc/sudoers'), 0o440);
      assert.equal(await modeOf('/etc/sudoers.d'), 0o750);
    }
    assert.deepEqual(warnings, []);
  });
}

test('a start keeps a mode of /root that was stored, and leaves the target of a linked /root alone', async (t) => {
  const { meta, warnings, start } = await disk(t);
  const first = await start();
  await first.chmod('/root', 0o755);
  first.terminate();
  (await start()).terminate();
  assert.equal((await meta.get(['/root']))[0]?.mode, 0o755);

  const linked = await disk(t);
  await linked.root.getDirectoryHandle('elsewhere', { create: true });
  await linked.meta.update('/root', () => ({ path: '/root', link: '/elsewhere', dir: '/' }));
  (await linked.start()).terminate();
  assert.equal((await linked.meta.get(['/elsewhere']))[0]?.mode, undefined);
  assert.deepEqual(warnings, []);
});
