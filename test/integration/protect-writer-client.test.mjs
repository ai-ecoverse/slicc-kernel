import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inProcessMount } from '../../dist/driver.js';
import { attachKernel, createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const WRITER = 'bios-installer';

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

const code = (promise) =>
  promise.then(
    () => 'ok',
    (err) => err.code ?? err.message
  );

const text = (bytes) => new TextDecoder().decode(bytes);

async function setup(t) {
  const kernel = await createNodeKernel({
    users: 'enforce',
    protect: { paths: ['/opt/p'], writers: [WRITER] },
  });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-coreutils');
  await kernel.users.add({ name: 'cone' });
  const as = async (argv, { tag = WRITER, user } = {}) => {
    const r = await kernel.run(argv, { cwd: '/', tag, ...(user ? { user } : {}) });
    return r.status === 0 ? 'ok' : `${r.status} ${r.stderr.trim()}`;
  };
  const connect = async (options) => {
    const client = await attachKernel(await kernel.connect(options));
    t.after(() => client.close());
    return client;
  };
  const writer = await connect({ tag: WRITER });
  for (const dir of ['/opt/p/d/sub/deep', '/opt/p/e', '/opt/p/pub', '/opt/p/t', '/opt/pp'])
    await writer.fs.mkdir(dir);
  for (const [path, data] of [
    ['/opt/p/d/a', 'A'],
    ['/opt/p/d/b', 'B'],
    ['/opt/p/d/file', 'F'],
    ['/opt/p/d/sub/deep/f', 'D'],
    ['/opt/p/t/root', 'R'],
    ['/opt/pp/s', 'S'],
  ])
    await writer.fs.writeFile(path, data);
  assert.equal(await as(['chown', 'cone', '/opt/p/pub']), 'ok');
  assert.equal(await as(['chmod', '1777', '/opt/p/t']), 'ok');
  const list = async (dir) => (await writer.fs.readdir(dir)).sort().join(' ');
  return { kernel, as, connect, writer, list };
}

test('a client connected with a writer tag writes, removes, renames and links under a protected path, with the bytes and names a process would leave (#2541)', async (t) => {
  const { kernel, writer, list } = await setup(t);
  const got = {
    write: await code(writer.fs.writeFile('/opt/p/d/n', 'N')),
    rm: await code(writer.fs.rm('/opt/p/d/a')),
    rmTree: await code(writer.fs.rm('/opt/p/d/sub')),
    rename: await code(writer.fs.rename('/opt/p/d/b', '/opt/p/d/b2')),
    across: await code(writer.fs.rename('/opt/p/d/b2', '/opt/p/e/b3')),
    replace: await code(writer.fs.rename('/opt/p/d/n', '/opt/p/d/file')),
    symlink: await code(writer.fs.symlink('b3', '/opt/p/e/l')),
  };
  assert.deepEqual(got, {
    write: 'ok',
    rm: 'ok',
    rmTree: 'ok',
    rename: 'ok',
    across: 'ok',
    replace: 'ok',
    symlink: 'ok',
  });
  assert.equal(await list('/opt/p/d'), 'file');
  assert.equal(await list('/opt/p/e'), 'b3 l');
  assert.equal(await writer.fs.readlink('/opt/p/e/l'), 'b3');
  assert.equal(text(await writer.fs.readFile('/opt/p/e/l')), 'B');
  assert.equal(text(await writer.fs.readFile('/opt/p/d/file')), 'N');
  assert.equal(text(await kernel.readFile('/opt/p/e/b3')), 'B');
  assert.equal(await code(kernel.readFile('/opt/p/d/a')), 'ENOENT');
});

test('a writer client keeps the parent errors of both rename operands, a symlink and a removal (#2541)', async (t) => {
  const { writer, list } = await setup(t);
  const got = {
    missingSource: await code(writer.fs.rename('/opt/p/d/gone', '/opt/p/d/x')),
    missingTarget: await code(writer.fs.rename('/opt/p/d/b', '/opt/p/none/x')),
    fileTarget: await code(writer.fs.rename('/opt/p/d/b', '/opt/p/d/file/x')),
    fileSource: await code(writer.fs.rename('/opt/p/d/file/x', '/opt/p/d/x')),
    linkMissing: await code(writer.fs.symlink('b', '/opt/p/none/l')),
    linkTaken: await code(writer.fs.symlink('b', '/opt/p/d/a')),
    rmMissing: await code(writer.fs.rm('/opt/p/d/gone')),
    rmForced: await code(writer.fs.rm('/opt/p/d/gone', { force: true })),
    rmFile: await code(writer.fs.rm('/opt/p/d/file/x')),
  };
  assert.deepEqual(got, {
    missingSource: 'ENOENT',
    missingTarget: 'ENOENT',
    fileTarget: 'ENOTDIR',
    fileSource: 'ENOTDIR',
    linkMissing: 'ENOENT',
    linkTaken: 'EEXIST',
    rmMissing: 'ENOENT',
    rmForced: 'ok',
    rmFile: 'ENOTDIR',
  });
  assert.equal(await list('/opt/p/d'), 'a b file sub');
  assert.equal(text(await writer.fs.readFile('/opt/p/d/a')), 'A');
});

test('a client without a writer tag, tagged, untagged or bound to a user, still gets EROFS for every change under a protected path and changes nothing, while a sibling path stays writable (#2541)', async (t) => {
  const { connect, list } = await setup(t);
  const clients = [
    await connect({ tag: 'agent' }),
    await connect(),
    await connect({ user: 'cone' }),
  ];
  for (const client of clients) {
    const got = [
      await code(client.fs.writeFile('/opt/p/d/n', 'N')),
      await code(client.fs.rm('/opt/p/d/a')),
      await code(client.fs.rm('/opt/p/d/sub')),
      await code(client.fs.rename('/opt/p/d/b', '/opt/p/d/b2')),
      await code(client.fs.rename('/opt/p/d/b', '/opt/p/e/b')),
      await code(client.fs.rename('/opt/p/d/b', '/tmp/b')),
      await code(client.fs.symlink('a', '/opt/p/d/l')),
    ];
    assert.deepEqual(got, Array(7).fill('EROFS'));
  }
  assert.equal(await list('/opt/p/d'), 'a b file sub');
  assert.equal(await list('/opt/p/e'), '');
  const [plain] = clients;
  const sibling = [
    await code(plain.fs.writeFile('/opt/pp/n', 'N')),
    await code(plain.fs.rename('/opt/pp/n', '/opt/pp/m')),
    await code(plain.fs.symlink('m', '/opt/pp/l')),
    await code(plain.fs.rm('/opt/pp/s')),
  ];
  assert.deepEqual(sibling, ['ok', 'ok', 'ok', 'ok']);
  assert.equal(await list('/opt/pp'), 'l m');
});

test('a writer client bound to a user still needs write permission on each parent and the sticky bit, for both rename operands, as a writer process of that user does (#2541)', async (t) => {
  const { as, connect, list, writer } = await setup(t);
  const cone = await connect({ user: 'cone', tag: WRITER });
  await cone.fs.writeFile('/opt/p/pub/y', 'Y');
  const denied = {
    write: await code(cone.fs.writeFile('/opt/p/d/n', 'N')),
    mkdir: await code(cone.fs.mkdir('/opt/p/d/m')),
    rm: await code(cone.fs.rm('/opt/p/d/a')),
    renameFrom: await code(cone.fs.rename('/opt/p/d/b', '/opt/p/pub/b')),
    renameTo: await code(cone.fs.rename('/opt/p/pub/y', '/opt/p/d/y')),
    symlink: await code(cone.fs.symlink('a', '/opt/p/d/l')),
    sticky: await code(cone.fs.rm('/opt/p/t/root')),
    stickyRename: await code(cone.fs.rename('/opt/p/t/root', '/opt/p/pub/root')),
  };
  assert.deepEqual(denied, {
    write: 'EACCES',
    mkdir: 'EACCES',
    rm: 'EACCES',
    renameFrom: 'EACCES',
    renameTo: 'EACCES',
    symlink: 'EACCES',
    sticky: 'EPERM',
    stickyRename: 'EPERM',
  });
  const processes = [
    await as(['rm', '/opt/p/d/a'], { user: 'cone' }),
    await as(['rm', '/opt/p/t/root'], { user: 'cone' }),
  ];
  assert.match(processes[0], /^1 .*Permission denied/);
  assert.match(processes[1], /^1 .*Operation not permitted/);
  assert.equal(await list('/opt/p/d'), 'a b file sub');
  assert.equal(await list('/opt/p/t'), 'root');
  const own = {
    write: await code(cone.fs.writeFile('/opt/p/pub/x', 'X')),
    rename: await code(cone.fs.rename('/opt/p/pub/y', '/opt/p/pub/z')),
    symlink: await code(cone.fs.symlink('z', '/opt/p/pub/l')),
    rm: await code(cone.fs.rm('/opt/p/pub/x')),
    sticky: await code(cone.fs.writeFile('/opt/p/t/mine', 'M')),
    stickyRename: await code(cone.fs.rename('/opt/p/t/mine', '/opt/p/pub/mine')),
  };
  assert.deepEqual(own, {
    write: 'ok',
    rename: 'ok',
    symlink: 'ok',
    rm: 'ok',
    sticky: 'ok',
    stickyRename: 'ok',
  });
  assert.equal(await list('/opt/p/pub'), 'l mine z');
  assert.equal(text(await writer.fs.readFile('/opt/p/pub/l')), 'Y');
  const stat = await writer.fs.lstat('/opt/p/pub/l');
  assert.equal(stat.uid, (await writer.fs.stat('/opt/p/pub')).uid);
});

test('a writer client still gets EROFS on a read-only mount, and writer and other processes keep their protected-path results (#2541)', async (t) => {
  const { kernel, as, writer, connect, list } = await setup(t);
  const kinds = new Map([
    ['/', 'directory'],
    ['/file', 'file'],
    ['/dir', 'directory'],
  ]);
  const handlers = {
    getattr: async (p) => {
      if (!kinds.has(p)) throw Object.assign(new Error(p), { code: 'ENOENT' });
      const dir = kinds.get(p) === 'directory';
      return { kind: kinds.get(p), size: 0, mtime: 0, mode: dir ? 0o777 : 0o666 };
    },
    readdir: async (p) =>
      p === '/'
        ? [
            { name: 'file', kind: 'file' },
            { name: 'dir', kind: 'directory' },
          ]
        : [],
  };
  await writer.fs.mkdir('/mnt/ro');
  await kernel.mount(
    inProcessMount(
      { type: 'readonly', source: 'none', target: '/mnt/ro', options: { ro: '' } },
      { handlers }
    )
  );
  const cone = await connect({ user: 'cone', tag: WRITER });
  for (const client of [writer, cone]) {
    const got = [
      await code(client.fs.writeFile('/mnt/ro/new', 'N')),
      await code(client.fs.mkdir('/mnt/ro/m')),
      await code(client.fs.rm('/mnt/ro/file')),
      await code(client.fs.rm('/mnt/ro/dir')),
      await code(client.fs.rename('/mnt/ro/file', '/mnt/ro/f2')),
      await code(client.fs.symlink('file', '/mnt/ro/l')),
    ];
    assert.deepEqual(got, Array(6).fill('EROFS'));
  }
  assert.deepEqual((await writer.fs.readdir('/mnt/ro')).sort(), ['dir', 'file']);
  const processes = {
    rm: await as(['rm', '/opt/p/d/a']),
    mv: await as(['mv', '/opt/p/d/b', '/opt/p/e/b']),
    ln: await as(['ln', '-s', 'b', '/opt/p/e/l']),
  };
  assert.deepEqual(processes, { rm: 'ok', mv: 'ok', ln: 'ok' });
  const other = await as(['rm', '/opt/p/d/file'], { tag: 'agent' });
  assert.match(other, /^1 .*Read-only file system/);
  assert.equal(await list('/opt/p/d'), 'file sub');
  assert.equal(await list('/opt/p/e'), 'b l');
});
