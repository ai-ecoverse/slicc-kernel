import assert from 'node:assert/strict';
import { test } from 'node:test';
import { netImports } from '../../src/process/emscripten/net.ts';
import { SyscallError } from '../../src/process/kernel-streams.ts';
import { createSocketKernel } from '../../src/process/process-sockets.ts';
import { E, RIFLAGS } from '../../src/process/wasi/wasi-abi.ts';
import { WasiHost } from '../../src/process/wasi/wasi-host.ts';
import { wasixSocketImports } from '../../src/process/wasi/wasix-sockets.ts';

const fd = 7;

function guest() {
  let pending = true;
  const sys = {
    read(actual, max) {
      assert.equal(actual, fd);
      assert.equal(max, 0);
      if (pending) throw new SyscallError('EPROTO');
      return new Uint8Array();
    },
  };
  const peer = { family: 'inet', host: '127.0.0.1', port: 0 };
  const host = new WasiHost({ cwd: '/', fs: {}, kernel: { sys, call: () => peer } });
  host.mem.bind(new WebAssembly.Memory({ initial: 1 }));
  host.fds.adopt(fd, 'socket', false);
  return {
    host,
    sys,
    establish() {
      pending = false;
    },
  };
}

for (const abi of ['WASI', 'WASIX']) {
  test(`${abi} empty stream receives preserve the pending or established endpoint result`, () => {
    const { host, establish } = guest();
    const p1 = host.imports();
    const recv = abi === 'WASI' ? p1.sock_recv : wasixSocketImports(host, p1).sock_recv_from;
    for (const expected of [E.PROTO, E.SUCCESS]) {
      if (expected === E.SUCCESS) establish();
      assert.equal(p1.fd_read(fd, 0, 1, 16), expected);
      for (const flags of [0, RIFLAGS.PEEK, RIFLAGS.WAITALL, RIFLAGS.PEEK | RIFLAGS.WAITALL]) {
        assert.equal(recv(fd, 0, 1, flags, 16, 24, 32), expected);
      }
    }
  });
}

for (const mode of ['glue', 'kernel']) {
  test(`Emscripten ${mode} empty stream reads and peeks propagate the kernel result`, () => {
    const { host, sys, establish } = guest();
    const sockets = createSocketKernel({
      Fs: { getStream: () => ({ sliccKernelSocket: true, sliccKernelFd: fd }) },
      sys,
    });
    const em = netImports({ host, sys, mem: host.mem });
    const recv = (peek) =>
      mode === 'kernel'
        ? em.slicc_recv_js(fd, 0, 0, 0, peek)
        : sockets.recv(fd, 0, { peek: !!peek });
    for (const peek of [0, 1]) assert.equal(recv(peek), -E.PROTO);
    establish();
    for (const peek of [0, 1]) {
      const result = recv(peek);
      assert.equal(typeof result === 'number' ? result : result.length, 0);
    }
  });
}
