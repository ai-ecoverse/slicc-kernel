const OPS = new Uint8Array(256);

const NONE = 1;
const BLOCK = 2;
const U32 = 3;
const U32X2 = 4;
const TABLE = 5;
const SELECT = 6;
const TRY_TABLE = 7;
const MEMARG = 8;
const LEB = 9;
const F32 = 10;
const F64 = 11;
const GC = 12;
const MISC = 13;
const SIMD = 14;
const ATOMIC = 15;

function mark(kind, ...ops) {
  for (const op of ops) OPS[op] = kind;
}

function range(kind, from, to) {
  for (let op = from; op <= to; op++) OPS[op] = kind;
}

mark(NONE, 0x00, 0x01, 0x05, 0x0a, 0x0b, 0x0f, 0x19, 0x1a, 0x1b, 0xd1, 0xd3, 0xd4);
range(NONE, 0x45, 0xc4);
mark(BLOCK, 0x02, 0x03, 0x04, 0x06);
mark(U32, 0x07, 0x08, 0x09, 0x0c, 0x0d, 0x10, 0x12, 0x14, 0x15, 0x18, 0x3f, 0x40, 0xd2, 0xd5, 0xd6);
range(U32, 0x20, 0x26);
mark(U32X2, 0x11, 0x13);
mark(TABLE, 0x0e);
mark(SELECT, 0x1c);
mark(TRY_TABLE, 0x1f);
range(MEMARG, 0x28, 0x3e);
mark(LEB, 0x41, 0x42, 0xd0);
mark(F32, 0x43);
mark(F64, 0x44);
mark(GC, 0xfb);
mark(MISC, 0xfc);
mark(SIMD, 0xfd);
mark(ATOMIC, 0xfe);

const LOOP = 0x03;

class Unknown extends Error {}

let b = new Uint8Array(0);
let p = 0;

function u() {
  let r = 0;
  let s = 1;
  let x;
  do {
    x = b[p++];
    r += (x & 0x7f) * s;
    s *= 128;
  } while (x & 0x80);
  return r;
}

function leb() {
  while (b[p++] & 0x80);
}

function valtype() {
  const t = b[p++];
  if (t === 0x63 || t === 0x64) leb();
}

function blocktype() {
  const t = b[p];
  if (t === 0x63 || t === 0x64) {
    p++;
    leb();
  } else leb();
}

function memarg() {
  const align = u();
  if (align & 0x40) leb();
  leb();
}

function misc() {
  const op = u();
  if (op <= 7 || (op >= 19 && op <= 22)) return;
  if (op === 8 || op === 10 || op === 12 || op === 14) {
    leb();
    leb();
    return;
  }
  if (op === 9 || op === 11 || op === 13 || (op >= 15 && op <= 17)) {
    leb();
    return;
  }
  throw new Unknown();
}

function simd() {
  const op = u();
  if (op <= 11 || op === 92 || op === 93) memarg();
  else if (op === 12 || op === 13) p += 16;
  else if (op >= 21 && op <= 34) p++;
  else if (op >= 84 && op <= 91) {
    memarg();
    p++;
  } else if (op > 0x113) throw new Unknown();
}

function atomic() {
  const op = u();
  if (op <= 2 || (op >= 0x10 && op <= 0x4e)) memarg();
  else if (op === 3) p++;
  else throw new Unknown();
}

function scan(end, loops) {
  while (p < end) {
    const op = b[p++];
    switch (OPS[op]) {
      case NONE:
        break;
      case BLOCK:
        blocktype();
        if (op === LOOP) loops.push(p);
        break;
      case U32:
      case LEB:
        leb();
        break;
      case U32X2:
        leb();
        leb();
        break;
      case TABLE:
        for (let n = u(); n >= 0; n--) leb();
        break;
      case SELECT:
        for (let n = u(); n > 0; n--) valtype();
        break;
      case TRY_TABLE:
        blocktype();
        for (let n = u(); n > 0; n--) {
          const kind = b[p++];
          if (kind < 2) leb();
          leb();
        }
        break;
      case MEMARG:
        memarg();
        break;
      case F32:
        p += 4;
        break;
      case F64:
        p += 8;
        break;
      case MISC:
        misc();
        break;
      case SIMD:
        simd();
        break;
      case ATOMIC:
        atomic();
        break;
      default:
        throw new Unknown();
    }
  }
  if (p !== end) throw new Unknown();
}

