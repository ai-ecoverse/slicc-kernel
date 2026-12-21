const MODULE = 'slicc';
export const LOOP_CHECK = 'loop_check';
const CATCHERS = [
  ['wasix_32v1', 'callback_signal'],
  [MODULE, 'sigaction_set'],
];
const HINTS = 'metadata.code.branch_hint';
const MAX_LOCALS = 50000;
const MAX_BODY = 7654321;
const MASK = [0xff, 0xff, 0x03];
const END = 0x0b;
const ORDER = [1, 2, 3, 4, 5, 13, 6, 7, 8, 9, 12, 10, 11];
const MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

class Unsupported extends Error {}

const unsupported = () => {
  throw new Unsupported();
};

class Reader {
  b;
  p;

  constructor(b, p) {
    this.b = b;
    this.p = p;
  }

  byte() {
    const x = this.b[this.p++];
    return x === undefined ? unsupported() : x;
  }

  u() {
    let r = 0;
    let s = 1;
    let x;
    do {
      x = this.byte();
      r += (x & 0x7f) * s;
      s *= 128;
    } while (x & 0x80);
    return r;
  }

  leb() {
    while (this.byte() & 0x80);
  }

  skip(n) {
    this.p += n;
    if (this.p > this.b.length) unsupported();
  }

  name() {
    const n = this.u();
    const at = this.p;
    this.skip(n);
    return new TextDecoder().decode(this.b.subarray(at, this.p));
  }

  valtype() {
    const t = this.byte();
    if (t === 0x63 || t === 0x64) this.leb();
  }

  blocktype() {
    const t = this.b[this.p] ?? unsupported();
    if (t === 0x63 || t === 0x64) {
      this.p++;
      this.leb();
      return -1;
    }
    if (t >= 0x40 && t < 0x80) {
      this.p++;
      return -1;
    }
    return this.u();
  }

  memarg() {
    if (this.u() & 0x40) this.leb();
    this.leb();
  }

  limits() {
    const flags = this.byte();
    this.leb();
    if (flags & 1) this.leb();
  }
}

class Writer {
  buf;
  len = 0;

  constructor(size) {
    this.buf = new Uint8Array(Math.max(16, size));
  }

  room(n) {
    if (this.len + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.len + n, this.buf.length * 2));
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  byte(x) {
    this.room(1);
    this.buf[this.len++] = x;
  }

  bytes(src) {
    this.room(src.length);
    this.buf.set(src, this.len);
    this.len += src.length;
  }

  copy(src, from, to) {
    this.bytes(src.subarray(from, to));
  }

  u(n) {
    let v = n;
    do {
      const x = v % 128;
      v = Math.floor(v / 128);
      this.byte(v ? x | 0x80 : x);
    } while (v);
  }

  done() {
    return this.buf.slice(0, this.len);
  }
}

const leb = (n) => {
  const w = new Writer(5);
  w.u(n);
  return [...w.buf.subarray(0, w.len)];
};

const nameBytes = (s) => {
  const bytes = new TextEncoder().encode(s);
  return [...leb(bytes.length), ...bytes];
};

function spansOf(bytes) {
  if (!MAGIC.every((x, i) => bytes[i] === x)) unsupported();
  const r = new Reader(bytes, 8);
  const spans = [];
  while (r.p < bytes.length) {
    const id = r.byte();
    const size = r.u();
    spans.push({ id, start: r.p, end: r.p + size });
    r.skip(size);
  }
  return spans;
}

function importEntry(r, l) {
  const module = r.name();
  const field = r.name();
  const kind = r.byte();
  if (kind === 0) {
    l.imports++;
    r.leb();
  } else if (kind === 1) {
    r.valtype();
    r.limits();
  } else if (kind === 2) r.limits();
  else if (kind === 3) {
    r.valtype();
    r.byte();
  } else if (kind === 4) {
    r.byte();
    r.leb();
  } else unsupported();
  if (module === MODULE && field === LOOP_CHECK) l.instrumented = true;
  if (CATCHERS.some(([m, f]) => m === module && f === field)) l.catches = true;
}

