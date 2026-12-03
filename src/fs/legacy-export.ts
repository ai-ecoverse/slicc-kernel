import { bytesMatch } from './legacy-partial.ts';
import type { MetaEntry } from './meta.ts';
import { snapshotPart } from './snapshot-part.ts';
import { fsError, normalizePath } from './types.ts';

type Directory = FileSystemDirectoryHandle;
type Physical = FileSystemFileHandle | Directory;
export type LegacySnapshotReader = { root: Directory; meta: { all(): Promise<MetaEntry[]> } };
export type LegacyInspection = {
  kind: 'ambiguous-legacy-rename';
  intent: string;
  from: string;
  to: string;
};
const MAGIC = 'slicc-legacy-export-v1';
function originalPath(p: string) {
  return normalizePath(p) === p && p.startsWith('/') && p !== '/';
}
async function physical(root: Directory, path: string): Promise<Physical | undefined> {
  const parts = path.slice(1).split('/'),
    name = parts.pop()!;
  let dir = root;
  try {
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    try {
      return await dir.getDirectoryHandle(name);
    } catch (err) {
      if ((err as Error).name !== 'TypeMismatchError') throw err;
      return await dir.getFileHandle(name);
    }
  } catch (err) {
    if ((err as Error).name === 'NotFoundError') return undefined;
    throw err;
  }
}
export async function inspectOldRenames(reader: LegacySnapshotReader): Promise<LegacyInspection[]> {
  const rows = await reader.meta.all(),
    map = new Map(rows.map((r) => [r.path, r])),
    out: LegacyInspection[] = [];
  for (const { path, rename: r } of rows) {
    if (
      !r ||
      !path.startsWith('/.slicc-renames/') ||
      !originalPath(r.from) ||
      !originalPath(r.to) ||
      r.sourceCleanup !== undefined ||
      r.emptyBackup ||
      r.migration ||
      r.rollForward ||
      r.retainedCopy ||
      r.nativeSource ||
      r.targetBound ||
      r.replaceId
    )
      continue;
    if (
      map.get(r.from)?.vacated ||
      map.get('rename-target:' + path)?.replayDirectory ||
      map.get('rename-target:' + path)?.replayPath
    )
      continue;
    if (
      (await physical(reader.root, r.from))?.kind === 'directory' &&
      (await physical(reader.root, r.to))?.kind === 'directory'
    )
      out.push({ kind: 'ambiguous-legacy-rename', intent: path, from: r.from, to: r.to });
  }
  return out;
}
function canonical(rows: MetaEntry[]) {
  return JSON.stringify([...rows].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
}
async function fresh(dir: Directory, name: string) {
  for await (const n of dir.keys()) if (n === name) throw fsError('EEXIST', name);
}
async function write(dir: Directory, name: string, data: string | File) {
  await fresh(dir, name);
  const f = await dir.getFileHandle(name, { create: true }),
    w = await f.createWritable();
  try {
    if (typeof data === 'string') await w.write(data);
    else
      for (let at = 0; at < data.size; at += 65536) {
        const bytes = await snapshotPart(data, at, 65536);
        await w.write(bytes as Uint8Array<ArrayBuffer>);
      }
    await w.close();
  } catch (err) {
    await w.abort().catch(() => undefined);
    throw err;
  }
}
async function copy(from: Directory, to: Directory) {
  for await (const h of from.values()) {
    if (h.kind === 'file') await write(to, h.name, await h.getFile());
    else {
      await fresh(to, h.name);
      await copy(h, await to.getDirectoryHandle(h.name, { create: true }));
    }
  }
}
async function namesOf(dir: Directory) {
  const names: string[] = [];
  for await (const name of dir.keys()) names.push(name);
  return names;
}
async function compare(from: Directory, to: Directory) {
  const names = new Set(await namesOf(to));
  for await (const h of from.values()) {
    if (!names.delete(h.name)) throw fsError('EIO', h.name);
    if (h.kind === 'directory') {
      await compare(h, await to.getDirectoryHandle(h.name));
    } else if (
      !(await bytesMatch(await h.getFile(), await (await to.getFileHandle(h.name)).getFile()))
    )
      throw fsError('EIO', h.name);
  }
  if (names.size) throw fsError('EIO', 'unexpected export entries');
}
function header(inspection: LegacyInspection) {
  return JSON.stringify({
    format: MAGIC,
    intent: inspection.intent,
    from: inspection.from,
    to: inspection.to,
  });
}
async function checked(reader: LegacySnapshotReader, intent: string) {
  const inspection = (await inspectOldRenames(reader)).find((r) => r.intent === intent);
  if (!inspection) throw fsError('EINVAL', 'not an ambiguous legacy directory rename');
  return inspection;
}
async function source(reader: LegacySnapshotReader, path: string) {
  const d = await physical(reader.root, path);
  if (d?.kind !== 'directory') throw fsError('ESTALE', path);
  return d;
}
export async function exportOldRename(
  reader: LegacySnapshotReader,
  intent: string,
  sink: Directory
) {
  const inspection = await checked(reader, intent);
  if (
    reader.root === sink ||
    (await reader.root.resolve(sink)) !== null ||
    (await sink.resolve(reader.root)) !== null
  )
    throw fsError('EINVAL', 'export storage must be disjoint');
  for await (const _ of sink.keys()) throw fsError('ENOTEMPTY', 'export storage');
  const rows = canonical(await reader.meta.all());
  await write(sink, 'record.json', header(inspection));
  await write(sink, 'metadata.json', rows);
  for (const [slot, path] of [
    ['source', inspection.from],
    ['destination', inspection.to],
  ] as const) {
    await fresh(sink, slot);
    await copy(await source(reader, path), await sink.getDirectoryHandle(slot, { create: true }));
  }
}
export async function verifyOldRenameExport(
  reader: LegacySnapshotReader,
  intent: string,
  sink: Directory
) {
  const record = await checked(reader, intent),
    names = (await namesOf(sink)).sort();
  if (names.join('\0') !== ['destination', 'metadata.json', 'record.json', 'source'].join('\0'))
    throw fsError('EIO', 'export layout');
  const text = async (name: string) => (await (await sink.getFileHandle(name)).getFile()).text();
  if (
    (await text('record.json')) !== header(record) ||
    (await text('metadata.json')) !== canonical(await reader.meta.all())
  )
    throw fsError('EIO', 'export metadata mismatch');
  await compare(await source(reader, record.from), await sink.getDirectoryHandle('source'));
  await compare(await source(reader, record.to), await sink.getDirectoryHandle('destination'));
  return record;
}
