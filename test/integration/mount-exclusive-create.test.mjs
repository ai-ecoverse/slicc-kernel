import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { inProcessMount } from '../../src/mount/in-process.ts';
import mockS3 from './fixtures/mock-s3/driver.mjs';

test('the mock S3 driver publishes empty exclusive creates and rejects a conflicting PUT', async () => {
  let present = false;
  const verbs = [];
  const { handlers } = mockS3({
    fetch: async (req) => {
      verbs.push(req.method);
      assert.deepEqual(req.headers, [['If-None-Match', '*']]);
      const status = present ? 412 : 200;
      present = true;
      return { status, body: [] };
    },
  });
  handlers.mount({ source: 'https://mock-s3.test/bucket' });
  const flags = { create: true, write: true, exclusive: true, truncate: false };
  const fh = await handlers.open('/leaf', flags);
  assert.equal(present, true);
  await handlers.release(fh);
  await assert.rejects(handlers.open('/leaf', flags), { code: 'EEXIST' });
  assert.deepEqual(verbs, ['PUT', 'PUT']);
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
