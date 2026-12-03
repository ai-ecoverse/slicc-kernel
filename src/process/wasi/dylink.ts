import { type Section, sectionsOf, wellFormed } from './wasm-section.ts';

const MEM_INFO = 1;
const NEEDED = 2;
const EXPORT_INFO = 3;
const IMPORT_INFO = 4;
const RUNTIME_PATH = 5;
const TARGET_ARCH = 6;

export interface DylinkInfo {
  memorySize: number;

  memoryAlign: number;

  tableSize: number;
  tableAlign: number;

  needed: string[];

  runtimePath: string[];
}

function names(at: Section, each: number): string[] {
  const found: string[] = [];
  for (let n = at.count(); n > 0; n--) {
    for (let i = each; i > 0; i--) found.push(at.name());
  }
  return found;
}

function symbols(at: Section, each: number): void {
  for (let n = at.count(); n > 0; n--) {
    for (let i = each; i > 0; i--) at.name();
    at.u32();
  }
}

function subsection(at: Section, info: DylinkInfo): boolean {
  if (at.id === MEM_INFO) {
    info.memorySize = at.u32();
    info.memoryAlign = at.u32();
    info.tableSize = at.u32();
    info.tableAlign = at.u32();
  } else if (at.id === NEEDED) info.needed.push(...names(at, 1));
  else if (at.id === EXPORT_INFO) symbols(at, 1);
  else if (at.id === IMPORT_INFO) symbols(at, 2);
  else if (at.id === RUNTIME_PATH) info.runtimePath.push(...names(at, 1));
  else if (at.id === TARGET_ARCH) at.name();
  else return false;
  return true;
}

export function dylinkInfo(module: WebAssembly.Module): DylinkInfo | undefined {
  const [section] = WebAssembly.Module.customSections(module, 'dylink.0');
  if (!section) return undefined;
  return wellFormed(undefined, () => {
    const info: DylinkInfo = {
      memorySize: 0,
      memoryAlign: 0,
      tableSize: 0,
      tableAlign: 0,
      needed: [],
      runtimePath: [],
    };
    for (const at of sectionsOf(new Uint8Array(section), 0)) if (subsection(at, info)) at.finish();
    return info;
  });
}
