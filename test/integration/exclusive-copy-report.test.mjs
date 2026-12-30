import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixtures = new URL('./fixtures/', import.meta.url);
const CLAIMS = [
  'createExclusiveChild',
  'directoryIdAt',
  'discardEmptyClaim',
  'prepareExclusiveDirectory',
  'copyFileExclusive',
];

const HOLDER = `export default async function main(ctx) {
  const [, path, opened, go] = ctx.argv;
  const f = await ctx.open(path, { read: true, write: true });
  const bytes = new TextEncoder().encode('DIRTY');
  await f.write(0, bytes);
  await ctx.fs.writeFile(opened, '');
  for (let i = 0; i < 1000 && !(await ctx.fs.exists(go)); i++) {
    await f.write(0, bytes);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await f.close();
}
`;

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

async function booted(t, portable) {
  const root = memoryRoot();
  if (portable) {
    const proto = Object.getPrototypeOf(root);
    const kept = CLAIMS.map((name) => [name, Object.getOwnPropertyDescriptor(proto, name)]);
    for (const name of CLAIMS) proto[name] = undefined;
    t.after(() => {
      for (const [name, descriptor] of kept) Object.defineProperty(proto, name, descriptor);
    });
  }
  const kernel = await createNodeKernel({ root, users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  const files = {
    copytest: ['package.json', 'bin/copytest.wasm', 'bin/copyhost.wasm', 'host/copy-host.mjs'],
    watchtest: ['package.json', 'bin/watchtest.mjs'],
  };
  for (const [fixture, names] of Object.entries(files))
    for (const file of names)
      await kernel.writeFile(
        `/node_modules/${fixture}/${file}`,
        await readFile(new URL(`${fixture}/${file}`, fixtures))
      );
  await kernel.writeFile(
    '/node_modules/holder/package.json',
    JSON.stringify({
      name: 'holder',
      slicc: { commands: { holder: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/holder/main.mjs', HOLDER);
  return (script) => kernel.run(['bash', '-c', SAME + script], { cwd: '/' });
}

const SAME = 'same() { [ "$(sha256sum < "$1")" = "$(sha256sum < "$2")" ]; }; ';
const alike = (from, to) =>
  `(cd ${from} && sha256sum f{0..39}) > /sums && (cd ${to} && sha256sum -c --quiet /sums)`;

for (const kind of ['claiming', 'portable']) {
  test(`an exclusive copy names its new file by its parent's real path, so it doesn't probe that file again: under 3.4 OPFS lookups per copied file on a ${kind} root, roughly 3 in measured runs, against 3.5 or more before (#2389)`, {
    timeout: 300_000,
  }, async (t) => {
    const bash = await booted(t, kind === 'portable');
    const r = await bash(
      `mkdir -p /home/n/s /home/n/d && cd /home/n/s && for i in $(seq 0 39); do head -c 3000 /dev/urandom > f$i; done && copytest many /home/n/s /home/n/d 40 && ${alike('/home/n/s', '/home/n/d')}`
    );
    assert.equal(r.status, 0, r.stderr);
    const [counts, ...rest] = r.stdout.trim().split('\n');
    assert.deepEqual(rest, []);
    const [calls, lookups, requests] = counts.split(' ').map((v) => Number(v) / 40);
    console.log(
      `${kind} root, per exclusive copy: ${calls.toFixed(2)} kernel calls, ${lookups.toFixed(2)} OPFS lookups, ${requests.toFixed(2)} OPFS requests`
    );
    assert.ok(calls <= 1.5, `${calls} kernel calls per copy`);
    assert.ok(lookups >= 1 && lookups < 3.4, `${lookups} OPFS lookups per copy`);
  });
}

for (const kind of ['claiming', 'portable']) {
  for (const [tool, route] of [
    ['copytest', 'path_copy_file'],
    ['copyhost', 'ctx.fs.copyFile'],
  ]) {
    test(`an exclusive copy by ${route} from a process that holds another file open doesn't look its new name up for an open alias first: on a ${kind} root it costs within half an OPFS lookup of a copy with nothing open, against one more lookup per copied file before (#2668)`, {
      timeout: 300_000,
    }, async (t) => {
      const bash = await booted(t, kind === 'portable');
      const r = await bash(
        `mkdir -p /home/n/s /home/n/t /home/n/d /home/n/e && for i in $(seq 0 39); do head -c 3000 /dev/urandom > /home/n/s/f$i; head -c 3000 /dev/urandom > /home/n/t/f$i; done && ${tool} many /home/n/s /home/n/d 40 && exec 3< /home/n/s/f0 && ${tool} many /home/n/t /home/n/e 40 && ${alike('/home/n/t', '/home/n/e')}`
      );
      assert.equal(r.status, 0, r.stderr);
      const [alone, open, ...rest] = r.stdout.trim().split('\n');
      assert.deepEqual(rest, []);
      const [plain, [calls, lookups, requests]] = [alone, open].map((line) =>
        line.split(' ').map((v) => Number(v) / 40)
      );
      console.log(
        `${kind} root, ${route}, per exclusive copy with a file open: ${calls.toFixed(2)} kernel calls, ${lookups.toFixed(2)} OPFS lookups, ${requests.toFixed(2)} OPFS requests; with nothing open ${plain[1].toFixed(2)} lookups`
      );
      assert.ok(calls <= 1.5, `${calls} kernel calls per copy`);
      assert.ok(
        lookups - plain[1] < 0.5,
        `${lookups} OPFS lookups per copy, ${plain[1]} with nothing open`
      );
      assert.ok(lookups >= 1, `${lookups} OPFS lookups per copy`);
    });
  }
}

test('an exclusive copy onto a file its process holds open, by its name, through a symlinked parent or as a hard link, on the root or on another mount, fails with EEXIST and leaves the file as it was, by path_copy_file and by ctx.fs.copyFile (#2668)', {
  timeout: 120_000,
}, async (t) => {
  const bash = await booted(t, true);
  const r = await bash(
    [
      'mkdir -p /home/e && printf src > /home/e/src',
      'for at in /home/e /dev/shm/e; do mkdir -p $at/real && ln -s $at/real $at/alias && printf kept > $at/real/t; done',
      'ln /dev/shm/e/real/t /dev/shm/e/hard',
      'exec 3< /home/e/real/t 4< /dev/shm/e/real/t',
      'for tool in copytest copyhost; do for to in /home/e/real/t /home/e/alias/t /dev/shm/e/real/t /dev/shm/e/alias/t /dev/shm/e/hard; do $tool copy /home/e/src $to 644 1; done; done',
      'cat /home/e/real/t /dev/shm/e/real/t; echo',
    ].join('\n')
  );
  assert.equal(r.status, 0, r.stderr);
  const refused = [
    '/home/e/real/t',
    '/home/e/alias/t',
    '/dev/shm/e/real/t',
    '/dev/shm/e/alias/t',
    '/dev/shm/e/hard',
  ].map((to) => `copy ${to}: File exists`);
  assert.deepEqual(r.stdout.trim().split('\n'), [...refused, ...refused, 'keptkept']);
});

test('a watch on the real directory hears an exclusive copy made through a symlinked parent, by path_copy_file and by ctx.fs.copyFile, and a plain copy through a symlink to a file in it, and once the parent link points elsewhere only that directory hears the next one (#2389)', {
  timeout: 120_000,
}, async (t) => {
  const bash = await booted(t, true);
  const r = await bash(
    [
      'mkdir -p /home/w/real /home/w/other /home/w/next && cd /home/w && ln -s /home/w/real alias && head -c 5000 /dev/urandom > src && head -c 6000 /dev/urandom > src2 && echo old > real/t && ln -s /home/w/real/t other/lnk',
      'watchtest events /home/w/real end /home/w/ra > wa & until [ -e ra ]; do :; done',
      'copytest copy /home/w/src /home/w/alias/c 644 1; copyhost copy /home/w/src /home/w/alias/h 644 1; copytest copy /home/w/src /home/w/other/lnk 644 0; touch real/end; wait',
      'rm alias && ln -s /home/w/next alias',
      'watchtest events /home/w/real again /home/w/rb > wb & until [ -e rb ]; do :; done',
      'watchtest events /home/w/next again /home/w/rc > wc & until [ -e rc ]; do :; done',
      'copytest copy /home/w/src2 /home/w/alias/c 644 1; touch real/again next/again; wait',
      'echo real:; cat wa wb; echo next:; cat wc',
      'same src real/c && same src real/h && same src real/t && same src2 next/c && echo bytes',
    ].join('\n')
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), [
    'copy /home/w/alias/c: ok',
    'copy /home/w/alias/h: ok',
    'copy /home/w/other/lnk: ok',
    'copy /home/w/alias/c: ok',
    'real:',
    'rename c',
    'change c',
    'rename h',
    'change h',
    'change t',
    'rename end',
    'rename again',
    'next:',
    'rename c',
    'change c',
    'rename again',
    'bytes',
  ]);
});

test('an exclusive copy of a source another process holds dirty copies the held bytes, through a symlinked parent (#2389)', {
  timeout: 120_000,
}, async (t) => {
  const bash = await booted(t, true);
  const r = await bash(
    [
      'mkdir -p /home/c/real && ln -s /home/c/real /home/c/alias && printf hello > /home/c/real/h',
      'holder /home/c/real/h /home/c/opened /home/c/go & until [ -e /home/c/opened ]; do :; done',
      'copytest copy /home/c/alias/h /home/c/alias/v 644 1; touch /home/c/go; wait; cat /home/c/real/v; echo',
    ].join('\n')
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'copy /home/c/alias/v: ok\nDIRTY\n');
});
