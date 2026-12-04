import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FdTable, OpenFile } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { KernelSocket, LoopbackNet } from '../../src/kernel/socket.ts';
import { createContext } from '../../src/process/js/js-context.ts';
import { callError } from '../../src/process/js/js-kernel.ts';

function fixture(t) {
  const fds = new FdTable();
  const net = new LoopbackNet();
  const proc = new WasmProcess(1, fds, { fs: {}, net });
  const raw = (req, signal) => proc.syscall(req, signal);
  const call = async (req, signal) => {
    const result = await raw(req, signal);
    if (!result.ok) throw callError(result, req.op);
    return result;
  };
  const kernel = { raw, call, blocking: call, json: async (req) => (await call(req)).json };
  const { ctx } = createContext({
    kernel,
    argv: [],
    env: {},
    cwd: '/',
    pid: 1,
    ppid: 0,
    exit() {},
    thread: {},
  });
  const pair = () =>
    KernelSocket.pair(net, 'inet').map((socket) => fds.install(new OpenFile(socket), 3));
  t.after(() => fds.closeAll());
  return { fds, net, ctx, pair };
}

function registration(fds, fd) {
  const ready = Promise.withResolvers();
  const onRemove = fds.onRemove.bind(fds);
  fds.onRemove = (n, wake) => {
    const unsubscribe = onRemove(n, wake);
    if (n === fd) ready.resolve();
    return unsubscribe;
  };
  return ready.promise;
}

for (const same of [true, false]) {
  test(`a pending read follows the kernel file, not a dup2 that ${same ? 'preserves' : 'replaces'} it`, {
    timeout: 3000,
  }, async (t) => {
    const { fds, ctx, pair } = fixture(t);
    const [fd, peer] = pair();
    const duplicate = fds.dup(fd, 3);
    const original = await ctx.net.adopt(fd);
    const alias = await ctx.net.adopt(duplicate);
    const waiting = registration(fds, fd);
    const read = original.readable.getReader().read();
    await waiting;
    if (same) {
      let removals = 0;
      const off = fds.onRemove(fd, () => removals++);
      fds.dup2(duplicate, fd);
      assert.equal(removals, 0);
      off();
      await ctx.write(peer, Uint8Array.of(1));
      assert.deepEqual((await read).value, Uint8Array.of(1));
      await original.close();
    } else {
      const [other, sink] = pair();
      const retired = assert.rejects(read, { code: 'EBADF' });
      fds.dup2(other, fd);
      await retired;
      await assert.rejects(original.close(), { code: 'EBADF' });
      const replacement = await ctx.net.adopt(fd);
      await replacement.writable.getWriter().write(Uint8Array.of(9));
      assert.deepEqual(await ctx.read(sink, 1), Uint8Array.of(9));
      await replacement.close();
    }
    await alias.writable.getWriter().write(Uint8Array.of(2));
    assert.deepEqual(await ctx.read(peer, 1), Uint8Array.of(2));
    await alias.close();
  });
}

test('a retired listener iterator stops with EBADF; the duplicate listener keeps accepting', {
  timeout: 3000,
}, async (t) => {
  const { fds, ctx, net } = fixture(t);
  const listener = await ctx.net.listen();
  const fd = listener.fd;
  const alias = await ctx.net.adopt(fds.dup(fd, 3));
  const registered = registration(fds, fd);
  const iterator = listener[Symbol.asyncIterator]();
  const failed = assert.rejects(iterator.next(), { code: 'EBADF' });
  await registered;
  await fds.close(fd);
  const replacement = await ctx.net.listen();
  assert.equal(replacement.fd, fd);
  await failed;
  assert.ok((await iterator.next()).done);
  await assert.rejects(listener.close(), { code: 'EBADF' });
  for (const current of [alias, replacement]) {
    const [endpoint, peer] = KernelSocket.pair(net, 'inet');
    t.after(() => peer.close());
    assert.ok(fds.get(current.fd).file.offer(endpoint));
    const conn = await current.accept();
    await conn.close();
    await current.close();
  }
});

test('late repeated unsubscribe cannot detach a new removal watcher on a reused fd', async () => {
  const fds = new FdTable();
  const socket = () => new OpenFile(new LoopbackNet().socket('inet'));
  const fd = fds.install(socket(), 3);
  let original = 0,
    replacement = 0;
  const old = fds.onRemove(fd, () => original++);
  await fds.close(fd);
  old();
  assert.equal(fds.install(socket(), 3), fd);
  const fresh = fds.onRemove(fd, () => replacement++);
  old();
  await fds.close(fd);
  fresh();
  assert.deepEqual([original, replacement], [1, 1]);
});
