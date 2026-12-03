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
    "export default async ctx=>{try{await ctx.fs.mkdir(ctx.argv[1],{recursive:ctx.argv[2]!=='single'});await ctx.write(1,'ok');}catch(e){await ctx.write(1,e.code);}}"
  );
  return {
    kernel,
    make: async (path, want, recursive = true) => {
      const r = await kernel.run(['mkdir-test', path, recursive ? 'parents' : 'single'], {
        cwd: '/',
      });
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
    await mkdir(join(dir, 'sticky'));
    await chmod(join(dir, 'sticky'), 0o1777);
    for (const name of ['shared', 'sticky']) {
      await make('/mnt/v/' + name + '/one', 'ok', false);
      await make('/mnt/v/' + name + '/two', 'ok');
      assert.ok((await stat(join(dir, name, 'one'))).isDirectory());
      for (const [child, recursive] of [
        ['plain', false],
        ['recursive', true],
      ]) {
        await make(
          '/mnt/v/' + name + '/one/' + child,
          users === 'report' ? 'ok' : 'EACCES',
          recursive
        );
        if (users === 'report')
          assert.ok((await stat(join(dir, name, 'one', child))).isDirectory());
        else await assert.rejects(stat(join(dir, name, 'one', child)), { code: 'ENOENT' });
      }
    }
  });

test('a shared legacy mount root can receive an entry, but cannot be a private ancestor', async (t) => {
  const { kernel, make } = await guest(t);
  const dirs = new Set(['/']);
  const handlers = {
    getattr: async (p) => {
      if (!dirs.has(p)) throw Object.assign(Error(p), { code: 'ENOENT' });
      return { kind: 'directory', mtime: 0, size: 0, mode: p === '/' ? 0o777 : 0o755 };
    },
    mkdir: async (p) => {
      dirs.add(p);
    },
  };
  await kernel.mount(
    inProcessMount(
      { type: 'shared', source: 'none', target: '/mnt/v' },
      { handlers, capabilities: { attrTtl: 0 } }
    )
  );
  await make('/mnt/v/a', 'ok', false);
  await make('/mnt/v/a/plain', 'EACCES', false);
  await make('/mnt/v/b/deep', 'EACCES');
  assert.deepEqual([...dirs].sort(), ['/', '/a', '/b']);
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

test('plain mkdir reuses stable ancestor attributes until a permission change or driver notice', async (t) => {
  const { kernel, make } = await guest(t);
  const nodes = new Map(
    ['/', '/a', '/a/b', '/a/b/c'].map((p, i) => [
      p,
      { kind: 'directory', mode: 0o755, mtime: 0, size: 0, ino: i + 1 },
    ])
  );
  let ino = 4;
  const stats = new Map();
  let driver;
  const handlers = {
    getattr: async (p) => {
      stats.set(p, (stats.get(p) ?? 0) + 1);
      if (!nodes.has(p)) throw Object.assign(Error(p), { code: 'ENOENT' });
      return { ...nodes.get(p) };
    },
    mkdir: async (p) => {
      nodes.set(p, { ...nodes.get('/'), ino: ++ino });
    },
    setattr: async (p, change) => {
      Object.assign(nodes.get(p), change);
    },
  };
  await kernel.mount(
    inProcessMount(
      { type: 'stable', source: 'none', target: '/mnt/v' },
      {
        handlers,
        capabilities: { attrTtl: 60000, chmod: true },
        served: (s) => {
          driver = s;
        },
      }
    )
  );
  const at = '/mnt/v/a/b/c/',
    counts = () => ['/', '/a', '/a/b', '/a/b/c'].map((p) => stats.get(p));
  await make(at + 'first', 'ok', false);
  const initial = counts();
  for (const n of ['second', 'third', 'fourth']) await make(at + n, 'ok', false);
  assert.deepEqual(counts(), initial);
  await kernel.chmod('/mnt/v/a', 0o777);
  await make(at + 'denied', 'EACCES', false);
  assert.ok(!nodes.has('/a/b/c/denied'));
  nodes.set('/a', { ...nodes.get('/a'), ino: ++ino, mode: 0o755 });
  driver.invalidate(['/a']);
  await make(at + 'restored', 'ok', false);
  assert.ok(stats.get('/a') > initial[1]);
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
    await make('/mnt/v/shared/new', 'ok', false);
    assert.ok((await ws.fs.stat('/workspace/shared/new')).isDirectory);
    await make('/mnt/v/shared/new/deep', users === 'report' ? 'ok' : 'EACCES');
    if (users === 'report') assert.ok((await ws.fs.stat('/workspace/shared/new/deep')).isDirectory);
    else await assert.rejects(ws.fs.lstat('/workspace/shared/new/deep'), { code: 'ENOENT' });
  });
