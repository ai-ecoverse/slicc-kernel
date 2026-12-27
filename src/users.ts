import { writeNames } from './fs/name-files.ts';
import { type NprocUsage, nprocLimit } from './fs/nproc.ts';
import { chain, ROOT_OWNER } from './fs/owners.ts';
import { type QuotaUsage, quotaLimit } from './fs/quota.ts';
import type { KernelFs, MakeStep, Owner, OwnerChange } from './fs/types.ts';
import { fsError, makeStep, normalizePath, writeNew } from './fs/types.ts';
import { parentOf, realTarget } from './fs/walk.ts';
import { type Cred, userCred } from './kernel/cred.ts';

export const PASSWD = '/etc/passwd';
export const GROUP = '/etc/group';
export const ROOT_HOME = '/root';
export const REMOVED_UIDS = '/etc/removed-uids';

export const DEFAULT_PASSWD =
  'root:x:0:0:root:/root:/bin/bash\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n';
export const DEFAULT_GROUP =
  'root:x:0:\ndialout:x:20:\nsudo:x:27:\nusers:x:100:\nnogroup:x:65534:\n';

const NAME = /^[a-z_][a-z0-9_.-]*$/;
const MAX_NAME = 255;
const FIRST_UID = 1000;
const LAST_UID = 60000;
const MAX_GID = 0xfffffffe;
const USERS_GROUP = 'users';
const HOME_DIR = /^\/home\/[^/]+$/;
const SYSTEM_DIRS: ReadonlySet<string> = new Set([
  '/',
  '/home',
  '/etc',
  '/usr',
  '/bin',
  '/lib',
  '/root',
  '/tmp',
  '/var',
  '/proc',
  '/dev',
  '/sys',
]);
const S_ISGID = 0o2000;
export const SYSTEM_PNPM_HOME = '/usr/local/share/pnpm';
export const PNPM_CONFIG =
  "minimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - '@ai-ecoverse/*'\n";

export interface Account {
  name: string;
  uid: number;
  gid: number;
  home: string;
  shell: string;
  groups: number[];
  umask?: number;
}

export interface AddUser {
  name: string;
  home?: string;
  groups?: string[];
  umask?: number;
  homeGroup?: string;
  homeMode?: number;
}

export interface AddGroup {
  gid: number;
}

export interface Group {
  name: string;
  gid: number;
  members: string[];
}

export interface RemoveUser {
  keepHome?: boolean;
}

interface PasswdRow {
  name: string;
  uid: number;
  gid: number;
  gecos: string;
  home: string;
  shell: string;
}

interface GroupRow {
  name: string;
  gid: number;
  members: string[];
}

interface OwnedMode extends Owner {
  mode: number;
}

const ROOT_DIR: OwnedMode = { ...ROOT_OWNER, mode: 0o755 };

type Rows<T> = Array<T | string>;

export const isAccountUid = (uid: number) => uid >= FIRST_UID && uid <= LAST_UID;

const isId = (text: string | undefined) => text !== undefined && /^\d+$/.test(text);

function lines(text: string): string[] {
  return text.split('\n').filter((line, i, all) => line !== '' || i < all.length - 1);
}

export function parsePasswd(text: string): Rows<PasswdRow> {
  return lines(text).map((line) => {
    const [name, , uid, gid, gecos = '', home = '/', shell = '/bin/sh'] = line.split(':');
    if (!name || !isId(uid) || !isId(gid)) return line;
    return { name, uid: Number(uid), gid: Number(gid), gecos, home, shell };
  });
}

export function parseGroup(text: string): Rows<GroupRow> {
  return lines(text).map((line) => {
    const [name, , gid, members = ''] = line.split(':');
    if (!name || !isId(gid)) return line;
    return { name, gid: Number(gid), members: members.split(',').filter(Boolean) };
  });
}

function formatPasswd(rows: Rows<PasswdRow>): string {
  const line = (r: PasswdRow) => `${r.name}:x:${r.uid}:${r.gid}:${r.gecos}:${r.home}:${r.shell}`;
  return `${rows.map((r) => (typeof r === 'string' ? r : line(r))).join('\n')}\n`;
}

function formatGroup(rows: Rows<GroupRow>): string {
  const line = (r: GroupRow) => `${r.name}:x:${r.gid}:${r.members.join(',')}`;
  return `${rows.map((r) => (typeof r === 'string' ? r : line(r))).join('\n')}\n`;
}

const codeOf = (err: unknown) => (err as { code?: unknown } | null)?.code;

