import assert from 'node:assert/strict';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import {
  ALICE,
  BOB,
  movable,
  ownLocks,
  ROUTES,
  refused,
  rights,
  sharedLocks,
  WholeMeta,
} from './rename-keeps-rights.mjs';

export const SHARED = ROUTES.filter(([, { channel }]) => channel);
export const FILES = { a: 'file a', 'below/b': 'file b', 'below/c': 'file c' };
export const RIGHTS = {
  '': '1000:1000 755',
  '/a': '1000:1000 600',
  '/below': '1000:1000 700',
  '/below/b': '1000:1000 600',
  '/below/c': '1000:1000 644',
};
const JOURNAL = '/.slicc-renames';
export const never = () => new Promise(() => {});
export const refuse = () => Promise.reject(refused());
export const alices = (mode) => ({ owner: { ...ALICE, mode } });

export async function prepared(t, { channel, moves }, { existing = true, peers = false } = {}) {
  t.mock.method(console, 'warn', () => {});
  const root = memoryRoot();
  const meta = new WholeMeta();
  const tabs = peers && { name: crypto.randomUUID(), locks: sharedLocks() };
  const alone = () => ({ name: crypto.randomUUID(), locks: ownLocks() });
  const opened = (store, { name, locks }) => {
    const fs = new OpfsFs(root, store, channel ? name : undefined, { locks });
    fs.trackOwners();
    return fs;
  };
  const start = (store = meta) => opened(store, tabs || alone());
  const fs = start();
  await fs.mkdir('/srv', { owner: { uid: 0, gid: 0, mode: 0o777 } });
  await fs.mkdir('/srv/old', alices(0o755));
  await fs.mkdir('/srv/old/below', alices(0o700));
  for (const [file, text] of Object.entries(FILES)) {
    await fs.writeFile(`/srv/old/${file}`, text);
    await fs.chown(`/srv/old/${file}`, { ...ALICE, mode: file === 'below/c' ? 0o644 : 0o600 });
  }
  await fs.symlink('a', '/srv/old/link');
  if (existing) await fs.mkdir('/srv/new', { owner: { ...BOB, mode: 0o777 } });
  const srv = await root.getDirectoryHandle('srv');
  const old = await srv.getDirectoryHandle('old');
  movable(old, moves === 'all');
  const file = await old.getFileHandle('a');
  movable(file, moves !== 'none');
  return {
    root,
    srv,
    file,
    meta,
    start,
    alone: () => opened(meta, alone()),
    ino: (await fs.stat('/srv/old')).ino,
  };
}

export async function found(dir, at = '') {
  const files = [];
  for await (const child of dir.values())
    if (child.kind === 'file')
      files.push([`${at}${child.name}`, await (await child.getFile()).text()]);
    else files.push(...(await found(child, `${at}${child.name}/`)));
  return files;
}

export async function allThere(srv, when, more = {}) {
  const files = await found(srv);
  for (const [name, text] of Object.entries({ ...FILES, ...more }))
    assert.ok(
      files.some(([path, content]) => path.endsWith(`/${name}`) && content === text),
      `${when}: ${name} is gone, left are ${files.map(([path]) => path)}`
    );
}

export async function whole(fs, at, ino) {
  for (const [below, expected] of Object.entries(RIGHTS))
    assert.equal(await rights(fs, `${at}${below}`), expected, `${at}${below}`);
  for (const [file, text] of Object.entries(FILES))
    assert.equal(await fs.readFile(`${at}/${file}`), text);
  assert.equal(await fs.readlink(`${at}/link`), 'a');
  assert.equal((await fs.stat(at)).ino, ino);
}

export function clock(t) {
  const now = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => now.call(Date) + ahead);
  return {
    skip: (ms) => {
      ahead += ms;
    },
  };
}

export const journal = async (meta) => (await meta.under(JOURNAL)).filter(({ rename }) => rename);
