import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FdTable, OpenFile } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { KernelSocket, LoopbackNet } from '../../src/kernel/socket.ts';
import { createContext } from '../../src/process/js/js-context.ts';
import { callError } from '../../src/process/js/js-kernel.ts';

function fixture(t, retireAt) {
  const fds = new FdTable();
  const net = new LoopbackNet();
  net.tlsClient = {
    engine: async () => ({
      serverSessions: true,
      serverSelect: true,
      serverSession: () => ({
        step: () => 1,
        take: () => new Uint8Array(),
        peerChain: () => [],
        read: () => 'eof',
        free() {},
        close() {},
        version: 0x0304,
        ciphersuite: 0x1301,
        sni: '',
      }),
    }),
  };
  const proc = new WasmProcess(1, fds, { fs: {}, net });
  const accepted = [];
  const replacement = new OpenFile({ close() {} });
  let retired = false;
  const raw = async (req, signal) => {
    const ref = req.op === 'sock-validate-accept' ? req.socket : req;
    const first = accepted[0];
    if (!retired && first && req.op === retireAt && first.fileId === ref.fileId) {
      retired = true;
      fds.installAt(ref.fd, replacement);
    }
    const r = await proc.syscall(req, signal);
    if (req.op === 'sock-accept' && r.ok) accepted.push(r.json);
    return r;
  };
  const call = async (req, signal) => {
    const r = await raw(req, signal);
    if (!r.ok) throw callError(r, req.op);
    return r;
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
  t.after(() => fds.closeAll());
  return { ctx, net, fds, replacement, accepted };
}

for (const phase of ['sock-describe', 'sock-validate-accept']) {
  test(`a retired endpoint at ${phase} does not end listener iteration`, {
    timeout: 5000,
  }, async (t) => {
    const { ctx, fds, net, replacement, accepted } = fixture(t, phase);
    const listener = await ctx.net.listen({ backlog: 1, tls: { select: () => ({}) } });
    const offer = () => {
      const [endpoint, peer] = KernelSocket.pair(net, 'inet');
      t.after(() => peer.close());
      assert.ok(fds.get(listener.fd).file.offer(endpoint));
    };
    offer();
    const it = listener[Symbol.asyncIterator]();
    const room = fds.get(listener.fd).file.waitRoom(AbortSignal.timeout(5000));
    const pending = it.next();
    await room;
    offer();
    const { done, value } = await pending;
    assert.equal(done, false);
    assert.equal(value.fd, accepted[1].fd);
    assert.equal(fds.get(accepted[0].fd), replacement);
    await value.close();
    await listener.close();
    assert.equal((await it.next()).done, true);
  });
}
