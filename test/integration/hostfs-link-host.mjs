import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fail = (code) => Object.assign(new Error(code), { code });
const TO_ITSELF = new Set(['stat', 'readlink', 'unlink', 'mkdir', 'rmdir', 'symlink', 'rename']);

const attrOf = (path) => attrIn(fs.lstatSync(path));

function attrIn(st) {
  const kind = st.isDirectory() ? 'directory' : st.isSymbolicLink() ? 'symlink' : 'file';
  return {
    kind,
    size: st.size,
    mtime: Math.floor(st.mtimeMs),
    mode: st.mode,
    ino: st.ino,
    etag: `${st.ino}-${st.mtimeMs}-${st.size}`,
    ...(kind === 'directory' && { directoryKey: `${st.ino}` }),
  };
}

export function linkHost(
  t,
  serveHostfsPort,
  { nofollow = true, ranges = true, keyed = false } = {}
) {
  const top = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'slicc-links-'));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const capabilities = {
    ranges,
    checkedMkdir: true,
    checkedCreate: true,
    checkedChmod: true,
    ...(nofollow && { nofollow: true }),
    ...(keyed && { checkedPaths: true, setattrByHandle: true }),
  };
  const handles = new Map();
  let next = 0;
  const host = { top, calls: [], before: () => {} };
  const step = (op, body) => {
    host.calls.push({ op, ...body });
    host.before({ op, ...body });
  };
  const walked = (path, op, body) => {
    const names = path.split('/').filter(Boolean);
    const last = TO_ITSELF.has(op) || body.mtime !== undefined ? names.length - 1 : names.length;
    if (body.nofollow)
      for (let i = 1; i <= last; i++) {
        const st = fs.lstatSync(join(top, ...names.slice(0, i)), { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) throw fail('ELOOP');
      }
    return join(top, ...names);
  };
  const above = (path, parent) => {
    const at = join(path, '..');
    if (parent !== undefined && (!fs.existsSync(at) || attrOf(at).directoryKey !== parent))
      throw fail('ESTALE');
  };
  const keysOf = ({ parent, fromParent, toParent, directory }) =>
    [parent, fromParent, toParent, directory].filter((key) => key !== undefined);
  const refused = (op, body) => {
    if (keysOf(body).length === 0) return;
    const older = ['mkdir', 'open'].includes(op) && (op === 'mkdir' || body.exclusive);
    if (older || (op === 'setattr' && body.directory !== undefined && body.parent === undefined))
      return;
    if (!keyed) throw fail('ENOTSUP');
    if (!body.nofollow || (body.path === '' && op !== 'list')) throw fail('EINVAL');
    if (op === 'open' && body.create) throw fail('EINVAL');
  };
  const ops = {
    stat: (path) => attrOf(path),
    list: (path, { directory }) => {
      const at = fs.existsSync(path) ? attrOf(path) : undefined;
      if (directory !== undefined && at?.directoryKey !== directory) throw fail('ESTALE');
      return {
        entries: fs.readdirSync(path).map((name) => ({ name, attr: attrOf(join(path, name)) })),
      };
    },
    readlink: (path) => ({ target: fs.readlinkSync(path) }),
    symlink: (path, { target }) => void fs.symlinkSync(target, path),
    unlink: (path) => fs.unlinkSync(path),
    rmdir: (path) => fs.rmdirSync(path),
    mkdir(path, { parent, mode }) {
      above(path, parent);
      fs.mkdirSync(path, { mode });
      return { attr: attrOf(path) };
    },
    open(path, { write, create, exclusive, truncate, parent, mode = 0o666 }) {
      above(path, parent);
      const there = fs.existsSync(path);
      const { O_RDWR, O_RDONLY, O_CREAT, O_EXCL, O_TRUNC } = fs.constants;
      const flags =
        (write ? O_RDWR : O_RDONLY) |
        (create ? O_CREAT : 0) |
        (exclusive ? O_EXCL : 0) |
        (truncate ? O_TRUNC : 0);
      const fd = fs.openSync(path, flags, mode);
      handles.set(++next, { fd, path, write });
      return { fh: next, attr: attrIn(fs.fstatSync(fd)), created: !there };
    },
    setattr(path, { mode, size, mtime, atime = mtime, directory }) {
      if (directory !== undefined && attrOf(path).directoryKey !== directory) throw fail('ESTALE');
      if (mode !== undefined) fs.chmodSync(path, mode & 0o7777);
      if (size !== undefined) fs.truncateSync(path, size);
      if (mtime !== undefined) fs.lutimesSync(path, atime / 1000, mtime / 1000);
    },
    statfs: () => ({ bsize: 4096, blocks: 1024, bfree: 1024 }),
  };
  const byHandle = ({ fh, size, mtime, mode, ...more }) => {
    const { fd, path, write } = handles.get(fh);
    step('setattr', { fh, path });
    if (!keyed || Object.keys(more).some((key) => key !== 'nofollow')) throw fail('EINVAL');
    if (!write) throw fail('EBADF');
    if (size !== undefined) fs.ftruncateSync(fd, size);
    if (mode !== undefined) fs.fchmodSync(fd, mode & 0o7777);
    if (mtime !== undefined) fs.futimesSync(fd, mtime / 1000, mtime / 1000);
    return { attr: attrIn(fs.fstatSync(fd)) };
  };
  const transport = {
    capabilities,
    token: 'links',
    maxIo: 1 << 20,
    async call(op, body = {}) {
      if (op === 'release') {
        fs.closeSync(handles.get(body.fh).fd);
        handles.delete(body.fh);
        return {};
      }
      if (op === 'setattr' && body.fh !== undefined) return byHandle(body);
      step(op, body);
      refused(op, body);
      if (op === 'rename') {
        above(join(top, body.from), body.fromParent);
        above(join(top, body.to), body.toParent);
        fs.renameSync(walked(body.from, op, body), walked(body.to, op, body));
        return {};
      }
      const path = walked(body.path ?? '', op, body);
      if (op !== 'list') above(path, body.parent);
      return ops[op](path, body) ?? {};
    },
    async read(fh, offset, size) {
      const { fd, path } = handles.get(fh);
      step('read', { path });
      const bytes = new Uint8Array(size);
      return bytes.slice(0, fs.readSync(fd, bytes, 0, size, offset));
    },
    async write(fh, offset, bytes) {
      const { fd, path } = handles.get(fh);
      step('write', { path });
      fs.writeSync(fd, bytes, 0, bytes.length, offset);
    },
    watch: (signal, event, open) =>
      new Promise((resolve) => {
        const ping = setInterval(() => event({ ping: 1 }), 15_000);
        signal.addEventListener('abort', () => resolve(clearInterval(ping)), { once: true });
        open?.();
      }),
  };
  host.connect = async () => {
    const { port1, port2 } = new MessageChannel();
    serveHostfsPort(port2, transport);
    return { port: port1, token: 'links', capabilities };
  };
  return host;
}
