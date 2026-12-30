import { PATH_MAX } from '../../fs/limits.ts';
import { decodeName, decodeNameAt, encodeName, nameSize } from '../../fs/name-bytes.ts';
import { WasiError } from './wasi-files.ts';

export function bufferReaching(memory: WebAssembly.Memory, end: number): ArrayBuffer {
  if (end > memory.buffer.byteLength && isShared(memory)) memory.grow(0);
  return memory.buffer;
}

function isShared(memory: WebAssembly.Memory): boolean {
  return !(memory.buffer instanceof ArrayBuffer);
}

class SharedView extends DataView<ArrayBuffer> {
  readonly memory: WebAssembly.Memory;

  constructor(memory: WebAssembly.Memory) {
    super(memory.buffer);
    this.memory = memory;
  }
}

const ACCESSORS = {
  Int8: 1,
  Uint8: 1,
  Int16: 2,
  Uint16: 2,
  Int32: 4,
  Uint32: 4,
  Float32: 4,
  Float64: 8,
  BigInt64: 8,
  BigUint64: 8,
};

for (const [type, size] of Object.entries(ACCESSORS)) {
  for (const name of [`get${type}`, `set${type}`]) {
    const own = Reflect.get(DataView.prototype, name) as (...args: unknown[]) => unknown;
    const value = function (this: SharedView, at: number, a: unknown, b: unknown): unknown {
      const end = at + size;
      const view = end > this.byteLength ? new DataView(bufferReaching(this.memory, end)) : this;
      return own.call(view, at, a, b);
    };
    Object.defineProperty(SharedView.prototype, name, { value });
  }
}

export function bytesIn(view: DataView, ptr: number, len: number): Uint8Array {
  const buffer = view instanceof SharedView ? bufferReaching(view.memory, ptr + len) : view.buffer;
  return new Uint8Array(buffer, ptr, len);
}

export class WasiMemory {
  private memory: WebAssembly.Memory | undefined;

  bind(memory: WebAssembly.Memory): void {
    this.memory = memory;
  }

  private bound(): WebAssembly.Memory {
    if (!this.memory) throw new Error('WASI: no memory bound');
    return this.memory;
  }

  view(): DataView {
    const memory = this.bound();
    return isShared(memory) ? new SharedView(memory) : new DataView(memory.buffer);
  }

  bytes(ptr: number, len: number): Uint8Array {
    return new Uint8Array(bufferReaching(this.bound(), ptr + len), ptr, len);
  }

  words(ptr: number): Int32Array {
    return new Int32Array(bufferReaching(this.bound(), ptr + 4));
  }

  reaches(end: number): boolean {
    return end <= bufferReaching(this.bound(), end).byteLength;
  }

  string(ptr: number, len: number): string {
    return decodeName(this.bytes(ptr, len));
  }

  measured(ptr: number, len: number, trimNul = false): { path: string; pathLength: number } {
    const size = len >>> 0;
    if (size > PATH_MAX) return { path: '', pathLength: PATH_MAX };
    const bytes = this.bytes(ptr, size);
    const name = trimNul && bytes.at(-1) === 0 ? bytes.subarray(0, -1) : bytes;
    return { path: decodeName(name), pathLength: name.length };
  }

  path(ptr: number, len: number, trimNul = false): string {
    const { path, pathLength } = this.measured(ptr, len, trimNul);
    if (pathLength >= PATH_MAX) throw new WasiError('ENAMETOOLONG');
    return path;
  }

  cString(ptr: number): string {
    const memory = this.bound();
    return decodeNameAt(
      new Uint8Array(memory.buffer),
      ptr,
      undefined,
      (end) => new Uint8Array(bufferReaching(memory, end + 1))
    );
  }

  size(): number {
    return bufferReaching(this.bound(), Number.POSITIVE_INFINITY).byteLength;
  }

  iovecs(ptr: number, count: number): Array<[number, number]> {
    const v = this.view();
    const out: Array<[number, number]> = [];
    for (let i = 0; i < count; i++) {
      out.push([v.getUint32(ptr + i * 8, true), v.getUint32(ptr + i * 8 + 4, true)]);
    }
    return out;
  }

  capacity(ptr: number, count: number): number {
    return this.iovecs(ptr, count).reduce((n, [, len]) => n + len, 0);
  }

  gather(ptr: number, count: number): Uint8Array {
    const vecs = this.iovecs(ptr, count);
    if (vecs.length === 1) return this.bytes(vecs[0][0], vecs[0][1]).slice();
    const out = new Uint8Array(vecs.reduce((n, [, len]) => n + len, 0));
    let at = 0;
    for (const [base, len] of vecs) {
      out.set(this.bytes(base, len), at);
      at += len;
    }
    return out;
  }

  scatter(ptr: number, count: number, data: Uint8Array): number {
    let at = 0;
    for (const [base, len] of this.iovecs(ptr, count)) {
      if (at >= data.length) break;
      const n = Math.min(len, data.length - at);
      this.bytes(base, n).set(data.subarray(at, at + n));
      at += n;
    }
    return at;
  }

  putStrings(list: readonly string[], ptrs: number, buf: number): void {
    const v = this.view();
    let at = buf;
    list.forEach((s, i) => {
      const b = encodeName(s);
      v.setUint32(ptrs + i * 4, at, true);
      this.bytes(at, b.length).set(b);
      v.setUint8(at + b.length, 0);
      at += b.length + 1;
    });
  }

  putSizes(list: readonly string[], countPtr: number, sizePtr: number): void {
    const v = this.view();
    v.setUint32(countPtr, list.length, true);
    v.setUint32(
      sizePtr,
      list.reduce((n, s) => n + nameSize(s) + 1, 0),
      true
    );
  }
}