function adjust(frames, d) {
  let extra = 0;
  for (let k = 0; k < d && k < frames.length; k++) if (frames[frames.length - 1 - k]) extra += 3;
  return d + extra;
}

function exitRewrite(end, w, ctx) {
  const frames = [false];
  let from = p;
  let loops = 0;
  const flushTo = (q) => {
    w.slice(b, from, q);
  };
  const label = () => {
    const q = p;
    const d = u();
    return { q, d };
  };
  while (p < end) {
    const at = p;
    const op = b[p++];
    if (op === 0x02 || op === 0x04 || op === 0x06 || op === 0x03) {
      const btStart = p;
      const t = b[p];
      let ok = true;
      if (t === 0x63 || t === 0x64) {
        p++;
        leb();
      } else if (t >= 0x40 && t < 0x80) p++;
      else {
        const idx = u();
        ok = (ctx.sigParams[idx] ?? 1) === 0;
      }
      const bt = b.subarray(btStart, p);
      if (op !== 0x03 || !ok) {
        frames.push(false);
        continue;
      }
      flushTo(at);
      w.bytes([0x02, ...bt, 0x03, ...bt, 0x02, 0x40, 0x03, ...bt]);
      w.bytes(ctx.cond);
      ctx.hints.push(w.len - ctx.base);
      w.bytes([0x0d, 0x01]);
      from = p;
      frames.push(true);
      loops++;
      continue;
    }
    switch (op) {
      case 0x0b: {
        const inst = frames.pop();
        if (inst) {
          flushTo(p);
          w.bytes([0x0c, 0x02, 0x0b, 0x10, ...encode(ctx.helper), 0x0c, 0x00, 0x0b, 0x0b]);
          from = p;
        }
        continue;
      }
      case 0x0c:
      case 0x0d:
      case 0x09:
      case 0xd5:
      case 0xd6: {
        const { q, d } = label();
        const nd = adjust(frames, d);
        if (nd !== d) {
          flushTo(q);
          w.bytes(encode(nd));
          from = p;
        }
        continue;
      }
      case 0x18: {
        const inst = frames.pop();
        if (inst) throw new Unknown();
        const { q, d } = label();
        const nd = adjust(frames, d);
        if (nd !== d) {
          flushTo(q);
          w.bytes(encode(nd));
          from = p;
        }
        continue;
      }
      case 0x0e: {
        const n = u();
        flushTo(p);
        from = p;
        for (let i = 0; i <= n; i++) {
          const d = u();
          w.bytes(encode(adjust(frames, d)));
        }
        from = p;
        continue;
      }
      case 0x1f: {
        const t = b[p];
        if (t === 0x63 || t === 0x64) {
          p++;
          leb();
        } else if (t >= 0x40 && t < 0x80) p++;
        else u();
        const n = u();
        flushTo(p);
        from = p;
        for (let i = 0; i < n; i++) {
          const kind = b[p++];
          w.bytes([kind]);
          if (kind < 2) {
            const tq = p;
            leb();
            w.slice(b, tq, p);
          }
          w.bytes(encode(adjust(frames, u())));
        }
        from = p;
        frames.push(false);
        continue;
      }
    }
    p = at;
    const one = [];
    scanOne(one);
  }
  if (p !== end || frames.length !== 0) throw new Unknown();
  w.slice(b, from, end);
  return loops;
}

function scanOne(loops) {
  const op = b[p++];
  switch (OPS[op]) {
    case NONE:
      break;
    case U32:
    case LEB:
      leb();
      break;
    case U32X2:
      leb();
      leb();
      break;
    case SELECT:
      for (let n = u(); n > 0; n--) valtype();
      break;
    case MEMARG:
      memarg();
      break;
    case F32:
      p += 4;
      break;
    case F64:
      p += 8;
      break;
    case MISC:
      misc();
      break;
    case SIMD:
      simd();
      break;
    case ATOMIC:
      atomic();
      break;
    default:
      throw new Unknown();
  }
  void loops;
}

function encode(n) {
  const out = [];
  let v = n;
  do {
    let x = v % 128;
    v = Math.floor(v / 128);
    if (v) x |= 0x80;
    out.push(x);
  } while (v);
  return out;
}

