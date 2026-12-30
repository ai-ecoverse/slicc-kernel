const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

const LEAD = '\uDBFD';
const LEAD_CODE = 0xdbfd;
const TRAIL_BASE = 0xdf00;
const ESCAPE = /\uDBFD[\uDF80-\uDFFF]/;
const SHORT = 16;

const escaped = (byte: number): string => LEAD + String.fromCharCode(TRAIL_BASE + byte);
export const escapes = (text: string): boolean => text.includes(LEAD) && ESCAPE.test(text);
const isEscape = (lead: number, trail: number): boolean =>
  lead === LEAD_CODE && trail >= TRAIL_BASE + 0x80;

function sizeOf(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead < 0xc2 || lead > 0xf4) return 0;
  if (lead < 0xe0) return 2;
  return lead < 0xf0 ? 3 : 4;
}

const NARROW: Readonly<Record<number, readonly [number, number]>> = {
  224: [0xa0, 0xbf],
  237: [0x80, 0x9f],
  240: [0x90, 0xbf],
  244: [0x80, 0x8f],
};

function sequence(bytes: Uint8Array, at: number, end: number): number {
  const lead = bytes[at] as number;
  const size = sizeOf(lead);
  if (size < 2) return size;
  if (at + size > end) return 0;
  const [low, high] = NARROW[lead] ?? [0x80, 0xbf];
  const next = bytes[at + 1] as number;
  if (next < low || next > high) return 0;
  for (let i = at + 2; i < at + size; i++) if (((bytes[i] as number) & 0xc0) !== 0x80) return 0;
  const third = bytes[at + 2] as number;
  return lead === 0xf4 && next === 0x8f && (third === 0x9e || third === 0x9f) ? 0 : size;
}

function decodeEscaping(bytes: Uint8Array, from: number, end: number): string {
  let text = '';
  let valid = from;
  let at = from;
  const flush = () => {
    if (at > valid) text += strict.decode(bytes.slice(valid, at));
  };
  while (at < end) {
    const size = sequence(bytes, at, end);
    if (size > 0) {
      at += size;
      continue;
    }
    flush();
    text += escaped(bytes[at] as number);
    valid = ++at;
  }
  flush();
  return text;
}

function decodeRange(bytes: Uint8Array, from: number, end: number, seen: number): string {
  if (seen < 0x80 && end - from <= SHORT) {
    let text = '';
    for (let i = from; i < end; i++) text += String.fromCharCode(bytes[i] as number);
    return text;
  }
  let text: string;
  try {
    text = strict.decode(bytes.slice(from, end));
  } catch {
    return decodeEscaping(bytes, from, end);
  }
  return escapes(text) ? decodeEscaping(bytes, from, end) : text;
}

export function decodeName(bytes: Uint8Array): string {
  let seen = bytes.length > SHORT ? 0x80 : 0;
  if (seen === 0) for (const b of bytes) seen |= b;
  return decodeRange(bytes, 0, bytes.length, seen);
}

export function decodeText(bytes: Uint8Array, names?: true): string {
  if (!names) return new TextDecoder().decode(bytes);
  const text = decodeName(bytes);
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

export function decodeNameAt(
  heap: Uint8Array,
  ptr: number,
  max = Number.POSITIVE_INFINITY,
  grown?: (end: number) => Uint8Array
): string {
  const from = ptr >>> 0;
  const limit = Math.min(heap.length, from + max);
  let seen = 0;
  let end = from;
  for (let b = heap[end]; b && end < limit; b = heap[++end]) seen |= b;
  const later = end >= heap.length ? grown?.(end) : undefined;
  if (later && later.length > heap.length) return decodeNameAt(later, ptr, max, grown);
  return decodeRange(heap, from, end, seen);
}

export function encodeName(text: string): Uint8Array {
  if (!escapes(text)) return encoder.encode(text);
  const parts: Uint8Array[] = [];
  let size = 0;
  const add = (part: Uint8Array) => {
    parts.push(part);
    size += part.length;
  };
  let plain = 0;
  for (let i = 0; i + 1 < text.length; i++) {
    const trail = text.charCodeAt(i + 1);
    if (!isEscape(text.charCodeAt(i), trail)) continue;
    if (i > plain) add(encoder.encode(text.slice(plain, i)));
    add(Uint8Array.of(trail - TRAIL_BASE));
    plain = ++i + 1;
  }
  if (plain < text.length) add(encoder.encode(text.slice(plain)));
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function nameSize(text: string): number {
  if (text.length > SHORT) return encodeName(text).length;
  let size = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) continue;
    if (code < 0x800) {
      size += 1;
      continue;
    }
    const trail = code >= 0xd800 && code < 0xdc00 ? text.charCodeAt(i + 1) : 0;
    if (trail < 0xdc00 || trail > 0xdfff) {
      size += 2;
      continue;
    }
    size += isEscape(code, trail) ? -1 : 2;
    i++;
  }
  return size;
}

export function sameBytesName(text: string): string {
  return escapes(text) ? decodeName(encodeName(text)) : text;
}

const madeUp = (text: unknown): boolean => typeof text === 'string' && !namesItself(text);
const settled = <T>(text: T): T => (madeUp(text) ? (sameBytesName(text as string) as T) : text);

export function sameBytesArgs(args: string[]): string[] {
  return args.some(madeUp) ? args.map(settled) : args;
}

export function sameBytesEnv(env: Record<string, string>): Record<string, string> {
  const entries = Object.entries(env);
  return entries.some(([name, value]) => madeUp(name) || madeUp(value))
    ? Object.fromEntries(entries.map(([name, value]) => [settled(name), settled(value)]))
    : env;
}

export function invalidNameAt(heap: Uint8Array, ptr: number): boolean {
  return toOutsideName(decodeNameAt(heap, ptr)) === undefined;
}

export function namesItself(text: string): boolean {
  return sameBytesName(text) === text;
}

export function toOutsideName(text: string): string | undefined {
  if (!escapes(text)) return text;
  try {
    return strict.decode(encodeName(text));
  } catch {
    return undefined;
  }
}

export function outsideName(text: string): string {
  const name = toOutsideName(text);
  if (name === undefined) throw nameError(text);
  return name;
}

export function nameError(text: string): Error & { code: string } {
  return Object.assign(new Error(`EILSEQ: ${text}`), { code: 'EILSEQ' });
}

export function fromOutsideName(text: string): string {
  return escapes(text) ? decodeName(encoder.encode(text)) : text;
}
