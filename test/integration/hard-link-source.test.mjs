import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { DriverConnection } from '../../src/mount/connection.ts';
import { serveFilesystem } from '../../src/mount/driver.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';

async function install(kernel, name) {
  const base = fileURLToPath(
    new URL('../../node_modules/@ai-ecoverse/' + name + '/', import.meta.url)
  );
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    await kernel.writeFile(
      '/node_modules/@ai-ecoverse/' + name + '/' + relative(base, path),
      await readFile(path)
    );
  }
}

async function setup(t) {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-coreutils');
  await kernel.users.add({ name: 'bob' });
  const cmd = (args, user) => kernel.run(args, { cwd: '/', user });
  const ok = async (args, user) => {
    const r = await cmd(args, user);
    assert.equal(r.status, 0, r.stderr);
  };
  await ok(['mkdir', '-p', '/mnt/t']);
  await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/mnt/t' });
  await ok(['chmod', '1777', '/mnt/t']);
  await kernel.writeFile(
    '/node_modules/hardlink/package.json',
    JSON.stringify({ slicc: { commands: { hardlink: { abi: 'js', module: 'probe.mjs' } } } })
  );
  await kernel.writeFile(
    '/node_modules/hardlink/probe.mjs',
    'export default async function main(ctx){try {await ctx.fs.link(ctx.argv[1],ctx.argv[2]);await ctx.write(1,"ok");}catch(e){await ctx.write(1,e.code);}}'
  );
  const link = async (from, to, expected, user = 'bob') => {
    const r = await cmd(['hardlink', from, to], user);
    assert.deepEqual(r, { status: 0, stdout: expected, stderr: '' }, to);
  };
  await kernel.writeFile('/mnt/t/unsafe', 'a', { mode: 0o4666 });
  return { kernel, cmd, ok, link };
}

test('link destination lookup and mount errors precede protected_hardlinks', async (t) => {
  const { ok, link } = await setup(t);
  await ok(['mkdir', '/mnt/t/private']);
  await ok(['chmod', '0700', '/mnt/t/private']);
  await ok(['touch', '/mnt/t/taken']);
  for (const [dest, errno] of [
    ['/mnt/t/missing/link', 'ENOENT'],
    ['/mnt/t/taken', 'EEXIST'],
    ['/mnt/t/taken/link', 'ENOTDIR'],
    ['/mnt/t/private/link', 'EACCES'],
    ['/tmp/cross', 'EXDEV'],
    ['/mnt/t/not-created', 'EPERM'],
  ])
    await link('/mnt/t/unsafe', dest, errno);
});

test('protected_hardlinks distinguishes a followed source from linking the symlink itself', async (t) => {
  const { kernel, ok, cmd, link } = await setup(t);
  await ok(['ln', '-s', '/mnt/t/unsafe', '/mnt/t/bob-link'], 'bob');
  await ok(['ln', '-s', '/mnt/t/unsafe', '/mnt/t/root-link']);
  for (const f of ['package.json', 'bin/linktest.wasm'])
    await kernel.writeFile(
      '/node_modules/linktest/' + f,
      await readFile(new URL('fixtures/linktest/' + f, import.meta.url))
    );
  const followed = await cmd(['linktest', '/mnt/t/bob-link', '/mnt/t/followed'], 'bob');
  assert.equal(followed.status, 1);
  assert.match(followed.stdout, /Operation not permitted/i);
  await link('/mnt/t/root-link', '/mnt/t/stolen', 'EPERM');
  await link('/mnt/t/bob-link', '/mnt/t/alias', 'ok');
  assert.equal((await cmd(['readlink', '/mnt/t/alias'])).stdout, '/mnt/t/unsafe\n');
  await ok(['mkfifo', '/mnt/t/mine'], 'bob');
  await link('/mnt/t/mine', '/mnt/t/myfifo', 'ok');
  await ok(['touch', '/mnt/t/mine2'], 'bob');
  await ok(['chmod', '4666', '/mnt/t/mine2'], 'bob');
  await link('/mnt/t/mine2', '/mnt/t/myfile', 'ok');
});

test('replacement between checked driver dispatch and insertion does not publish a hard link', async (t) => {
  const { port1, port2 } = new MessageChannel();
  t.after(() => {
    port1.close();
    port2.close();
  });
  const fs = tmpfs();
  const enter = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const options = { write: true, create: true, exclusive: true, truncate: false };
  serveFilesystem(
    port2,
    {
      ...fs,
      async link(...args) {
        enter.resolve();
        await resume.promise;
        return fs.link(...args);
      },
    },
    { links: true, owners: true }
  );
  const conn = await DriverConnection.open(port1, { options: {} });
  await fs.release(await fs.open('/source', options));
  const expected = await fs.getattr('/source');
  const pending = conn.call({ op: 'link', from: '/source', to: '/dest', expected });
  await Promise.race([enter.promise, pending.then(() => assert.fail('no link dispatch'))]);
  try {
    await fs.rename('/source', '/old');
    await fs.release(await fs.open('/source', options));
  } finally {
    resume.resolve();
  }
  await assert.rejects(pending, { code: 'ESTALE' });
  await assert.rejects(fs.getattr('/dest'), { code: 'ENOENT' });
  assert.equal((await fs.getattr('/source')).nlink, 1);
});
