import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { kernelFsHandlers } from '../../src/mount/fsa.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';

async function probe(t, run, body, options = {}) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  const wabt = await wabtInit();
  const mod = wabt.parseWat(
    'probe.wat',
    '(module (import "probe" "run" (func $run)) (memory (export "memory") 1) (func (export "_start") (call $run)))'
  );
  await kernel.writeFile('/node_modules/probe/main.wasm', mod.toBinary({}).buffer);
  mod.destroy();
  await kernel.writeFile(
    '/node_modules/probe/package.json',
    JSON.stringify({
      slicc: { abi: 'wasi', commands: { probe: { wasm: 'main.wasm', imports: 'host.mjs' } } },
    })
  );
  await kernel.writeFile(
    '/node_modules/probe/host.mjs',
    `export function createImports(ctx){return {probe:{run(){const check=(want,op)=>{let got='ok';try{op();}catch(e){got=e.code;}if(got!==want)throw Error('expected '+want+', got '+got);};const create=p=>ctx.fs.create(p,0o600,true);const fifo=p=>ctx.fs.mkfifo(p,0o600);const copy=(s,d)=>ctx.fs.copy(s,d,0o600,true); ${body} }}}}`
  );
  const mount = async (name, handlers, options = {}, capabilities = {}) => {
    await kernel.root.getDirectoryHandle(name, { create: true });
    return kernel.mount(
      inProcessMount(
        { type: 'test', source: 'none', target: '/' + name, options },
        { handlers, capabilities }
      )
    );
  };
  await run(mount, kernel);
  const r = await kernel.run(['probe']);
  assert.equal(r.status, 0, r.stderr);
}

test('existing names precede readonly and missing capabilities, even on drivers ignoring exclusive', async (t) => {
  const opened = [];
  const handlers = {
    getattr: async (p) => {
      if (p === '/') return { kind: 'directory', size: 0, mtime: 0 };
      if (p === '/file') return { kind: 'file', size: 1, mtime: 0, mode: 0o640 };
      throw Object.assign(Error('missing'), { code: 'ENOENT' });
    },
    readdir: async () => [],
    open: async (p, f) => {
      if (f.write) opened.push(p);
      return 1;
    },
    read: async () => Uint8Array.of(1),
    release: async () => {},
  };
  await probe(
    t,
    async (mount) => {
      await mount('legacy', handlers);
      await mount('ro', handlers, { ro: '' });
    },
    `check('EEXIST',()=>create('/legacy/file'));check('EEXIST',()=>fifo('/legacy/file'));check('EPERM',()=>fifo('/legacy/new'));check('EEXIST',()=>create('/ro/file'));check('EEXIST',()=>copy('/ro/file','/ro/file'));check('EROFS',()=>create('/ro/new'));`
  );
  assert.deepEqual(opened, []);
});