function funcType(r) {
  if (r.byte() !== 0x60) unsupported();
  const params = r.u();
  for (let i = 0; i < params; i++) r.valtype();
  for (let i = r.u(); i > 0; i--) r.valtype();
  return params;
}

function layoutOf(bytes) {
  const spans = spansOf(bytes);
  const l = {
    spans,
    params: [],
    types: [],
    imports: 0,
    instrumented: false,
    catches: false,
  };
  for (const s of spans) {
    const r = new Reader(bytes, s.start);
    if (s.id === 1) {
      for (let n = r.u(); n > 0; n--) l.params.push(funcType(r));
    } else if (s.id === 2) {
      for (let n = r.u(); n > 0; n--) importEntry(r, l);
    } else if (s.id === 3) {
      for (let n = r.u(); n > 0; n--) l.types.push(r.u());
    }
  }
  return l;
}

export function catchesSignals(bytes) {
  try {
    const l = layoutOf(bytes);
    return l.catches && !l.instrumented;
  } catch (err) {
    if (err instanceof Unsupported) return false;
    throw err;
  }
}

class Rewrite {
  src;
  check;
  out;

  constructor(src, check, out) {
    this.src = src;
    this.check = check;
    this.out = out;
  }

  func(r, w = this.out) {
    const index = r.u();
    w.u(index >= this.check ? index + 1 : index);
  }

  span(r, step, w = this.out) {
    const from = r.p;
    step(r);
    w.copy(this.src, from, r.p);
  }

  expr(r) {
    for (;;) {
      const op = r.byte();
      this.out.byte(op);
      if (op === END) return;
      if (op === 0xd2) this.func(r);
      else
        this.span(r, () => {
          if (op === 0x41 || op === 0x42 || op === 0x23 || op === 0xd0) r.leb();
          else if (op === 0x43) r.skip(4);
          else if (op === 0x44) r.skip(8);
          else if (op === 0xfd && r.u() === 12) r.skip(16);
          else if (!(op >= 0x6a && op <= 0x6c) && !(op >= 0x7c && op <= 0x7e)) unsupported();
        });
    }
  }

  section(s, body) {
    const w = this.out;
    const at = new Writer(s.end - s.start + 16);
    const own = new Rewrite(this.src, this.check, at);
    body.call(own, new Reader(this.src, s.start));
    w.byte(s.id);
    w.u(at.len);
    w.copy(at.buf, 0, at.len);
  }

  vec(r, s, item, extra) {
    const count = r.u();
    this.out.u(count + (extra ? 1 : 0));
    for (let i = 0; i < count; i++) item(r);
    if (r.p !== s.end) unsupported();
    if (extra) this.out.bytes(extra);
  }
}

const NONE = 1;
const ONE = 2;
const TWO = 3;
const SELECT = 4;
const MEMARG = 5;
const F32 = 6;
const F64 = 7;
const MISC = 8;
const SIMD = 9;
const ATOMIC = 10;
const BLOCK = 11;
const END_KIND = 12;
const LABEL = 13;
const DELEGATE = 14;
const TABLE = 15;
const TRY_TABLE = 16;
const FUNC = 17;

