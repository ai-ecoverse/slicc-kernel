const MALFORMED = new Error('malformed wasm module');
const decoder = new TextDecoder();
const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const CUSTOM = 0;
export const TYPES = 1;
export const IMPORTS = 2;
export const MEMORIES = 5;

export interface WasmLimits {
  initial: number;
  maximum?: number;
  shared: boolean;
}

export interface WasmImport {
  module: string;
  name: string;
  kind: number;
  type?: number;
  limits?: WasmLimits;
}

export class Section {
  readonly id: number;
  readonly bytes: Uint8Array;
  readonly end: number;
  at: number;

  constructor(id: number, bytes: Uint8Array, start: number, end: number) {
    this.id = id;
    this.bytes = bytes;
    this.at = start;
    this.end = end;
  }

  byte(): number {
    if (this.at >= this.end) throw MALFORMED;
    return this.bytes[this.at++] ?? 0;
  }

  private unsigned(bits: number): number {
    let result = 0;
    let scale = 1;
    for (let shift = 0; ; shift += 7) {
      const byte = this.byte();
      if (bits - shift <= 7 && byte >> (bits - shift) !== 0) throw MALFORMED;
      result += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) return result;
      scale *= 128;
    }
  }

  u32(): number {
    return this.unsigned(32);
  }

  u64(): number {
    return this.unsigned(64);
  }

  s33(): void {
    for (let shift = 0; shift < 28; shift += 7) if ((this.byte() & 0x80) === 0) return;
    const last = this.byte() & 0xf0;
    if (last !== 0 && last !== 0x70) throw MALFORMED;
  }

  count(): number {
    const count = this.u32();
    if (count > this.end - this.at) throw MALFORMED;
    return count;
  }

  skip(length: number): void {
    if (length > this.end - this.at) throw MALFORMED;
    this.at += length;
  }

  name(): string {
    const length = this.u32();
    const start = this.at;
    this.skip(length);
    return decoder.decode(this.bytes.subarray(start, this.at));
  }

  utf8(): string {
    const length = this.u32();
    const start = this.at;
    this.skip(length);
    try {
      return strict.decode(this.bytes.subarray(start, this.at));
    } catch {
      throw MALFORMED;
    }
  }

  finish(): void {
    if (this.at !== this.end) throw MALFORMED;
  }

  rest(): Uint8Array {
    return this.bytes.subarray(this.at, this.end);
  }

  valtype(): number {
    const code = this.byte();
    if (code === 0x63 || code === 0x64) this.s33();
    return code;
  }

  limits(): WasmLimits {
    const flags = this.byte();
    const wide = (flags & 4) !== 0;
    const initial = wide ? this.u64() : this.u32();
    const maximum = flags & 1 ? (wide ? this.u64() : this.u32()) : undefined;
    return { initial, maximum, shared: (flags & 2) !== 0 };
  }
}

export function* sectionsOf(bytes: Uint8Array, start = 8): Generator<Section> {
  const file = new Section(-1, bytes, start, bytes.length);
  while (file.at < file.end) {
    const id = file.byte();
    const size = file.u32();
    const begin = file.at;
    file.skip(size);
    yield new Section(id, bytes, begin, file.at);
  }
}

export function firstSections(bytes: Uint8Array, ids: readonly number[]): Map<number, Section> {
  const found = new Map<number, Section>();
  for (const section of sectionsOf(bytes)) {
    if (ids.includes(section.id) && !found.has(section.id)) found.set(section.id, section);
  }
  return found;
}

function descriptor(at: Section, kind: number): Pick<WasmImport, 'type' | 'limits'> {
  if (kind === 0) return { type: at.u32() };
  if (kind === 2) return { limits: at.limits() };
  if (kind === 1) {
    at.valtype();
    at.limits();
  } else if (kind === 3) {
    at.valtype();
    at.byte();
  } else if (kind === 4) {
    at.u32();
    at.u32();
  } else throw MALFORMED;
  return {};
}

export function* importsOf(at: Section | undefined): Generator<WasmImport> {
  if (!at) return;
  for (let n = at.count(); n > 0; n--) {
    const module = at.name();
    const name = at.name();
    const kind = at.byte();
    yield { module, name, kind, ...descriptor(at, kind) };
  }
}

export function memoryImport(at: Section | undefined): WasmImport | undefined {
  for (const entry of importsOf(at)) if (entry.kind === 2) return entry;
  return undefined;
}

export function malformed(): never {
  throw MALFORMED;
}

export function wellFormed<T>(fallback: T, parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    if (err === MALFORMED) return fallback;
    throw err;
  }
}
