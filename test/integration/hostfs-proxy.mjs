import { randomBytes } from 'node:crypto';
import { constants, watch } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, relative, resolve, sep } from 'node:path';
import { serveHostfsPort } from '../../dist/node.js';
import { overPort } from './page/hostfs-http.js';

const STATUS = {
  ENOENT: 404,
  EACCES: 403,
  EPERM: 403,
  EROFS: 403,
  EEXIST: 409,
  ENOTEMPTY: 409,
  EISDIR: 409,
  ENOTDIR: 409,
  EBUSY: 409,
  ESTALE: 409,
  EINVAL: 400,
  ENAMETOOLONG: 400,
  EBADF: 410,
  ENOSPC: 507,
  EFBIG: 507,
};

const fail = (code, message = code) => Object.assign(new Error(message), { code });

function cors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin ?? '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Expose-Headers', 'X-Proxy-Error, X-Hostfs-Errno, ETag');
}

function refuse(res, status, error) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'X-Proxy-Error': '1' });
  res.end(JSON.stringify({ error }));
}

function errno(res, err) {
  const code = typeof err?.code === 'string' ? err.code : 'EIO';
  if (res.headersSent) return res.destroy();
  res.writeHead(STATUS[code] ?? 500, {
    'Content-Type': 'application/json',
    'X-Hostfs-Errno': code,
  });
  res.end(JSON.stringify({ errno: code, message: err?.message ?? code }));
}

async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function json(res, value) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}

const windowsMode = (mode) => (mode & 0o200 ? 0o666 : 0o444);

function attrOf(st, windows = false) {
  return {
    kind: st.isDirectory() ? 'directory' : st.isSymbolicLink() ? 'symlink' : 'file',
    size: Number(st.size),
    mtime: Number(st.mtimeMs),
    mode: windows && st.isFile() ? windowsMode(Number(st.mode)) : Number(st.mode),
    ino: Number(st.ino),
    etag: `"${st.size.toString(16)}-${st.mtimeNs.toString(16)}-${st.ino.toString(16)}"`,
  };
}

const lstatOf = (path) => fsp.lstat(path, { bigint: true });