const KIND = new Uint8Array(256);
const kinds = [
  [NONE, [0x00, 0x01, 0x05, 0x0a, 0x0f, 0x19, 0x1a, 0x1b, 0xd1, 0xd3, 0xd4]],
  [ONE, [0x07, 0x08, 0x14, 0x15, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26]],
  [ONE, [0x3f, 0x40, 0x41, 0x42, 0xd0]],
  [TWO, [0x11, 0x13]],
  [SELECT, [0x1c]],
  [F32, [0x43]],
  [F64, [0x44]],
  [MISC, [0xfc]],
  [SIMD, [0xfd]],
  [ATOMIC, [0xfe]],
  [BLOCK, [0x02, 0x03, 0x04, 0x06]],
  [END_KIND, [END]],
  [LABEL, [0x09, 0x0c, 0x0d, 0xd5, 0xd6]],
  [DELEGATE, [0x18]],
  [TABLE, [0x0e]],
  [TRY_TABLE, [0x1f]],
  [FUNC, [0x10, 0x12, 0xd2]],
];
for (const [kind, ops] of kinds) for (const op of ops) KIND[op] = kind;
KIND.fill(NONE, 0x45, 0xc5);
KIND.fill(MEMARG, 0x28, 0x3f);

class Code {
  rw;
  params;

  constructor(rw, params) {
    this.rw = rw;
    this.params = params;
  }

  flush(state, to) {
    state.w.copy(this.rw.src, state.from, to);
  }

  label(r, state) {
    const at = r.p;
    const d = r.u();
    const { wraps } = state;
    const top = wraps.length - 1;
    const crossed = (wraps[top] ?? 0) - (wraps[top - d] ?? 0);
    if (crossed === 0) return;
    this.flush(state, at);
    state.w.u(d + 3 * crossed);
    state.from = r.p;
  }

  func(r, state) {
    const at = r.p;
    const index = r.u();
    if (index < this.rw.check) return;
    this.flush(state, at);
    state.w.u(index + 1);
    state.from = r.p;
  }

  push(state, wrapped) {
    const { frames, wraps } = state;
    frames.push(wrapped);
    wraps.push((wraps[wraps.length - 1] ?? 0) + (wrapped ? 1 : 0));
  }

  pop(state) {
    state.wraps.pop();
    return state.frames.pop() === true;
  }

  open(r, at, op, state) {
    const type = r.blocktype();
    const counter = state.counter;
    if (OPTIONS.pad && op === 0x03) {
      this.push(state, false);
      this.flush(state, r.p);
      state.w.bytes(new Array(OPTIONS.pad).fill(0x01));
      state.from = r.p;
      return;
    }
    if (OPTIONS.profile && op === 0x03) {
      this.push(state, false);
      this.flush(state, r.p);
      const fi = leb(OPTIONS.fi ?? 0);
      if (fi[fi.length - 1] & 0x40) {
        fi[fi.length - 1] = fi[fi.length - 1] | 0x80;
        fi.push(0);
      }
      state.w.bytes([0x41, ...fi, 0x10, ...leb(this.rw.check)]);
      state.from = r.p;
      return;
    }
    const wrap = op === 0x03 && counter !== undefined && (type < 0 || this.params[type] === 0);
    if (wrap && OPTIONS.ifcall?.(OPTIONS.fi ?? -1)) {
      this.push(state, false);
      this.flush(state, r.p);
      state.w.bytes([0x20, ...leb(counter), 0x41, 0x01, 0x6a, 0x22, ...leb(counter)]);
      state.w.bytes([0x41, ...MASK, 0x71, 0x45]);
      state.hints.push(state.base + state.w.len);
      state.w.bytes([0x04, 0x40, 0x10, ...leb(this.rw.check), 0x0b]);
      state.from = r.p;
      state.loops++;
      return;
    }
    if (wrap && OPTIONS.count) {
      this.push(state, false);
      this.flush(state, r.p);
      state.w.bytes([0x20, ...leb(counter), 0x41, 0x01, 0x6a, 0x21, ...leb(counter)]);
      state.from = r.p;
      state.loops++;
      return;
    }
    this.push(state, wrap);
    if (!wrap) return;
    const { w } = state;
    const bt = this.rw.src.subarray(at + 1, r.p);
    this.flush(state, at);
    w.bytes([0x02, ...bt, 0x03, ...bt, 0x02, 0x40, 0x03, ...bt]);
    if (OPTIONS.global !== undefined) {
      const g = leb(OPTIONS.global);
      w.bytes([0x23, ...g, 0x41, 0x01, 0x6a, 0x24, ...g, 0x23, ...g, 0x41, ...MASK, 0x71, 0x45]);
    } else if (OPTIONS.zero) w.bytes([0x41, 0x00]);
    else {
      w.bytes([0x20, ...leb(counter), 0x41, 0x01, 0x6a, 0x22, ...leb(counter)]);
      w.bytes([0x41, ...MASK, 0x71, 0x45]);
    }
    state.hints.push(state.base + w.len);
    w.bytes([0x0d, 0x01]);
    state.from = r.p;
    state.loops++;
  }

