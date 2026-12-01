import { sha256 } from './fs/integrity.ts';

export const HEADER_BYTES = 256;

export type FileMap = Record<string, string>;

export interface SudoFiles {
  hashes: FileMap;
  routes: FileMap;
  routeSha256?: string;
  scripts?: string[];
}

interface Read {
  head: Uint8Array;
  hash: string;
}

async function fingerprint(bytes: Uint8Array): Promise<Read> {
  return { head: new Uint8Array(bytes.subarray(0, HEADER_BYTES)), hash: await sha256(bytes) };
}

interface FileAccess {
  real(path: string): Promise<string>;
  trusted(path: string): Promise<boolean>;
  read(path: string): Promise<Uint8Array>;
}

export class SudoReads {
  private readonly access: FileAccess;
  private readonly reads = new Map<string, Promise<Read | undefined>>();
  private readonly names = new Map<string, string>();

  readonly operandsFromEnd = new Map<number, string>();
  readonly snapshots: ReadonlyMap<string, Uint8Array>;

  constructor(access: FileAccess, snapshots: ReadonlyMap<string, Uint8Array> = new Map()) {
    this.access = access;
    this.snapshots = snapshots;
  }

  private bytes(real: string): Promise<Read | undefined> {
    let read = this.reads.get(real);
    if (!read) {
      read = this.raw(real).then(fingerprint, () => undefined);
      this.reads.set(real, read);
    }
    return read;
  }

  private raw(real: string): Promise<Uint8Array> {
    const saved = this.snapshots.get(real);
    return saved ? Promise.resolve(saved) : this.access.read(real);
  }

  async manifest(
    path: string,
    verify: (real: string, bytes: Uint8Array) => Promise<void>
  ): Promise<string> {
    const real = await this.access.real(path);
    this.saw(path, real);
    const bytes = new Uint8Array(await this.raw(real));
    await verify(real, bytes);
    const read = await fingerprint(bytes);
    const earlier = this.reads.get(real);
    const consistent = !earlier || (await earlier)?.hash === read.hash;
    this.reads.set(real, Promise.resolve(consistent ? read : undefined));
    return new TextDecoder().decode(bytes);
  }

  private saw(path: string, real: string): void {
    const seen = this.names.get(path);
    this.names.set(path, seen === undefined || seen === real ? real : '');
  }

  async through(path: string, resolved: string): Promise<void> {
    this.saw(path, await this.access.real(resolved));
  }

  async head(path: string): Promise<Uint8Array | undefined> {
    const real = await this.access.real(path);
    this.saw(path, real);
    return (await this.bytes(real))?.head;
  }

  async bind(paths: readonly string[]): Promise<SudoFiles> {
    const hashes: FileMap = {};
    const routes: FileMap = {};
    for (const path of new Set(paths)) {
      if (await this.access.trusted(path)) continue;
      const real = await this.access.real(path);
      routes[path] = real;
      const seen = this.names.get(path);
      if (seen !== undefined && seen !== real) return { hashes: { ...hashes, [real]: '' }, routes };
      hashes[real] = (await this.bytes(real))?.hash ?? '';
    }
    const scripts = [...new Set(this.operandsFromEnd.values())].filter((path) =>
      Object.hasOwn(routes, path)
    );
    const binding = { hashes, routes, ...(scripts.length ? { scripts } : {}) };
    if (!Object.keys(routes).some((path) => path !== routes[path])) return binding;
    const pairs = Object.keys(routes)
      .sort()
      .map((path) => [path, routes[path]]);
    const routeSha256 = await sha256(new TextEncoder().encode(JSON.stringify(pairs)));
    return { ...binding, routeSha256 };
  }
}
