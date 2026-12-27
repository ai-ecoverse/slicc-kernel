import {
  decodeName,
  decodeNameAt,
  encodeName,
  escapes,
  invalidNameAt,
  nameSize,
} from '../fs/name-bytes.ts';
import { wasiErrno } from './wasi-errno.ts';

export interface GlueNames {
  whole: boolean;
  readonly errno: number;
  escapes(text: string): boolean;
  size(text: string): number;
  invalid(ptr: number): boolean;
  decode(
    heap: Uint8Array | readonly number[],
    at?: number,
    max?: number,
    ignoreNul?: boolean
  ): string;
  encode(text: string, heap: Uint8Array | number[], at: number, max: number): number;
}

export function glueNames(memory: () => WebAssembly.Memory | undefined): GlueNames {
  return {
    whole: false,
    errno: wasiErrno('EILSEQ'),
    escapes,
    size: nameSize,
    invalid(ptr) {
      const heap = memory();
      return heap !== undefined && invalidNameAt(new Uint8Array(heap.buffer), ptr);
    },
    decode(heap, at = 0, max, ignoreNul) {
      const bytes = heap instanceof Uint8Array ? heap : Uint8Array.from(heap);
      if (ignoreNul) return decodeName(bytes.subarray(at, at + (max ?? bytes.length)));
      return decodeNameAt(bytes, at, max !== undefined && max >= 0 ? max : undefined);
    },
    encode(text, heap, at, max) {
      if (!(max > 0)) return 0;
      const bytes = encodeName(text).subarray(0, max - 1);
      for (let i = 0; i < bytes.length; i++) heap[at + i] = bytes[i] as number;
      heap[at + bytes.length] = 0;
      return bytes.length;
    },
  };
}