test('exclusive file, ordinary bridge create and FIFO requests carry the authorized directory identity to the driver', async (t) => {
  const entries = new Map([
      ['/', { kind: 'directory', ino: 41, uid: 0, gid: 0, mode: 0o755, mtime: 0, size: 0 }],
    ]),
    checked = [],
    plain = [];
  const error = (code) => Object.assign(Error(code), { code });
  await probe(
    t,
    async (mount, kernel) => {
      await mount(
        'checked',
        {
          getattr: async (p) => {
            if (!entries.has(p)) throw error('ENOENT');
            return entries.get(p);
          },
          readdir: async () => [],
          createChecked: async (p, id, kind, owner) => {
            checked.push([p, id, kind]);
            if (id !== 41 || p === '/stale' || p === '/ordinary-stale') throw error('ESTALE');
            if (entries.has(p)) throw error('EEXIST');
            entries.set(p, {
              kind,
              ino: 41 + checked.length,
              mtime: 0,
              size: 0,
              ...owner,
              mode: (kind === 'file' ? 0o100000 : 0o010000) | (owner?.mode ?? 0o600),
            });
          },
          open: async (p, flags) => {
            if (flags.create || flags.truncate) {
              plain.push(p);
              throw error('EIO');
            }
            return 1;
          },
          read: async () => new Uint8Array(),
          release: async () => {},
          mkfifo: async (p) => {
            plain.push(p);
            throw error('EIO');
          },
        },
        {},
        { owners: true, fifos: true, attrTtl: 0, checkedCreate: true }
      );
      await kernel.writeFile(
        '/node_modules/exclusive-js/package.json',
        JSON.stringify({
          slicc: { commands: { 'exclusive-js': { abi: 'js', module: 'main.mjs' } } },
        })
      );
      await kernel.writeFile(
        '/node_modules/exclusive-js/main.mjs',
        "export default async ctx=>{const flags={write:true,create:true,exclusive:true,mode:0o600};await (await ctx.open('/checked/js',flags)).close();ctx.sync.open('/checked/sync',flags).close();}"
      );
      const r = await kernel.run(['exclusive-js'], { cwd: '/' });
      assert.equal(r.status, 0, r.stderr);
    },
    `check('ok',()=>create('/checked/wasm'));ctx.fs.symlink('/checked/ordinary','/alias-for-ordinary');check('ok',()=>ctx.fs.create('/alias-for-ordinary',0o600,false,false));check('ESTALE',()=>ctx.fs.create('/checked/ordinary-stale',0o600,false,false));check('ok',()=>fifo('/checked/fifo'));check('EEXIST',()=>create('/checked/wasm'));check('ESTALE',()=>create('/checked/stale'));`
  );
  assert.deepEqual(checked, [
    ['/js', 41, 'file'],
    ['/sync', 41, 'file'],
    ['/wasm', 41, 'file'],
    ['/ordinary', 41, 'file'],
    ['/ordinary-stale', 41, 'file'],
    ['/fifo', 41, 'fifo'],
    ['/stale', 41, 'file'],
  ]);
  assert.deepEqual(plain, []);
  assert.ok(!entries.has('/stale'));
  assert.ok(!entries.has('/ordinary-stale'));
});