  close(r, state) {
    if (!this.pop(state)) return;
    this.flush(state, r.p);
    state.w.bytes(
      OPTIONS.nocall
        ? [0x0c, 0x02, END, 0x0c, 0x00, END, END]
        : [0x0c, 0x02, END, 0x10, ...leb(this.rw.check), 0x0c, 0x00, END, END]
    );
    state.from = r.p;
  }

  tryTable(r, state) {
    r.blocktype();
    for (let n = r.u(); n > 0; n--) {
      if (r.byte() < 2) r.leb();
      this.label(r, state);
    }
    this.push(state, false);
  }

  step(r, at, op, state) {
    switch (KIND[op]) {
      case BLOCK:
        this.open(r, at, op, state);
        break;
      case END_KIND:
        this.close(r, state);
        break;
      case LABEL:
        this.label(r, state);
        break;
      case DELEGATE:
        this.pop(state);
        this.label(r, state);
        break;
      case TABLE:
        for (let n = r.u(); n >= 0; n--) this.label(r, state);
        break;
      case TRY_TABLE:
        this.tryTable(r, state);
        break;
      case FUNC:
        this.func(r, state);
        break;
      default:
        immediates(r, KIND[op] ?? 0);
    }
  }

  body(r, end, counter, base) {
    const w = new Writer(end - r.p + 64);
    const state = {
      w,
      frames: [false],
      wraps: [0],
      hints: [],
      loops: 0,
      counter,
      base,
      from: r.p,
    };
    while (r.p < end) {
      const at = r.p;
      this.step(r, at, r.byte(), state);
    }
    if (r.p !== end || state.frames.length !== 0) unsupported();
    this.flush(state, end);
    return state;
  }
}

function immediates(r, kind) {
  switch (kind) {
    case NONE:
      break;
    case ONE:
      r.leb();
      break;
    case TWO:
      r.leb();
      r.leb();
      break;
    case SELECT:
      for (let n = r.u(); n > 0; n--) r.valtype();
      break;
    case MEMARG:
      r.memarg();
      break;
    case F32:
      r.skip(4);
      break;
    case F64:
      r.skip(8);
      break;
    case MISC:
      misc(r);
      break;
    case SIMD:
      simd(r);
      break;
    case ATOMIC:
      atomic(r);
      break;
    default:
      unsupported();
  }
}

function misc(r) {
  const op = r.u();
  if (op === 8 || op === 10 || op === 12 || op === 14) {
    r.leb();
    r.leb();
  } else if (op === 9 || op === 11 || op === 13 || (op >= 15 && op <= 17)) r.leb();
  else if (op > 7 && (op < 19 || op > 22)) unsupported();
}

function simd(r) {
  const op = r.u();
  if (op <= 11 || op === 92 || op === 93) r.memarg();
  else if (op === 12 || op === 13) r.skip(16);
  else if (op >= 21 && op <= 34) r.skip(1);
  else if (op >= 84 && op <= 91) {
    r.memarg();
    r.skip(1);
  } else if (op > 0x113) unsupported();
}

function atomic(r) {
  const op = r.u();
  if (op <= 2 || (op >= 0x10 && op <= 0x4e)) r.memarg();
  else if (op === 3) r.skip(1);
  else unsupported();
}

