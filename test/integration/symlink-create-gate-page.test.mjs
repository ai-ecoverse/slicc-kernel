import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());
const program = `export default async ctx=>{const [,op,p]=ctx.argv;try{if(op==='link')await ctx.fs.symlink('missing',p);else if(op==='dir')await ctx.fs.mkdir(p,{recursive:false});else if(op==='file')await(await ctx.open(p,{create:true,exclusive:true,write:true})).close();else{const st=await ctx.fs.lstat(p);await ctx.write(1,st.isSymbolicLink?'link':st.isDirectory?'dir':'file');return;}await ctx.write(1,'ok');}catch(e){await ctx.write(1,e.code);}}`;

test('two OPFS kernels agree on the sole winner of a symlink and an exclusive create', async (t) => {
  const { page } = await booted(chrome, t);
  await page.evaluate(async (source) => {
    const path = 'node_modules/link-claim';
    await window.opfs.write(
      path + '/package.json',
      JSON.stringify({ slicc: { commands: { 'link-claim': { abi: 'js', module: 'main.mjs' } } } })
    );
    await window.opfs.write(path + '/main.mjs', source);
    const { postFsNotice } = await import('/dist/meta.js');
    postFsNotice({ trees: ['/' + path] });
  }, program);
  await page.evaluate(() => window.secondKernel({}, 'peer'));
  t.after(() => page.evaluate(() => window.peer.terminate()).catch(() => {}));
  for (const kind of ['file', 'dir']) {
    const result = await page.evaluate(async (k) => {
      const run = (kernel, op) =>
        kernel.run(['link-claim', op, '/tmp/link-claim-' + k], { cwd: '/' });
      const [link, create] = await Promise.all([run(window.kernel, 'link'), run(window.peer, k)]);
      return [link, create, await run(link.stdout === 'ok' ? window.kernel : window.peer, 'stat')];
    }, kind);
    for (const r of result) assert.equal(r.status, 0, r.stderr);
    const [link, create, st] = result.map((r) => r.stdout);
    assert.deepEqual([link, create].sort(), ['EEXIST', 'ok']);
    assert.equal(st, link === 'ok' ? 'link' : kind);
  }
});
