import { decodeName } from '../fs/name-bytes.ts';
import { writeNames } from '../fs/name-files.ts';
import type { KernelFs, NewOwner } from '../fs/types.ts';
import type { Cred } from '../kernel/cred.ts';
import type { Account } from '../users.ts';
import { parseCrontab, SPOOL_DIR } from './table.ts';

export const CRONTAB_MAX = 256 * 1024;
export const TAGS_PATH = '/var/spool/cron/tags';

export interface JobTags {
  tags: string[];
  base: number;
}

export interface CrontabCaller {
  tags?: readonly string[] | undefined;
  base?: number | undefined;
  withheld?: boolean;
}

export type TableTags = Record<string, Record<string, JobTags>>;

export const TAGS_VERSION = 1;

export async function readTags(fs: KernelFs): Promise<TableTags> {
  const text = await fs.readFile(TAGS_PATH).catch(() => '');
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const { v: _, ...tables } = parsed as TableTags & { v?: unknown };
    return tables as TableTags;
  } catch {
    return {};
  }
}

function merged(old: JobTags | undefined, caller: CrontabCaller): JobTags | undefined {
  const tags = [...new Set([...(old?.tags ?? []), ...(caller.tags ?? [])])];
  if (tags.length === 0) return undefined;
  const base = Math.min(
    old?.base ?? Number.POSITIVE_INFINITY,
    caller.base ?? caller.tags?.length ?? 0
  );
  return { tags, base: Number.isFinite(base) ? base : 0 };
}

export interface CrontabCall {
  op: 'proc-crontab';
  action: 'list' | 'remove' | 'install';
  user?: string;
  text?: string | Uint8Array;
}

export type CrontabResult = { text: string; raw?: string } | { error: string };

export interface CrontabsOptions {
  fs: KernelFs;
  owners: boolean;
  lookup(user: string | number): Promise<Account | undefined>;
  serial<T>(work: () => Promise<T>): Promise<T>;
}

const WITHHELD = "crontab: not allowed: a job would run without this connection's restrictions";

const ACTIONS = new Set(['list', 'remove', 'install']);

export function crontabCall(req: Partial<CrontabCall>): CrontabCall | undefined {
  const { action, user, text } = req;
  if (typeof action !== 'string' || !ACTIONS.has(action)) return undefined;
  if (user !== undefined && typeof user !== 'string') return undefined;
  const given = text instanceof Uint8Array ? decodeName(text) : text;
  if (action === 'install' && typeof given !== 'string') return undefined;
  return {
    op: 'proc-crontab',
    action: action as CrontabCall['action'],
    ...(user !== undefined ? { user } : {}),
    ...(action === 'install' ? { text: given as string } : {}),
  };
}

function listed(bytes: Uint8Array): CrontabResult {
  let raw = '';
  for (let at = 0; at < bytes.length; at += 0x8000)
    raw += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return { text: decodeName(bytes), raw };
}

export class Crontabs {
  private readonly o: CrontabsOptions;

  constructor(options: CrontabsOptions) {
    this.o = options;
  }

  async request(
    cred: Readonly<Cred>,
    call: CrontabCall,
    caller: CrontabCaller = {}
  ): Promise<CrontabResult> {
    if (caller.withheld && call.action === 'install') return { error: WITHHELD };
    if (call.action === 'list') return this.answer(cred, call, caller);
    return this.o.serial(() => this.answer(cred, call, caller));
  }

  async drop(name: string): Promise<void> {
    const path = `${SPOOL_DIR}/${name}`;
    const { fs } = this.o;
    await fs.rm(path, { recursive: true, force: true });
    if ((await readTags(fs))[path]) await this.retag(path, '', {});
  }

  private async answer(
    cred: Readonly<Cred>,
    call: CrontabCall,
    caller: CrontabCaller
  ): Promise<CrontabResult> {
    const self = await this.o.lookup(cred.ruid);
    if (!self) return { error: `crontab: your uid ${cred.ruid} is not in /etc/passwd` };
    let target = self;
    if (call.user !== undefined && call.user !== self.name) {
      if (cred.euid !== 0) return { error: 'crontab: must be privileged to use -u' };
      const found = await this.o.lookup(call.user);
      if (!found) return { error: `crontab: user ${call.user} unknown` };
      target = found;
    }
    const path = `${SPOOL_DIR}/${target.name}`;
    const none = { error: `no crontab for ${target.name}` };
    const { fs } = this.o;
    if (call.action === 'install') return this.install(path, target, call.text as string, caller);
    if (!(await fs.exists(path))) return none;
    if (call.action === 'list') return listed(await fs.readFileBuffer(path));
    await this.retag(path, '', {});
    await fs.rm(path);
    return { text: '' };
  }

  private async retag(path: string, text: string, caller: CrontabCaller): Promise<void> {
    const { fs, owners } = this.o;
    const all = await readTags(fs);
    const before = await fs.readFile(path, true).catch(() => '');
    const old = new Set(parseCrontab(before, path).jobs.map((job) => job.id));
    const recorded = all[path] ?? {};
    const table: Record<string, JobTags> = {};
    for (const { id } of parseCrontab(text, path).jobs) {
      const entry = merged(old.has(id) ? recorded[id] : undefined, caller);
      if (entry) table[id] = entry;
    }
    const kept: TableTags = { ...all };
    if (Object.keys(table).length > 0) kept[path] = table;
    else delete kept[path];
    const json = JSON.stringify({ v: TAGS_VERSION, ...kept });
    if (json === (await fs.readFile(TAGS_PATH).catch(() => ''))) return;
    const owner: NewOwner | undefined = owners ? { uid: 0, gid: 0, mode: 0o600 } : undefined;
    const fresh = `${TAGS_PATH}.${crypto.randomUUID()}.new`;
    await fs.writeFile(fresh, json, owner);
    await fs.rename(fresh, TAGS_PATH);
  }

  private async install(
    path: string,
    target: Account,
    text: string,
    caller: CrontabCaller
  ): Promise<CrontabResult> {
    if (text.length > CRONTAB_MAX) return { error: 'crontab: the table is too long' };
    const { errors } = parseCrontab(text, path);
    if (errors.length > 0) {
      const lines = errors.map(({ line, message }) => `"-":${line}: ${message}`);
      return { error: ['crontab: errors in crontab file, cannot install', ...lines].join('\n') };
    }
    const { fs, owners } = this.o;
    if (!(await fs.exists(SPOOL_DIR))) {
      await fs.mkdir(SPOOL_DIR, { recursive: true });
      if (owners) await fs.chown?.(SPOOL_DIR, { uid: 0, gid: 0, mode: 0o700, follow: false });
    }
    const fresh = `${SPOOL_DIR}/.${target.name}.${crypto.randomUUID()}.new`;
    const owner: NewOwner | undefined = owners
      ? { uid: target.uid, gid: target.gid, mode: 0o600 }
      : undefined;
    await this.retag(path, text, caller);
    await writeNames(fs, fresh, text, owner);
    await fs.rename(fresh, path);
    return { text: '' };
  }
}
