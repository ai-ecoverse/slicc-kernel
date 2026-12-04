import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { VfsNodes } from '../../src/kernel/vfs-file.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { dispatchSyncFs } from '../../src/realm/sync-fs-dispatch.ts';
import { mintSyncFsToken, revokeSyncFsToken } from '../../src/realm/sync-fs-token-registry.ts';

const LOG = '/ap/log';
const ELSEWHERE = '/ap/elsewhere';
const N = 3;
const O_RDWR = 2;
const SEEK_END = 2;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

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

async function tabs(t) {
  const name = crypto.randomUUID();
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const times = timesWritten(meta);
  const options = { ranged: true, locks: navigator.locks };
  const appender = new OpfsFs(root, meta, name, options);
  const writer = blindTo(LOG, () => new OpfsFs(root, times.proxy, name, options));
  await Promise.all([joined(appender), joined(writer)]);
  let held = new Set();
  writer.peerHolds((paths) => {
    held = new Set(paths);
  });
  await appender.mkdir('/ap');
  await appender.writeFile(LOG, new Uint8Array(0));
  await appender.writeFile(ELSEWHERE, encoder.encode('e\n'));
  await appender.announceHolds([[LOG, undefined]], [], true);
  assert.deepEqual([...held], [LOG]);
  const nodes = new VfsNodes(writer);
  nodes.crowded = (path) => held.has(path);
  const proc = new WasmProcess(7, new FdTable(), { fs: writer, nodes });
  t.after(() => proc.exit());
  const token = mintSyncFsToken({ fs: writer, cwd: '/' });
  t.after(() => revokeSyncFsToken(token));
  return { appender, writer, proc, token, writtenBack: times.next };
}

async function syscall(proc, req) {
  const r = await proc.syscall(req);
  assert.equal(r.ok, true, r.message);
  return r;
}

const routes = {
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

const looks = {
  'its own write-back of the times': (tab) => tab.writtenBack(),
  'a stat': (tab) => tab.writer.stat(LOG),
};

for (const [route, open] of Object.entries(routes)) {
  for (const [look, after] of Object.entries(looks)) {
    test(`writing at the end through ${route} keeps another tab's unseen append that landed right after ${look} read the file (#2533)`, {
      timeout: 30_000,
    }, async (t) => {
      const tab = await tabs(t);
      const file = await open(tab);
      const turns = [];
      let looked = Promise.resolve();
      for (let i = 0; i < N; i++) {
        await looked;
        const appended = await tab.appender.append(LOG, encoder.encode(`x${i}\n`));
        const end = await file.end();
        const wrote = await file.write(end, encoder.encode(`y${i}\n`));
        turns.push({ appended, end, wrote });
        if (i + 1 < N) looked = after(tab);
      }
      await file.close();
      const want = Array.from({ length: N }, (_, i) => `x${i}\ny${i}\n`).join('');
      assert.equal(
        decoder.decode(await tab.appender.readFileBuffer(LOG)),
        want,
        JSON.stringify(turns)
      );
      assert.deepEqual(
        turns.map((turn) => turn.end),
        turns.map((turn) => turn.appended),
        JSON.stringify(turns)
      );
      assert.deepEqual(
        turns.map((turn) => turn.wrote),
        turns.map(() => 3)
      );
    });
  }
}

const again = async (writer, path) => {
  await writer.stat(path);
  const before = writer.opfsCalls();
  await writer.stat(path);
  return writer.opfsCalls() - before;
};

test('a file no other tab holds answers a second stat from the read the kernel just made, with no OPFS call (#2533)', {
  timeout: 30_000,
}, async (t) => {
  const { writer } = await tabs(t);
  assert.equal(await again(writer, ELSEWHERE), 0);
});

test('a file another tab holds answers each stat from OPFS, one call more (#2533)', {
  timeout: 30_000,
}, async (t) => {
  const { writer } = await tabs(t);
  assert.equal(
    await again(writer, LOG),
    1,
    'the second stat of the held file was answered from the earlier read'
  );
});
