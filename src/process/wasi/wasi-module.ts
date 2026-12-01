export interface ImportedMemory {
  module: string;
  name: string;
  initial: number;
  maximum?: number;
  shared: boolean;
}

export function importedMemory(bytes: Uint8Array): ImportedMemory | undefined {
  let at = 8;
  const u32 = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = bytes[at++];
      result |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return result >>> 0;
      shift += 7;
    }
  };
  const name = (): string => {
    const len = u32();
    const s = new TextDecoder().decode(bytes.subarray(at, at + len));
    at += len;
    return s;
  };
  const limits = () => {
    const flags = bytes[at++];
    const initial = u32();
    const maximum = flags & 1 ? u32() : undefined;
    return { initial, maximum, shared: (flags & 2) !== 0 };
  };
  while (at < bytes.length) {
    const id = bytes[at++];
    const size = u32();
    const end = at + size;
    if (id !== 2) {
      at = end;
      continue;
    }
    const count = u32();
    for (let i = 0; i < count; i++) {
      const module = name();
      const field = name();
      const kind = bytes[at++];
      if (kind === 0) u32();
      else if (kind === 1) {
        at++;
        limits();
      } else if (kind === 2) {
        const l = limits();
        return { module, name: field, ...l };
      } else if (kind === 3) at += 2;
      else if (kind === 4) {
        at++;
        u32();
      }
    }
    return undefined;
  }
  return undefined;
}

export const RESERVED_NAMESPACES: ReadonlySet<string> = new Set([
  'wasi_snapshot_preview1',
  'wasix_32v1',
  'wasi',
  'env',
]);

export type ForeignResult = 'none' | 'i32' | 'i64' | 'f32' | 'f64' | 'other';

export type ForeignResults = Record<string, Record<string, ForeignResult>>;

const RESULTS: Readonly<Record<number, ForeignResult>> = {
  127: 'i32',
  126: 'i64',
  125: 'f32',
  124: 'f64',
};

function resultOf(results: number[]): ForeignResult {
  if (results.length === 0) return 'none';
  return (results.length === 1 && RESULTS[results[0]]) || 'other';
}

class Reader {
  at = 8;
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  byte(): number {
    return this.bytes[this.at++];
  }

  u32(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = this.byte();
      result |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return result >>> 0;
      shift += 7;
    }
  }

  name(): string {
    const len = this.u32();
    const s = new TextDecoder().decode(this.bytes.subarray(this.at, this.at + len));
    this.at += len;
    return s;
  }

  valtype(): number {
    const code = this.byte();
    if (code === 0x63 || code === 0x64) this.u32();
    return code;
  }

  limits(): void {
    const flags = this.byte();
    this.u32();
    if (flags & 1) this.u32();
  }
}

function readTypes(r: Reader, pathTypes?: boolean[]): ForeignResult[] | undefined {
  const types: ForeignResult[] = [];
  for (let i = r.u32(); i > 0; i--) {
    if (r.byte() !== 0x60) return undefined;
    const count = r.u32();
    let pathArgs = count >= 2 && count <= 5;
    for (let n = count; n > 0; n--) if (r.valtype() !== 127) pathArgs = false;
    const results: number[] = [];
    for (let n = r.u32(); n > 0; n--) results.push(r.valtype());
    types.push(resultOf(results));
    pathTypes?.push(pathArgs && results.length === 1 && results[0] === 127);
  }
  return types;
}

function skipImport(r: Reader, kind: number): void {
  if (kind === 1) {
    r.valtype();
    r.limits();
  } else if (kind === 2) r.limits();
  else if (kind === 3) {
    r.valtype();
    r.byte();
  } else {
    r.byte();
    r.u32();
  }
}

function readImports(
  r: Reader,
  types: ForeignResult[],
  pathTypes?: boolean[],
  pathImports?: boolean[]
): ForeignResults {
  const foreign: ForeignResults = {};
  for (let i = r.u32(); i > 0; i--) {
    const module = r.name();
    const field = r.name();
    const kind = r.byte();
    if (kind !== 0) skipImport(r, kind);
    else {
      const index = r.u32();
      const type = types[index] ?? 'other';
      pathImports?.push(pathTypes?.[index] ?? true);
      if (!RESERVED_NAMESPACES.has(module)) (foreign[module] ??= {})[field] = type;
    }
  }
  return foreign;
}

export function foreignImports(
  bytes: Uint8Array,
  pathImports?: boolean[]
): ForeignResults | undefined {
  const r = new Reader(bytes);
  const pathTypes = pathImports && [];
  let types: ForeignResult[] | undefined = [];
  while (r.at < bytes.length) {
    const id = r.byte();
    const end = r.u32() + r.at;
    if (id === 1) types = readTypes(r, pathTypes);
    if (!types) return undefined;
    if (id === 2) return readImports(r, types, pathTypes, pathImports);
    r.at = end;
  }
  return {};
}

const LIBC_MARK = /^wasix-sysroot \d{4}\.\d+\.\d+-(\d+)/;

function libcOf(sections: Iterable<ArrayBuffer | Uint8Array>): number | undefined {
  for (const section of sections) {
    const found = LIBC_MARK.exec(new TextDecoder().decode(section));
    if (found) return Number(found[1]);
  }
  return undefined;
}

export function libcVersion(module: WebAssembly.Module): number | undefined {
  return libcOf(WebAssembly.Module.customSections(module, 'slicc.libc'));
}

export function customSectionsOf(bytes: Uint8Array, wanted: string): Uint8Array[] {
  const found: Uint8Array[] = [];
  const r = new Reader(bytes);
  r.at = 8;
  while (r.at < bytes.length) {
    const id = r.byte();
    const size = r.u32();
    const end = r.at + size;
    if (id === 0 && r.name() === wanted) found.push(bytes.subarray(r.at, end));
    r.at = end;
  }
  return found;
}

export function libcVersionOf(bytes: Uint8Array): number | undefined {
  return libcOf(customSectionsOf(bytes, 'slicc.libc'));
}
