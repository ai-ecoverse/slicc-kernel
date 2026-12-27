import { PATH_MAX } from '../../fs/limits.ts';
import { decodeName, decodeNameAt, encodeName, nameSize } from '../../fs/name-bytes.ts';
import { WasiError } from './wasi-files.ts';

export class WasiMemory {
  private memory: WebAssembly.Memory | undefined;

  bind(memory: WebAssembly.Memory): void {
    this.memory = memory;
  }

  private buffer(): ArrayBuffer {
    if (!this.memory) throw new Error('WASI: no memory bound');
    return this.memory.buffer;
  }

  view(): DataView {
    return new DataView(this.buffer());
  }

  bytes(ptr: number, len: number): Uint8Array {
    return new Uint8Array(this.buffer(), ptr, len);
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
    return decodeNameAt(new Uint8Array(this.buffer()), ptr);
  }

  size(): number {
    return this.buffer().byteLength;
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
