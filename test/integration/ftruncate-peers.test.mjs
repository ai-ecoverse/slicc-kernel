import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { faultyRoot, install, stepped, stepping } from './cut-guests.mjs';

const SIZE = 2 * 65536 + 100;

const route = {
  wasi: (name, steps, trunc) => ['python3', '-c', stepped(name, steps, trunc)],
  js: (name, steps, trunc) => ['stepper', trunc ? 'trunc' : 'keep', name, ...steps],
};

async function booted(t, options = {}) {
  const faults = [];
  const root = memoryRoot();
  const kernel = await createNodeKernel({ root: faultyRoot(root, faults), ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await stepping(kernel);
  const handle = async (name) => (await root.getDirectoryHandle('tmp')).getFileHandle(name);
  const stored = async (name) =>
    new Uint8Array(await (await (await handle(name)).getFile()).arrayBuffer());
  const outside = async (name, at, value) => {
    const writable = await (await handle(name)).createWritable({ keepExistingData: true });
    await writable.write({ type: 'write', position: at, data: Uint8Array.of(value) });
    await writable.close();
    return { status: 0, stderr: '' };
  };
  const wasi = (name, at, value) =>
    kernel.run(route.wasi(name, [`write:${at}:${value}`]), { cwd: '/tmp' });
  return { kernel, faults, stored, writer: { outside, wasi } };
}

async function held(t, k, name, argv, second) {
  await k.kernel.writeFile(`/tmp/${name}`, new Uint8Array(SIZE).fill(1));
  let pid;
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  setTestSyscallHook(async (c) => {
    if (c.pid !== pid) return;
    if (!c.path?.endsWith(`/gate-${name}`) || (c.request !== 'mkdir' && c.request !== 'create'))
      return;
    reached.resolve();
    await resume.promise;
  });
  t.after(() => setTestSyscallHook(undefined));
  const a = k.kernel.run(argv, {
    cwd: '/tmp',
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
  assert.equal(b.status, 0, b.stderr);
  assert.equal(done.status, 0, done.stderr);
  return { pending, between, done, after: await k.stored(name) };
}

const view = (bytes, ...at) => [bytes.length, ...at.map((i) => bytes[i])];

const ones = (n) => new Uint8Array(n).fill(1);

function expect(length, ...parts) {
  const out = new Uint8Array(length);
  for (const [at, data] of parts) out.set(data, at);
  return out;
}

const same = (a, b) => assert.ok(Buffer.from(a).equals(Buffer.from(b)), `${a.length} bytes`);

for (const [label, a, b] of [
  ['a WASI descriptor', 'wasi', 'wasi'],
  ['a JS program descriptor', 'js', 'outside'],
]) {
  test(`${label}'s returned ftruncate has cut the file, and its close keeps a byte another writer put below the old end after it`, async (t) => {
    const k = await booted(t);
    const name = `cut-later-${a}`;
    const gate = `gate-${name}`;
    const r = await held(t, k, name, route[a](name, ['cut:5', 'size', `gate:${gate}`]), () =>
      k.writer[b](name, 10, 7)
    );
    assert.deepEqual(view(r.pending), [5]);
    same(r.between, expect(11, [0, ones(5)], [10, Uint8Array.of(7)]));
    assert.equal(r.done.stdout.trim(), 'cut 5');
    same(r.after, r.between);
  });

  test(`${label}'s returned shrink then grow keeps a byte another writer put past the grown end after it`, async (t) => {
    const k = await booted(t);
    const name = `cut-grow-${a}`;
    const gate = `gate-${name}`;
    const r = await held(
      t,
      k,
      name,
      route[a](name, ['cut:5', 'cut:20', 'size', `gate:${gate}`]),
      () => k.writer[b](name, 30, 7)
    );
    same(r.pending, expect(20, [0, ones(5)]));
    same(r.between, expect(31, [0, ones(5)], [30, Uint8Array.of(7)]));
    assert.equal(r.done.stdout.trim(), 'cut cut 20');
    same(r.after, r.between);
  });

  test(`${label} opened with O_TRUNC has cut the file when the open returned, and its close keeps a byte another writer put after it`, async (t) => {
    const k = await booted(t);
    const name = `cut-open-${a}`;
    const gate = `gate-${name}`;
    const r = await held(t, k, name, route[a](name, [`gate:${gate}`, 'write:0:2'], true), () =>
      k.writer[b](name, 10, 7)
    );
    assert.deepEqual(view(r.pending), [0]);
    same(r.between, expect(11, [10, Uint8Array.of(7)]));
    same(r.after, expect(11, [0, Uint8Array.of(2)], [10, Uint8Array.of(7)]));
  });

  test(`${label}'s ftruncate that failed returns its error, and its close cuts nothing another writer put after it`, async (t) => {
    const k = await booted(t);
    const name = `cut-fails-${a}`;
    const gate = `gate-${name}`;
    k.faults.push((w) => w.name === name && w.size === 5);
    const r = await held(t, k, name, route[a](name, ['cut:5', 'size', `gate:${gate}`]), () =>
      k.writer[b](name, 10, 7)
    );
    assert.equal(k.faults.length, 0);
    assert.equal(r.done.stdout.trim(), `ENOSPC ${SIZE}`);
    same(r.pending, ones(SIZE));
    assert.deepEqual(view(r.after, 9, 10, 11), [SIZE, 1, 7, 1]);
  });
}

test("a WASI descriptor's returned ftruncate keeps the byte another process wrote past the file's old end after it", async (t) => {
  const k = await booted(t);
  const name = 'cut-past';
  const gate = `gate-${name}`;
  const r = await held(t, k, name, route.wasi(name, ['cut:5', `gate:${gate}`]), () =>
    k.writer.wasi(name, SIZE + 5, 7)
  );
  assert.deepEqual(view(r.pending), [5]);
  same(r.between, expect(SIZE + 6, [0, ones(5)], [SIZE + 5, Uint8Array.of(7)]));
  same(r.after, r.between);
});

test('an ftruncate made after another process wrote past the cut still discards that byte', async (t) => {
  const k = await booted(t);
  const name = 'cut-after';
  const gate = `gate-${name}`;
  const r = await held(t, k, name, route.wasi(name, [`gate:${gate}`, 'cut:5']), () =>
    k.writer.wasi(name, 10, 7)
  );
  assert.deepEqual(view(r.between, 10), [SIZE, 7]);
  same(r.after, ones(5));
});

for (const [label, options] of [
  ['Emscripten with its glue', {}],
  ["Emscripten with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [
    "Emscripten with emscripten: 'kernel' and blocking: 'async'",
    { emscripten: 'kernel', blocking: 'async' },
  ],
]) {
  test(`truncate under ${label} reports the ftruncate that failed and leaves the file whole`, {
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const k = await booted(t, options);
    const name = `cut-coreutils-${Object.keys(options).length}`;
    await k.kernel.writeFile(`/tmp/${name}`, ones(SIZE));
    k.faults.push((w) => w.name === name && w.size === 5);
    const r = await k.kernel.run(['truncate', '-s', '5', name], { cwd: '/tmp' });
    assert.equal(r.status, 1);
    assert.equal(
      r.stderr,
      `truncate: failed to truncate '${name}' at 5 bytes: No space left on device\n`
    );
    assert.equal(k.faults.length, 0);
    same(await k.stored(name), ones(SIZE));
  });
}
