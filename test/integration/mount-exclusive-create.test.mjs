import assert from 'node:assert/strict';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { kernelFsHandlers } from '../../src/mount/fsa.ts';
import { inProcessMount } from '../../src/mount/in-process.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

async function probe(t, run, body) {
  const kernel = await createNodeKernel();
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
  const mount = async (name, handlers, options = {}) => {
    await kernel.root.getDirectoryHandle(name, { create: true });
    return kernel.mount(
      inProcessMount({ type: 'test', source: 'none', target: '/' + name, options }, { handlers })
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
