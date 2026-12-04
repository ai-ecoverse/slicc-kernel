import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FdTable, fileRef, OpenFile } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { KernelSocket, LoopbackNet } from '../../src/kernel/socket.ts';
import { socketSyscall } from '../../src/kernel/socket-syscalls.ts';
import { createContext } from '../../src/process/js/js-context.ts';
import { callError } from '../../src/process/js/js-kernel.ts';

const address = { family: 'inet', host: '127.0.0.1', port: 10443 };

function setup(t) {
  const fds = new FdTable();
  const net = new LoopbackNet();
  const socket = net.socket('inet');
  const fd = fds.install(new OpenFile(socket), 3);
  const entered = Promise.withResolvers();
  const ready = Promise.withResolvers();
  net.tlsClient = {
    engine: () => {
      entered.resolve();
      return ready.promise;
    },
  };
  const started = socketSyscall(
    { op: 'sock-tls-listen', ...fileRef(fd, socket), addr: address, select: true },
    { fds, net }
  );
  t.after(() => fds.closeAll());
  return { fds, net, socket, fd, entered: entered.promise, ready, started };
}

test('the requested address is reserved during TLS setup and released on failure', async (t) => {
  const { fds, net, socket, fd, entered, ready, started } = setup(t);
  const duplicate = fds.dup(fd, 3);
  await entered;
  const alias = fds.get(duplicate).file;
  assert.equal(alias, socket);
  assert.deepEqual(alias.local, address);
  assert.equal(alias.listening, false);
  assert.throws(() => alias.listen(1), { code: 'EINVAL' });
  assert.throws(() => net.target(address), { code: 'ECONNREFUSED' });
  const next = net.socket('inet');
  t.after(() => next.close());
  assert.throws(() => next.bind(address), { code: 'EADDRINUSE' });
  const failure = assert.rejects(started, { code: 'ENOTSUP' });
  ready.resolve({ serverSessions: false });
  await failure;
  next.bind(address);
  next.listen(1);
  assert.equal(net.target(address), next);
  assert.throws(() => alias.listen(1), { code: 'EINVAL' });
});

test('zero-length reads and peeks respect the pending state without consuming ordinary socket data', async (t) => {
  const { fds, net, socket, entered, ready, started } = setup(t);
  await entered;
  ready.resolve({ serverSessions: true, serverSelect: true });
  await started;
  assert.equal(net.target(address), socket);
  const [endpoint, peer] = KernelSocket.pair(net, 'inet');
  t.after(() => peer.close());
  assert.ok(socket.offer(endpoint));
  const pending = await socket.accept(undefined, true, true);
  const fd = fds.install(new OpenFile(pending), 3);
  const plain = fds.install(new OpenFile(peer), 3);
  const proc = new WasmProcess(1, fds, { net, fs: {} });
  const kernel = {
    raw: (req, signal) => proc.syscall(req, signal),
    blocking: async (req, signal) => {
      const r = await proc.syscall(req, signal);
      if (!r.ok) throw callError(r, req.op);
      return r;
    },
    json: async (req) => (await proc.syscall(req)).json,
  };
  const { ctx } = createContext({
    kernel,
    argv: [],
    env: {},
    cwd: '/',
    pid: 1,
    ppid: 0,
    thread: {},
    exit() {},
  });
  await assert.rejects(ctx.read(fd, 0), { code: 'EPROTO' });
  assert.equal((await ctx.read(plain, 0)).length, 0);
  for (const peek of [false, true]) {
    for (const max of [0, 1]) {
      const read = await proc.syscall({ op: 'fd-read', fd, peek, max, nonblock: true });
      assert.equal(read.errno, 'EPROTO');
    }
    const empty = await proc.syscall({ op: 'fd-read', fd: plain, peek, max: 0, nonblock: true });
    assert.equal(empty.bytes.length, 0);
  }
  await pending.secureLink(
    async (conn) => ({ conn, info: null }),
    undefined,
    undefined,
    socket.serving
  );
  for (const peek of [false, true]) {
    const empty = await proc.syscall({ op: 'fd-read', fd, peek, max: 0, nonblock: true });
    assert.equal(empty.bytes.length, 0);
  }
  const waiting = ctx.read(fd, 1);
  await peer.write(Uint8Array.of(8));
  assert.deepEqual(await waiting, Uint8Array.of(8));
});
