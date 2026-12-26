import type { Rights } from './kept-rights.ts';
import type { MetaEntry, MetaUpdate } from './meta.ts';

export interface Handed {
  path: string;
  rights: Rights;
}

export function rightsOf(entry: Rights | undefined): Rights {
  const { uid, gid, mode, heir } = entry ?? {};
  return {
    ...(uid !== undefined && { uid }),
    ...(gid !== undefined && { gid }),
    ...(mode !== undefined && { mode }),
    ...(heir !== undefined && { heir }),
  };
}

const some = (rights: Rights) => Object.keys(rights).length > 0;

const same = (a: Rights, b: Rights) => JSON.stringify(rightsOf(a)) === JSON.stringify(rightsOf(b));

function withRights(
  path: string,
  entry: MetaEntry | undefined,
  rights: Rights,
  vacated: boolean
): MetaEntry {
  const {
    uid: _uid,
    gid: _gid,
    mode: _mode,
    heir: _heir,
    vacated: _vacated,
    copyCommit: _copy,
    ...rest
  } = entry ?? {};
  return { ...rest, path, ...rights, ...(vacated && { vacated }) };
}

export function handedRights(
  from: string,
  to: string,
  owner: Rights | undefined,
  rows: readonly MetaEntry[],
  over: MetaEntry | undefined
): Handed[] {
  const top = { ...rightsOf(rows.find(({ path }) => path === from)), ...rightsOf(owner) };
  const below = rows
    .filter((row) => row.path !== from && row.link === undefined)
    .map((row) => ({ path: to + row.path.slice(from.length), rights: rightsOf(row) }))
    .filter(({ rights }) => some(rights));
  return some(top) || some(rightsOf(over)) ? [{ path: to, rights: top }, ...below] : below;
}

export function handOver(
  { path, rights }: Handed,
  staged: boolean,
  before: Map<string, MetaEntry | undefined>
): MetaUpdate {
  return {
    path,
    change: (entry) => {
      before.set(path, entry);
      return withRights(path, entry, rights, staged);
    },
  };
}

export function takeBack({ path, rights }: Handed, before: MetaEntry | undefined): MetaUpdate {
  return {
    path,
    change: (entry) => {
      if (!entry || !same(entry, rights)) return entry;
      const row = withRights(path, entry, rightsOf(before), before?.vacated === true);
      return Object.keys(row).length > 1 ? row : undefined;
    },
  };
}
