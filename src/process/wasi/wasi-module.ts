import { importsOf, type Section, sectionsOf, wellFormed } from './wasm-section.ts';

export interface ImportedMemory {
  module: string;
  name: string;
  initial: number;
  maximum?: number;
  shared: boolean;
}

export function importedMemory(bytes: Uint8Array): ImportedMemory | undefined {
  return wellFormed(undefined, () => {
    const memory = importsOf(sectionsOf(bytes)).find((entry) => entry.kind === 2);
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

function readTypes(
  sections: readonly Section[],
  pathTypes: boolean[]
): ForeignResult[] | undefined {
  const r = sections.find((section) => section.id === 1);
  const types: ForeignResult[] = [];
  if (!r) return types;
  for (let i = r.count(); i > 0; i--) {
    if (r.byte() !== 0x60) return undefined;
    const count = r.count();
    let pathArgs = count >= 2 && count <= 5;
    for (let n = count; n > 0; n--) if (r.valtype() !== 127) pathArgs = false;
    const results: number[] = [];
    for (let n = r.count(); n > 0; n--) results.push(r.valtype());
    types.push(resultOf(results));
    pathTypes.push(pathArgs && results.length === 1 && results[0] === 127);
  }
  return types;
}

function readForeign(bytes: Uint8Array, paths: boolean[]): ForeignResults | undefined {
  const sections = sectionsOf(bytes);
  const pathTypes: boolean[] = [];
  const types = readTypes(sections, pathTypes);
  if (!types) return undefined;
  const foreign: ForeignResults = {};
  for (const { module, name, kind, type = 0 } of importsOf(sections)) {
    if (kind !== 0) continue;
    paths.push(pathTypes[type] ?? true);
    if (!RESERVED_NAMESPACES.has(module)) (foreign[module] ??= {})[name] = types[type] ?? 'other';
  }
  return foreign;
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

export function customSectionsOf(bytes: Uint8Array, wanted: string): Uint8Array[] {
  return wellFormed([], () => {
    const found: Uint8Array[] = [];
    for (const section of sectionsOf(bytes)) {
      if (section.id === 0 && section.name() === wanted) found.push(section.rest());
    }
    return found;
  });
}

export function libcVersionOf(bytes: Uint8Array): number | undefined {
  return libcOf(customSectionsOf(bytes, 'slicc.libc'));
}
