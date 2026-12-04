import { openMeta } from '../../../../src/fs/meta.ts';
import { OpfsFs } from '../../../../src/fs/opfs.ts';
import { VfsNodes, vfsFile } from '../../../../src/kernel/vfs-file.ts';

const from = '/a/log',
  to = '/b/log';
let root, fs, meta, nodes, fd, resume, written, copiedFile;
const moved = Promise.withResolvers();

async function init(name) {
  root = await (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true });
  meta = await openMeta(name, indexedDB);
  fs = new OpfsFs(root, meta, name);
}

async function open() {
  nodes = new VfsNodes(fs);
  const { ino } = await fs.stat(from);
  fd = vfsFile(fs, { path: from, flags: 0o2001, position: 0, ino, dev: 0 }, nodes);
  await nodes.bindIds(fs.bindId.bind(fs));
  const node = nodes.holding(from);
  fs.heldBy((dir) => [...nodes.held()].filter((p) => p.startsWith(dir + '/')));
  fs.remoteChanges((change) => {
    if (change.moved?.from !== '/a') return;
    nodes.renamed(change.moved.from, change.moved.to);
    moved.resolve(node.path);
  });
  const file = await (await root.getDirectoryHandle('a')).getFileHandle('log');
  return {
    fid: node.fid,
    nativeFile: file instanceof FileSystemFileHandle,
    count: await fd.file.write(Uint8Array.of(43)),
  };
}

function pauseAppend(point) {
  const entered = Promise.withResolvers();
  resume = Promise.withResolvers();
  const append = fs.append;
  fs.append = function (path, ...args) {
    fs.append = append;
    const owner = point === 'peered' ? fs.remote : fs,
      next = owner[point];
    owner[point] = async function (...args) {
      owner[point] = next;
      entered.resolve(path);
      await resume.promise;
      return next.apply(this, args);
    };
    return append.call(this, path, ...args);
  };
  written = fd.file.write(Uint8Array.of(33)).then(
    (count) => ({ count }),
    (error) => ({ code: error.code })
  );
  return Promise.race([
    entered.promise,
    written.then((r) => {
      throw Error('write returned before ' + point + ': ' + JSON.stringify(r));
    }),
  ]);
}

async function physical(path) {
  const [, dir, name] = path.split('/');
  const file = await (await root.getDirectoryHandle(dir)).getFileHandle(name);
  return { fid: (await meta.fresh([path]))[0]?.fid, text: await (await file.getFile()).text() };
}

async function copiedMove() {
  const proto = FileSystemFileHandle.prototype,
    create = proto.createWritable;
  const closed = [];
  proto.createWritable = async function (...args) {
    const writable = await create.apply(this, args),
      close = writable.close.bind(writable);
    writable.close = async () => {
      await close();
      copiedFile = this;
      closed.push(await root.resolve(this));
    };
    return writable;
  };
  const protos = [FileSystemDirectoryHandle.prototype, FileSystemFileHandle.prototype];
  const original = protos.map((p) => Object.getOwnPropertyDescriptor(p, 'move'));
  try {
    for (const p of protos)
      Object.defineProperty(p, 'move', { configurable: true, value: undefined });
    await fs.rename('/a', '/b');
    return closed;
  } finally {
    for (const [i, p] of protos.entries()) {
      if (original[i]) Object.defineProperty(p, 'move', original[i]);
      else delete p.move;
    }
    proto.createWritable = create;
  }
}

async function interruptedReplacement() {
  await fs.writeFile('/foreign', 'foreign');
  const foreign = await fs.fileId('/foreign');
  const commit = fs.meta.move;
  let atCommit = false;
  fs.meta.move = async (a, b, ...rest) => {
    if (a !== '/foreign' || b !== to) return commit.call(fs.meta, a, b, ...rest);
    atCommit = true;
    throw Object.assign(Error('interrupted native metadata commit'), { code: 'EIO' });
  };
  try {
    await fs.rename('/foreign', to);
    throw Error('replacement unexpectedly returned');
  } catch (e) {
    if (!atCommit || e.code !== 'EIO') throw e;
    return foreign;
  } finally {
    fs.meta.move = commit;
  }
}

async function observeHandle(opened) {
  const current = await (await root.getDirectoryHandle('b')).getFileHandle('log');
  const observed = (p) => p.catch((e) => ({ error: e.name }));
  return {
    raw: await physical(to),
    openedAt: await observed(root.resolve(opened)),
    sameEntry: await observed(opened.isSameEntry(current)),
    openedText: await observed(opened.getFile().then((file) => file.text())),
  };
}

const ops = {
  init,
  async joined() {
    const peers = fs.peers();
    await new Promise((resolve) =>
      peers.watch((crowded) => {
        if (crowded) resolve();
      })
    );
    return peers.joined();
  },
  async seed() {
    await fs.mkdir('/a');
    await fs.writeFile(from, 'original');
  },
  open,
  pauseAppend,
  move: () => fs.rename('/a', '/b'),
  moved: () => moved.promise,
  async recreate() {
    await fs.mkdir('/a');
    await fs.writeFile(from, 'replacement');
    return fs.fileId(from);
  },
  finish() {
    resume.resolve();
    return written;
  },
  copiedMove,
  interruptedReplacement,
  inspectHeld: () => observeHandle(nodes.holding(to).heldFile),
  inspectCopy: () => observeHandle(copiedFile),
  forgetMoved: () => fs.refresh([to]),
  writeMoved: () =>
    fd.file.write(Uint8Array.of(33)).then(
      (count) => ({ count }),
      (e) => ({ code: e.code })
    ),
  movedFile: () => physical(to),
  pathAppend: () => fs.append(from, Uint8Array.of(80)),
  snapshot: () => Promise.all([physical(from), physical(to)]),
};
self.onmessage = async ({ data: [op, arg] }) => {
  try {
    self.postMessage({ value: await ops[op](arg) });
  } catch (e) {
    self.postMessage({ error: e.stack ?? String(e) });
  }
};
