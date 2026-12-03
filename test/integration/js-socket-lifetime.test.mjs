import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const program = `export default async function main(ctx) {
  const result = async work => work.then(() => 'ok', error => error.code);
  const [fd, peer] = await ctx.socketpair();
  const first = await ctx.net.adopt(fd);
  const pending = result(first.readable.getReader().read());
  await ctx.close(fd);
  const [next, sink] = await ctx.socketpair();
  const replacement = await ctx.net.adopt(next);
  const stale = [await pending, await result(first.writable.getWriter().write(Uint8Array.of(1))),
    await result(first.reset()), await result(first.close())];
  await replacement.writable.getWriter().write(Uint8Array.of(2));
  const received = await ctx.read(sink, 8);
  await replacement.close();
  await ctx.close(sink);
  await ctx.close(peer);
  await ctx.write(1, JSON.stringify({ reused: fd === next, stale, received: [...received] }));
}`;

async function install(t, source) {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await kernel.writeFile(
    '/node_modules/lifetime/package.json',
    JSON.stringify({
      name: 'lifetime',
      slicc: { commands: { lifetime: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/lifetime/main.mjs', source);
  return kernel;
}

test('socketpair wrappers keep their original endpoint across descriptor reuse', async (t) => {
  const kernel = await install(t, program);
  const result = await kernel.run(['lifetime'], { cwd: '/' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    reused: true,
    stale: Array(4).fill('EBADF'),
    received: [2],
  });
});

const cleanup = `export default async function main(ctx) {
  const [fd, peer] = await ctx.socketpair();
  const conn = await ctx.net.adopt(fd);
  const writer = conn.writable.getWriter();
  const order = ctx.argv[1];
  if (order === 'connection') await conn.close();
  if (order === 'descriptor') await ctx.close(fd);
  const result = async work => work.then(() => 'ok', e => e.code);
  const closed = await result(writer.close());
  const cancelled = await result(conn.readable.cancel());
  if (order === 'streams') await conn.close();
  await ctx.close(peer);
  await ctx.write(1, JSON.stringify([closed, cancelled]));
}`;

test('stream cleanup after explicit connection close needs no descriptor lookup', async (t) => {
  const kernel = await install(t, cleanup);
  let shutdowns = 0;
  setTestSyscallHook(({ op }) => {
    if (op === 'sock-shutdown') shutdowns++;
  });
  t.after(() => setTestSyscallHook(undefined));
  for (const [order, outcome, calls] of [
    ['streams', 'ok', 2],
    ['connection', 'ok', 0],
    ['descriptor', 'EBADF', 2],
  ]) {
    shutdowns = 0;
    const r = await kernel.run(['lifetime', order], { cwd: '/' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [outcome, outcome], order);
    assert.equal(shutdowns, calls, order);
  }
});
