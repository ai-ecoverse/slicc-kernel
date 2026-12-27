import type { WasiMemory } from '../wasi/wasi-memory.ts';
import { EM, EmError } from './errno.ts';

const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function pathName(mem: WasiMemory, ptr: number): string {
  return checked(() => mem.cString(ptr, strict));
}

export function pathText(bytes: Uint8Array): string {
  return checked(() => strict.decode(bytes.slice()));
}

function checked(read: () => string): string {
  try {
    return read();
  } catch (err) {
    if (err instanceof TypeError) throw new EmError(EM.ILSEQ);
    throw err;
  }
}
