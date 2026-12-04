import assert from 'node:assert/strict';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { VfsNodes } from '../../src/kernel/vfs-file.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { dispatchSyncFs } from '../../src/realm/sync-fs-dispatch.ts';
import { mintSyncFsToken, revokeSyncFsToken } from '../../src/realm/sync-fs-token-registry.ts';

export const LOG = '/ap/log';
export const ELSEWHERE = '/ap/elsewhere';
export const encoder = new TextEncoder();
export const decoder = new TextDecoder();
const O_RDWR = 2;
const SEEK_END = 2;

function blindTo(path, make) {
  const handler = Object.getOwnPropertyDescriptor(BroadcastChannel.prototype, 'onmessage');
  Object.defineProperty(BroadcastChannel.prototype, 'onmessage', {
    ...handler,
    set(listener) {
      handler.set.call(this, (event) => {
        const data = event.data ?? {};
        const touched = [...(data.paths ?? []), ...(data.trees ?? []), ...(data.changed ?? [])];
        if (touched.includes(path) || (Array.isArray(data) && data.includes(path))) return;
        return listener.call(this, event);
      });
    },
  });
  try {
    return make();
  } finally {
    Object.defineProperty(BroadcastChannel.prototype, 'onmessage', handler);
  }
}

function timesWritten(meta) {
  let next = Promise.withResolvers();
  const proxy = new Proxy(meta, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      if (key !== 'update') return value.bind(target);
      return async (path, change) => {
        await value.call(target, path, change);
        if (path === LOG) next.resolve();
      };
    },
  });
  return {
    proxy,
    next: () => {
      next = Promise.withResolvers();
      return next.promise;
    },
  };
}

function joined(side) {
  const ready = Promise.withResolvers();
  const peers = side.peers();
  peers.watch((crowded) => {
    if (crowded)
      void peers.joined().then((ok) => {
        if (ok) ready.resolve();
      });
  });
  return ready.promise;
}

export async function tabs(t, { blind = true, appenders = 1, hold = [LOG] } = {}) {
  const name = crypto.randomUUID();
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const times = timesWritten(meta);
  const options = { ranged: true, locks: navigator.locks };
  const others = Array.from({ length: appenders }, () => new OpfsFs(root, meta, name, options));
  if (others.length > 1) await Promise.all(others.map(joined));
  const [appender] = others;
  await appender.mkdir('/ap');
  await appender.writeFile(LOG, new Uint8Array(0));
  await appender.writeFile(ELSEWHERE, encoder.encode('e\n'));
  const make = () => new OpfsFs(root, times.proxy, name, options);
  const writer = blind ? blindTo(LOG, make) : make();
  await Promise.all([...others, writer].map(joined));
  let held = new Set();
  writer.peerHolds((paths) => {
    held = new Set(paths);
  });
  for (const other of others)
    await other.announceHolds(
      hold.map((path) => [path, undefined]),
      [],
      true
    );
  assert.deepEqual([...held].sort(), [...hold].sort());
  const nodes = new VfsNodes(writer);
  nodes.crowded = (path) => held.has(path);
  const proc = new WasmProcess(7, new FdTable(), { fs: writer, nodes });
  t.after(() => proc.exit());
  const token = mintSyncFsToken({ fs: writer, cwd: '/' });
  t.after(() => revokeSyncFsToken(token));
  const raw = async () => {
    const dir = await root.getDirectoryHandle('ap');
    const file = await dir.getFileHandle('log');
    return file;
  };
  return {
    root,
    appender,
    appenders: others,
    writer,
    proc,
    token,
    raw,
    held: () => [...held],
    writtenBack: times.next,
  };
}

export async function backing(tab) {
  const file = await tab.raw();
  return new Uint8Array(await (await file.getFile()).arrayBuffer());
}

async function syscall(proc, req) {
  const r = await proc.syscall(req);
  assert.equal(r.ok, true, r.message);
  return r;
}

export const routes = {
  "a JS program's ctx.sync.open, at f.size()": async ({ proc }) => {
    const fd = (await syscall(proc, { op: 'fd-open-vfs', path: LOG, flags: O_RDWR, position: 0 }))
      .json;
    return {
      end: async () => (await syscall(proc, { op: 'fd-vfs-stat', fd })).json.size,
      write: async (at, body) =>
        (await syscall(proc, { op: 'fd-pwrite', fd, offset: at, body })).json,
      close: () => syscall(proc, { op: 'fd-close', fd }),
    };
  },
  "a kernel descriptor's lseek(SEEK_END), as a shell's exec 3<> gives a WASI program": async ({
    proc,
  }) => {
    const fd = (await syscall(proc, { op: 'fd-open-vfs', path: LOG, flags: O_RDWR, position: 0 }))
      .json;
    return {
      end: async () =>
        (await syscall(proc, { op: 'fd-seek', fd, offset: 0, whence: SEEK_END })).json,
      write: async (_at, body) => (await syscall(proc, { op: 'fd-write', fd, body })).json,
      close: () => syscall(proc, { op: 'fd-close', fd }),
    };
  },
  "a WASI program's own descriptor, at its fstat size": async ({ token }) => {
    const ask = async (req) => {
      const r = await dispatchSyncFs({ token, path: LOG, ...req });
      assert.equal(r.ok, true, r.message);
      return r;
    };
    return {
      end: async () => (await ask({ op: 'stat' })).json.size,
      write: async (at, body) => {
        await ask({ op: 'pwrite', offset: at, body });
        return body.length;
      },
      close: async () => {},
    };
  },
};

export async function again(writer, path) {
  await writer.stat(path);
  const before = writer.opfsCalls();
  await writer.stat(path);
  return writer.opfsCalls() - before;
}