function signed(n) {
  const out = [];
  let v = n | 0;
  for (;;) {
    const x = v & 0x7f;
    v >>= 7;
    if ((v === 0 && !(x & 0x40)) || (v === -1 && x & 0x40)) {
      out.push(x);
      return out;
    }
    out.push(x | 0x80);
  }
}

function name(s) {
  const bytes = [...new TextEncoder().encode(s)];
  return [...encode(bytes.length), ...bytes];
}

export const POLL_EXPORT = '__slicc_poll';

const RANK = {
  1: 1,
  2: 2,
  3: 3,
  4: 4,
  5: 5,
  13: 6,
  6: 7,
  7: 8,
  8: 9,
  9: 10,
  12: 11,
  10: 12,
  11: 13,
};

function sections(bytes) {
  b = bytes;
  p = 8;
  const out = [];
  while (p < bytes.length) {
    const id = b[p++];
    const size = u();
    out.push({ id, start: p, end: p + size });
    p += size;
  }
  if (p !== bytes.length) throw new Unknown();
  return out;
}

function layout(bytes, spans) {
  const l = {
    types: 0,
    funcImports: 0,
    tableImports: 0,
    memImports: 0,
    globalImports: 0,
    funcTypes: [],
    sigParams: [],
    tables: 0,
    mems: 0,
    globals: 0,
    exports: [],
  };
  b = bytes;
  for (const s of spans) {
    p = s.start;
    if (s.id === 1) {
      l.types = u();
      for (let i = 0; i < l.types; i++) {
        if (b[p++] !== 0x60) throw new Unknown();
        const params = u();
        for (let n = params; n > 0; n--) valtype();
        for (let n = u(); n > 0; n--) valtype();
        l.sigParams.push(params);
      }
    } else if (s.id === 2) {
      for (let n = u(); n > 0; n--) {
        const m = u();
        p += m;
        const f = u();
        p += f;
        const kind = b[p++];
        if (kind === 0) {
          l.funcImports++;
          leb();
        } else if (kind === 1) {
          l.tableImports++;
          valtype();
          const flags = b[p++];
          leb();
          if (flags & 1) leb();
        } else if (kind === 2) {
          l.memImports++;
          const flags = b[p++];
          leb();
          if (flags & 1) leb();
        } else if (kind === 3) {
          l.globalImports++;
          valtype();
          p++;
        } else if (kind === 4) {
          p++;
          leb();
        } else throw new Unknown();
      }
    } else if (s.id === 3) {
      for (let n = u(); n > 0; n--) l.funcTypes.push(u());
    } else if (s.id === 4) l.tables = u();
    else if (s.id === 5) l.mems = u();
    else if (s.id === 6) l.globals = u();
    else if (s.id === 7) {
      for (let n = u(); n > 0; n--) {
        const len = u();
        l.exports.push(new TextDecoder().decode(b.subarray(p, p + len)));
        p += len;
        p++;
        leb();
      }
    }
  }
  return l;
}