const parsed = <T>(rows: Rows<T>): T[] => rows.filter((r): r is T => typeof r !== 'string');

function homeOf(home: unknown): string {
  if (typeof home !== 'string' || !home.startsWith('/') || /[:\r\n]/.test(home)) {
    throw fsError('EINVAL', `not a home directory: ${String(home)}`);
  }
  return normalizePath(home);
}

function freeId(users: PasswdRow[], groups: GroupRow[], removed: readonly number[]): number {
  const taken = new Set([...users.map((r) => r.uid), ...groups.map((r) => r.gid), ...removed]);
  let uid = FIRST_UID;
  while (taken.has(uid)) uid++;
  if (uid > LAST_UID) throw fsError('ENOSPC', 'no free user id');
  return uid;
}

export function credOf(account: Account): Cred {
  return userCred(account.uid, account.gid, account.groups);
}

export function pnpmHomeOf(account: Account, system = SYSTEM_PNPM_HOME): string {
  return account.uid === 0 ? system : `${account.home}/.local/share/pnpm`;
}

export function userEnv(account: Account, system?: string): Record<string, string> {
  const pnpm = pnpmHomeOf(account, system);
  return {
    HOME: account.home,
    USER: account.name,
    LOGNAME: account.name,
    SHELL: account.shell || '/bin/sh',
    PNPM_HOME: pnpm,
    NPM_CONFIG_PREFIX: account.uid === 0 ? '/usr/local' : `${account.home}/.local`,
    PATH: `${pnpm}/bin:/usr/local/bin:/usr/bin:/bin`,
  };
}

function groupsOf(groups: GroupRow[], names: string[]): GroupRow[] {
  return names.map((g) => {
    const row = groups.find((r) => r.name === g);
    if (!row) throw fsError('ENOENT', `no group ${g}`);
    return row;
  });
}

function homeModeOf(mode: unknown): number | undefined {
  if (mode === undefined) return undefined;
  if (!Number.isInteger(mode) || (mode as number) < 0 || (mode as number) > 0o7777) {
    throw fsError('EINVAL', `not a mode: ${String(mode)}`);
  }
  return mode as number;
}

function homeOwner(row: PasswdRow, shared: GroupRow | undefined, asked?: number): OwnedMode {
  const mode = shared ? 0o2750 : row.name.startsWith('scoop-') ? 0o750 : 0o700;
  return { uid: row.uid, gid: shared?.gid ?? row.gid, mode: asked ?? mode };
}

function userRow(passwd: Rows<PasswdRow>, name: string): PasswdRow {
  const row = parsed(passwd).find((r) => r.name === name);
  if (!row) throw fsError('ENOENT', `no user ${String(name)}`);
  if (!isAccountUid(row.uid)) throw fsError('EPERM', `${name} is a system account`);
  return row;
}

function joined(name: string, rows: GroupRow[]): boolean {
  let changed = false;
  for (const g of rows) {
    if (g.members.includes(name)) continue;
    g.members.push(name);
    changed = true;
  }
  return changed;
}

function homeGroupOf(groups: GroupRow[], name: string | undefined): GroupRow | undefined {
  if (name === undefined) return undefined;
  const found = groups.find((g) => g.name === name);
  if (!found) throw fsError('ENOENT', `no group ${name}`);
  return found;
}

export interface UserDbHooks {
  exclusive<T>(run: () => Promise<T>): Promise<T>;
  leaving(user: { name: string; uid: number }, remove: () => Promise<void>): Promise<void>;
  rights?(path: string, change: OwnerChange): Promise<void>;
  quota?: {
    set(uid: number, limit: number | undefined): Promise<void>;
    usage(uid: number): Promise<QuotaUsage | undefined>;
  };
  nproc?: {
    set(uid: number, limit: number | undefined): Promise<void>;
    usage(uid: number): Promise<NprocUsage | undefined>;
  };
}

const ALONE: UserDbHooks = { exclusive: (run) => run(), leaving: (_, remove) => remove() };

export class UserDb {
  private readonly fs: KernelFs;
  private readonly owners: boolean;
  private readonly hooks: UserDbHooks;
  private readonly umasks = new Map<string, number>();
  private writing: Promise<unknown> = Promise.resolve();
  private stable: readonly [string, string] | undefined;
  private commits = 0;

  constructor(fs: KernelFs, owners = false, hooks: UserDbHooks = ALONE) {
    this.fs = fs;
    this.hooks = hooks;
    this.owners = owners;
  }

