import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { faultyRoot, install } from './cut-guests.mjs';

const fixtures = new URL('fixtures/', import.meta.url);
const TIMEOUT = { timeout: 300_000 };
const HOME = '/home/cone';
const JSPI = typeof WebAssembly.Suspending === 'function';
const MODES = [
  ['in its glue', {}],
  ['the kernel runs itself', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];

async function fixture(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, fixtures));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/^(package\.json|[a-z]+(\.wasm)?)$/.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`/node_modules/${name}/${relative(base, file)}`, await readFile(file));
  }
}

async function booted(t, options, packages = []) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  await fixture(kernel, 'pathfd');
  const run = (argv, more) => kernel.run(argv, { user: 'cone', cwd: HOME, ...more });
  const sh = async (lines, more) => {
    const r = await run(['bash', '-c', ['set -e', ...lines].join('\n')], more);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    return r.stdout.trimEnd().split('\n');
  };
  const text = async (name) => new TextDecoder().decode(await kernel.readFile(`${HOME}/${name}`));
  return { kernel, run, sh, text };
}

const RESIZED = [
  "child's cut seen",
  'write past it',
  "parent's cut",
  "parent's growth",
  "parent's refusals",
  'the name',
  'release',
  "child's write",
].map((row) => `${row} ok\n`);

