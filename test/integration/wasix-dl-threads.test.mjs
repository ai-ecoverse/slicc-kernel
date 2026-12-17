import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  for (const entry of (await readdir(base, { recursive: true, withFileTypes: true })).filter((e) =>
    e.isFile()
  )) {
    const rel = relative(base, join(entry.parentPath, entry.name));
    if (/^lib\/libpython[^/]*\.a$/.test(rel)) continue;
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${rel}`,
      await readFile(join(entry.parentPath, entry.name))
    );
  }
}

const uleb = (n) => {
  const out = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
};

const encoded = (s) => {
  const bytes = [...new TextEncoder().encode(s)];
  return [...uleb(bytes.length), ...bytes];
};

function sideModule(wabt, wat) {
  const compiled = wabt.parseWat('side.wat', wat);
  try {
    const { buffer } = compiled.toBinary({});
    const section = [...encoded('dylink.0'), 1, 4, 0, 0, 0, 0];
    return new Uint8Array([
      ...buffer.subarray(0, 8),
      0,
      ...uleb(section.length),
      ...section,
      ...buffer.subarray(8),
    ]);
  } finally {
    compiled.destroy();
  }
}

const NAMES = Array.from({ length: 8 }, (_, i) => `f${i + 1}`);

const SELF = `(module
  (import "GOT.func" "self_ref" (global (mut i32)))
  (func (export "self_ref") (result i32) (i32.const 7)))`;

const MANY = `(module ${NAMES.map(
  (name, i) => `(func (export "${name}") (result i32) (i32.const ${i + 1}))`
).join(' ')})`;

const PY = [
  'import ctypes, os, threading',
  'first, caught, second = os.pipe(), os.pipe(), os.pipe()',
  'out = []',
  'def worker():',
  '  os.read(first[0], 1)',
  '  os.write(caught[1], b"x")',
  '  os.read(second[0], 1)',
  '  out.append([f() for f in funcs])',
  't = threading.Thread(target=worker)',
  't.start()',
  'funcs = [ctypes.CDLL("/opt/dl/libself.so").self_ref]',
  'os.write(first[1], b"x")',
  'os.read(caught[0], 1)',
  'many = ctypes.CDLL("/opt/dl/libmany.so")',
  `funcs += [getattr(many, name) for name in ${JSON.stringify(NAMES)}]`,
  'os.write(second[1], b"x")',
  't.join()',
  'print(out)',
].join('\n');

test('a WASIX thread that catches up with a side module whose function address takes a new table slot still gets every later module and symbol: it calls functions another thread looks up afterwards (#2664)', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({});
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python');
  const wabt = await wabtInit();
  await kernel.writeFile('/opt/dl/libself.so', sideModule(wabt, SELF));
  await kernel.writeFile('/opt/dl/libmany.so', sideModule(wabt, MANY));
  const r = await kernel.run(['python3', '-c', PY], { cwd: '/' });
  assert.equal(
    String(r.stdout),
    '[[7, 1, 2, 3, 4, 5, 6, 7, 8]]\n',
    `${r.status} ${String(r.stderr)}`
  );
});
