import assert from 'node:assert/strict';
import { test } from 'node:test';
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
