import assert from 'node:assert/strict';
import { test } from 'node:test';
import { view } from '../../src/fs/view.ts';
import { install } from './cut-guests.mjs';

function stacked(target, overrides) {
  const keys = new Set(Object.keys(overrides));
  return new Proxy(target, {
    get: (t, prop, receiver) => (keys.has(prop) ? overrides[prop] : Reflect.get(t, prop, receiver)),
    set: (t, prop, value) => Reflect.set(t, prop, value),
    getPrototypeOf: (t) => Reflect.getPrototypeOf(t),
  });
}

const other = (target) => new Proxy(target, { get: (t, prop) => Reflect.get(t, prop, t) });
const SYMBOL = Symbol('marked');
const PROPS = [
  ...['open', 'stat', 'check', 'guarded', 'rejects', 'count', 'where', 'missing', 'optional'],
  ...['late', 'only', 'gone', 'constructor', 'toString', SYMBOL],
];

function world(make) {
  class Fs {
    guarded = ['/a'];
    rejects = false;
    count = 0;
    gone = 'here';
    optional = undefined;
    [SYMBOL] = 'base';
    #sealed = 1;
    get where() {
      return `getter ${this.guarded} ${this.rejects}`;
    }
    set where(value) {
      this.guarded = [value];
    }
    open() {
      this.count++;
      return `base open ${this.check()} ${this.guarded} ${this.rejects} ${this === top}`;
    }
    check() {
      return 'base check';
    }
    stat() {
      return `base stat ${this.where}`;
    }
    sealed() {
      return this.#sealed;
    }
  }
  const base = new Fs();
  const first = { guarded: [], check: () => 'first check' };
  const second = { rejects: true, only: 'second', optional: undefined };
  const third = {
    check: () => 'third check',
    get where() {
      return `third ${this.check()}`;
    },
    missing: undefined,
  };
  const low = make(base, first);
  const middle = make(low, second);
  const top = make(middle, third);
  const between = make(other(make(base, first)), { rejects: 'over another proxy' });
  return { Fs, base, low, middle, top, between, first, second, third };
}

const told = (work) => {
  try {
    const value = work();
    return typeof value === 'function' ? `function ${value}` : value;
  } catch (err) {
    return `${err.name}: ${err.message}`;
  }
};

function answers(w) {
  const out = {};
  for (const name of ['base', 'low', 'middle', 'top', 'between']) {
    const fs = w[name];
    for (const prop of PROPS) {
      out[`${name}.${String(prop)}`] = [
        told(() => fs[prop]),
        prop in fs,
        Object.hasOwn(fs, prop),
        told(() => (typeof fs[prop] === 'function' ? fs[prop]() : undefined)),
      ];
    }
    out[`${name} calls sealed`] = told(() => fs.sealed());
    out[`${name} keys`] = Reflect.ownKeys(fs);
    out[`${name} spread`] = Object.keys({ ...fs });
    out[`${name} is an Fs`] = fs instanceof w.Fs;
    out[`${name} inherited`] = told(() => Object.create(fs).where);
  }
  return out;
}

const CHANGES = {
  'nothing changed': () => {},
  'a method replaced below': (w) => {
    w.base.open = () => 'replaced open';
    w.base.check = () => 'replaced check';
  },
  'a method replaced on the class': (w) => {
    w.Fs.prototype.stat = () => 'patched stat';
  },
  'a property added below': (w) => {
    w.base.late = () => 'late';
    w.base.only = 'base only';
  },
  'a property deleted below, and one through a view': (w) => {
    delete w.base.gone;
    delete w.top.optional;
  },
  'a getter defined below': (w) => {
    Object.defineProperty(w.base, 'late', {
      get() {
        return `late ${this.rejects}`;
      },
      configurable: true,
    });
  },
  'an override changed, added and deleted': (w) => {
    w.first.guarded = ['/changed'];
    w.second.late = 'too late to count';
    delete w.third.check;
  },
  'writes through each view': (w) => {
    w.low.count = 5;
    w.middle.late = 'written';
    w.top.count++;
    w.between.gone = 'written between';
  },
  'writes of what a view overrides': (w) => {
    w.top.guarded = ['/written'];
    w.top.rejects = 'written';
    w.middle.only = 'written';
    w.low.where = '/set';
  },
  'a property defined through a view': (w) => {
    Object.defineProperty(w.top, 'late', { value: 'defined', configurable: true });
  },
};

for (const [name, change] of Object.entries(CHANGES))
  test(`a view of a view answers as one proxy on another does: ${name}`, () => {
    const now = world(view);
    const before = world(stacked);
    change(now);
    change(before);
    assert.deepEqual(answers(now), answers(before));
  });

test('a write through a view reaches the file system below, and the view keeps its override', () => {
  const { base, top } = world(view);
  top.count = 7;
  top.rejects = 'written';
  assert.deepEqual([base.count, base.rejects, top.rejects], [7, 'written', true]);
});

function countedReads(t) {
  const { Proxy: Native } = globalThis;
  const reads = { count: 0 };
  globalThis.Proxy = class {
    constructor(target, handler) {
      const { get } = handler;
      if (!get) return new Native(target, handler);
      const counted = (...args) => {
        reads.count++;
        return get.apply(handler, args);
      };
      return new Native(target, { ...handler, get: counted });
    }
  };
  t.after(() => {
    globalThis.Proxy = Native;
  });
  return reads;
}

test('a read passes one layer, however many views are stacked', (t) => {
  const reads = countedReads(t);
  let fs = { base: 1 };
  for (let i = 0; i < 6; i++) fs = view(fs, { [`layer${i}`]: i });
  assert.deepEqual([fs.base, fs.layer0, fs.layer5, fs.none], [1, 0, 5, undefined]);
  assert.equal(reads.count, 4);
});

test('a program that makes a file, writes, cuts and closes it costs fewer than 2,000 reads through a proxy', {
  timeout: 60_000,
}, async (t) => {
  const reads = countedReads(t);
  const { createNodeKernel } = await import('../../dist/node.js');
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python');
  await kernel.writeFile(
    '/tmp/files.py',
    `import os, sys
os.mkdir(sys.argv[1])
for i in range(int(sys.argv[2])):
    fd = os.open('%s/f%d' % (sys.argv[1], i), os.O_WRONLY | os.O_CREAT)
    os.write(fd, b'text')
    os.ftruncate(fd, 4)
    os.close(fd)`
  );
  const cost = async (n) => {
    reads.count = 0;
    const r = await kernel.run(['python3', '/tmp/files.py', `/tmp/d${n}`, String(n)]);
    assert.deepEqual([r.status, r.stderr], [0, '']);
    return reads.count;
  };
  const few = await cost(20);
  const perFile = ((await cost(120)) - few) / 100;
  assert.ok(perFile > 0 && perFile < 2000, `${perFile} reads per file`);
});
