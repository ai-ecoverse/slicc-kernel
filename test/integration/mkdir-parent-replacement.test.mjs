import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { FSA_CAPABILITIES, kernelFsHandlers } from '../../src/mount/fsa.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';

const program = `export default async function main(ctx){
  const [,op,path]=ctx.argv;
  try {
    if(op==='replace'){await ctx.fs.rename(path,path+'-old');await ctx.fs.mkdir(path);}
    else if(op==='list'){await ctx.write(1,JSON.stringify((await ctx.fs.readdir(path)).sort()));return;}
    else if(op==='scan'){for(const name of await ctx.fs.readdir(path))await ctx.fs.stat(path+'/'+name);}
    else if(op==='single')await ctx.fs.mkdir(path,{recursive:false});
    else if(op==='file')await (await ctx.open(path,{create:true,exclusive:true,write:true})).close();
    else if(op==='link')await ctx.fs.symlink('destination',path);
    else if(op==='readlink'){await ctx.write(1,await ctx.fs.readlink(path));return;}
    else await ctx.fs.mkdir(path);
    await ctx.write(1,'ok');
  }catch(e){await ctx.write(1,e.code);}
}`;

async function mounted(t, type, medium = memoryRoot()) {
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  await kernel.writeFile('/mnt/v/.keep', '');
  await kernel.writeFile(
    '/node_modules/dir-op/package.json',
    JSON.stringify({ slicc: { commands: { 'dir-op': { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/dir-op/main.mjs', program);
  const driver = type === 'tmpfs' ? tmpfs() : kernelFsHandlers(new OpfsFs(medium));
  let saved,
    stale = false;
  await kernel.mount(
    inProcessMount(
      { type: 'checked-' + type, source: 'none', target: '/mnt/v' },
      {
        capabilities: {
          ...(type === 'fsa'
            ? FSA_CAPABILITIES
            : { checkedMkdir: true, checkedCreate: true, owners: true }),
          symlinks: true,
          checkedSymlink: true,
          attrTtl: 0,
          entryTtl: 0,
        },
        handlers: {
          ...driver,
          async getattr(path) {
            if (path === '/p' && stale) return saved;
            const attr = await driver.getattr(path);
            if (path === '/p') saved ??= attr;
            return attr;
          },
        },
      }
    )
  );
  const op = async (action, path) => {
    const r = await kernel.run(['dir-op', action, '/mnt/v/' + path], { cwd: '/' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  return {
    op,
    useSnapshot(on) {
      assert.ok(saved);
      stale = on;
    },
  };
}

for (const type of ['tmpfs', 'fsa'])
  test(`a stale ${type} directory attribute cannot create a child in its replacement`, async (t) => {
    const { op, useSnapshot } = await mounted(t, type);
    assert.equal(await op('mkdir', 'p/seed'), 'ok');
    assert.equal(await op('replace', 'p'), 'ok');
    useSnapshot(true);
    assert.equal(await op('mkdir', 'p/child'), 'ESTALE');
    assert.equal(await op('single', 'p/plain'), 'ESTALE');
    assert.equal(await op('file', 'p/new-file'), 'ESTALE');
    assert.equal(await op('link', 'p/new-link'), 'ESTALE');
    useSnapshot(false);
    assert.equal(await op('list', 'p'), '[]');
    assert.equal(await op('list', 'p-old'), '["seed"]');
    assert.equal(await op('mkdir', 'p/child'), 'ok');
    assert.equal(await op('file', 'p/new-file'), 'ok');
    assert.equal(await op('link', 'p/new-link'), 'ok');
    assert.equal(await op('readlink', 'p/new-link'), 'destination');
    assert.equal(await op('list', 'p'), '["child","new-file","new-link"]');
  });

test('an FSA parent attribute still works after 4096 unrelated directory lookups', async (t) => {
  const medium = memoryRoot(),
    bulk = await medium.getDirectoryHandle('bulk', { create: true });
  for (let i = 0; i < 4096; i++) await bulk.getDirectoryHandle('d' + i, { create: true });
  const { op, useSnapshot } = await mounted(t, 'fsa', medium);
  assert.equal(await op('mkdir', 'p/seed'), 'ok');
  useSnapshot(true);
  assert.equal(await op('scan', 'bulk'), 'ok');
  assert.equal(await op('mkdir', 'p/after'), 'ok');
  assert.equal(await op('list', 'p'), '["after","seed"]');
});
