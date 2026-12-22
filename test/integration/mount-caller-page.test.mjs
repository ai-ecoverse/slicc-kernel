import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

test('processMounts on the page gets the calling process through the worker', async (t) => {
  const { page } = await booted(chrome, t);
  const got = await page.evaluate(async () => {
    const { attachKernel } = await import('/dist/index.js');
    const asked = [];
    const processMounts = (req) => {
      asked.push(req);
      return false;
    };
    await window.secondKernel({ users: 'enforce', processMounts }, 'asked');
    await window.asked.users.add({ name: 'worker' });
    const worker = (await window.asked.users.list()).find(({ name }) => name === 'worker');
    const port = await window.asked.connect({ user: 'worker', tag: 'synthetic-tag' });
    const client = await attachKernel(port);
    const script = "echo $$; exec mounttest mount none /tmp tmpfs 0 ''";
    const { stdout } = await client.run(['bash', '-c', script], { cwd: '/tmp' });
    client.close();
    return { worker, asked, pid: Number(stdout) };
  });
  const { uid, gid, groups } = got.worker;
  const [{ caller, ...req }] = got.asked;
  assert.equal(got.asked.length, 1);
  assert.deepEqual([req.op, req.pid, req.target], ['mount', got.pid, '/tmp']);
  assert.deepEqual(caller, {
    pid: got.pid,
    ppid: caller.ppid,
    uid,
    gid,
    user: 'worker',
    groups,
    users: 'enforce',
    tag: 'synthetic-tag',
  });
});
