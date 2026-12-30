import { createNodeKernel } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { sharedLocks, tabLocks } from './rename-keeps-rights.mjs';

const fail = (name) => {
  throw new DOMException(name, name);
};
const never = () => new Promise(() => {});
const parentOf = (path) => path.slice(0, path.lastIndexOf('/'));
const baseOf = (path) => path.slice(path.lastIndexOf('/') + 1);
const NODE_TRIALS = '/.slicc-room-';
const COPIED_LATER_MS = 1000;
const DEAD = Symbol('the tab has ended');

export function webkitDisk(shared = sharedLocks(), { seconds = false } = {}) {
  const nodes = new Map([['', { kind: 'directory' }]]);
  const open = new Map();
  const streams = [];
  let last = 0;
  const tick = () => {
    if (seconds) return Math.floor(Date.now() / 1000) * 1000;
    last = Math.max(last + 1, Date.now());
    return last;
  };

  const has = (path, kind) => nodes.get(path)?.kind === kind;
  const under = (path) => [...nodes.keys()].filter((at) => at.startsWith(`${path}/`));
  const stored = (path, bytes) => {
    nodes.set(path, { kind: 'file', bytes, lastModified: tick() });
  };

  function liveFile(path, name, { bytes }, read) {
    const part = (from, to) => ({
      name,
      get lastModified() {
        return nodes.get(path)?.lastModified ?? (seconds ? Date.now() : 0);
      },
      size: to - from,
      slice: (start = 0, end = to - from) =>
        part(Math.min(to, from + start), Math.min(to, from + end)),
      arrayBuffer: () =>
        read(() => {
          if (!has(path, 'file')) fail('NotReadableError');
          const out = new Uint8Array(to - from);
          out.set(nodes.get(path).bytes.subarray(from, to));
          return out.buffer;
        }),
      async text() {
        return new TextDecoder().decode(await this.arrayBuffer());
      },
    });
    return part(0, bytes.length);
  }

  function moved(from, to) {
    for (const at of [from, ...under(from)]) {
      nodes.set(to + at.slice(from.length), nodes.get(at));
      nodes.delete(at);
    }
  }

  function tab({
    before = async () => {},
    dies = Number.POSITIVE_INFINITY,
    room = () => 1e12,
  } = {}) {
    const locks = tabLocks(shared);
    const state = { steps: 0, names: [], dead: false };
    const mine = new Set();

    const end = () => {
      state.dead = true;
      for (const path of mine) open.delete(path);
      mine.clear();
      locks.end();
    };
    const step = (name) => {
      if (state.dead) return true;
      state.names.push(name);
      if (++state.steps === dies) end();
      return state.dead;
    };
    const call = async (name, path, op) => {
      if (step(name)) return never();
      await before(name, path);
      if (state.dead) return never();
      return op();
    };
    const sync = (name, op) => {
      if (state.dead) return undefined;
      if (step(name)) throw DEAD;
      return op();
    };

    function access(path) {
      if (open.has(path)) fail('InvalidStateError');
      if (!has(path, 'file')) stored(path, new Uint8Array(0));
      const node = nodes.get(path);
      open.set(path, node);
      mine.add(path);
      const put = (bytes) => Object.assign(node, { bytes, lastModified: tick() });
      const sized = (size) => {
        const next = new Uint8Array(size);
        next.set(node.bytes.subarray(0, size));
        return next;
      };
      return {
        getSize: () => node.bytes.length,
        truncate: (size) => sync('cut', () => void put(sized(size))),
        write: (bytes, { at }) =>
          sync('write', () => {
            const taken = bytes.subarray(0, Math.max(0, room() - at));
            const next = sized(Math.max(node.bytes.length, at + taken.length));
            next.set(taken, at);
            put(next);
            return taken.length;
          }),
        flush: () => sync('flush', () => {}),
        close: () => {
          if (state.dead) return;
          mine.delete(path);
          open.delete(path);
        },
      };
    }

    function handle(at, kind) {
      let path = at;
      const made = {
        kind,
        name: baseOf(at),
        path: () => path,
        isSameEntry: async (other) => other.path() === path,
        move: (dir, name) =>
          call('move', path, () => {
            if (mine.has(path)) fail('InvalidStateError');
            const at = `${dir.path()}/${name}`;
            if (!nodes.has(path) || !has(dir.path(), 'directory')) fail('UnknownError');
            const to = kind === 'file' && has(at, 'directory') ? `${at}/${baseOf(path)}` : at;
            if (kind === 'directory' && (has(at, 'file') || under(at).length > 0))
              fail('UnknownError');
            moved(path, to);
            if (to !== at) nodes.get(to).lastModified += COPIED_LATER_MS;
            path = to;
          }),
      };
      return kind === 'file' ? fileHandle(made) : folderHandle(made);
    }

    const fileHandle = (made) => ({
      ...made,
      getFile: () =>
        call('getFile', made.path(), () => {
          const node = nodes.get(made.path());
          if (node?.kind !== 'file') fail('NotFoundError');
          return liveFile(made.path(), made.name, node, (op) => call('bytes', made.path(), op));
        }),
      createSyncAccessHandle: () =>
        call('createSyncAccessHandle', made.path(), () => access(made.path())),
      createWritable: async () => {
        streams.push(made.path());
        throw new Error('createWritable() leaves a copy on the disk');
      },
    });

    function child(dir, name, kind, create) {
      const path = `${dir}/${name}`;
      if (!has(dir, 'directory')) fail(create ? 'UnknownError' : 'NotFoundError');
      if (nodes.has(path) && !has(path, kind)) fail('TypeMismatchError');
      if (!nodes.has(path)) {
        if (!create) fail('NotFoundError');
        if (kind === 'file') stored(path, new Uint8Array(0));
        else nodes.set(path, { kind });
      }
      return handle(path, kind);
    }

    async function* values(made) {
      const dir = made.path();
      const names = await call('values', dir, () =>
        under(dir).filter((at) => parentOf(at) === dir)
      );
      for (const at of names) if (nodes.has(at)) yield handle(at, nodes.get(at).kind);
    }

    const folderHandle = (made) => ({
      ...made,
      getFileHandle: (name, { create = false } = {}) =>
        call(create ? 'make' : 'getFileHandle', `${made.path()}/${name}`, () =>
          child(made.path(), name, 'file', create)
        ),
      getDirectoryHandle: (name, { create = false } = {}) =>
        call(create ? 'makeFolder' : 'getDirectoryHandle', `${made.path()}/${name}`, () =>
          child(made.path(), name, 'directory', create)
        ),
      removeEntry: (name, { recursive = false } = {}) =>
        call('removeEntry', `${made.path()}/${name}`, () => {
          const path = `${made.path()}/${name}`;
          if (!nodes.has(path)) fail('NotFoundError');
          if (open.has(path)) fail('NoModificationAllowedError');
          if (under(path).length > 0 && !recursive) fail('InvalidModificationError');
          for (const at of [path, ...under(path)]) nodes.delete(at);
        }),
      resolve: async (other) => {
        const at = other.path();
        if (at !== made.path() && !at.startsWith(`${made.path()}/`)) return null;
        return at.slice(made.path().length).split('/').filter(Boolean);
      },
      values: () => values(made),
      async *keys() {
        for await (const each of values(made)) yield each.name;
      },
      async *entries() {
        for await (const each of values(made)) yield [each.name, each];
      },
    });

    return { root: handle('', 'directory'), locks, state, end };
  }

  return {
    streams: () => streams.filter((path) => !path.startsWith(NODE_TRIALS)),
    tab,
    age: (ms, path = '') => {
      for (const [at, node] of nodes)
        if (node.kind === 'file' && at.startsWith(path)) node.lastModified -= ms;
    },
    later: (path) => {
      nodes.get(path).lastModified += 1000;
    },
    names: (dir = '') => under(dir).filter((at) => has(at, 'file')),
    text: (path) => {
      const node = nodes.get(path);
      return node?.kind === 'file' ? new TextDecoder().decode(node.bytes) : undefined;
    },
    held: async () => (await shared.query()).held.map(({ name }) => name),
    pending: async () => (await shared.query()).pending.map(({ name }) => name),
  };
}

export const ended = (err) => err === DEAD;

export async function createKernelOn(
  disk,
  options = {},
  tab = disk.tab(),
  channel = `slicc-kernel-dirs:webkit-${crypto.randomUUID()}`
) {
  globalThis.FileSystemSyncAccessHandle = class {};
  setTestRootChannel(channel);
  try {
    return await createNodeKernel({ root: tab.root, ranged: true, ...options });
  } finally {
    setTestRootChannel(undefined);
    delete globalThis.FileSystemSyncAccessHandle;
  }
}
