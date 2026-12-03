import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());
const program = `export default async ctx=>{const [,op,p]=ctx.argv;try{if(op==='link')await ctx.fs.symlink('missing',p);else if(op==='dir')await ctx.fs.mkdir(p,{recursive:false});else if(op==='file')await(await ctx.open(p,{create:true,exclusive:true,write:true})).close();else{const st=await ctx.fs.lstat(p);await ctx.write(1,st.isSymbolicLink?'link':st.isDirectory?'dir':'file');return;}await ctx.write(1,'ok');}catch(e){await ctx.write(1,e.code);}}`;

test('two OPFS kernels agree on the sole winner of a symlink and an exclusive create', async (t) => {
  const { page } = await booted(chrome, t, { worker: '/link-claim/worker.js?id=link' });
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
  await page.evaluate(() =>
    window.secondKernel({ worker: new URL('/link-claim/worker.js?id=peer', location.href) }, 'peer')
  );
  t.after(() => page.evaluate(() => window.peer.terminate()).catch(() => {}));
  await page.evaluate(async () => {
    const r = await window.peer.run(['link-claim', 'stat', '/tmp'], { cwd: '/' });
    if (r.status !== 0) throw Error(r.stderr);
  });
  for (const kind of ['file', 'dir']) {
    const result = await page.evaluate(async (k) => {
      const at = '/tmp/link-claim-' + k,
        channel = new BroadcastChannel('slicc-link-claim-test');
      const held = Promise.withResolvers(),
        queued = Promise.withResolvers();
      channel.onmessage = ({ data }) => {
        if (data.at === at) {
          if (data.phase === 'held') held.resolve();
          if (data.phase === 'queued') queued.resolve();
        }
      };
      const run = (kernel, op) => kernel.run(['link-claim', op, at], { cwd: '/' });
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('missing create-gate event: ' + at)), 20000);
      });
      try {
        const link = run(window.kernel, 'link');
        await Promise.race([held.promise, timeout]);
        const create = run(window.peer, k);
        await Promise.race([queued.promise, timeout]);
        channel.postMessage(at);
        return [await link, await create, await run(window.kernel, 'stat')];
      } finally {
        clearTimeout(timer);
        channel.postMessage(at);
        channel.close();
      }
    }, kind);
    for (const r of result) assert.equal(r.status, 0, r.stderr);
    const [link, create, st] = result.map((r) => r.stdout);
    assert.deepEqual([link, create, st], ['ok', 'EEXIST', 'link']);
  }
});