for (const [where, options] of MODES) {
  const how = {
    ...TIMEOUT,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  };

  test(
    `an Emscripten program ${where} grows the file on the stdout it inherited: dd conv=sparse leaves 4096 zeros, and past what the shell wrote before it (#2766)`,
    how,
    async (t) => {
      const { kernel, sh } = await booted(t, options);
      const out = await sh([
        'dd if=/dev/zero bs=4096 count=1 conv=sparse status=none > f; stat -c %s f',
        '{ printf ab; dd if=/dev/zero bs=4 count=1 conv=sparse status=none; } > g; stat -c %s g',
      ]);
      assert.deepEqual(out, ['4096', '6']);
      assert.deepEqual(new Uint8Array(await kernel.readFile(`${HOME}/f`)), new Uint8Array(4096));
      assert.deepEqual([...(await kernel.readFile(`${HOME}/g`))], [97, 98, 0, 0, 0, 0]);
    }
  );

  test(
    `a parent and child ${where} that both hold a file each cut and grow it with ftruncate, through stdin, stdout, stderr, another descriptor and a dup, with its name or unlinked: the other sees it, a write after the other's cut lands at the shared offset, and a read-only descriptor, a pipe and a negative size are EINVAL, O_PATH and a closed descriptor EBADF (#2766)`,
    how,
    async (t) => {
      const { run, text } = await booted(t, options);
      for (const child of ['spawn', 'fork'])
        for (const name of ['linked', 'unlinked']) {
          const r = await run(['pathfd', 'resize', child, name]);
          assert.deepEqual(
            r,
            { status: 0, stdout: RESIZED.join(''), stderr: '' },
            `${child} ${name}`
          );
          if (name === 'linked') {
            assert.equal(await text('resized'), 'a\0\0\0\0\0\0Y');
            assert.equal((await run(['rm', 'resized'])).status, 0);
          }
        }
    }
  );

  test(
    `make --output-sync ${where} prints each target's output once, as it empties the file its children wrote to (#2766)`,
    how,
    async (t) => {
      const { kernel, sh } = await booted(t, options, ['wasm-gmake']);
      await kernel.writeFile(`${HOME}/Makefile`, 'all: a b\na:\n\t@echo one\nb: a\n\t@echo two\n');
      assert.deepEqual(await sh(['make -j2 --output-sync']), ['one', 'two']);
    }
  );

  test(
    `through /dev/fd/N of a file the shell holds, a program ${where} cuts and grows that file with truncate(1) and O_TRUNC, never the one now at its name; truncate(2) there and a writable shared mapping are refused and change nothing (#2766)`,
    how,
    async (t) => {
      const { sh } = await booted(t, options);
      const show = 'od -An -c /dev/fd/7';
      const out = await sh([
        'printf abcdef > f; exec 7<>f; rm f; printf 123456 > f',
        `truncate -s 2 /dev/fd/7; ${show}`,
        `truncate -s 4 /dev/fd/7; ${show}`,
        `pathfd change truncate /dev/fd/7 1; ${show}`,
        `pathfd change map 7 4; ${show}`,
        `pathfd change open /dev/fd/7 0; echo "[$(cat /dev/fd/7)]"`,
        'cat f',
      ]);
      assert.match(out[2], /^(Invalid argument|No such file or directory)$/);
      assert.deepEqual(
        out.toSpliced(2, 1).map((line) => line.replace(/\s+/g, ' ').trim()),
        ['a b', 'a b \\0 \\0', 'a b \\0 \\0', 'No such device', 'a b \\0 \\0', 'ok', '[]', '123456']
      );
    }
  );

  test(
    `a program ${where} gets the kernel's own error from ftruncate, fsync and fdatasync on an inherited descriptor: ENOSPC when the disk is full, ESTALE once the page replaced the file, which keeps its bytes (#2766)`,
    how,
    async (t) => {
      const faults = [];
      const root = memoryRoot();
      const { kernel, sh } = await booted(t, { ...options, root: faultyRoot(root, faults) });
      const bytes = { big: new Uint8Array(131172), small: 'abcdef', gone: 'abcdef' };
      for (const [name, data] of Object.entries(bytes))
        await kernel.writeFile(`${HOME}/${name}`, data, { mode: 0o666 });
      faults.push((what) => what.name === 'big' && what.size === 5);
      assert.deepEqual(await sh(['pathfd change ftruncate 7 5 7<>big; stat -c %s big']), [
        'No space left on device',
        '131172',
      ]);
      for (const op of ['fsync', 'fdatasync']) {
        faults.push((what) => what.name === 'small' && what.at !== undefined);
        const out = await sh([`pathfd change ${op} 7 0 7<>small`]);
        assert.deepEqual(out, ['No space left on device'], op);
      }
      assert.equal(faults.length, 0);
      const ready = Promise.withResolvers();
      const cut = sh(
        [
          'exec 7<>gone; cat <&7; echo; until [ -e go ]; do sleep 0.01; done',
          'pathfd change ftruncate 7 2',
        ],
        { onStdout: () => ready.resolve() }
      );
      await Promise.race([ready.promise, cut]);
      const home = await (await root.getDirectoryHandle('home')).getDirectoryHandle('cone');
      await home.removeEntry('gone');
      const page = await (await home.getFileHandle('gone', { create: true })).createWritable();
      await page.write('replaced');
      await page.close();
      await home.getFileHandle('go', { create: true });
      assert.deepEqual(await cut, ['abcdef', 'Stale file handle']);
      const after = await (await home.getFileHandle('gone')).getFile();
      assert.equal(await after.text(), 'replaced');
    }
  );
}

for (const [where, options] of MODES)
  test(`posix_fallocate in a program ${where} grows the file on a descriptor it inherited, with its name or unlinked, and never shortens it (#2766, #2780)`, {
    ...TIMEOUT,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const { kernel, sh } = await booted(t, options);
    await fixture(kernel, 'fallocfd');
    const show = 'od -An -c /dev/fd/7';
    const out = await sh([
      'printf abcdef > f; exec 7<>f',
      `fallocfd 7 2 6; ${show}; stat -c %s f`,
      `fallocfd 7 0 3; ${show}`,
      `rm f; fallocfd 7 0 9; ${show}`,
    ]);
    assert.deepEqual(
      out.map((line) => line.replace(/\s+/g, ' ').trim()),
      [
        'ok',
        'a b c d e f \\0 \\0',
        '8',
        'ok',
        'a b c d e f \\0 \\0',
        'ok',
        'a b c d e f \\0 \\0 \\0',
      ]
    );
  });
