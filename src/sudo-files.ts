import { CatalogPathError } from './catalog-env.ts';
import { sha256 } from './fs/integrity.ts';

export const HEADER_BYTES = 256;
const ENV_FILE_BYTES = 16 * 1024 * 1024;

export class EnvFileBudgetError extends Error {
  readonly code = 'E2BIG';
  constructor() {
    super('sudo: writable environment files are too large to bind');
  }
}

export type FileMap = Record<string, string>;

export interface SudoEnvPathFact {
  path: string;
  kind: 'file' | 'directory' | 'missing' | 'special';
  sha256: string | null;
}

export interface SudoFiles {
  hashes: FileMap;
  routes: FileMap;
  routeSha256?: string;
  chainSha256?: string;
  scripts?: string[];
  writableEnvPath?: true;
  writableEnvFacts?: SudoEnvPathFact[];
  needsEnvChain?: true;
  onceOnlyEnv?: true;
  rootEnvUnhashed?: true;
}

interface Read {
  head: Uint8Array;
  hash: string;
}

async function fingerprint(bytes: Uint8Array): Promise<Read> {
  return { head: new Uint8Array(bytes.subarray(0, HEADER_BYTES)), hash: await sha256(bytes) };
}

interface TextRead {
  text: string;
  read: Read;
}

interface FileAccess {
  real(path: string): Promise<string>;
  trusted(path: string): Promise<boolean>;
  trustedEnvPath(path: string, tempDir: boolean): Promise<boolean>;
  envSize(path: string): Promise<number | 'missing' | 'directory' | 'special' | 'unknown'>;
  envDigest(path: string, size: number): Promise<string | undefined>;
  read(path: string): Promise<Uint8Array>;
}

export class SudoReads {
  private readonly access: FileAccess;
  private readonly reads = new Map<string, Promise<Read | undefined>>();
  private readonly names = new Map<string, string>();
  private readonly documents = new Map<string, Promise<string>>();
  private readonly texts = new Map<string, Promise<TextRead>>();
  private readonly relevant = new Set<string>();
  private readonly envPaths = new Map<string, boolean>();
  private readonly verified = new Set<string>();
  readonly interpreters: string[][] = [];
  chainSha256?: string;
  env: Readonly<Record<string, string>> | undefined;
  uncertainEnv = false;
  descendant = false;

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

  resetSelection(): void {
    this.relevant.clear();
    this.envPaths.clear();
    this.uncertainEnv = false;
    this.interpreters.length = 0;
    delete this.chainSha256;
    this.operandsFromEnd.clear();
  }

  include(paths: readonly string[] | undefined, envPaths?: ReadonlyMap<string, boolean>): void {
    for (const [path, tempDir] of envPaths ?? [])
      this.envPaths.set(path, tempDir && this.envPaths.get(path) !== false);
    for (const path of paths ?? []) if (this.verified.has(path)) this.relevant.add(path);
  }

  async digest(path: string): Promise<string | undefined> {
    const real = await this.access.real(path);
    this.saw(path, real);
    return (await this.bytes(real))?.hash;
  }

  async text(path: string): Promise<string | undefined> {
    const real = await this.access.real(path);
    this.saw(path, real);
    const result = await this.document(real, (at) => this.raw(at)).catch(() => undefined);
    return result?.text;
  }

  private raw(real: string): Promise<Uint8Array> {
    const saved = this.snapshots.get(real);
    return saved ? Promise.resolve(saved) : this.access.read(real);
  }

  manifest(
    path: string,
    verify: (real: string, hash: string) => Promise<void>,
    raw: (real: string) => Promise<Uint8Array>
  ): Promise<string> {
    let found = this.documents.get(path);
    if (!found) {
      found = this.readManifest(path, verify, raw);
      this.documents.set(path, found);
    }
    return found;
  }

  private async readManifest(
    path: string,
    verify: (real: string, hash: string) => Promise<void>,
    raw: (real: string) => Promise<Uint8Array>
  ): Promise<string> {
    const real = await this.access.real(path);
    this.saw(path, real);
    const { text, read } = await this.document(real, raw);
    await verify(real, read.hash);
    this.verified.add(path);
    return text;
  }

  private document(real: string, raw: (real: string) => Promise<Uint8Array>): Promise<TextRead> {
    let found = this.texts.get(real);
    if (!found) {
      const saved = this.snapshots.get(real);
      found = (saved ? Promise.resolve(saved) : raw(real)).then(async (data) => {
        const bytes = new Uint8Array(data);
        return { text: new TextDecoder().decode(bytes), read: await fingerprint(bytes) };
      });
      this.texts.set(real, found);
      const earlier = this.reads.get(real);
      this.reads.set(
        real,
        found.then(
          async ({ read }) => (!earlier || (await earlier)?.hash === read.hash ? read : undefined),
          () => undefined
        )
      );
    }
    return found;
  }

