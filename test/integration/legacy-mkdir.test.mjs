import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel } from '../../dist/node.js';
import { hostfsProxy } from './hostfs-proxy.mjs';

async function guest(t, options = {}) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  await kernel.writeFile('/mnt/v/.keep', '');
  await kernel.writeFile(
    '/node_modules/mkdir-test/package.json',
    JSON.stringify({ slicc: { commands: { 'mkdir-test': { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(
    '/node_modules/mkdir-test/main.mjs',
    "export default async ctx=>{try{await ctx.fs.mkdir(ctx.argv[1]);await ctx.write(1,'ok');}catch(e){await ctx.write(1,e.code);}}"
  );
  return {
    kernel,
    make: async (path, want) => {
      const r = await kernel.run(['mkdir-test', path], { cwd: '/' });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, want);
    },
  };
}

for (const users of ['enforce', 'report'])
  test(`hostfs recursive create distinguishes report from enforced permissions (users: ${users})`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'slicc-hostfs-mkdir-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const proxy = await hostfsProxy({ folders: { project: dir } });
    t.after(() => proxy.close());
    await chmod(dir, 0o775);
    await mkdir(join(dir, 'shared'));
    await chmod(join(dir, 'shared'), 0o777);
    const { kernel, make } = await guest(t, {
      users,
      hostfs: async (source, { readonly }) => proxy.grant(source, readonly),
    });
    await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/v' });
    await make('/mnt/v/a/b', 'ok');
    assert.ok((await stat(join(dir, 'a', 'b'))).isDirectory());
    await make('/mnt/v/shared/new', users === 'report' ? 'ok' : 'EACCES');
    if (users === 'report') assert.ok((await stat(join(dir, 'shared', 'new'))).isDirectory());
    else await assert.rejects(stat(join(dir, 'shared', 'new')), { code: 'ENOENT' });
  });

test('a deep legacy mkdir checks each prefix once, and a separate request checks the root again', async (t) => {
  const { kernel, make } = await guest(t);
  const dirs = new Set(['/']);
  let roots = 0;
  const handlers = {
    getattr: async (path) => {
      if (path === '/') roots++;
      if (!dirs.has(path)) throw Object.assign(Error(path), { code: 'ENOENT' });
      return { kind: 'directory', mode: 0o755, size: 0, mtime: 0 };
    },
    mkdir: async (path) => {
      dirs.add(path);
    },
  };
  await kernel.mount(
    inProcessMount(
      { type: 'counted', source: 'none', target: '/mnt/v' },
      { handlers, capabilities: { attrTtl: 60000 } }
    )
  );
  const path = Array.from({ length: 12 }, (_, i) => 'd' + i).join('/');
  const before = roots;
  await make('/mnt/v/' + path, 'ok');
  assert.ok(dirs.has('/' + path));
  assert.ok(roots - before <= 3, 'mount root getattr count: ' + (roots - before));
  const first = roots;
  await make('/mnt/v/other', 'ok');
  assert.ok(roots > first);
});

test('mkdir -p recognizes a synthetic command directory but cannot create beneath its missing backing directory', async (t) => {
  const { kernel, make } = await guest(t);
  const usr = await kernel.root.getDirectoryHandle('usr', { create: true });
  await assert.rejects(usr.getDirectoryHandle('bin'), { name: 'NotFoundError' });
  await make('/usr/bin', 'ok');
  await make('/usr/bin/not-a-command/leaf', 'ENOENT');
  await assert.rejects(usr.getDirectoryHandle('bin'), { name: 'NotFoundError' });
});

test('tmpfs uses checked mkdir even when the containing directory is shared', async (t) => {
  const { kernel, make } = await guest(t);
  await kernel.mount({ type: 'tmpfs', source: 'none', target: '/mnt/v' });
  await kernel.chmod('/mnt/v', 0o777);
  await make('/mnt/v/shared/created', 'ok');
  await make('/mnt/v/shared/created', 'ok');
});

for (const users of ['enforce', 'report'])
  test(`Workspace recursive create distinguishes report from enforced permissions (users: ${users})`, async (t) => {
    const { nodeStorage, Workspace, workspaceDriver } = await import('./cf/computer-harness.mjs');
    const storage = nodeStorage(),
      ws = new Workspace({ storage });
    await ws.ready();
    t.after(async () => {
      await ws.close();
      storage.close();
    });
    const driver = workspaceDriver(ws.fs, { root: '/workspace' });
    const { kernel, make } = await guest(t, { users });
    await kernel.mount(
      inProcessMount(
        { type: 'workspace', source: 'workspace:/workspace', target: '/mnt/v' },
        { handlers: driver, capabilities: driver.capabilities }
      )
    );
    await make('/mnt/v/a/b', 'ok');
    assert.equal((await ws.fs.stat('/workspace/a/b')).isDirectory, true);
    await ws.fs.mkdir('/workspace/shared');
    await ws.fs.chmod('/workspace/shared', 0o777);
    await make('/mnt/v/shared/new', users === 'report' ? 'ok' : 'EACCES');
    if (users === 'report') assert.ok((await ws.fs.lstat('/workspace/shared/new')).isDirectory);
    else await assert.rejects(ws.fs.lstat('/workspace/shared/new'), { code: 'ENOENT' });
  });