class Out {
  buf;
  len = 0;
  constructor(size) {
    this.buf = new Uint8Array(size);
  }
  room(n) {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  bytes(src) {
    this.room(src.length);
    this.buf.set(src, this.len);
    this.len += src.length;
  }
  slice(src, from, to) {
    this.room(to - from);
    this.buf.set(src.subarray(from, to), this.len);
    this.len += to - from;
  }
}

function snippet(o, local, at, entry = false) {
  if (o.design === 'hybrid')
    return snippet({ ...o, design: entry ? 'global' : 'local' }, local, at);
  const mask = o.mask ?? 0xffff;
  const call = [0x04, 0x40, 0x10, ...encode(at.helper), 0x0b];
  const mem = (offset) =>
    o.atomic === false
      ? [0x41, 0x00, 0x28, 0x42, ...encode(at.memory), ...encode(offset)]
      : [0x41, 0x00, 0xfe, 0x10, 0x42, ...encode(at.memory), ...encode(offset)];
  switch (o.design) {
    case 'nop':
      return [0x01];
    case 'count':
      return [0x20, ...encode(local), 0x41, 0x01, 0x6a, 0x21, ...encode(local)];
    case 'flag':
      return [0x23, ...encode(at.global), ...call];
    case 'load':
      return [0x41, 0x00, 0xfe, 0x10, 0x42, ...encode(at.memory), ...encode(32), 0x1a];
    case 'local':
      return [
        0x20,
        ...encode(local),
        0x41,
        0x01,
        0x6a,
        0x22,
        ...encode(local),
        0x41,
        ...signed(mask),
        0x71,
        0x45,
        ...call,
      ];
    case 'global':
      return [
        0x23,
        ...encode(at.global),
        0x41,
        0x01,
        0x6a,
        0x24,
        ...encode(at.global),
        0x23,
        ...encode(at.global),
        0x41,
        ...signed(mask),
        0x71,
        0x45,
        ...call,
      ];
    case 'direct1':
      return [...mem(32), ...call];
    case 'direct4':
      return [
        ...mem(32),
        ...mem(64),
        0x41,
        0x7f,
        0x73,
        0x71,
        ...mem(36),
        0x72,
        ...mem(52),
        0x72,
        ...call,
      ];
  }
}

function section(out, id, body) {
  out.bytes([id, ...encode(body.length)]);
  out.bytes(body);
}

function grown(out, src, s, id, extra) {
  if (!s) {
    section(out, id, [0x01, ...extra]);
    return;
  }
  b = src;
  p = s.start;
  const count = u();
  const head = encode(count + 1);
  const size = head.length + (s.end - p) + extra.length;
  out.bytes([id, ...encode(size), ...head]);
  out.slice(src, p, s.end);
  out.bytes(extra);
}

export function withChecks(src, o, stats) {
  try {
    return instrument(src, o, stats);
  } catch (err) {
    if (err instanceof Unknown || err instanceof RangeError) return src;
    throw err;
  } finally {
    b = new Uint8Array(0);
  }
}

function instrument(src, o, stats) {
  const spans = sections(src);
  const l = layout(src, spans);
  if (l.exports.includes(POLL_EXPORT)) return src;
  const code = spans.find((s) => s.id === 10);
  if (!code) return src;
  const voidType = l.types;
  const helper = l.funcImports + l.funcTypes.length;
  const table = l.tableImports + l.tables;
  const global = l.globalImports + l.globals;
  const memory = l.memImports + l.mems;
  const at = { helper, global, memory, imports: l.funcImports, sigParams: l.sigParams };
  b = src;
  p = code.start;
  const count = u();
  const bodies = [];
  let loops = 0;
  let skipped = 0;
  for (let i = 0; i < count; i++) {
    const size = u();
    const start = p;
    const end = p + size;
    let locals = l.sigParams[l.funcTypes[i] ?? -1] ?? 0;
    for (let n = u(); n > 0; n--) {
      locals += u();
      valtype();
    }
    const localsEnd = p;
    const found = [];
    scan(end, found);
    if (locals >= 50000) {
      skipped++;
      found.length = 0;
    }
    loops += found.length;
    bodies.push({ start, end, localsEnd, local: locals, loops: found });
    p = end;
  }
  const needsLocal = o.design === 'local' || o.design === 'hybrid' || o.design === 'count';
  const out = new Out(src.length + loops * 24 + 4096);
  out.bytes(src.subarray(0, 8));
  const voidSig = [0x60, 0x00, 0x00];
  const helperBody = [
    0x00,
    0x41,
    0x00,
    0x25,
    ...encode(table),
    0xd1,
    0x0d,
    0x00,
    0x41,
    0x00,
    0x11,
    ...encode(voidType),
    ...encode(table),
    0x0b,
  ];
  const wanted = new Map([
    [1, voidSig],
    [3, encode(voidType)],
    [4, [0x70, 0x01, 0x01, 0x01]],
    [7, [...name(POLL_EXPORT), 0x01, ...encode(table)]],
  ]);
  if (o.design === 'global' || o.design === 'hybrid' || o.design === 'flag')
    wanted.set(6, [0x7f, 0x01, 0x41, 0x00, 0x0b]);
  if (o.design === 'direct1' || o.design === 'direct4' || o.design === 'load')
    wanted.set(5, [0x03, 0x01, 0x01]);
  const emitted = new Set();
  const flush = (rank) => {
    for (const [id, extra] of wanted) {
      if (emitted.has(id) || (RANK[id] ?? 0) >= rank) continue;
      if (spans.some((s) => s.id === id)) continue;
      grown(out, src, undefined, id, extra);
      emitted.add(id);
    }
  };
  for (const s of spans) {
    if (s.id !== 0) flush(RANK[s.id] ?? 0);
    if (s.id === 10) {
      writeCode(out, src, bodies, o, at, needsLocal, helperBody);
      emitted.add(10);
      continue;
    }
    const extra = wanted.get(s.id);
    if (extra) {
      grown(out, src, s, s.id, extra);
      emitted.add(s.id);
      continue;
    }
    out.bytes([s.id, ...encode(s.end - s.start)]);
    out.slice(src, s.start, s.end);
  }
  flush(99);
  if (stats) {
    stats.functions = count;
    stats.loops = loops;
    stats.skipped = skipped;
  }
  return out.buf.slice(0, out.len);
}

function writeCode(out, src, bodies, o, at, needsLocal, helperBody) {
  const parts = [];
  const hints = [];
  const ifAt = (snip) => snip.length - (4 + encode(at.helper).length);
  let total = 0;
  const body = new Out(1 << 16);
  bodies.forEach((f, fi) => {
    body.len = 0;
    const offs = [];
    const instrumented = f.loops.length > 0 || o.entry;
    if (o.exit && f.loops.length > 0) {
      b = src;
      p = f.start;
      const groups = u();
      const groupsStart = p;
      const inner = new Out(f.end - f.start + f.loops.length * 32 + 64);
      inner.bytes(needsLocal ? encode(groups + 1) : encode(groups));
      inner.slice(src, groupsStart, f.localsEnd);
      if (needsLocal) inner.bytes([0x01, 0x7f]);
      const mask = o.mask ?? 0xffff;
      const cond =
        o.design === 'local'
          ? [
              0x20,
              ...encode(f.local),
              0x41,
              0x01,
              0x6a,
              0x22,
              ...encode(f.local),
              0x41,
              ...signed(mask),
              0x71,
              0x45,
            ]
          : [0x41, 0x00, 0x28, 0x42, ...encode(at.memory), ...encode(32)];
      const ctx = { cond, helper: at.helper, sigParams: at.sigParams, hints: [], base: 0 };
      p = f.localsEnd;
      exitRewrite(f.end, inner, ctx);
      body.bytes(encode(inner.len));
      body.slice(inner.buf, 0, inner.len);
      offs.push(...ctx.hints);
    } else if (!instrumented) {
      const head = encode(f.end - f.start);
      body.bytes(head);
      body.slice(src, f.start, f.end);
    } else {
      const snip = snippet(o, f.local, at);
      const first = o.entry ? snippet(o, f.local, at, true) : [];
      b = src;
      p = f.start;
      const groups = u();
      const groupsStart = p;
      const localsHead = needsLocal ? [...encode(groups + 1)] : encode(groups);
      const localsTail = needsLocal ? [0x01, 0x7f] : [];
      const size =
        localsHead.length +
        (f.localsEnd - groupsStart) +
        localsTail.length +
        first.length +
        (f.end - f.localsEnd) +
        f.loops.length * snip.length;
      const headLen = encode(size).length;
      body.bytes(encode(size));
      body.bytes(localsHead);
      body.slice(src, groupsStart, f.localsEnd);
      body.bytes(localsTail);
      if (first.length) offs.push(body.len + ifAt(first) - headLen);
      body.bytes(first);
      let from = f.localsEnd;
      for (const loop of f.loops) {
        body.slice(src, from, loop);
        offs.push(body.len + ifAt(snip) - headLen);
        body.bytes(snip);
        from = loop;
      }
      body.slice(src, from, f.end);
    }
    const part = body.buf.slice(0, body.len);
    parts.push(part);
    total += part.length;
    if ((offs.length && o.hint && !o.design.startsWith('direct')) || (offs.length && o.hint)) {
      const entry = [...encode(at.imports + fi), ...encode(offs.length)];
      for (const off of offs) entry.push(...encode(off), 0x01, 0x00);
      hints.push(entry);
    }
  });
  if (hints.length) {
    const content = [
      ...name('metadata.code.branch_hint'),
      ...encode(hints.length),
      ...hints.flat(),
    ];
    out.bytes([0, ...encode(content.length), ...content]);
  }
  const helper = [...encode(helperBody.length), ...helperBody];
  const head = encode(bodies.length + 1);
  const size = head.length + total + helper.length;
  out.bytes([10, ...encode(size), ...head]);
  out.room(total);
  for (const part of parts) {
    out.buf.set(part, out.len);
    out.len += part.length;
  }
  out.bytes(helper);
}