  private saw(path: string, real: string): void {
    const seen = this.names.get(path);
    this.names.set(path, seen === undefined || seen === real ? real : '');
  }

  async behindOpenLink(path: string): Promise<string | undefined> {
    if (this.descendant || (await this.access.trusted(path))) return undefined;
    const real = await this.access.real(path);
    this.saw(path, real);
    return real === path ? undefined : real;
  }

  async through(path: string, resolved: string): Promise<void> {
    this.saw(path, await this.access.real(resolved));
  }

  async head(path: string): Promise<Uint8Array | undefined> {
    const real = await this.access.real(path);
    this.saw(path, real);
    return (await this.bytes(real))?.head;
  }

  private *inputs(paths: readonly string[]): Iterable<string> {
    const primary = new Set(paths);
    yield* primary;
    for (const path of this.relevant) if (!primary.has(path)) yield path;
  }

  async bind(paths: readonly string[], rootEnvUnhashed = false): Promise<SudoFiles> {
    const hashes: FileMap = {};
    const routes: FileMap = {};
    for (const path of this.inputs(paths)) {
      if (await this.access.trusted(path)) continue;
      const real = await this.access.real(path).catch(() => undefined);
      if (real === undefined) return { hashes: { ...hashes, [path]: '' }, routes };
      routes[path] = real;
      const seen = this.names.get(path);
      if (seen !== undefined && seen !== real) return { hashes: { ...hashes, [real]: '' }, routes };
      hashes[real] = (await this.bytes(real))?.hash ?? '';
    }
    const scripts = [...new Set(this.operandsFromEnd.values())].filter((path) =>
      Object.hasOwn(routes, path)
    );
    const binding: SudoFiles = {
      ...(this.uncertainEnv ? { writableEnvPath: true } : {}),
      hashes,
      routes,
      ...(scripts.length ? { scripts } : {}),
      ...(this.chainSha256 ? { chainSha256: this.chainSha256 } : {}),
    };
    if (rootEnvUnhashed) binding.rootEnvUnhashed = true;
    await this.bindEnv(binding);
    if (!Object.keys(routes).some((path) => path !== routes[path])) return binding;
    const pairs = Object.keys(routes)
      .sort()
      .map((path) => [path, routes[path]]);
    const routeSha256 = await sha256(new TextEncoder().encode(JSON.stringify(pairs)));
    return { ...binding, routeSha256 };
  }

  private async bindEnv(binding: SudoFiles): Promise<void> {
    const facts: SudoEnvPathFact[] = [];
    let budget = ENV_FILE_BYTES;
    for (const [path, tempDir] of this.envPaths) {
      if (await this.access.trustedEnvPath(path, tempDir)) continue;
      binding.writableEnvPath = true;
      const size = await this.access.envSize(path);
      if (size === 'unknown') throw new CatalogPathError();
      const kind = typeof size === 'number' ? 'file' : size;
      let digest: string | null = null;
      if (typeof size === 'number' && !binding.rootEnvUnhashed) {
        if (!Number.isSafeInteger(size) || size < 0 || size > budget)
          throw new EnvFileBudgetError();
        budget -= size;
        const hash = await this.access.envDigest(path, size);
        if (hash === undefined) throw new CatalogPathError();
        digest = hash;
      }
      facts.push({ path, kind, sha256: digest });
    }
    if (!facts.length && !this.uncertainEnv) return;
    facts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    binding.writableEnvFacts = facts;
    if (facts.some((f) => f.kind === 'file' || f.kind === 'missing')) binding.needsEnvChain = true;
    if (facts.some((f) => f.kind === 'special')) binding.onceOnlyEnv = true;
    if (!binding.chainSha256 || !facts.length) return;
    const proof: unknown[] = [binding.chainSha256, facts.map((f) => f.path)];
    const hashes = facts.filter((f) => f.sha256 !== null).map((f) => [f.path, f.sha256]);
    if (hashes.length) proof.push(hashes);
    const unbound = facts
      .filter((f) => f.kind === 'special' || f.kind === 'missing')
      .map((f) => [f.path, f.kind]);
    if (unbound.length) proof.push({ unbound });
    binding.chainSha256 = await sha256(new TextEncoder().encode(JSON.stringify(proof)));
  }
}