  private async makeDir(path: string, owner: OwnedMode | undefined): Promise<boolean> {
    const parent = owner && (await this.fs.stat(parentOf(path)));
    const inherits = ((parent?.mode ?? 0) & S_ISGID) !== 0;
    const first = owner && { ...owner, mode: inherits ? owner.mode & 0o700 : owner.mode };
    try {
      await this.fs.mkdir(path, first ? { owner: first } : {});
    } catch (err) {
      if (codeOf(err) === 'EEXIST') return false;
      throw err;
    }
    if (!owner || !inherits) return true;
    try {
      await this.give(path, owner, 'adopt');
    } catch (err) {
      await this.fs.rm(path, { recursive: true, force: true });
      throw err;
    }
    return true;
  }

  private real(path: string): Promise<string> {
    const at = this.fs.resolvePath('/', path);
    return realTarget(this.fs, at).catch(() => at);
  }

  private async mayHave(row: PasswdRow, users: PasswdRow[]): Promise<boolean> {
    const home = await this.real(row.home);
    if (SYSTEM_DIRS.has(home)) return false;
    const st = await this.fs.lstat(home).catch(() => undefined);
    if (st?.uid === row.uid) return true;
    for (const other of users) {
      if (other.uid === row.uid) continue;
      const theirs = await this.real(other.home);
      if (theirs === home || theirs.startsWith(`${home}/`)) return false;
    }
    return true;
  }

  private async makeHome(row: PasswdRow, owner: OwnedMode): Promise<boolean> {
    const home = this.fs.resolvePath('/', row.home);
    if (!(await this.fs.exists(home))) {
      const [root, own] = this.owners ? [ROOT_DIR, owner] : [];
      for (const at of chain(parentOf(home)))
        if (!(await this.fs.exists(at))) await this.makeDir(at, root);
      if (await this.makeDir(home, own)) return true;
    }
    await this.fs.mkdir(home, { recursive: true });
    return false;
  }

  private async rights(path: string, change: OwnerChange): Promise<void> {
    if (this.hooks.rights) return this.hooks.rights(path, change);
    const { mode, ...owner } = change;
    if (owner.uid !== undefined) await this.fs.chown?.(path, { ...owner, follow: false });
    if (mode !== undefined) await this.fs.chmod(path, mode);
  }

  private async give(
    path: string,
    { uid, gid, mode }: OwnedMode,
    kind: 'adopt' | 'chown'
  ): Promise<void> {
    try {
      await this.rights(path, { uid, gid, kind });
    } catch (err) {
      if (codeOf(err) === 'EPERM') return;
      throw err;
    }
    await this.rights(path, { mode });
  }

  private async stampHome(row: PasswdRow, owner: OwnedMode, asked: boolean): Promise<void> {
    const home = this.fs.resolvePath('/', row.home);
    const inHome = HOME_DIR.test(home);
    if (!this.fs.chown || !(inHome || asked)) return;
    if (!(await this.realDir(home))) return;
    if (!inHome) return this.give(home, owner, 'chown');
    const { uid, gid, mode } = owner;
    await this.rights(home, { uid, gid, kind: 'adopt' });
    await this.rights(home, { mode });
    const pnpm = `${home}/.local/share/pnpm`;
    const scoop = row.name.startsWith('scoop-');
    if (await this.realDir(pnpm)) await this.rights(pnpm, { mode: scoop ? 0o750 : 0o700 });
  }

  private async giveHome(
    row: PasswdRow,
    users: PasswdRow[],
    options: AddUser,
    shared: GroupRow | undefined,
    then?: () => Promise<void>
  ): Promise<void> {
    const homeMode = homeModeOf(options.homeMode);
    const owner = homeOwner(row, shared, homeMode);
    const asked = homeMode !== undefined || shared !== undefined;
    const gets = this.owners && (await this.mayHave(row, users));
    const made = await this.makeHome(row, gets ? owner : ROOT_DIR);
    try {
      try {
        await this.provision(row, this.umaskFor(options), shared);
      } finally {
        if (gets) await this.stampHome(row, owner, asked && !made);
      }
      await then?.();
    } catch (err) {
      if (made) await this.fs.rm(row.home, { recursive: true, force: true });
      throw err;
    }
  }

  private umaskFor(options: AddUser): number {
    return (options.umask ?? this.umasks.get(options.name) ?? 0o022) & 0o777;
  }

