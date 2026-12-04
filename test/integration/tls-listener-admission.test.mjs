import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FdTable } from '../../src/kernel/fd-table.ts';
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

function transport(t) {
  const net = new LoopbackNet();
  let handshakes = 0;
  net.tlsClient = {
    engine: async () => ({
      serverSessions: true,
      importLeaf: () => ({ release() {} }),
      serverSession: () => {
        const id = String(++handshakes);
        return {
          step: () => 1,
          take: () => new Uint8Array(),
          peerChain: () => [],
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
  };
  return { net, offer };
}

for (const release of [
  'deliver',
  'close wrapper',
  'close during handshake',
  'exit process',
  'replace descriptor',
]) {
  test(`a child inheriting a TLS listener shares its single slot: ${release}`, {
    timeout: 5000,
  }, async (t) => {
    const { net, offer } = transport(t);
    const fds = new FdTable();
    const second = Promise.withResolvers();
    let n = 0;
    const paused = Promise.withResolvers();
    const serving = Promise.withResolvers();
    const parent = processNet(
      1,
      fds,
      net,
      (r) => {
        if (r.ok && ++n === 2) second.resolve(r.json);
      },
      (req) => {
        if (n !== 2) return;
        if (release === 'deliver' && req.op === 'sock-accept') return paused.promise;
        if (release === 'close during handshake' && req.op === 'sock-tls-serve') {
          serving.resolve();
          return paused.promise;
        }
      }
    );
    t.after(() => fds.closeAll());
    const l = await parent.listen({
      backlog: 1,
      tls: { cert: Uint8Array.of(48, 1), key: 'fixture' },
    });
    const listener = fds.get(l.fd).file;
    const childFds = fds.copyFiles();
    t.after(() => childFds.closeAll());
    const attempt = Promise.withResolvers();
    const child = await processNet(2, childFds, net, (r) => attempt.resolve(r)).adopt(l.fd);
    offer(listener);
    const first = await l.accept();
    assert.equal(first.tls.servername, '1');
    offer(listener);
    const ref = await second.promise;
    if (release === 'close during handshake') await serving.promise;
    offer(listener);
    const next = child.accept();
    const competing = await attempt.promise;
    assert.equal(competing.errno, 'EAGAIN');
    assert.equal(listener.poll().readable, false);
    if (release === 'deliver') {
      const served = await l.accept();
      assert.equal(served.tls.servername, '2');
      await l.close();
      paused.resolve();
      await served.close();
    } else if (release === 'close wrapper' || release === 'close during handshake') await l.close();
    else if (release === 'exit process') await fds.closeAll();
    else {
      const dup = fds.dup(ref.fd, 3);
      fds.dup2(first.fd, ref.fd);
      assert.ok(fds.has(dup));
      await l.close();
    }
    const served = await next;
    paused.resolve();
    assert.equal(served.tls.protocol, 'TLSv1.3');
    await served.close();
    await child.close();
  });
}
