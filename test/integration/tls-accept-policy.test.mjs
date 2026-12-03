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
  const listener = net.listen({ family: 'inet', host: '127.0.0.1', port: 0 });
  t.after(() => listener.close());
  await listenSecure({ net }, listener, { select: true });
  const first = listener.serving;
  await assert.rejects(listenSecure({ net }, listener, { select: true }), { code: 'EINVAL' });
  assert.equal(listener.serving, first);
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
