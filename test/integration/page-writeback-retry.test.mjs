import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { PAGE, RUN } from '../../src/fs/pages.ts';
import { AsyncRangedFile, RangedFile } from '../../src/fs/ranged.ts';

const FAR = RUN + 10;

function backing(initial) {
  let bytes = new Uint8Array(initial);
  const faults = [];
  const fail = (what) => {
    const i = faults.findIndex((f) => f(what));
    if (i < 0) return;
    faults.splice(i, 1);
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  };
  const io = {
    pread: (_, at, n) => bytes.slice(at, at + n),
    pwrite: (_, at, data) => {
      fail({ at, end: at + data.length });
      if (at + data.length > bytes.length) {
        const grown = new Uint8Array(at + data.length);
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(data, at);
    },
    truncate: (_, size) => {
      fail({ size });
      const next = new Uint8Array(size);
      next.set(bytes.subarray(0, Math.min(size, bytes.length)));
      bytes = next;
    },
  };
  const later = {
    pread: async (...a) => io.pread(...a),
    pwrite: async (...a) => io.pwrite(...a),
    truncate: async (...a) => io.truncate(...a),
  };
  return { stored: () => bytes, faults, io, later };
}

const covering = (offset) => (w) => w.at !== undefined && w.at <= offset && offset < w.end;
const sized = (size) => (w) => w.size === size;

function expect(length, ...parts) {
  const out = new Uint8Array(length);
  for (const [at, data] of parts) out.set(data, at);
  return out;
}

const same = (a, b, message) =>
  assert.ok(Buffer.from(a).equals(Buffer.from(b)), `${message}: ${a.length} bytes`);

const cases = [
  [
    'a write-back that fails at a later run after a shrink keeps the runs that landed when it is retried',
    () => new Uint8Array(4 * PAGE).fill(1),
    covering(3 * PAGE),
    async (f) => {
      await f.read(0, 4 * PAGE);
      f.truncate(PAGE);
      await f.write(PAGE, new Uint8Array(PAGE).fill(7));
      await f.write(3 * PAGE, Uint8Array.of(9));
    },
    () =>
      expect(
        3 * PAGE + 1,
        [0, new Uint8Array(PAGE).fill(1)],
        [PAGE, new Uint8Array(PAGE).fill(7)],
        [3 * PAGE, Uint8Array.of(9)]
      ),
  ],
  [
    'a write-back that fails past 1 MiB after a cut to nothing keeps the first byte when it is retried',
    () => new Uint8Array(100).fill(1),
    covering(FAR),
    async (f) => {
      f.truncate(0);
      await f.write(0, Uint8Array.of(1));
      await f.write(FAR, Uint8Array.of(2));
    },
    () => expect(FAR + 1, [0, Uint8Array.of(1)], [FAR, Uint8Array.of(2)]),
  ],
  [
    'a write-back whose extension fails after a shrink keeps the runs that landed when it is retried',
    () => new Uint8Array(100).fill(1),
    sized(3 * PAGE),
    async (f) => {
      f.truncate(10);
      await f.write(20, Uint8Array.of(5));
      f.truncate(3 * PAGE);
    },
    () => expect(3 * PAGE, [0, new Uint8Array(10).fill(1)], [20, Uint8Array.of(5)]),
  ],
  [
    'a write-back whose cut fails cuts and writes everything when it is retried',
    () => new Uint8Array(100).fill(1),
    sized(10),
    async (f) => {
      f.truncate(10);
      await f.write(0, Uint8Array.of(5));
      await f.write(FAR, Uint8Array.of(2));
    },
    () =>
      expect(FAR + 1, [0, Uint8Array.of(5, 1, 1, 1, 1, 1, 1, 1, 1, 1)], [FAR, Uint8Array.of(2)]),
  ],
];

for (const [label, initial, fault, steps, wanted] of cases) {
  for (const kind of ['RangedFile', 'AsyncRangedFile']) {
    test(`${label} (${kind})`, async () => {
      const b = backing(initial());
      const f =
        kind === 'RangedFile'
          ? new RangedFile(b.io, '/f', b.stored().length)
          : new AsyncRangedFile(b.later, '/f', b.stored().length);
      await steps(f);
      b.faults.push(fault);
      await assert.rejects(async () => f.flush(), { code: 'ENOSPC' });
      assert.equal(b.faults.length, 0);
      await f.flush();
      same(b.stored(), wanted(), kind);
      assert.equal(f.size(), wanted().length);
    });
  }
}

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`,
      await readFile(file)
    );
  }
}

function faultyFile(file, faults) {
  const quota = () => new DOMException('the quota is spent', 'QuotaExceededError');
  const fail = (what) => {
    const i = faults.findIndex((f) => f(what));
    if (i < 0) return;
    faults.splice(i, 1);
    throw quota();
  };
  return new Proxy(file, {
    get(target, key) {
      if (key !== 'createWritable') {
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (options) => {
        const writable = await target.createWritable(options);
        return {
          write: async (data) => {
            if (data?.type === 'write' && data.position !== undefined)
              fail({
                name: target.name,
                at: data.position,
                end: data.position + data.data.length,
              });
            return writable.write(data);
          },
          seek: (at) => writable.seek(at),
          abort: () => writable.abort(),
          truncate: async (size) => {
            fail({ name: target.name, size });
            return writable.truncate(size);
          },
          close: () => writable.close(),
        };
      };
    },
  });
}

function faultyDir(dir, faults) {
  const files = new Map();
  const file = (h) => {
    if (!files.has(h)) files.set(h, faultyFile(h, faults));
    return files.get(h);
  };
  return new Proxy(dir, {
    get(target, key) {
      if (key === 'getDirectoryHandle')
        return async (...args) => faultyDir(await target.getDirectoryHandle(...args), faults);
      if (key === 'getFileHandle')
        return async (...args) => file(await target.getFileHandle(...args));
      if (key === 'values')
        return async function* () {
          for await (const h of target.values())
            yield h.kind === 'file' ? file(h) : faultyDir(h, faults);
        };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const PROGRAM = `export default async function main(ctx) {
  const [, mode, path, far] = ctx.argv;
  const out = [];
  const f = await ctx.open(path, { read: true, write: true, truncate: true });
  await f.write(0, Uint8Array.of(mode === 'extend' ? 5 : 1));
  if (mode === 'extend') await f.truncate(${3 * PAGE});
  else await f.write(Number(far), Uint8Array.of(2));
  for (let i = 0; i < 2; i++) {
    try {
      await f.sync();
      out.push('synced');
    } catch (err) {
      out.push(err.code);
    }
  }
  await f.close();
  await ctx.write(1, out.join(' ') + '\\n');
  return 0;
}`;

const python = (name, mode) =>
  [
    'import errno, os',
    `fd = os.open('${name}', os.O_RDWR)`,
    'os.ftruncate(fd, 0)',
    `os.pwrite(fd, bytes([${mode === 'extend' ? 5 : 1}]), 0)`,
    mode === 'extend' ? `os.ftruncate(fd, ${3 * PAGE})` : `os.pwrite(fd, bytes([2]), ${FAR})`,
    'out = []',
    'for i in range(2):',
    '    try:',
    '        os.fsync(fd)',
    "        out.append('synced')",
    '    except OSError as e:',
    '        out.append(errno.errorcode[e.errno])',
    'os.close(fd)',
    "print(' '.join(out))",
  ].join('\n');

async function booted(t) {
  const faults = [];
  const root = memoryRoot();
  const kernel = await createNodeKernel({ root: faultyDir(root, faults) });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python');
  await kernel.writeFile(
    '/node_modules/retrier/package.json',
    JSON.stringify({
      name: 'retrier',
      slicc: { commands: { retrier: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/retrier/main.mjs', PROGRAM);
  const stored = async (name) => {
    const dir = await root.getDirectoryHandle('tmp');
    const file = await (await dir.getFileHandle(name)).getFile();
    return new Uint8Array(await file.arrayBuffer());
  };
  return { kernel, faults, stored };
}

const guests = [
  ['a WASI descriptor', 'wasi', (name, mode) => ['python3', '-c', python(name, mode)]],
  [
    'a JS program descriptor opened with O_TRUNC',
    'js',
    (name, mode) => ['retrier', mode, name, String(FAR)],
  ],
];

for (const [label, id, argv] of guests) {
  test(`${label} whose fsync failed at a later run after a cut keeps the bytes that landed once fsync is retried`, {
    timeout: 300_000,
  }, async (t) => {
    const k = await booted(t);
    const name = `retry-${id}-run`;
    await k.kernel.writeFile(`/tmp/${name}`, new Uint8Array(100).fill(1));
    k.faults.push((w) => w.name === name && w.at !== undefined && w.at <= FAR && FAR < w.end);
    const r = await k.kernel.run(argv(name, 'run'), { cwd: '/tmp' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'ENOSPC synced');
    assert.equal(k.faults.length, 0);
    const after = await k.stored(name);
    same(after, expect(FAR + 1, [0, Uint8Array.of(1)], [FAR, Uint8Array.of(2)]), id);
  });

  test(`${label} whose fsync failed to extend the file after a cut keeps the bytes that landed once fsync is retried`, {
    timeout: 300_000,
  }, async (t) => {
    const k = await booted(t);
    const name = `retry-${id}-extend`;
    await k.kernel.writeFile(`/tmp/${name}`, new Uint8Array(100).fill(1));
    k.faults.push((w) => w.name === name && w.size === 3 * PAGE);
    const r = await k.kernel.run(argv(name, 'extend'), { cwd: '/tmp' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'ENOSPC synced');
    assert.equal(k.faults.length, 0);
    same(await k.stored(name), expect(3 * PAGE, [0, Uint8Array.of(5)]), id);
  });
}