function code(rw, s, l) {
  const src = rw.src;
  const r = new Reader(src, s.start);
  const count = r.u();
  if (count !== l.types.length) unsupported();
  const coder = new Code(rw, l.params);
  const hints = new Writer(64);
  let hinted = 0;
  const bodies = new Writer(s.end - s.start + count * 4 + 64);
  bodies.u(count);
  for (let i = 0; i < count; i++) {
    const size = r.u();
    const end = r.p + size;
    const groups = r.u();
    const declStart = r.p;
    let locals = l.params[l.types[i] ?? -1] ?? unsupported();
    for (let n = groups; n > 0; n--) {
      locals += r.u();
      r.valtype();
    }
    const declEnd = r.p;
    const instrStart = r.p;
    const decl = (counter) => [
      ...leb(counter ? groups + 1 : groups),
      ...src.subarray(declStart, declEnd),
      ...(counter ? [0x01, 0x7f] : []),
    ];
    const wanted = OPTIONS.keep ? OPTIONS.keep(i) : true;
    OPTIONS.fi = i;
    let body = coder.body(
      r,
      end,
      locals < MAX_LOCALS && wanted ? locals : undefined,
      decl(true).length
    );
    let head = decl(body.loops > 0 && !OPTIONS.zero && OPTIONS.global === undefined);
    if (head.length + body.w.len > MAX_BODY) {
      r.p = instrStart;
      body = coder.body(r, end, undefined, 0);
      head = decl(false);
    }
    bodies.u(head.length + body.w.len);
    bodies.bytes(head);
    bodies.copy(body.w.buf, 0, body.w.len);
    if (body.hints.length > 0 && !OPTIONS.nohint) {
      hinted++;
      hints.u(l.imports + 1 + i);
      hints.u(body.hints.length);
      for (const at of body.hints) hints.bytes([...leb(at), 0x01, 0x00]);
    }
  }
  if (r.p !== s.end) unsupported();
  const w = rw.out;
  if (hinted > 0) {
    const content = [...nameBytes(HINTS), ...leb(hinted)];
    w.byte(0);
    w.u(content.length + hints.len);
    w.bytes(content);
    w.copy(hints.buf, 0, hints.len);
  }
  w.byte(10);
  w.u(bodies.len);
  w.copy(bodies.buf, 0, bodies.len);
}

function names(rw, s) {
  const src = rw.src;
  const r = new Reader(src, s.start);
  const title = r.name();
  if (title.startsWith('metadata.code.')) return;
  if (title !== 'name') {
    rw.out.byte(0);
    rw.out.u(s.end - s.start);
    rw.out.copy(src, s.start, s.end);
    return;
  }
  rw.section(s, function (rr) {
    rr.name();
    this.out.bytes(nameBytes('name'));
    while (rr.p < s.end) {
      const id = rr.byte();
      const size = rr.u();
      const end = rr.p + size;
      const sub = new Writer(size + 16);
      if (id === 1 || id === 2) functionNames(this, rr, id, sub, end);
      else sub.copy(src, rr.p, end);
      rr.p = end;
      if (id === 3) continue;
      this.out.byte(id);
      this.out.u(sub.len);
      this.out.copy(sub.buf, 0, sub.len);
    }
    if (rr.p !== s.end) unsupported();
  });
}

const skipName = (r) => r.skip(r.u());

function functionNames(rw, r, id, sub, end) {
  const n = r.u();
  sub.u(n);
  for (let i = 0; i < n; i++) {
    rw.func(r, sub);
    if (id === 1) {
      rw.span(r, skipName, sub);
      continue;
    }
    const m = r.u();
    sub.u(m);
    for (let j = 0; j < m; j++)
      rw.span(
        r,
        () => {
          r.leb();
          skipName(r);
        },
        sub
      );
  }
  if (r.p !== end) unsupported();
}

function tableEntry(r) {
  const init = r.b[r.p] === 0x40;
  this.span(r, () => {
    if (init) r.skip(2);
    r.valtype();
    r.limits();
  });
  if (init) this.expr(r);
}