  private async realDir(path: string): Promise<boolean> {
    const parts = path.split('/').filter(Boolean);
    for (let n = 1; n <= parts.length; n++) {
      const at = `/${parts.slice(0, n).join('/')}`;
      const st = await this.fs.lstat(at).catch(() => undefined);
      if (!st?.isDirectory) return false;
    }
    return true;
  }

  private async read(path: string, fallback: string): Promise<string> {
    try {
      return await this.fs.readFile(path, true);
    } catch (err) {
      if (codeOf(err) === 'ENOENT') return fallback;
      throw err;
    }
  }

  private async texts(): Promise<readonly [string, string]> {
    for (;;) {
      if (this.stable) return this.stable;
      const commits = this.commits;
      const passwd = await this.read(PASSWD, DEFAULT_PASSWD);
      const group = await this.read(GROUP, DEFAULT_GROUP);
      if (this.commits === commits && !this.stable) return [passwd, group];
    }
  }

  private async tables(): Promise<{ passwd: Rows<PasswdRow>; group: Rows<GroupRow> }> {
    const [passwd, group] = await this.texts();
    return { passwd: parsePasswd(passwd), group: parseGroup(group) };
  }

  private async provision(row: PasswdRow, umask: number, shared?: GroupRow): Promise<void> {
    const dirs = (0o777 & ~umask) | (shared ? 0o2000 : 0);
    const gid = shared?.gid ?? row.gid;
    const owner = this.owners ? { uid: row.uid, gid } : undefined;
    const made = owner
      ? { recursive: true, owner: { ...owner, mode: dirs, parents: dirs } }
      : { recursive: true };
    const pnpm = `${row.home}/.local/share/pnpm`;
    if (!(await this.fs.exists(pnpm))) {
      await this.fs.mkdir(pnpm, made);
      await this.fs.chmod(pnpm, row.name.startsWith('scoop-') ? 0o750 : 0o700, true);
    }
    const config = `${row.home}/.config/pnpm/config.yaml`;
    if (!(await this.fs.exists(config))) {
      await this.fs.mkdir(`${row.home}/.config/pnpm`, made);
      await this.fs.writeFile(config, PNPM_CONFIG, owner && { ...owner, mode: 0o666 & ~umask });
    }
  }

  private async commit(passwd: string, group: string, then?: () => Promise<void>): Promise<void> {
    const before = [
      await this.read(PASSWD, DEFAULT_PASSWD),
      await this.read(GROUP, DEFAULT_GROUP),
    ] as const;
    this.stable = before;
    this.commits++;
    try {
      await writeNames(this.fs, GROUP, group);
      await writeNames(this.fs, PASSWD, passwd);
      this.stable = undefined;
      await then?.();
    } catch (err) {
      this.stable = before;
      await writeNames(this.fs, GROUP, before[1]);
      await writeNames(this.fs, PASSWD, before[0]);
      throw err;
    } finally {
      this.stable = undefined;
      this.commits++;
    }
  }

  serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writing.then(() => this.hooks.exclusive(work));
    this.writing = next.catch(() => undefined);
    return next;
  }

  private async removedUids(): Promise<number[]> {
    return lines(await this.read(REMOVED_UIDS, ''))
      .filter(isId)
      .map(Number);
  }

  async wasRemoved(uid: number): Promise<boolean> {
    if (!(await this.removedUids()).includes(uid)) return false;
    return !parsed((await this.tables()).passwd).some((row) => row.uid === uid);
  }

  private async retire(uid: number): Promise<void> {
    const removed = await this.removedUids();
    if (removed.includes(uid)) return;
    const owner = this.owners ? { uid: 0, gid: 0, mode: 0o644 } : undefined;
    await this.fs.writeFile(REMOVED_UIDS, `${[...removed, uid].join('\n')}\n`, owner);
  }

  async ensure(make: MakeStep = makeStep): Promise<void> {
    await make('/etc', () => this.fs.mkdir('/etc', { recursive: true }));
    for (const [path, text] of [
      [PASSWD, DEFAULT_PASSWD],
      [GROUP, DEFAULT_GROUP],
    ] as const)
      await make(path, () => writeNew(this.fs, path, text));
  }

  private account(row: PasswdRow, groups: GroupRow[]): Account {
    const extra = groups.filter((g) => g.members.includes(row.name) && g.gid !== row.gid);
    const umask = this.umasks.get(row.name);
    return {
      name: row.name,
      uid: row.uid,
      gid: row.gid,
      home: row.home,
      shell: row.shell,
      groups: [row.gid, ...extra.map((g) => g.gid)],
      ...(umask !== undefined ? { umask } : {}),
    };
  }

  async lookup(user: string | number): Promise<Account | undefined> {
    return (await this.lookupTerminal(user))?.account;
  }

  async ttyGroup(): Promise<number | undefined> {
    return parsed(parseGroup(await this.read(GROUP, DEFAULT_GROUP))).find((g) => g.name === 'tty')
      ?.gid;
  }

  async lookupTerminal(
    user: string | number
  ): Promise<{ account: Account; tty: number | undefined } | undefined> {
    const { passwd, group } = await this.tables();
    const key = typeof user === 'number' ? 'uid' : 'name';
    const row = parsed(passwd).find((r) => r[key] === user);
    const groups = parsed(group);
    const tty = groups.find((g) => g.name === 'tty')?.gid;
    return row && { account: this.account(row, groups), tty };
  }

  async otherGroups(uid: number): Promise<Set<number>> {
    const { passwd, group } = await this.tables();
    const accounts = parsed(passwd),
      others = new Set<number>(),
      trusted = new Set<string>();
    for (const row of accounts) {
      if (row.uid === 0 || row.uid === uid) trusted.add(row.name);
      else others.add(row.gid);
    }
    for (const row of parsed(group))
      if (row.members.some((name) => !trusted.has(name))) others.add(row.gid);
    return others;
  }

  async list(): Promise<Account[]> {
    const { passwd, group } = await this.tables();
    const groups = parsed(group);
    return parsed(passwd).map((row) => this.account(row, groups));
  }

  add(options: AddUser): Promise<Account> {
    return this.serial(async () => {
      const { name } = options;
      if (typeof name !== 'string' || name.length > MAX_NAME || !NAME.test(name)) {
        throw fsError('EINVAL', `not a user name: ${String(name)}`);
      }
      const remember = () => {
        if (options.umask !== undefined) this.umasks.set(name, options.umask & 0o777);
      };
      const { passwd, group } = await this.tables();
      const users = parsed(passwd);
      const groups = parsed(group);
      const found = users.find((r) => r.name === name);
      const shared = homeGroupOf(groups, options.homeGroup);
      homeModeOf(options.homeMode);
      if (found) {
        const more = groupsOf(groups, options.groups ?? []);
        if (more.some((g) => g.gid === found.gid)) {
          throw fsError('EINVAL', `a user is no member of its own group ${name}`);
        }
        remember();
        if (isAccountUid(found.uid)) {
          await this.giveHome(found, users, options, shared);
        }
        if (joined(name, more)) await writeNames(this.fs, GROUP, formatGroup(group));
        return this.account(found, groups);
      }
      const home = homeOf(options.home ?? `/home/${name}`);
      const extra = groupsOf(groups, [USERS_GROUP, ...(options.groups ?? [])]);
      if (groups.some((r) => r.name === name)) throw fsError('EEXIST', `group ${name} exists`);
      const uid = freeId(users, groups, await this.removedUids());
      const row = { name, uid, gid: uid, gecos: name, home, shell: '/bin/bash' };
      joined(name, extra);
      group.push({ name, gid: uid, members: [] });
      passwd.push(row);
      await this.giveHome(row, users, options, shared, async () => {
        await this.fs.mkdir('/etc', { recursive: true });
        await this.commit(formatPasswd(passwd), formatGroup(group));
      });
      remember();
      return this.account(row, parsed(group));
    });
  }

  setHome(name: string, path: string): Promise<Account> {
    return this.serial(async () => {
      const home = homeOf(path);
      const { passwd, group } = await this.tables();
      const row = userRow(passwd, name);
      if (row.home !== home) {
        row.home = home;
        await this.commit(formatPasswd(passwd), formatGroup(group));
      }
      return this.account(row, parsed(group));
    });
  }

  async groups(): Promise<Group[]> {
    const { group } = await this.tables();
    return parsed(group).map(({ name, gid, members }) => ({ name, gid, members: [...members] }));
  }

  addGroup(name: string, gid: number): Promise<Group> {
    return this.serial(async () => {
      if (typeof name !== 'string' || name.length > MAX_NAME || !NAME.test(name)) {
        throw fsError('EINVAL', `not a group name: ${String(name)}`);
      }
      if (typeof gid !== 'number' || !Number.isInteger(gid) || gid < 0 || gid > MAX_GID) {
        throw fsError('EINVAL', `not a group id: ${String(gid)}`);
      }
      const { group } = await this.tables();
      const rows = parsed(group);
      const found = rows.find((g) => g.name === name);
      if (found) return { name: found.name, gid: found.gid, members: [...found.members] };
      const taken = rows.find((g) => g.gid === gid);
      if (taken) throw fsError('EEXIST', `group id ${gid} is group ${taken.name}`);
      group.push({ name, gid, members: [] });
      await this.fs.mkdir('/etc', { recursive: true });
      await writeNames(this.fs, GROUP, formatGroup(group));
      return { name, gid, members: [] };
    });
  }

  addMember(group: string, user: string): Promise<Group> {
    return this.member(group, user, true);
  }

  removeMember(group: string, user: string): Promise<Group> {
    return this.member(group, user, false);
  }

  private member(name: string, user: string, on: boolean): Promise<Group> {
    return this.serial(async () => {
      const { passwd, group } = await this.tables();
      const row = parsed(group).find((g) => g.name === name);
      if (!row) throw fsError('ENOENT', `no group ${String(name)}`);
      const who = parsed(passwd).find((u) => u.name === user);
      if (!who) throw fsError('ENOENT', `no user ${String(user)}`);
      if (who.gid === row.gid) throw fsError('EINVAL', `${name} is the own group of ${user}`);
      if (row.members.includes(user) !== on) {
        row.members = on ? [...row.members, user] : row.members.filter((m) => m !== user);
        await writeNames(this.fs, GROUP, formatGroup(group));
      }
      return { name: row.name, gid: row.gid, members: [...row.members] };
    });
  }

  private async quotaOf(name: string) {
    const { quota } = this.hooks;
    if (!quota) throw fsError('ENOTSUP', 'this kernel keeps no user ceilings');
    return { quota, uid: userRow((await this.tables()).passwd, name).uid };
  }

  setQuota(name: string, bytes: number | null): Promise<void> {
    return this.serial(async () => {
      const limit = bytes === null ? undefined : quotaLimit(bytes);
      const { quota, uid } = await this.quotaOf(name);
      await quota.set(uid, limit);
    });
  }

  async quota(name: string): Promise<QuotaUsage | undefined> {
    const { quota, uid } = await this.quotaOf(name);
    return quota.usage(uid);
  }

  private async nprocOf(name: string) {
    const { nproc } = this.hooks;
    if (!nproc) throw fsError('ENOTSUP', 'this kernel does not count programs');
    return { nproc, uid: userRow((await this.tables()).passwd, name).uid };
  }

  setNproc(name: string, programs: number | null): Promise<void> {
    return this.serial(async () => {
      const limit = programs === null ? undefined : nprocLimit(programs);
      const { nproc, uid } = await this.nprocOf(name);
      await nproc.set(uid, limit);
    });
  }

  async nproc(name: string): Promise<NprocUsage | undefined> {
    const { nproc, uid } = await this.nprocOf(name);
    return nproc.usage(uid);
  }

  remove(name: string, options: RemoveUser = {}): Promise<boolean> {
    return this.serial(async () => {
      const row = parsed((await this.tables()).passwd).find((r) => r.name === name);
      if (!row) return false;
      if (!isAccountUid(row.uid)) throw fsError('EPERM', `${name} is a system account`);
      await this.hooks.leaving({ name, uid: row.uid }, () => this.drop(name, row.uid, options));
      this.umasks.delete(name);
      return true;
    });
  }

  private async drop(name: string, uid: number, options: RemoveUser): Promise<void> {
    const { passwd, group } = await this.tables();
    const row = parsed(passwd).find((r) => r.name === name && r.uid === uid);
    if (!row) throw fsError('EBUSY', `${name} changed while it was removed`);
    await this.retire(uid);
    const keptGroups = group.filter(
      (r) => typeof r === 'string' || !(r.name === name && r.gid === row.gid)
    );
    for (const r of parsed(keptGroups)) r.members = r.members.filter((m) => m !== name);
    const home = this.fs.resolvePath('/', row.home);
    const shared = parsed(passwd).some(
      (r) => r !== row && this.fs.resolvePath('/', r.home) === home
    );
    const removeHome =
      !options.keepHome && !shared && HOME_DIR.test(home) && (await this.fs.exists(home));
    const staged = `/home/.${name}.removed-${Date.now()}`;
    await this.commit(
      formatPasswd(passwd.filter((r) => r !== row)),
      formatGroup(keptGroups),
      removeHome ? () => this.fs.rename(home, staged) : undefined
    );
    if (removeHome)
      await this.fs.rm(staged, { recursive: true, force: true }).catch(() => undefined);
  }
}
