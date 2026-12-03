import assert from 'node:assert/strict';
import { test } from 'node:test';
import { receiveRights, refusal, sendRights } from '../../src/kernel/fd-rights.ts';
import { FdTable, OpenFile } from '../../src/kernel/fd-table.ts';
import { listenSecure } from '../../src/kernel/net/tls-server.ts';
import { upgradeSecure } from '../../src/kernel/net/tls-uplink.ts';
import { KernelSocket, LoopbackNet } from '../../src/kernel/socket.ts';

function pending(t, domain) {
  const [socket, peer] = KernelSocket.pair(new LoopbackNet(), domain);
  t.after(() => {
    socket.close();
    peer.close();
  });
  socket.tlsFrom = { release() {} };
  return socket;
}

test('a listener keeps its first TLS policy until close (#2331)', async (t) => {
  const net = new LoopbackNet();
  net.tlsClient = { engine: async () => ({ serverSessions: true, serverSelect: true }) };
  const listener = net.socket('inet');
  t.after(() => listener.close());
  await listenSecure({ net }, listener, { select: true }, 2);
  const first = listener.serving;
  await assert.rejects(listenSecure({ net }, listener, { select: true }, 2), { code: 'EINVAL' });
  assert.equal(listener.serving, first);
});

test('a bound TLS socket becomes a listener only after its policy is ready (#2331)', async (t) => {
  const net = new LoopbackNet();
  const ready = Promise.withResolvers();
  net.tlsClient = { engine: () => ready.promise };
  const listener = net.socket('inet');
  listener.bind({ family: 'inet', host: '127.0.0.1', port: 0 });
  t.after(() => listener.close());
  const opening = listenSecure({ net }, listener, { select: true }, 2);
  assert.equal(listener.listening, false);
  assert.throws(() => listener.listen(2), { code: 'EINVAL' });
  ready.resolve({ serverSessions: true, serverSelect: true });
  await opening;
  assert.equal(listener.listening, true);
  assert.ok(listener.serving);
});

test('an unclaimed accepted TLS connection closes at its dequeue deadline (#2331)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const net = new LoopbackNet();
  const listener = net.socket('inet');
  await listener.listenTls(2, undefined, async () => ({ timeoutMs: 50, release() {} }));
  t.after(() => listener.close());
  const [incoming, peer] = KernelSocket.pair(net, 'inet');
  t.after(() => peer.close());
  listener.offer(incoming);
  t.mock.timers.tick(100);
  const accepted = await listener.accept(undefined, true, true);
  const signal = accepted.tlsDeadline.signal;
  t.mock.timers.tick(49);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.reason.code, 'EPROTO');
  assert.match(signal.reason.detail, /ERR_TLS_HANDSHAKE_TIMEOUT/);
  assert.equal((await peer.read(1)).length, 0);
});

test('a pending server connection rejects client TLS before creating an engine session (#2331)', async (t) => {
  const socket = pending(t, 'inet');
  const policy = socket.tlsFrom;
  await assert.rejects(upgradeSecure({}, socket, {}), { code: 'EINVAL' });
  await assert.rejects(
    socket.secureLink(() => assert.fail('unexpected handshake')),
    { code: 'EINVAL' }
  );
  assert.equal(socket.tlsFrom, policy);
});

test('pending TLS descriptors are excluded from SCM_RIGHTS just like established sessions (#2331)', (t) => {
  for (const domain of ['inet', 'unix']) assert.equal(refusal(pending(t, domain)), 'EPERM');
});

test('pending Unix sockets reject message I/O before inspecting ancillary data or readiness (#2331)', async (t) => {
  const socket = pending(t, 'unix');
  const fds = new FdTable();
  const fd = fds.install(new OpenFile(socket), 3);
  for (const nonblock of [true, false]) {
    await assert.rejects(sendRights(fds, { fd, nonblock, fds: [], body: new Uint8Array() }), {
      code: 'EPROTO',
    });
    await assert.rejects(receiveRights(fds, { fd, nonblock, max: 0, cloexec: true }), {
      code: 'EPROTO',
    });
  }
});
