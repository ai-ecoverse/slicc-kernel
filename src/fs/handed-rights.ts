import type { Rights } from './kept-rights.ts';
import type { MetaEntry, MetaUpdate } from './meta.ts';

const OPEN = 0o755;
const OWNER_ONLY = 0o700;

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

export const hasRights = (entry: Rights | undefined) => Object.keys(rightsOf(entry)).length > 0;

export const sameRights = (a: Rights | undefined, b: Rights) =>
  JSON.stringify(rightsOf(a)) === JSON.stringify(rightsOf(b));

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
    .filter(({ rights }) => hasRights(rights));
  return hasRights(top) || hasRights(over) ? [{ path: to, rights: top }, ...below] : below;
}

export function topAlone(to: string, handed: readonly Handed[]): Handed[] {
  const top = handed.find(({ path }) => path === to);
  const { rights = {} } = top ?? {};
  const [uid, gid] = rights.heir ?? [rights.uid, rights.gid];
  const covered = handed.every(
    (each) =>
      each === top ||
      (each.rights.heir === undefined &&
        (each.rights.uid ?? uid) === uid &&
        (each.rights.gid ?? gid) === gid &&
        ((each.rights.mode ?? OPEN) & OPEN) === OPEN)
  );
  if (covered) return top ? [top] : [];
  return [{ path: to, rights: { ...rights, mode: (rights.mode ?? OPEN) & OWNER_ONLY } }];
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
      if (!entry || !sameRights(entry, rights)) return entry;
      const row = withRights(path, entry, rightsOf(before), before?.vacated === true);
      return Object.keys(row).length > 1 ? row : undefined;
    },
  };
}
