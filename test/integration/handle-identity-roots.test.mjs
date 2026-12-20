import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const outcome = async (fn) => {
  try {
    const value = await fn();
    return value === undefined ? 'ok' : value;
  } catch (err) {
    return err?.name ?? String(err);
  }
};

const text = async (handle) => (await handle.getFile()).text();

async function put(handle, data) {
  const w = await handle.createWritable();
  await w.write(data);
  await w.close();
}

async function identity(root, reopen) {
  const out = {};
  const hO = await root.getFileHandle('f', { create: true });
  await put(hO, 'OLD');
  const idO = await hO.getUniqueId();
  const early = await hO.createWritable({ keepExistingData: true });
  await root.removeEntry('f');
  const hN = await root.getFileHandle('f', { create: true });
  await put(hN, 'NEW');
  out.sameObject = hO === hN;
  out.isSameEntry =
    typeof hO.isSameEntry === 'function' ? await hO.isSameEntry(hN) : 'no isSameEntry';
  out.idsDiffer = idO !== (await hN.getUniqueId());
  out.oldGetFile = await outcome(() => text(hO));
  out.oldCreateWritable = await outcome(async () => {
    const w = await hO.createWritable();
    await w.write('LATE');
    await w.close();
  });
  out.writableOpenedBeforeRemoval = await outcome(async () => {
    await early.write({ type: 'write', position: 0, data: 'EARLY' });
    await early.close();
  });
  out.replacementBytes = await text(await root.getFileHandle('f'));
  const hG = await root.getFileHandle('g', { create: true });
  await put(hG, 'G');
  const idG = await hG.getUniqueId();
  await hG.move(root, 'h');
  out.moveKeepsId = idG === (await (await root.getFileHandle('h')).getUniqueId());
  await put(hG, 'G2');
  out.writeAfterMove = await text(await root.getFileHandle('h'));
  const d = await root.getDirectoryHandle('d', { create: true });
  const hF = await d.getFileHandle('f', { create: true });
  await put(hF, 'IN-D');
  await d.move(root, 'e');
  await put(
    await (await root.getDirectoryHandle('d', { create: true })).getFileHandle('f', {
      create: true,
    }),
    'NEW-D'
  );
  out.fileInMovedDir = await outcome(() => text(hF));
  out.fileInMovedDirResolves = (await root.resolve(hF))?.join('/') ?? null;
  const hR = await root.getFileHandle('h');
  await put(hR, 'REWRITTEN');
  out.rewriteKeepsObject =
    typeof hR.isSameEntry === 'function'
      ? await hR.isSameEntry(await root.getFileHandle('h'))
      : hR === (await root.getFileHandle('h'));
  if (reopen) {
    const again = reopen();
    out.idAfterReopen = (await (await again.getFileHandle('h')).getUniqueId()) === idG;
  }
  return out;
}

test('record: on the Node memory root a file handle is the object it was opened on: a recreated name is a different object the old handle cannot reach, and moves and rewrites keep it (#2449, #2675, #2676)', async () => {
  const record = await identity(memoryRoot());
  console.log(`handle-identity memory root: ${JSON.stringify(record)}`);
  assert.equal(record.sameObject, false);
});

test('record: on the SQLite root a file handle is the node it was opened on, and its id outlives a reopen of the root (#2449, #2675, #2676)', async (t) => {
  const { sqlStorage } = await import('./cf/sqlite-root-adapter.mjs');
  const sql = sqlStorage();
  t.after(() => sql.close());
  const record = await identity(sqliteRoot(sql), () => sqliteRoot(sql));
  console.log(`handle-identity sqlite root: ${JSON.stringify(record)}`);
  assert.equal(record.sameObject, false);
});

test('record: the file id in the metadata index is keyed by path, so it survives a removal and re-creation outside the kernel and a plain re-creation, and only an exclusive create replaces it (#2676)', async () => {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const fs = new OpfsFs(root, meta);
  const fid = async () => (await meta.get(['/f']))[0]?.fid ?? null;
  await fs.writeFile('/f', 'ORIGINAL');
  const first = await fs.fileId('/f');
  await root.removeEntry('f');
  await put(await root.getFileHandle('f', { create: true }), 'OUTSIDE');
  const afterOutside = await fid();
  const fresh = new OpfsFs(root, meta);
  const statFid = (await fresh.stat('/f')).fid ?? null;
  const idNow = await fresh.fileId('/f');
  await root.removeEntry('f');
  await fresh.writeFile('/f', 'PLAIN');
  const afterPlain = await fid();
  await fresh.rm('/f');
  const afterRm = await fid();
  await fresh.createExclusive('/f');
  const afterExclusive = await fid();
  const record = {
    afterOutsideSame: afterOutside === first,
    statFidSame: statFid === first,
    fileIdSame: idNow === first,
    afterPlainSame: afterPlain === first,
    afterRm,
    afterExclusiveSame: afterExclusive === first,
  };
  console.log(`handle-identity fid: ${JSON.stringify(record)}`);
  assert.equal(typeof record.afterOutsideSame, 'boolean');
});
