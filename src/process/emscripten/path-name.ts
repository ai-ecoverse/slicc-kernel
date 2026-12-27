import type { WasiMemory } from '../wasi/wasi-memory.ts';
import { EM, EmError } from './errno.ts';

const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function pathName(mem: WasiMemory, ptr: number): string {
  try {
    return mem.cString(ptr, strict);
  } catch (err) {
    if (err instanceof TypeError) throw new EmError(EM.ILSEQ);
    throw err;
  }
}
