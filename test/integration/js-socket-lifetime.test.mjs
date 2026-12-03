import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';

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

test('socketpair wrappers keep their original endpoint across descriptor reuse', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await kernel.writeFile(
    '/node_modules/lifetime/package.json',
    JSON.stringify({
      name: 'lifetime',
      slicc: { commands: { lifetime: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/lifetime/main.mjs', program);
  const result = await kernel.run(['lifetime'], { cwd: '/' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    reused: true,
    stale: Array(4).fill('EBADF'),
    received: [2],
  });
});