export async function hostfsProxy({
  folders,
  key = randomBytes(32).toString('base64url'),
  pingMs = 15000,
  maxIo = 16 * 1024 * 1024,
  capabilities = {},
  umask = 0o022,
  ignoresMode = false,
  windows = false,
}) {
  const directories = new Map();
  let nextKey = 0;
  const inodeOf = (st) => `${st.dev}-${st.ino}`;
  const keyOf = (st) => {
    const inode = inodeOf(st);
    if (!directories.has(inode)) directories.set(inode, `d${++nextKey}`);
    return directories.get(inode);
  };
  const removeDirectory = async (path) => {
    const st = await lstatOf(path);
    await fsp.rmdir(path);
    directories.delete(inodeOf(st));
  };
  const shown = (st) => ({
    ...attrOf(st, windows),
    ...(capabilities.checkedChmod && st.isDirectory() ? { directoryKey: keyOf(st) } : {}),
  });
  const chmodDirectory = async (path, key, mode) => {
    const dir = await fsp.open(path, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      if (keyOf(await dir.stat({ bigint: true })) !== key) throw fail('ESTALE', path);
      await dir.chmod(mode);
    } finally {
      await dir.close();
    }
  };
  const kept = (mode) => (windows ? windowsMode(mode) : mode & 0o7777);
  const roots = new Map();
  for (const [name, path] of Object.entries(folders)) roots.set(name, await fsp.realpath(path));
  const tokens = new Map();
  const handles = new Map();
  const sockets = new Set();
  const counts = { grants: 0, watches: 0, opens: 0, reads: 0 };
  let muted = false;
  const faults = new Map();
  let nextFh = 0;

  function inside(root, rel) {
    const path = resolve(root, rel ?? '');
    if (path !== root && !path.startsWith(root + sep))
      throw fail('EACCES', `${rel} escapes the folder`);
    return path;
  }

  async function op(grant, req) {
    const { root, readonly } = grant;
    const write = () => {
      if (readonly) throw fail('EROFS', 'read-only folder');
    };
    const at = (rel) => inside(root, rel);
    switch (req.op) {
      case 'stat':
        return shown(await lstatOf(at(req.path)));
      case 'list': {
        const dir = at(req.path);
        const entries = [];
        for (const name of await fsp.readdir(dir)) {
          const st = await lstatOf(join(dir, name)).catch(() => null);
          if (st) entries.push({ name, attr: shown(st) });
        }
        return { entries };
      }
      case 'mkdir':
        write();
        await fsp.mkdir(at(req.path));
        return {};
      case 'rmdir':
        write();
        await removeDirectory(at(req.path));
        return {};
      case 'unlink': {
        write();
        const path = at(req.path);
        if (path === root) throw fail('EBUSY', 'the folder itself');
        if ((await fsp.lstat(path)).isDirectory()) throw fail('EISDIR', req.path);
        await fsp.unlink(path);
        return {};
      }
      case 'rename': {
        write();
        const from = at(req.from);
        const to = at(req.to);
        const [a, b] = await Promise.all([lstatOf(from), lstatOf(to).catch(() => null)]);
        if (b && a.ino === b.ino && a.dev === b.dev) return {};
        await fsp.rename(from, to);
        if (b?.isDirectory()) directories.delete(inodeOf(b));
        return {};
      }
      case 'symlink':
        write();
        await fsp.symlink(req.target, at(req.path));
        return {};
      case 'readlink':
        return { target: await fsp.readlink(at(req.path)) };
      case 'setattr': {
        write();
        const path = at(req.path);
        if (req.size !== undefined && capabilities.ranges) {
          if ((await fsp.lstat(path)).isDirectory()) throw fail('EISDIR', req.path);
          await fsp.truncate(path, req.size);
        }
        if (req.directory !== undefined) await chmodDirectory(path, req.directory, kept(req.mode));
        else if (req.mode !== undefined) await fsp.chmod(path, kept(req.mode));
        if (req.mtime !== undefined) {
          const st = await fsp.lstat(path);
          await fsp.utimes(path, st.atime, new Date(req.mtime));
        }
        return {};
      }
      case 'statfs': {
        const st = await fsp.statfs(root);
        return { bsize: st.bsize, blocks: st.blocks, bfree: st.bavail };
      }
      case 'open':
        return open(grant, req, at(req.path));
      case 'release': {
        const h = handles.get(req.fh);
        if (!h) throw fail('EBADF', `handle ${req.fh}`);
        handles.delete(req.fh);
        if (!h.write) return {};
        await h.file.close();
        return { attr: shown(await lstatOf(h.path)) };
      }
      default:
        throw fail('EINVAL', `unknown op ${req.op}`);
    }
  }

  async function open(grant, req, path) {
    counts.opens++;
    const st = await lstatOf(path).catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (st && req.exclusive) throw fail('EEXIST', req.path);
    if (st?.isDirectory()) throw fail('EISDIR', req.path);
    if (!st && !req.create) throw fail('ENOENT', req.path);
    const fh = ++nextFh;
    if (!req.write) {
      await (await fsp.open(path, 'r')).close();
      handles.set(fh, { path });
      return { fh, attr: shown(st) };
    }
    if (grant.readonly) throw fail('EROFS', 'read-only folder');
    const { mode = 0o666 } = req;
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw fail('EINVAL', 'mode');
    const file = await fsp.open(path, st ? 'r+' : 'wx+', 0o600);
    if (!st) await file.chmod(kept((ignoresMode ? 0o666 : mode) & ~umask));
    else if (req.truncate) await file.truncate(0);
    handles.set(fh, { path, write: true, file });
    return { fh, attr: shown(await file.stat({ bigint: true })), created: req.exclusive === true };
  }

  async function read(req, res) {
    counts.reads++;
    const h = handles.get(req.fh);
    if (!h) throw fail('EBADF', `handle ${req.fh}`);
    const st = await lstatOf(h.path);
    const etag = attrOf(st).etag;
    if (!h.write && req.ifMatch && req.ifMatch !== etag) throw fail('ESTALE', `${h.path} changed`);
    const file = await fsp.open(h.path, 'r');
    try {
      const size = Math.max(0, Math.min(req.size, maxIo, Number(st.size) - req.offset));
      const bytes = Buffer.alloc(size);
      const { bytesRead } = await file.read(bytes, 0, size, req.offset);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', ETag: etag });
      res.end(bytes.subarray(0, bytesRead));
    } finally {
      await file.close();
    }
  }

  async function put(req, res) {
    const head = JSON.parse(req.headers['x-hostfs-request'] ?? '{}');
    const h = handles.get(head.fh);
    if (!h?.write) throw fail('EBADF', `handle ${head.fh}`);
    const bytes = await body(req);
    if (bytes.length > maxIo) throw fail('EFBIG', `a chunk is at most ${maxIo} bytes`);
    await h.file.write(bytes, 0, bytes.length, head.offset);
    json(res, {});
  }

  function watchFolder(grant, req, res) {
    counts.watches++;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
    res.flushHeaders();
    let pending = new Set();
    let timer;
    const flush = () => {
      timer = undefined;
      const paths = [...pending];
      pending = new Set();
      if (paths.length) res.write(`${JSON.stringify({ paths })}\n`);
    };
    const watcher = watch(grant.root, { recursive: true }, (_event, name) => {
      if (muted) return;
      if (!name) {
        res.write(`${JSON.stringify({ all: true })}\n`);
        return;
      }
      const rel = relative(grant.root, join(grant.root, String(name)))
        .split(sep)
        .join('/');
      pending.add(rel);
      pending.add(rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
      timer ??= setTimeout(flush, 50);
    });
    const ping = setInterval(() => res.write('{"ping":1}\n'), pingMs);
    const stop = () => {
      watcher.close();
      clearInterval(ping);
      clearTimeout(timer);
    };
    req.on('close', stop);
    res.on('close', stop);
  }

  async function handle(req, res) {
    cors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers':
          'Content-Type, X-Bridge-Token, X-Hostfs-Token, X-Hostfs-Request',
        'Access-Control-Max-Age': '600',
      });
      return res.end();
    }
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/api/hostfs/grant' || path === '/api/hostfs/mounts') {
      if (req.headers['x-bridge-token'] !== key)
        return refuse(res, 403, 'proxy key missing or wrong');
      const ask = JSON.parse((await body(req)).toString() || '{}');
      if (path === '/api/hostfs/mounts')
        return json(
          res,
          [...roots.keys()].map((name) => ({ name, readonly: false }))
        );
      if (req.method === 'DELETE') {
        tokens.delete(ask.token);
        return json(res, {});
      }
      const root = roots.get(ask.mount);
      if (!root) return errno(res, fail('ENOENT', `no folder ${ask.mount}`));
      counts.grants++;
      const token = randomBytes(32).toString('base64url');
      tokens.set(token, { root, readonly: ask.readonly === true });
      return json(res, {
        token,
        mount: ask.mount,
        readonly: ask.readonly === true,
        capabilities: { maxIo, ...capabilities },
      });
    }
    const grant = tokens.get(req.headers['x-hostfs-token']);
    if (!grant) return refuse(res, 403, 'hostfs token missing or wrong');
    try {
      if (path === '/api/hostfs/write' && req.method === 'PUT') return await put(req, res);
      if (path === '/api/hostfs/watch' && req.method === 'POST')
        return watchFolder(grant, req, res);
      if (path !== '/api/hostfs' || req.method !== 'POST') return refuse(res, 404, 'not found');
      const call = JSON.parse((await body(req)).toString());
      if (faults.has(call.op)) throw fail(faults.get(call.op), `${call.op} fails on the host`);
      if (call.op === 'read') return await read(call, res);
      json(res, await op(grant, call));
    } catch (err) {
      if (windows && err.code === 'EACCES') err.code = 'EPERM';
      errno(res, err);
    }
  }

  const server = createServer((req, res) => void handle(req, res));
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;

  const served = new Set();

  async function httpGrant(name, readonly = false) {
    const response = await fetch(`${url}/api/hostfs/grant`, {
      method: 'POST',
      headers: { 'X-Bridge-Token': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mount: name, readonly }),
    });
    return { url, ...(await response.json()) };
  }

  async function grantFor(name, readonly = false) {
    const port = overPort(await httpGrant(name, readonly), serveHostfsPort);
    served.add(port.stop);
    return port.grant;
  }

  return {
    url,
    key,
    counts,
    grant: grantFor,
    httpGrant,
    revoke: () => tokens.clear(),
    fault(op, code) {
      if (code === undefined) faults.delete(op);
      else faults.set(op, code);
    },
    mute(on) {
      muted = on;
    },
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
    async start() {
      await new Promise((done) => server.listen(port, '127.0.0.1', done));
    },
    async close() {
      for (const stop of served) stop();
      for (const { file } of handles.values()) await file?.close();
      handles.clear();
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise((done) => server.close(done));
    },
  };
}
