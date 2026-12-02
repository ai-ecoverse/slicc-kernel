import {
  CUSTOM,
  firstSections,
  IMPORTS,
  importsOf,
  memoryImport,
  type Section,
  sectionsOf,
  TYPES,
  wellFormed,
} from './wasm-section.ts';

export interface ImportedMemory {
  module: string;
  name: string;
  initial: number;
  maximum?: number;
  shared: boolean;
}

export function importedMemory(bytes: Uint8Array): ImportedMemory | undefined {
  return wellFormed(undefined, () => {
    const memory = memoryImport(firstSections(bytes, [IMPORTS]).get(IMPORTS));
    return memory?.limits && { module: memory.module, name: memory.name, ...memory.limits };
  });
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

interface Types {
  results: ForeignResult[];
  paths: boolean[];
}

const REC = 0x4e;
const SUB = 0x50;
const SUB_FINAL = 0x4f;
const FUNC = 0x60;
const STRUCT = 0x5f;
const ARRAY = 0x5e;

function funcType(at: Section, types: Types): void {
  const count = at.count();
  let pathArgs = count >= 2 && count <= 5;
  for (let n = count; n > 0; n--) if (at.valtype() !== 127) pathArgs = false;
  const results: number[] = [];
  for (let n = at.count(); n > 0; n--) results.push(at.valtype());
  types.results.push(resultOf(results));
  types.paths.push(pathArgs && results.length === 1 && results[0] === 127);
}

function fieldType(at: Section): void {
  at.valtype();
  at.byte();
}

function subType(at: Section, first: number, types: Types): boolean {
  let form = first;
  if (form === SUB || form === SUB_FINAL) {
    for (let n = at.count(); n > 0; n--) at.u32();
    form = at.byte();
  }
  if (form === FUNC) {
    funcType(at, types);
    return true;
  }
  if (form === STRUCT) for (let n = at.count(); n > 0; n--) fieldType(at);
  else if (form === ARRAY) fieldType(at);
  else return false;
  types.results.push('other');
  types.paths.push(false);
  return true;
}

function readTypes(at: Section | undefined): Types | undefined {
  const types: Types = { results: [], paths: [] };
  if (!at) return types;
  for (let n = at.count(); n > 0; n--) {
    const form = at.byte();
    if (form !== REC) {
      if (!subType(at, form, types)) return undefined;
      continue;
    }
    for (let m = at.count(); m > 0; m--) if (!subType(at, at.byte(), types)) return undefined;
  }
  return types;
}

function readForeign(bytes: Uint8Array, paths: boolean[]): ForeignResults {
  const picked = firstSections(bytes, [TYPES, IMPORTS]);
  const types = readTypes(picked.get(TYPES)) ?? { results: [], paths: [] };
  const foreign = new Map<string, Map<string, ForeignResult>>();
  for (const { module, name, kind, type = 0 } of importsOf(picked.get(IMPORTS))) {
    if (kind !== 0) continue;
    paths.push(types.paths[type] ?? true);
    if (RESERVED_NAMESPACES.has(module)) continue;
    const fields = foreign.get(module) ?? new Map<string, ForeignResult>();
    foreign.set(module, fields.set(name, types.results[type] ?? 'other'));
  }
  return Object.fromEntries(
    [...foreign].map(([module, fields]) => [module, Object.fromEntries(fields)])
  );
}

export function foreignImports(
  bytes: Uint8Array,
  pathImports?: boolean[]
): ForeignResults | undefined {
  const paths: boolean[] = [];
  const foreign = wellFormed(undefined, () => readForeign(bytes, paths));
  if (foreign) for (const path of paths) pathImports?.push(path);
  return foreign;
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

export function customSectionsOf(
  bytes: Uint8Array,
  wanted: string,
  limit = Infinity
): Uint8Array[] {
  return wellFormed([], () => {
    const found: Uint8Array[] = [];
    for (const section of sectionsOf(bytes)) {
      if (found.length < limit && section.id === CUSTOM && section.name() === wanted) {
        found.push(section.rest());
      }
    }
    return found;
  });
}

export function libcVersionOf(bytes: Uint8Array): number | undefined {
  return wellFormed(undefined, () => {
    let version: number | undefined;
    for (const section of sectionsOf(bytes)) {
      if (version === undefined && section.id === CUSTOM && section.name() === 'slicc.libc') {
        version = libcOf([section.rest()]);
      }
    }
    return version;
  });
}
