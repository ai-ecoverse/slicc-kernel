const MALFORMED = new Error('malformed wasm module');
const decoder = new TextDecoder();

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

  leb(): number {
    let result = 0;
    let scale = 1;
    for (let n = 10; n > 0; n--) {
      const byte = this.byte();
      result += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) return result;
      scale *= 128;
    }
    throw MALFORMED;
  }

  count(): number {
    const count = this.leb();
    if (count > this.end - this.at) throw MALFORMED;
    return count;
  }

  skip(length: number): void {
    if (length > this.end - this.at) throw MALFORMED;
    this.at += length;
  }

  name(): string {
    const length = this.leb();
    const start = this.at;
    this.skip(length);
    return decoder.decode(this.bytes.subarray(start, this.at));
  }

  rest(): Uint8Array {
    return this.bytes.subarray(this.at, this.end);
  }

  valtype(): number {
    const code = this.byte();
    if (code === 0x63 || code === 0x64) this.leb();
    return code;
  }

  limits(): WasmLimits {
    const flags = this.byte();
    const initial = this.leb();
    const maximum = flags & 1 ? this.leb() : undefined;
    return { initial, maximum, shared: (flags & 2) !== 0 };
  }
}

export function sectionsOf(bytes: Uint8Array, start = 8): Section[] {
  const file = new Section(-1, bytes, start, bytes.length);
  const found: Section[] = [];
  while (file.at < file.end) {
    const id = file.byte();
    const size = file.leb();
    const start = file.at;
    file.skip(size);
    found.push(new Section(id, bytes, start, file.at));
  }
  return found;
}

function descriptor(at: Section, kind: number): Pick<WasmImport, 'type' | 'limits'> {
  if (kind === 0) return { type: at.leb() };
  if (kind === 2) return { limits: at.limits() };
  if (kind === 1) {
    at.valtype();
    at.limits();
  } else if (kind === 3) {
    at.valtype();
    at.byte();
  } else if (kind === 4) {
    at.byte();
    at.leb();
  } else throw MALFORMED;
  return {};
}

export function importsOf(sections: readonly Section[]): WasmImport[] {
  const at = sections.find((section) => section.id === 2);
  if (!at) return [];
  const found: WasmImport[] = [];
  for (let n = at.count(); n > 0; n--) {
    const module = at.name();
    const name = at.name();
    const kind = at.byte();
    found.push({ module, name, kind, ...descriptor(at, kind) });
  }
  return found;
}

export function wellFormed<T>(fallback: T, parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    if (err === MALFORMED) return fallback;
    throw err;
  }
}
