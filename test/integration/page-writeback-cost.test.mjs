import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAGE } from '../../src/fs/pages.ts';
import { AsyncRangedFile, RangedFile } from '../../src/fs/ranged.ts';

const MIB = 1024 * 1024;

function backing(size) {
  const bytes = new Uint8Array(size).fill(0xee);
  const writes = { calls: 0, bytes: 0 };
  const io = {
    pread: (_, at, n) => bytes.slice(at, at + n),
    pwrite: (_, at, data) => {
      writes.calls++;
      writes.bytes += data.length;
      bytes.set(data, at);
    },
    truncate: () => {
      throw new Error('no truncate expected');
    },
  };
  const later = {
    pread: async (...a) => io.pread(...a),
    pwrite: async (...a) => io.pwrite(...a),
    truncate: async (...a) => io.truncate(...a),
  };
  return { bytes, writes, io, later };
}

const one = Uint8Array.of(1);

const workloads = [
  [
    'one byte',
    MIB,
    async (write) => {
      await write(10, one);
    },
    { calls: 1, bytes: 1 },
  ],
  [
    '1 MiB written in contiguous 4 KiB pieces',
    2 * MIB,
    async (write) => {
      for (let at = 0; at < MIB; at += 4096) await write(at, new Uint8Array(4096).fill(1));
    },
    { calls: 1, bytes: MIB },
  ],
  [
    'every other byte of one 64 KiB page',
    MIB,
    async (write) => {
      for (let at = 0; at < PAGE; at += 2) await write(at, one);
    },
    { calls: PAGE / 2, bytes: PAGE / 2 },
  ],
  [
    'every other byte of four 64 KiB pages',
    MIB,
    async (write) => {
      for (let at = 0; at < 4 * PAGE; at += 2) await write(at, one);
    },
    { calls: 2 * PAGE, bytes: 2 * PAGE },
  ],
];

for (const [label, size, workload, expected] of workloads) {
  test(`a write-back of ${label} writes only those bytes, in ${expected.calls} positioned writes`, async () => {
    for (const kind of ['sync', 'async']) {
      const b = backing(size);
      const f =
        kind === 'sync'
          ? new RangedFile(b.io, '/f', size)
          : new AsyncRangedFile(b.later, '/f', size);
      const written = new Uint8Array(size).fill(0xee);
      await workload(async (at, data) => {
        written.set(data, at);
        await f.write(at, data);
      });
      await f.flush();
      assert.deepEqual(b.writes, expected, kind);
      assert.ok(
        Buffer.from(b.bytes).equals(Buffer.from(written)),
        `${kind}: the gaps were written`
      );
    }
  });
}