for (const emscripten of ['glue', 'kernel'])
  test(`exclusive open, missing O_RDONLY|O_CREAT and mkfifo use checked creation in Emscripten (${emscripten})`, async (t) => {
    const kernel = await createNodeKernel({ emscripten, users: 'enforce' });
    t.after(() => kernel.terminate());
    const fixture = new URL('fixtures/fdtail/', import.meta.url);
    for (const file of ['package.json', 'bin/fdtail', 'bin/fdtail.wasm'])
      await kernel.writeFile(
        '/node_modules/fdtail/' + file,
        await readFile(new URL(file, fixture))
      );
    await kernel.writeFile('/mnt/v/.keep', '');
    const driver = tmpfs(),
      calls = [];
    const rootId = (await driver.getattr('/')).ino;
    await kernel.mount(
      inProcessMount(
        { type: 'checked-files', source: 'none', target: '/mnt/v' },
        {
          capabilities: {
            checkedCreate: true,
            checkedMkdir: true,
            owners: true,
            fifos: true,
            chmod: true,
            attrTtl: 0,
          },
          handlers: {
            ...driver,
            async createChecked(path, id, kind, owner) {
              calls.push([path, id, kind]);
              return driver.createChecked(path, id, kind, owner);
            },
          },
        }
      )
    );
    const r = await kernel.run(['fdtail', 'umask'], { cwd: '/mnt/v' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '666 777 666\n600 640 600 750 640\n');
    assert.deepEqual(
      calls.filter(([path]) => ['/file', '/fifo', '/ro'].includes(path)),
      [
        ['/fifo', rootId, 'fifo'],
        ['/file', rootId, 'file'],
        ['/ro', rootId, 'file'],
      ]
    );
  });

test('checked file and FIFO creation use one vacancy probe on a standard OPFS directory', async (t) => {
  const probes = [],
    creates = [],
    names = new Set(['file', 'pipe']);
  await probe(
    t,
    async (_mount, kernel) => {
      const dir = await kernel.root.getDirectoryHandle('standard-dir', { create: true });
      Object.defineProperty(dir, 'createExclusiveChild', { value: undefined });
      for (const method of ['getFileHandle', 'getDirectoryHandle']) {
        const original = dir[method].bind(dir);
        t.mock.method(dir, method, (name, options) => {
          if (names.has(name)) {
            if (options?.create) {
              creates.push(name);
              names.delete(name);
            } else probes.push(name);
          }
          return original(name, options);
        });
      }
    },
    `check('ok',()=>create('/standard-dir/file'));check('ok',()=>fifo('/standard-dir/pipe'));`
  );
  assert.deepEqual(creates, ['file', 'pipe']);
  assert.deepEqual(probes, ['file', 'pipe']);
});

test('exclusive creation collides with system and user commands in physically stored bin directories', async (t) => {
  const home = '/home/cone/.local/share/pnpm';
  let root;
  await probe(
    t,
    async (_mount, kernel) => {
      await kernel.users.add({ name: 'cone' });
      root = kernel.root;
      const pkg = home + '/global/5/g/node_modules/local-tool';
      await kernel.writeFile(
        pkg + '/package.json',
        JSON.stringify({
          name: 'local-tool',
          slicc: { commands: { 'local-tool': { abi: 'js', module: 'tool.mjs' } } },
        })
      );
      await kernel.writeFile(pkg + '/tool.mjs', 'export default async()=>0;');
      for (const dir of ['/usr/bin', home + '/bin']) await kernel.writeFile(dir + '/.keep', '');
    },
    `check('EEXIST',()=>create('/usr/bin/probe'));check('EEXIST',()=>create('${home}/bin/local-tool'));check('ok',()=>create('/usr/bin/unlisted'));check('ok',()=>create('${home}/bin/unlisted'));`
  );
  for (const [path, name] of [
    ['/usr/bin', 'probe'],
    [home + '/bin', 'local-tool'],
  ]) {
    let dir = root;
    for (const part of path.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(part);
    await assert.rejects(dir.getFileHandle(name), { name: 'NotFoundError' });
    assert.equal((await dir.getFileHandle('unlisted')).kind, 'file');
  }
});

test('a detached OPFS parent refuses a checked file or FIFO without creating a child', async (t) => {
  let parent;
  await probe(
    t,
    async (_mount, kernel) => {
      await kernel.writeFile('/tmp/held-file-parent/kept', 'kept');
      parent = await (await kernel.root.getDirectoryHandle('tmp')).getDirectoryHandle(
        'held-file-parent'
      );
      const resolve = kernel.root.resolve.bind(kernel.root);
      t.mock.method(kernel.root, 'resolve', (dir) =>
        dir === parent ? Promise.resolve(null) : resolve(dir)
      );
    },
    `check('ESTALE',()=>create('/tmp/held-file-parent/file'));check('ESTALE',()=>fifo('/tmp/held-file-parent/pipe'));`
  );
  assert.deepEqual(await Array.fromAsync(parent.keys()), ['kept']);
});

for (const users of ['enforce', 'report'])
  test(`legacy exclusive and ordinary creates distinguish a shared parent from a shared ancestor (users: ${users})`, async (t) => {
    const entries = new Map([
      ['/', { kind: 'directory', ino: 1, mode: 0o777, size: 0, mtime: 0 }],
      ['/dir', { kind: 'directory', ino: 2, mode: 0o755, size: 0, mtime: 0 }],
    ]);
    const writes = [];
    const make = (p, kind) => {
      writes.push(p);
      entries.set(p, { kind, ino: 2 + writes.length, mode: 0o600, size: 0, mtime: 0 });
    };
    await probe(
      t,
      async (mount) => {
        await mount(
          'legacy',
          {
            getattr: async (p) => {
              if (!entries.has(p)) throw Object.assign(Error(p), { code: 'ENOENT' });
              return entries.get(p);
            },
            readdir: async () => [],
            open: async (p, f) => {
              if (p.endsWith('/ordinary'))
                assert.ok(f.create && f.newEntry && !f.exclusive && !f.truncate);
              else assert.ok(f.create && f.exclusive && !f.truncate);
              make(p, 'file');
              return 1;
            },
            release: async () => {},
            mkfifo: async (p) => make(p, 'fifo'),
          },
          {},
          { checkedMkdir: true, fifos: true, deferredCreate: true, attrTtl: 0 }
        );
      },
      `check('ok',()=>create('/legacy/direct'));check('ok',()=>fifo('/legacy/pipe'));check('ok',()=>ctx.fs.create('/legacy/ordinary',0o600,false,false));check('${users === 'report' ? 'ok' : 'EACCES'}',()=>ctx.fs.create('/legacy/dir/ordinary',0o600,false,false));check('${users === 'report' ? 'ok' : 'EACCES'}',()=>create('/legacy/dir/deep'));check('${users === 'report' ? 'ok' : 'EACCES'}',()=>fifo('/legacy/dir/pipe'));`,
      { users }
    );
    assert.deepEqual(
      writes,
      users === 'report'
        ? ['/direct', '/pipe', '/ordinary', '/dir/ordinary', '/dir/deep', '/dir/pipe']
        : ['/direct', '/pipe', '/ordinary']
    );
  });

test('the FSA adapter creates exclusively or returns ENOTSUP without writing', async (t) => {
  const fs = new OpfsFs(memoryRoot());
  const unsupported = Object.create(fs);
  unsupported.createExclusive = undefined;
  await probe(
    t,
    async (mount) => {
      await mount('fsa', kernelFsHandlers(fs));
      await mount('unsupported', kernelFsHandlers(unsupported));
    },
    `check('ok',()=>create('/fsa/file'));check('EEXIST',()=>create('/fsa/file'));check('ENOTSUP',()=>create('/unsupported/new'));`
  );
  assert.equal(await fs.exists('/file'), true);
  assert.equal(await fs.exists('/new'), false);
});

test('an exclusive create loses to a competing mount entry without changing it', {
  timeout: 60000,
}, async (t) => {
  const k = await createNodeKernel();
  t.after(() => k.terminate());
  await k.root.getDirectoryHandle('drive', { create: true });
  await k.writeFile(
    '/node_modules/newfile/package.json',
    JSON.stringify({ slicc: { commands: { newfile: { abi: 'js', module: 'main.mjs' } } } })
  );
  await k.writeFile(
    '/node_modules/newfile/main.mjs',
    `export default async ctx=>{try{const f=await ctx.open('/drive/file',{create:true,exclusive:true,write:true,mode:0o600});await f.close();await ctx.write(1,'created');}catch(e){await ctx.write(1,e.code);}}`
  );
  const err = (code) => Object.assign(new Error(code), { code });
  const ready = Promise.withResolvers(),
    go = Promise.withResolvers();
  let entry, asked;
  const handlers = {
    getattr: async (p) => {
      if (p === '/') return { kind: 'directory', size: 0, mtime: 0 };
      if (!entry) throw err('ENOENT');
      return { kind: 'file', size: entry.text.length, mode: entry.mode, mtime: 0 };
    },
    readdir: async () => [],
    open: async (p, flags) => {
      asked = flags;
      ready.resolve();
      await go.promise;
      if (entry && flags.exclusive) throw err('EEXIST');
      if (!entry || flags.truncate) entry = { text: '', mode: flags.owner?.mode ?? 0o644 };
      return 1;
    },
    release: async () => {},
  };
  await k.mount(inProcessMount({ type: 'race', source: 'none', target: '/drive' }, { handlers }));
  const running = k.run(['newfile']);
  try {
    await Promise.race([
      ready.promise,
      running.then((r) => {
        throw Error('open never reached the driver: ' + r.stderr + r.stdout);
      }),
    ]);
    entry = { text: 'competing bytes', mode: 0o640 };
  } finally {
    go.resolve();
  }
  const r = await running;
  assert.deepEqual(r, { status: 0, stdout: 'EEXIST', stderr: '' });
  assert.equal(asked.exclusive, true);
  assert.equal(asked.truncate, false);
  assert.deepEqual(entry, { text: 'competing bytes', mode: 0o640 });
});
