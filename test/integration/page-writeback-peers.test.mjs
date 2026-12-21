import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`,
      await readFile(file)
    );
  }
}

const SIZE = 2 * 65536 + 100;
const FAR = 65536 + 10;

const WRITER = `export default async function main(ctx) {
  const [, name, at, value, gate] = ctx.argv;
  const f = await ctx.open(name, { read: true, write: true });
  await f.write(Number(at), Uint8Array.of(Number(value)));
  if (gate) await ctx.fs.mkdir(gate, { recursive: false });
  await f.close();
}`;

const python = (name, at, value, { gate, wronly, read, cut } = {}) =>
  [
    'import os',
    `fd = os.open('${name}', os.${wronly ? 'O_WRONLY' : 'O_RDWR'})`,
    `os.pwrite(fd, bytes([${value}]), ${at})`,
    ...(cut !== undefined ? [`os.ftruncate(fd, ${cut})`] : []),
    ...(gate ? [`os.mkdir('${gate}')`] : []),
    ...(read ? ['os.read(0, 1)'] : []),
    'os.close(fd)',
  ].join('\n');

const threaded = (name, at, value, { gate }) =>
  [
    'import os, threading',
    'def a():',
    `    fd = os.open('${name}', os.O_RDWR)`,
    `    os.pwrite(fd, bytes([${value}]), ${at})`,
    `    os.mkdir('${gate}')`,
    '    os.close(fd)',
    't = threading.Thread(target=a)',
    't.start()',
    't.join()',
  ].join('\n');

const octal = (value) => `\\${value.toString(8).padStart(3, '0')}`;

const route = {
  wasi: (name, at, value, how) => ['python3', '-c', python(name, at, value, how)],
  thread: (name, at, value, how) => ['python3', '-c', threaded(name, at, value, how)],
  js: (name, at, value, how) => [
    'pagewriter',
    name,
    String(at),
    String(value),
    ...(how?.gate ? [how.gate] : []),
  ],
  bash: (name, _at, value, how) => [
    'bash',
    '-c',
    `exec 1<>${name}; printf '${octal(value)}'; : 4> ${how.gate}; exec 1>&-`,
  ],
  dd: (name, at, value) => [
    'bash',
    '-c',
    `printf '${octal(value)}' | dd of=${name} bs=1 seek=${at} conv=notrunc status=none`,
  ],
};

async function booted(t, options = {}) {
  const root = memoryRoot();
  const kernel = await createNodeKernel({ root, ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await kernel.writeFile(
    '/node_modules/pagewriter/package.json',
    JSON.stringify({
      name: 'pagewriter',
      slicc: { commands: { pagewriter: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/pagewriter/main.mjs', WRITER);
  const handle = async (name) => (await root.getDirectoryHandle('tmp')).getFileHandle(name);
  const stored = async (name) =>
    new Uint8Array(await (await (await handle(name)).getFile()).arrayBuffer());
  const outside = async (name, at, value) => {
    const writable = await (await handle(name)).createWritable({ keepExistingData: true });
    await writable.write({ type: 'write', position: at, data: Uint8Array.of(value) });
    await writable.close();
    return { status: 0, stderr: '' };
  };
  return { kernel, stored, outside };
}

async function interleaved(t, k, name, first, second, held) {
  await k.kernel.writeFile(`/tmp/${name}`, new Uint8Array(SIZE));
  let pid;
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  setTestSyscallHook(async (c) => {
    if (c.pid !== pid || !held(c)) return;
    reached.resolve();
    await resume.promise;
  });
  t.after(() => setTestSyscallHook(undefined));
  const a = k.kernel.run(first.argv, {
    cwd: '/tmp',
    ...(first.stdin !== undefined ? { stdin: first.stdin } : {}),
    onStarted: (p) => {
      pid = p;
    },
  });
  assert.equal(
    await Promise.race([reached.promise.then(() => 'held'), a.then(() => 'exited')]),
    'held'
  );
  const pending = await k.stored(name);
  const b = await second();
  const between = await k.stored(name);
  resume.resolve();
  const done = await a;
  setTestSyscallHook(undefined);
  return { pending, b, between, done, after: await k.stored(name) };
}

const gated = (name) => (c) =>
  c.path?.endsWith(`/gate-${name}`) && (c.request === 'mkdir' || c.request === 'create');

const spawned = (k, argv) => () => k.kernel.run(argv, { cwd: '/tmp' });

async function disjoint(t, k, id, a, b, at = 10) {
  const name = `page-${id}`;
  const gate = `gate-${name}`;
  const second = b === 'outside' ? () => k.outside(name, at, 7) : spawned(k, route[b](name, at, 7));
  const r = await interleaved(
    t,
    k,
    name,
    { argv: route[a](name, 0, 1, { gate }) },
    second,
    gated(name)
  );
  assert.equal(r.b.status, 0, r.b.stderr);
  assert.equal(r.between[at], 7);
  assert.equal(r.done.status, 0, r.done.stderr);
  assert.deepEqual([r.after.length, r.after[0], r.after[at]], [SIZE, 1, 7]);
  return r;
}

test('a WASI descriptor writing back its page keeps a byte that another process wrote and flushed in the same page meanwhile', async (t) => {
  const k = await booted(t);
  const r = await disjoint(t, k, 'wasi-wasi', 'wasi', 'wasi');
  assert.equal(r.pending[0], 0);
});

test('a WASI descriptor writing back its page keeps a byte that a JS program wrote in the same page meanwhile', async (t) => {
  const k = await booted(t);
  await disjoint(t, k, 'wasi-js', 'wasi', 'js');
});

test('a WASI descriptor writing back its page keeps a byte that a write-only dd wrote in the same page meanwhile', async (t) => {
  const k = await booted(t);
  await disjoint(t, k, 'wasi-dd', 'wasi', 'dd');
});

test('an Emscripten descriptor writing back its page keeps a byte that another process wrote in the same page meanwhile', async (t) => {
  const k = await booted(t);
  const r = await disjoint(t, k, 'glue-wasi', 'bash', 'wasi');
  assert.equal(r.pending[0], 0);
});

for (const [label, options] of [
  ["Emscripten with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [
    "Emscripten with emscripten: 'kernel' and blocking: 'async'",
    { emscripten: 'kernel', blocking: 'async' },
  ],
]) {
  test(`${label} keeps a byte another process wrote in the same page while it held its own`, {
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const k = await booted(t, options);
    await disjoint(t, k, `kernel-bash-${Object.keys(options).length}`, 'bash', 'wasi');
  });
}

for (const [label, a] of [
  ['a JS program', 'js'],
  ['a WASIX thread', 'thread'],
  ['a WASI descriptor', 'wasi'],
]) {
  test(`${label} writing back its page keeps a byte another writer put in the same page of the file meanwhile`, async (t) => {
    const k = await booted(t);
    const r = await disjoint(t, k, `outside-${a}`, a, 'outside');
    assert.equal(r.pending[0], 0);
  });
}

test('a JS program keeps a byte another process wrote in the same page while it held its own', async (t) => {
  const k = await booted(t);
  await disjoint(t, k, 'kernel-js', 'js', 'wasi');
});

test('writes in different pages of one file by two processes are both kept', async (t) => {
  const k = await booted(t);
  await disjoint(t, k, 'far', 'wasi', 'wasi', FAR);
});

test('when two processes write the same byte, the file ends with one of the two values', async (t) => {
  const k = await booted(t);
  const name = 'page-overlap';
  const gate = `gate-${name}`;
  const r = await interleaved(
    t,
    k,
    name,
    { argv: route.wasi(name, 10, 1, { gate }) },
    spawned(k, route.wasi(name, 10, 7)),
    gated(name)
  );
  assert.equal(r.b.status, 0, r.b.stderr);
  assert.equal(r.between[10], 7);
  assert.equal(r.done.status, 0, r.done.stderr);
  assert.ok([1, 7].includes(r.after[10]), String(r.after[10]));
  assert.equal(r.after.length, SIZE);
});

test('a write past the end keeps the bytes another process wrote past the old end meanwhile', async (t) => {
  const k = await booted(t);
  const name = 'page-grow';
  const gate = `gate-${name}`;
  const r = await interleaved(
    t,
    k,
    name,
    { argv: route.wasi(name, SIZE + 10, 1, { gate }) },
    spawned(k, route.wasi(name, SIZE + 2, 7)),
    gated(name)
  );
  assert.equal(r.b.status, 0, r.b.stderr);
  assert.equal(r.between[SIZE + 2], 7);
  assert.equal(r.done.status, 0, r.done.stderr);
  assert.deepEqual(
    [r.after.length, ...r.after.subarray(SIZE, SIZE + 11)],
    [SIZE + 11, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0, 1]
  );
});

test('a shrinking truncate keeps a byte another process wrote below the cut in the same page meanwhile', async (t) => {
  const k = await booted(t);
  const name = 'page-cut';
  const gate = `gate-${name}`;
  const r = await interleaved(
    t,
    k,
    name,
    { argv: route.wasi(name, 0, 1, { gate, cut: 50 }) },
    spawned(k, route.wasi(name, 10, 7)),
    gated(name)
  );
  assert.equal(r.b.status, 0, r.b.stderr);
  assert.equal(r.between[10], 7);
  assert.equal(r.done.status, 0, r.done.stderr);
  assert.deepEqual([r.after.length, r.after[0], r.after[10]], [50, 1, 7]);
});

test('a write-only WASI descriptor keeps a byte another process wrote in the same page meanwhile', async (t) => {
  const k = await booted(t);
  const name = 'page-wronly';
  const gate = `gate-${name}`;
  const r = await interleaved(
    t,
    k,
    name,
    { argv: route.wasi(name, 0, 1, { gate, wronly: true }) },
    spawned(k, route.wasi(name, 10, 7)),
    gated(name)
  );
  assert.equal(r.b.status, 0, r.b.stderr);
  assert.equal(r.done.status, 0, r.done.stderr);
  assert.deepEqual([r.after[0], r.after[10]], [1, 7]);
});

test('a WASI program waiting on a kernel read has written its page back first', async (t) => {
  const k = await booted(t);
  const name = 'page-read';
  let armed = false;
  const r = await interleaved(
    t,
    k,
    name,
    { argv: route.wasi(name, 0, 1, { read: true }), stdin: 'x' },
    spawned(k, route.wasi(name, 10, 7)),
    (c) => {
      if (c.request === 'pread' && c.path?.endsWith(`/${name}`)) armed = true;
      return armed && c.op === 'fd-read';
    }
  );
  assert.equal(r.pending[0], 1);
  assert.equal(r.done.status, 0, r.done.stderr);
  assert.deepEqual([r.after[0], r.after[10]], [1, 7]);
});