function globalEntry(r) {
  this.span(r, () => {
    r.valtype();
    r.byte();
  });
  this.expr(r);
}

function exportEntry(r) {
  let kind = 0;
  this.span(r, () => {
    r.skip(r.u());
    kind = r.byte();
  });
  if (kind === 0) this.func(r);
  else this.span(r, () => r.leb());
}

function elemEntry(r) {
  const flags = r.u();
  this.out.u(flags);
  if (flags > 7) unsupported();
  if ((flags & 3) === 2) this.span(r, () => r.leb());
  if (!(flags & 1)) this.expr(r);
  if (flags & 3) this.span(r, () => r.valtype());
  const n = r.u();
  this.out.u(n);
  for (let i = 0; i < n; i++) {
    if (flags & 4) this.expr(r);
    else this.func(r);
  }
}

export const OPTIONS = {};

export function withLoopChecks(src) {
  try {
    return instrument(src);
  } catch (err) {
    if (err instanceof Unsupported) return undefined;
    throw err;
  }
}

function instrument(src) {
  const l = layoutOf(src);
  if (l.instrumented || !l.spans.some((s) => s.id === 10)) return undefined;
  const voidType = l.params.length;
  const check = l.imports;
  const out = new Writer(src.length + (src.length >> 3) + 1024);
  out.copy(src, 0, 8);
  const rw = new Rewrite(src, check, out);
  const typeEntry = OPTIONS.profile ? [0x60, 0x01, 0x7f, 0x00] : [0x60, 0x00, 0x00];
  const importEntry = OPTIONS.profile
    ? [...nameBytes('prof'), ...nameBytes('count'), 0x00, ...leb(voidType)]
    : [...nameBytes(MODULE), ...nameBytes(LOOP_CHECK), 0x00, ...leb(voidType)];
  const pending = new Map([
    [1, typeEntry],
    [2, importEntry],
  ]);
  const rank = (id) => ORDER.indexOf(id);
  const flush = (before) => {
    for (const [id, entry] of pending) {
      if (rank(id) >= before) continue;
      out.byte(id);
      out.u(entry.length + 1);
      out.byte(1);
      out.bytes(entry);
      pending.delete(id);
    }
  };
  for (const s of l.spans) {
    if (s.id !== 0) {
      if (rank(s.id) < 0) unsupported();
      flush(rank(s.id));
    }
    const grown = (entry) =>
      function (r) {
        this.out.u(r.u() + 1);
        this.out.copy(src, r.p, s.end);
        r.p = s.end;
        this.out.bytes(entry);
      };
    switch (s.id) {
      case 0:
        names(rw, s);
        break;
      case 1:
        pending.delete(1);
        rw.section(s, grown(typeEntry));
        break;
      case 2:
        pending.delete(2);
        rw.section(s, grown(importEntry));
        break;
      case 4:
        rw.section(s, function (r) {
          this.vec(r, s, tableEntry.bind(this));
        });
        break;
      case 6:
        rw.section(s, function (r) {
          this.vec(
            r,
            s,
            globalEntry.bind(this),
            OPTIONS.global !== undefined ? [0x7f, 0x01, 0x41, 0x00, 0x0b] : undefined
          );
        });
        break;
      case 7:
        rw.section(s, function (r) {
          this.vec(r, s, exportEntry.bind(this));
        });
        break;
      case 8:
        rw.section(s, function (r) {
          this.func(r);
        });
        break;
      case 9:
        rw.section(s, function (r) {
          this.vec(r, s, elemEntry.bind(this));
        });
        break;
      case 10:
        code(rw, s, l);
        break;
      default:
        out.byte(s.id);
        out.u(s.end - s.start);
        out.copy(src, s.start, s.end);
    }
  }
  return out.done();
}

export function loopChecked(bytes) {
  return (catchesSignals(bytes) && withLoopChecks(bytes)) || bytes;
}
