import { wasiErrno } from './wasi-errno.ts';

const strict = new TextDecoder('utf-8', { fatal: true });

let heap = new Uint8Array(0);

export function invalidName(bytes: Uint8Array, at = 0): boolean {
  let end = at;
  let seen = 0;
  for (let b = bytes[end]; b; b = bytes[++end]) seen |= b;
  if (seen < 0x80) return false;
  try {
    strict.decode(bytes.slice(at, end));
    return false;
  } catch {
    return true;
  }
}

export function nameError(memory: WebAssembly.Memory | undefined, ptr: number): number {
  if (!memory || !ptr) return 0;
  if (heap.buffer !== memory.buffer) heap = new Uint8Array(memory.buffer);
  return invalidName(heap, ptr >>> 0) ? wasiErrno('EILSEQ') : 0;
}
