import { normalizePath } from '../fs/types.ts';
import { fsError } from './driver.ts';
import {
  type HostfsGrantHook,
  type HostfsPortGrant,
  type HostfsRefusal,
  HostfsRefused,
} from './hostfs.ts';
import {
  type HostfsOrigin,
  type HostfsRecord,
  type HostfsRecords,
  stored,
} from './hostfs-records.ts';
import type { MountEntry, MountSpec } from './mount-fs.ts';

export type HostfsMountOrigin = { token: string } | { origin: 'page' | 'unknown' };

export interface PageMountEntry extends MountEntry {
  token?: string;
  origin?: HostfsOrigin;
}

export interface HostfsUse {
  origin: HostfsOrigin;
  token?: string;
  restored?: true;
  asked: boolean;
  refused?: true;
}

const USE = Symbol('hostfs use');

type UsedSpec = MountSpec & { [USE]?: HostfsUse };

export const withUse = (spec: MountSpec, use: HostfsUse): MountSpec =>
  ({ ...spec, [USE]: use }) as UsedSpec;

export function useOf(spec: MountSpec): HostfsUse {
  const use = (spec as UsedSpec)[USE];
  if (!use) throw fsError('EACCES', `${spec.target}: a hostfs mount without an origin`);
  return use;
}

const isRefusal = (answer: unknown): answer is HostfsRefusal =>
  (answer as Partial<HostfsRefusal> | null | undefined)?.refused === true;

const readonlyOf = (spec: MountSpec) => spec.options?.ro !== undefined;

function same(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key])
  );
}

function matches(record: HostfsRecord, spec: MountSpec, given: string): boolean {
  return (
    record.type === spec.type &&
    record.source === spec.source &&
    record.target === normalizePath(given) &&
    record.target === normalizePath(spec.target) &&
    same(record.options, spec.options ?? {})
  );
}

function claimOf(how: unknown): HostfsMountOrigin {
  const { token, origin } = (how ?? {}) as { token?: unknown; origin?: unknown };
  if (typeof token === 'string' && origin === undefined) return { token };
  if (token === undefined && (origin === 'page' || origin === 'unknown')) return { origin };
  throw fsError(
    'EINVAL',
    "a hostfs mount needs { token } from kernel.mounts(), { origin: 'page' } or { origin: 'unknown' }"
  );
}

export function hostfsOrigins(options: {
  hostfs?: HostfsGrantHook;
  hostfsRecords?: HostfsRecords;
}): HostfsOrigins | undefined {
  const { hostfs, hostfsRecords } = options;
  return hostfs && hostfsRecords ? new HostfsOrigins(hostfsRecords, hostfs) : undefined;
}

export class HostfsOrigins {
  private readonly records: HostfsRecords;
  private readonly hook: HostfsGrantHook;
  private readonly attached = new Map<string, HostfsUse>();

  constructor(records: HostfsRecords, hook: HostfsGrantHook) {
    this.records = records;
    this.hook = hook;
  }

  async record(spec: MountSpec, origin: HostfsOrigin): Promise<HostfsUse> {
    const token = crypto.randomUUID();
    const { type, source, options = {} } = spec;
    const target = normalizePath(spec.target);
    await stored(
      this.records.keep({ token, type, source, target, options: { ...options }, origin })
    );
    return { origin, token, asked: false };
  }

  async fromPage(spec: MountSpec, given: string, how: unknown): Promise<HostfsUse> {
    const claim = claimOf(how);
    if ('token' in claim) return this.restore(spec, given, claim.token);
    if (claim.origin === 'page') return this.record(spec, { kind: 'page' });
    return this.unknown(spec);
  }

  async fromFstab(spec: MountSpec): Promise<HostfsUse> {
    await this.unrefused(spec);
    return { origin: { kind: 'fstab' }, asked: false };
  }

  private async unrefused(spec: MountSpec): Promise<void> {
    if (await stored(this.records.refused(this.folder(spec))))
      throw fsError('EACCES', `${spec.target}: the page refused the host folder ${spec.source}`);
  }

  private folder(spec: MountSpec) {
    return { source: spec.source, target: normalizePath(spec.target) };
  }

  private async restore(spec: MountSpec, given: string, token: string): Promise<HostfsUse> {
    const record = await stored(this.records.get(token));
    if (!record || !matches(record, spec, given))
      throw fsError('ESTALE', `${spec.target}: the token is not for this mount`);
    await this.unrefused(spec);
    return { origin: record.origin, token, restored: true, asked: true };
  }

  private async unknown(spec: MountSpec): Promise<never> {
    await this.unrefused(spec);
    const readonly = readonlyOf(spec);
    const asked = { readonly, origin: { kind: 'unknown' as const }, reconnect: true as const };
    const answer = await Promise.resolve()
      .then(() => this.hook(spec.source, asked))
      .catch(() => undefined);
    (answer as Partial<HostfsPortGrant> | undefined)?.port?.close();
    if (isRefusal(answer)) await stored(this.records.refuse(this.folder(spec)));
    throw fsError('EACCES', `${spec.target}: an unknown origin mounts nothing`);
  }

  asking(use: HostfsUse): HostfsGrantHook {
    return async (source, { readonly }) => {
      const again = use.asked;
      use.asked = true;
      const origin = structuredClone(use.origin);
      const answer = await this.hook(source, {
        readonly,
        origin,
        ...(again ? { reconnect: true as const } : {}),
      });
      if (isRefusal(answer)) throw new HostfsRefused(source);
      return answer;
    };
  }

  attach(target: string, use: HostfsUse): void {
    this.attached.set(target, use);
  }

  at(target: string): HostfsUse | undefined {
    return this.attached.get(target);
  }

  detach(target: string): void {
    this.attached.delete(target);
  }

  async forget(use: HostfsUse | undefined): Promise<void> {
    if (use?.token !== undefined) await stored(this.records.drop(use.token));
  }

  async failed(use: HostfsUse, spec: MountSpec, err: unknown): Promise<void> {
    if (err instanceof HostfsRefused) return this.refused(use, spec);
    if (!use.restored) await this.forget(use).catch(() => undefined);
  }

  async refused(use: HostfsUse, spec: MountSpec): Promise<void> {
    const { kind } = use.origin;
    if (kind === 'page' || kind === 'fstab') {
      await stored(this.records.refuse(this.folder(spec)));
    }
    await this.forget(use);
  }

  shown(entry: MountEntry): PageMountEntry {
    const use = this.attached.get(entry.target);
    if (!use) return entry;
    const { token, origin } = use;
    return { ...entry, origin: structuredClone(origin), ...(token !== undefined ? { token } : {}) };
  }
}
