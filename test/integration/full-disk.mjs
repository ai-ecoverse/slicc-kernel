import { memoryRoot } from '../../dist/node.js';

const full = () => new DOMException('no space left', 'QuotaExceededError');

const CHUNK = 1024 * 1024;

export function smallDisk({ drops = false, handles = false } = {}) {
  const top = memoryRoot();
  const disk = {
    limit: Number.POSITIVE_INFINITY,
    blocks: Number.POSITIVE_INFINITY,
    seen: () => undefined,
    root: undefined,
    used,
    leave,
    names,
  };

  function names() {
    return top.children.keys();
  }

  function used(at = top) {
    if (at.kind === 'file') return at.data.size;
    return [...at.children.values()].reduce((sum, child) => sum + used(child), 0);
  }

  function leave(bytes) {
    disk.limit = used() + bytes;
  }

  const lacks = (file, size) =>
    size > file.data.size && used() - file.data.size + size > disk.limit;

  function accessTo(file) {
    let bytes;
    let loaded;
    const keep = (next) => {
      bytes = next;
      const blobs = [];
      for (let at = 0; at < next.length; at += CHUNK)
        blobs.push(new Blob([next.slice(at, at + CHUNK)]));
      loaded = Object.assign(Object.create(Object.getPrototypeOf(file.data)), {
        blobs,
        size: next.length,
      });
      file.data = loaded;
      file.version++;
      file.lastModified = Date.now();
    };
    const resized = (size) => {
      const next = new Uint8Array(size);
      next.set(bytes.subarray(0, size));
      return next;
    };
    const written = (part, at) => {
      const next = resized(Math.max(bytes.length, at + part.length));
      next.set(part, at);
      return next;
    };
    return async () => {
      if (loaded !== file.data) {
        const { data } = file;
        bytes = new Uint8Array(await new Blob(data.blobs).arrayBuffer());
        loaded = data;
      }
      return {
        getSize: () => bytes.length,
        flush: () => {},
        close: () => {},
        truncate: (size) => {
          if (lacks(file, size)) throw full();
          keep(resized(size));
        },
        write: (data, { at }) => {
          const most = Math.max(bytes.length, disk.limit - used() + bytes.length);
          const part = data.subarray(0, Math.min(disk.blocks, Math.max(0, most - at)));
          if (part.length === 0) return 0;
          disk.blocks -= part.length;
          if (part.length > 1)
            disk.seen(file.name, written(part.subarray(0, part.length >> 1), at));
          keep(written(part, at));
          disk.seen(file.name, bytes);
          return part.length;
        },
      };
    };
  }

  function limitedFile(file) {
    if (Object.hasOwn(file, 'createWritable')) return file;
    if (handles) file.createSyncAccessHandle = accessTo(file);
    const open = file.createWritable;
    file.createWritable = async (options) => {
      const writable = await open.call(file, options);
      let size = options?.keepExistingData ? file.data.size : 0;
      let at = 0;
      const reach = (end) => {
        if (!drops && lacks(file, end)) throw full();
        size = end;
      };
      const truncate = async (to) => {
        reach(to);
        await writable.truncate(to);
      };
      return {
        truncate,
        seek: async (to) => {
          at = to;
        },
        abort: () => writable.abort(),
        write: async (data) => {
          if (data?.type === 'truncate') return truncate(data.size);
          if (data?.type) at = data.position ?? at;
          const bytes = data?.type ? data.data : data;
          if (bytes === undefined) return;
          const length =
            typeof bytes === 'string' ? Buffer.byteLength(bytes) : (bytes.byteLength ?? bytes.size);
          reach(Math.max(size, at + length));
          await writable.write({ type: 'write', position: at, data: bytes });
          at += length;
        },
        close: async () => {
          const fits = Math.max(0, disk.limit - used() + file.data.size);
          if (lacks(file, size)) {
            if (!drops) throw full();
            await writable.truncate(fits);
          }
          await writable.close();
        },
      };
    };
    return file;
  }

  function limited(handle) {
    if (handle?.kind === 'file') return limitedFile(handle);
    if (!handle || Object.hasOwn(handle, 'createExclusiveChild')) return handle;
    for (const name of [
      'getFileHandle',
      'getDirectoryHandle',
      'createExclusiveChild',
      'prepareExclusiveDirectory',
      'copyFileExclusive',
    ]) {
      const make = handle[name];
      handle[name] = async (child, ...rest) => {
        const creates = !name.startsWith('get') || rest[0]?.create;
        const bytes = name === 'copyFileExclusive' ? rest[0].size : 0;
        if (creates && !handle.children.has(child) && used() + bytes >= disk.limit) throw full();
        return limited(await make.call(handle, child, ...rest));
      };
    }
    return handle;
  }

  limited(top);
  disk.root = new Proxy(top, {
    get(target, key) {
      if (key === 'resolve')
        return (handle) => target.resolve(handle === disk.root ? target : handle);
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return disk;
}
