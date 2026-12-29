import type { Rights } from './kept-rights.ts';
import type { MetaEntry, MetaUpdate } from './meta.ts';
import { ROOT_OWNER } from './owners.ts';

export type Arriving = NonNullable<MetaEntry['arriving']>;
type Perm = Pick<Rights, 'uid' | 'gid'> & { mode: number };

const OPEN = 0o755;
const SPECIAL = 0o7000;
const OWNER_ONLY = 0o700;

export interface Handed {
  path: string;
  rights: Rights;
}

export interface Given extends Handed {
  arriving?: Arriving | undefined;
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

export function withRights(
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
    arriving: _arriving,
    ...rest
  } = entry ?? {};
  return { ...rest, path, ...rights, ...(vacated && { vacated }) };
}

export function narrowed(want: Perm, now: Perm): Perm {
  const uid = want.uid === now.uid;
  const gid = want.gid === now.gid;
  const [owner, group, other] = [6, 3, 0].map((at) => (now.mode >> at) & 7) as [
    number,
    number,
    number,
  ];
  const either = group & other;
  const joined = uid ? 7 : owner;
  const seen =
    ((uid ? owner : either) << 6) |
    (((gid ? group : either) & joined) << 3) |
    ((gid ? other : either) & joined);
  return { ...want, mode: want.mode & (seen | (uid && gid ? now.mode & SPECIAL : 0)) };
}

export function arrived(entry: MetaEntry | undefined): MetaEntry | undefined {
  if (!entry?.arriving) return entry;
  const { arriving: _, vacated: _vacated, link: _link, dir: _dir, ...rest } = entry;
  return rest;
}

export function arrive(
  { path, rights, arriving }: Given,
  seen: (before: MetaEntry | undefined) => void
): MetaUpdate {
  return {
    path,
    change: (entry) => {
      seen(entry);
      const vacated = entry ? entry.vacated === true : arriving !== undefined;
      return { ...withRights(path, entry, rights, vacated), ...(arriving && { arriving }) };
    },
  };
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

function covered(top: Handed | undefined, handed: readonly Handed[]): boolean {
  const { rights = {} } = top ?? {};
  const [uid, gid] = rights.heir ?? [rights.uid, rights.gid];
  return handed.every(
    (each) =>
      each === top ||
      (each.rights.heir === undefined &&
        (each.rights.uid ?? uid) === uid &&
        (each.rights.gid ?? gid) === gid &&
        ((each.rights.mode ?? OPEN) & OPEN) === OPEN)
  );
}

const topOf = (to: string, handed: readonly Handed[]) => handed.find(({ path }) => path === to);

const ownerOnly = ({ mode = OPEN, ...rights }: Rights = {}): Rights => ({
  ...rights,
  mode: mode & OWNER_ONLY,
});

function severalOwners(top: Handed | undefined, handed: readonly Handed[]): boolean {
  const owners = handed.flatMap(({ rights: { uid, heir } }) => [uid ?? [], heir?.[0] ?? []].flat());
  return new Set(owners).size > (top?.rights.uid === undefined ? 0 : 1);
}

export function topAlone(to: string, handed: readonly Handed[]): Handed[] {
  const top = topOf(to, handed);
  if (covered(top, handed)) return top ? [top] : [];
  const shut = severalOwners(top, handed);
  const rights = shut ? { ...ROOT_OWNER, mode: OWNER_ONLY } : ownerOnly(top?.rights);
  return [{ path: to, rights }];
}

export function olderTopAlone(to: string, handed: readonly Handed[]): Handed[] {
  const top = topOf(to, handed);
  if (covered(top, handed) || !severalOwners(top, handed)) return [];
  return [{ path: to, rights: ownerOnly(top?.rights) }];
}

export function sentFolder(
  from: string,
  ino: number,
  rows: readonly MetaEntry[],
  owner: Rights | undefined
): Arriving {
  const source = rows.find(({ path }) => path === from);
  return {
    from,
    ino: source?.ino ?? ino,
    folder: { rows: rows.length, owner: rightsOf(owner) },
  };
}

export function sentWhole({ from, ino, folder }: Arriving, rows: readonly MetaEntry[]): boolean {
  const source = rows.find(({ path }) => path === from);
  const same = source?.link === undefined && (source?.ino ?? ino) === ino;
  return same && folder !== undefined && rows.length >= folder.rows;
}

export function untouched(
  to: string,
  handed: readonly Handed[],
  rows: readonly MetaEntry[]
): boolean {
  const given = handed.filter(({ path }) => path !== to);
  const found = new Map(
    rows
      .filter((row) => row.path !== to && (row.link !== undefined || hasRights(row)))
      .map((row) => [row.path, row])
  );
  if (found.size === 0) return true;
  return (
    found.size === given.length &&
    given.every(({ path, rights }) => sameRights(found.get(path), rights))
  );
}

export function leavesOpen(
  to: string,
  handed: readonly Handed[],
  stored: MetaEntry | undefined
): boolean {
  const is = ({ rights }: Pick<Handed, 'rights'>) => sameRights(stored, rights);
  if (topAlone(to, handed).some(is)) return false;
  return [{ rights: {} }, topOf(to, handed) ?? [], olderTopAlone(to, handed)].flat().some(is);
}

export const leftRights = (to: string, handed: readonly Handed[]): Rights =>
  topAlone(to, handed)[0]?.rights ?? {};

export function handOver(
  { path, rights, arriving }: Given,
  staged: boolean,
  before: Map<string, MetaEntry | undefined>
): MetaUpdate {
  return {
    path,
    change: (entry) => {
      before.set(path, entry);
      return { ...withRights(path, entry, rights, staged), ...(arriving && { arriving }) };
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

export const stillGiven = (entry: MetaEntry | undefined, { rights, arriving }: Given) =>
  sameRights(entry, rights) && JSON.stringify(entry?.arriving) === JSON.stringify(arriving);

export function retract(given: Given, before: MetaEntry | undefined): MetaUpdate {
  const { path } = given;
  return {
    path,
    change: (entry) => {
      if (!stillGiven(entry, given)) return entry;
      const vacated = before?.vacated === true && entry?.vacated === true;
      const row = withRights(path, entry, rightsOf(before), vacated);
      return Object.keys(row).length > 1 ? row : undefined;
    },
  };
}
