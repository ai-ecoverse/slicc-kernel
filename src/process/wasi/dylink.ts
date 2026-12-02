import { sectionsOf, wellFormed } from './wasm-section.ts';

const MEM_INFO = 1;
const NEEDED = 2;
const RUNTIME_PATH = 5;

export interface DylinkInfo {
  memorySize: number;

  memoryAlign: number;

  tableSize: number;
  tableAlign: number;

  needed: string[];

  runtimePath: string[];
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
    for (const at of sectionsOf(new Uint8Array(section), 0)) {
      if (at.id === MEM_INFO) {
        info.memorySize = at.leb();
        info.memoryAlign = at.leb();
        info.tableSize = at.leb();
        info.tableAlign = at.leb();
      } else if (at.id === NEEDED) {
        for (let n = at.count(); n > 0; n--) info.needed.push(at.name());
      } else if (at.id === RUNTIME_PATH) {
        for (let n = at.count(); n > 0; n--) info.runtimePath.push(at.name());
      }
    }
    return info;
  });
}
