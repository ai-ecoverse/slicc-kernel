import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { PIPE_CAPACITY } from '../../src/kernel/pipe.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { KernelSocket, LoopbackNet } from '../../src/kernel/socket.ts';
import { createContext } from '../../src/process/js/js-context.ts';
import { callError } from '../../src/process/js/js-kernel.ts';

function fixture(t, beforeCall) {
  const fds = new FdTable();
  const net = new LoopbackNet();
  const proc = new WasmProcess(1, fds, { fs: {}, net });
  const offered = [];
  const raw = async (req, signal) => {
    beforeCall?.(req);
    const result = await proc.syscall(req, signal);
    if (req.op === 'sock-accept' && result.ok) offered.push(result.json.fd);
    return result;
  };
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
  const offer = (l) => {
    const [endpoint, peer] = KernelSocket.pair(net, 'inet');
    t.after(() => peer.close());
    assert.ok(fds.get(l.fd).file.offer(endpoint));
    return peer;
  };
  t.after(() => fds.closeAll());
  return { ctx, net, offer, offered, fds };
}

function completed() {
  return {
    step: () => 1,
    take: () => new Uint8Array(),
    peerChain: () => [],
    read: () => 'eof',
    free() {},
    close() {},
    version: 0x0304,
    ciphersuite: 0x1301,
    sni: '',
  };
}

const options = { backlog: 1, tls: { select: () => ({}), handshakeTimeout: 100 } };

test('timing out an in-memory handshake write frees its slot without a read from the peer', {
  timeout: 5000,
}, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ctx, net, offer, offered, fds } = fixture(t);
  const blocked = Promise.withResolvers();
  let sessions = 0;
  net.tlsClient = {
    engine: async () => ({
      serverSessions: true,
      serverSelect: true,
      serverSession: () => {
        const session = completed();
        if (sessions++ > 0) return session;
        let filling = true;
        return {
          ...session,
          take() {
            if (filling) {
              filling = false;
              return new Uint8Array(PIPE_CAPACITY);
            }
            blocked.resolve();
            return Uint8Array.of(1);
          },
        };
      },
    }),
  };
  const l = await ctx.net.listen(options);
  const idle = offer(l);
  const serving = l.accept();
  await blocked.promise;
  assert.equal(idle.poll().nread, PIPE_CAPACITY);
  offer(l);
  t.mock.timers.tick(100);
  const valid = await serving;
  assert.equal(offered.length, 2);
  assert.equal(valid.fd, offered[1]);
  assert.equal(fds.get(valid.fd).file.secured, true);
  assert.equal(valid.tls.protocol, 'TLSv1.3');
  assert.equal(idle.poll().nread, PIPE_CAPACITY);
  await valid.close();
  await l.close();
});

test('a pending selection uses the remaining listener deadline, not a second handshake timeout', {
  timeout: 5000,
}, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const { ctx, net, offer } = fixture(t, (req) => {
    if (req.op === 'sock-tls-serve' && elapsed === 0) {
      elapsed = 75;
      t.mock.timers.tick(75);
    }
  });
  const selecting = Promise.withResolvers();
  let count = 0;
  net.tlsClient = {
    engine: async () => ({
      serverSessions: true,
      serverSelect: true,
      serverSession: () => {
        const session = completed();
        return count++ ? session : { ...session, step: () => 2, clientAlpn: () => [], refuse() {} };
      },
    }),
  };
  const l = await ctx.net.listen({
    ...options,
    tls: {
      ...options.tls,
      select: () => {
        selecting.resolve();
        return new Promise(() => {});
      },
    },
  });
  offer(l);
  const serving = l.accept();
  await selecting.promise;
  offer(l);
  elapsed = 100;
  t.mock.timers.tick(25);
  const valid = await serving;
  assert.equal(valid.tls.protocol, 'TLSv1.3');
  assert.equal(count, 2);
  await valid.close();
  await l.close();
});
