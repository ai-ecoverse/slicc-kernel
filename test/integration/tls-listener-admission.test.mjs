import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FdTable, nullFile } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { KernelSocket, LoopbackNet } from '../../src/kernel/socket.ts';
import { createContext } from '../../src/process/js/js-context.ts';
import { callError } from '../../src/process/js/js-kernel.ts';

function processNet(pid, fds, net, observe, before) {
  const proc = new WasmProcess(pid, fds, { fs: {}, net });
  const raw = async (req, signal) => {
    await before?.(req);
    const r = await proc.syscall(req, signal);
    if (req.op === 'sock-accept') observe?.(r);
    return r;
  };
  const call = async (req, signal) => {
    const r = await raw(req, signal);
    if (!r.ok) throw callError(r, req.op);
    return r;
  };
  const kernel = { raw, call, blocking: call, json: async (req) => (await call(req)).json };
  return createContext({ kernel, argv: [], env: {}, cwd: '/', pid, ppid: 0, exit() {}, thread: {} })
    .ctx.net;
}

function transport(t, paused) {
  const net = new LoopbackNet();
  let handshakes = 0;
  const completed = [];
  net.tlsClient = {
    engine: async () => ({
      serverSessions: true,
      importLeaf: () => ({ release() {} }),
      serverSession: () => {
        const id = String(++handshakes);
        let needsInput = paused && id === '2';
        return {
          step: () => {
            if (!needsInput) return 1;
            paused.resolve();
            return 0;
          },
          feed: (bytes) => {
            needsInput = false;
            return bytes.length;
          },
          feedEnd() {},
          take: () => new Uint8Array(),
          peerChain: () => {
            completed[Number(id)]?.resolve();
            return [];
          },
          read: () => 'eof',
          free() {},
          close() {},
          version: 0x0304,
          ciphersuite: 0x1301,
          sni: id,
        };
      },
    }),
  };
  const offer = (listener) => {
    const [endpoint, peer] = KernelSocket.pair(net, 'inet');
    t.after(() => peer.close());
    assert.ok(listener.offer(endpoint));
    return peer;
  };
  const finished = (id) => {
    completed[id] = Promise.withResolvers();
    return completed[id].promise;
  };
  return { net, offer, finished };
}

test('an active inheritor receives a completed connection exactly once while its original acceptor stays idle', {
  timeout: 5000,
}, async (t) => {
  const { net, offer, finished } = transport(t);
  const fds = new FdTable();
  const parent = processNet(1, fds, net);
  const l = await parent.listen({
    backlog: 1,
    tls: { cert: Uint8Array.of(48, 1), key: 'fixture' },
  });
  const listener = fds.get(l.fd).file;
  const childFds = fds.copyFiles();
  t.after(() => Promise.all([fds.closeAll(), childFds.closeAll()]));
  const child = await processNet(2, childFds, net).adopt(l.fd);
  offer(listener);
  const one = await l.accept();
  const ready = finished(2);
  offer(listener);
  await ready;
  assert.deepEqual(fds.numbers(), [l.fd, one.fd]);
  assert.deepEqual(childFds.numbers(), [child.fd]);
  offer(listener);
  assert.ok(listener.full);
  const two = await child.accept({ signal: AbortSignal.timeout(1500) });
  const three = await l.accept({ signal: AbortSignal.timeout(1500) });
  assert.deepEqual(
    [one, two, three].map((c) => c.tls.servername),
    ['1', '2', '3']
  );
  await Promise.all([one.close(), two.close(), three.close(), child.close(), l.close()]);
});

for (const action of [
  'cancel',
  'close while ready',
  'close during handshake',
  'exit process',
  'replace descriptor',
]) {
  test(`a shared completion survives an acceptor that leaves: ${action}`, {
    timeout: 5000,
  }, async (t) => {
    const stalled = Promise.withResolvers();
    const { net, offer, finished } = transport(
      t,
      action === 'close during handshake' ? stalled : undefined
    );
    const fds = new FdTable();
    const waiting = Promise.withResolvers();
    let cancelling = false;
    const parent = processNet(1, fds, net, undefined, (req) => {
      if (cancelling && req.op === 'sock-tls-claim' && req.wait) waiting.resolve();
    });
    const l = await parent.listen({
      backlog: 1,
      tls: { cert: Uint8Array.of(48, 1), key: 'fixture' },
    });
    const listener = fds.get(l.fd).file;
    const childFds = fds.copyFiles();
    t.after(() => Promise.all([fds.closeAll(), childFds.closeAll()]));
    const child = await processNet(2, childFds, net).adopt(l.fd);
    offer(listener);
    const first = await l.accept();
    assert.equal(first.tls.servername, '1');
    if (action === 'cancel') {
      cancelling = true;
      const stop = new AbortController();
      const cancelled = assert.rejects(l.accept({ signal: stop.signal }), { name: 'AbortError' });
      await waiting.promise;
      stop.abort();
      await cancelled;
    }
    const ready = finished(2);
    const peer = offer(listener);
    if (action === 'close during handshake') await stalled.promise;
    else await ready;
    offer(listener);
    assert.ok(listener.full);
    assert.equal(listener.poll().readable, false);
    if (action === 'close during handshake') {
      await l.close();
      await peer.write(Uint8Array.of(1));
    } else if (action === 'close while ready') await l.close();
    else if (action === 'exit process') await fds.closeAll();
    else if (action === 'replace descriptor') {
      fds.installAt(l.fd, nullFile());
      await assert.rejects(l.accept(), { code: 'EBADF' });
    }
    const two = await child.accept();
    const three = await child.accept();
    assert.deepEqual([two.tls.servername, three.tls.servername], ['2', '3']);
    await two.close();
    await three.close();
    await child.close();
    if (action === 'cancel') await l.close();
  });
}
