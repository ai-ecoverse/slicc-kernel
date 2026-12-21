import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { PAGE, RUN } from '../../src/fs/pages.ts';
import { AsyncRangedFile, RangedFile } from '../../src/fs/ranged.ts';
import { faultyRoot, install, stepped, stepping } from './cut-guests.mjs';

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

const ones = (n) => new Uint8Array(n).fill(1);

const same = (a, b, message) =>
  assert.ok(Buffer.from(a).equals(Buffer.from(b)), `${message}: ${a.length} bytes`);

const failing = async (b, fault, op) => {
  b.faults.push(fault);
  await assert.rejects(async () => op(), { code: 'ENOSPC' });
  assert.equal(b.faults.length, 0);
};

const cases = [
  [
    'a write-back that fails at a later run after a shrink keeps the runs that landed when it is retried',
    () => ones(4 * PAGE),
    async (f, b) => {
      await f.read(0, 4 * PAGE);
      await f.truncate(PAGE);
      await f.write(PAGE, new Uint8Array(PAGE).fill(7));
      await f.write(3 * PAGE, Uint8Array.of(9));
      await failing(b, covering(3 * PAGE), () => f.flush());
      await f.flush();
    },
    () =>
      expect(
        3 * PAGE + 1,
        [0, ones(PAGE)],
        [PAGE, new Uint8Array(PAGE).fill(7)],
        [3 * PAGE, Uint8Array.of(9)]
      ),
  ],
  [
    'a write-back that fails past 1 MiB after a cut to nothing keeps the first byte when it is retried',
    () => ones(100),
    async (f, b) => {
      await f.truncate(0);
      await f.write(0, Uint8Array.of(1));
      await f.write(FAR, Uint8Array.of(2));
      await failing(b, covering(FAR), () => f.flush());
      await f.flush();
    },
    () => expect(FAR + 1, [0, Uint8Array.of(1)], [FAR, Uint8Array.of(2)]),
  ],
  [
    'a grow that fails is reported by the truncate, and the write-back neither grows nor cuts the file',
    () => ones(100),
    async (f, b) => {
      await f.truncate(10);
      await f.write(20, Uint8Array.of(5));
      await failing(b, sized(3 * PAGE), () => f.truncate(3 * PAGE));
      assert.equal(f.size(), 21);
      await f.flush();
    },
    () => expect(21, [0, ones(10)], [20, Uint8Array.of(5)]),
  ],
  [
    'a cut that fails is reported by the truncate, and no write-back makes it later',
    () => ones(100),
    async (f, b) => {
      await failing(b, sized(10), () => f.truncate(10));
      assert.equal(f.size(), 100);
      await f.write(0, Uint8Array.of(5));
      await f.write(FAR, Uint8Array.of(2));
      await f.flush();
    },
    () => expect(FAR + 1, [0, Uint8Array.of(5)], [1, ones(99)], [FAR, Uint8Array.of(2)]),
  ],
  [
    'a truncate after a write-back that failed partway cuts the run that had landed past the old end',
    () => ones(PAGE),
    async (f, b) => {
      await f.read(0, PAGE);
      await f.write(2 * PAGE, Uint8Array.of(5));
      await f.write(4 * PAGE, Uint8Array.of(6));
      await failing(b, covering(4 * PAGE), () => f.flush());
      await f.truncate(PAGE + 10);
      await f.write(6 * PAGE, Uint8Array.of(8));
      await f.flush();
    },
    () => expect(6 * PAGE + 1, [0, ones(PAGE)], [6 * PAGE, Uint8Array.of(8)]),
  ],
];

for (const [label, initial, steps, wanted] of cases) {
  for (const kind of ['RangedFile', 'AsyncRangedFile']) {
    test(`${label} (${kind})`, async () => {
      const b = backing(initial());
      const f =
        kind === 'RangedFile'
          ? new RangedFile(b.io, '/f', b.stored().length)
          : new AsyncRangedFile(b.later, '/f', b.stored().length);
      await steps(f, b);
      same(b.stored(), wanted(), kind);
      assert.equal(f.size(), wanted().length);
    });
  }
}

async function booted(t) {
  const faults = [];
  const root = memoryRoot();
  const kernel = await createNodeKernel({ root: faultyRoot(root, faults) });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python');
  await stepping(kernel);
  const stored = async (name) => {
    const dir = await root.getDirectoryHandle('tmp');
    const file = await (await dir.getFileHandle(name)).getFile();
    return new Uint8Array(await file.arrayBuffer());
  };
  return { kernel, faults, stored };
}

const guests = [
  [
    'a WASI descriptor',
    'wasi',
    (name, steps) => ['python3', '-c', stepped(name, ['cut:0', ...steps])],
  ],
  [
    'a JS program descriptor opened with O_TRUNC',
    'js',
    (name, steps) => ['stepper', 'trunc', name, ...steps],
  ],
];

const leading = (id) => (id === 'wasi' ? 'cut ' : '');

for (const [label, id, argv] of guests) {
  test(`${label} whose fsync failed at a later run after a cut keeps the bytes that landed once fsync is retried`, {
    timeout: 300_000,
  }, async (t) => {
    const k = await booted(t);
    const name = `retry-${id}-run`;
    await k.kernel.writeFile(`/tmp/${name}`, ones(100));
    k.faults.push((w) => w.name === name && w.at !== undefined && w.at <= FAR && FAR < w.end);
    const steps = ['write:0:1', `write:${FAR}:2`, 'sync', 'sync'];
    const r = await k.kernel.run(argv(name, steps), { cwd: '/tmp' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `${leading(id)}ENOSPC synced`);
    assert.equal(k.faults.length, 0);
    same(await k.stored(name), expect(FAR + 1, [0, Uint8Array.of(1)], [FAR, Uint8Array.of(2)]), id);
  });

  test(`${label} whose grow failed after a cut has its ftruncate report it, and fsync neither grows nor cuts the file`, {
    timeout: 300_000,
  }, async (t) => {
    const k = await booted(t);
    const name = `retry-${id}-extend`;
    await k.kernel.writeFile(`/tmp/${name}`, ones(100));
    k.faults.push((w) => w.name === name && w.size === 3 * PAGE);
    const steps = ['write:0:5', `cut:${3 * PAGE}`, 'size', 'sync', 'sync'];
    const r = await k.kernel.run(argv(name, steps), { cwd: '/tmp' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `${leading(id)}ENOSPC 1 synced synced`);
    assert.equal(k.faults.length, 0);
    same(await k.stored(name), Uint8Array.of(5), id);
  });

  test(`${label} that truncates after an fsync failed partway cuts the bytes that had landed past the old end`, {
    timeout: 300_000,
  }, async (t) => {
    const k = await booted(t);
    const name = `retry-${id}-stale`;
    await k.kernel.writeFile(`/tmp/${name}`, ones(PAGE));
    k.faults.push((w) => w.name === name && w.at !== undefined && w.at === 4 * PAGE);
    const steps = [
      `cut:${PAGE}`,
      `read:${PAGE}`,
      `write:${2 * PAGE}:5`,
      `write:${4 * PAGE}:6`,
      'sync',
      `cut:${PAGE + 10}`,
      `write:${6 * PAGE}:8`,
      'sync',
    ];
    const r = await k.kernel.run(argv(name, steps), { cwd: '/tmp' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(k.faults.length, 0);
    same(await k.stored(name), expect(6 * PAGE + 1, [6 * PAGE, Uint8Array.of(8)]), id);
    assert.equal(r.stdout.trim(), `${leading(id)}cut ENOSPC cut synced`);
  });
}
