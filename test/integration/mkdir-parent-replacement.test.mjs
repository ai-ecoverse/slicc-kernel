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
    else await ctx.fs.mkdir(path);
    await ctx.write(1,'ok');
  }catch(e){await ctx.write(1,e.code);}
}`;

for (const type of ['tmpfs', 'fsa'])
  test(`a stale ${type} directory attribute cannot create a child in its replacement`, async (t) => {
    const kernel = await createNodeKernel();
    t.after(() => kernel.terminate());
    await kernel.writeFile('/mnt/v/.keep', '');
    await kernel.writeFile(
      '/node_modules/dir-op/package.json',
      JSON.stringify({ slicc: { commands: { 'dir-op': { abi: 'js', module: 'main.mjs' } } } })
    );
    await kernel.writeFile('/node_modules/dir-op/main.mjs', program);
    const driver = type === 'tmpfs' ? tmpfs() : kernelFsHandlers(new OpfsFs(memoryRoot()));
    let saved,
      stale = false;
    await kernel.mount(
      inProcessMount(
        { type: 'checked-' + type, source: 'none', target: '/mnt/v' },
        {
          capabilities: {
            ...(type === 'fsa' ? FSA_CAPABILITIES : { checkedMkdir: true, owners: true }),
            attrTtl: 0,
            entryTtl: 0,
          },
          handlers: {
            ...driver,
            async getattr(path) {
              const attr = await driver.getattr(path);
              if (path !== '/p') return attr;
              saved ??= attr;
              return stale ? saved : attr;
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
    assert.equal(await op('mkdir', 'p/seed'), 'ok');
    assert.ok(saved);
    assert.equal(await op('replace', 'p'), 'ok');
    stale = true;
    assert.equal(await op('mkdir', 'p/child'), 'ESTALE');
    stale = false;
    assert.equal(await op('list', 'p'), '[]');
    assert.equal(await op('list', 'p-old'), '["seed"]');
    assert.equal(await op('mkdir', 'p/child'), 'ok');
    assert.equal(await op('list', 'p'), '["child"]');
  });
