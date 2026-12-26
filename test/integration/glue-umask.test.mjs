import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function boot(t, options, packages) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of packages) {
    const base = fileURLToPath(new URL(`${name}/`, modules));
    for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const path = `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`;
      await kernel.writeFile(path, await readFile(file));
    }
  }
  return async (script) => {
    const got = await kernel.run(['bash', '-c', script], {
      cwd: '/tmp',
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' },
    });
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.stderr, '');
    return got.stdout;
  };
}

const MASKS = [
  ['002', '664'],
  ['007', '660'],
  ['000', '666'],
  ['022', '644'],
];

for (const [mode, options] of [
  ['glue', { emscripten: 'glue' }],
  ['kernel', { emscripten: 'kernel' }],
  ['async', { emscripten: 'kernel', blocking: 'async' }],
]) {
  const skip = mode === 'async' && typeof WebAssembly.Suspending !== 'function';

  for (const [mask, want] of MASKS)
    test(`a bash redirect creates a file with the mode umask ${mask} leaves, ${mode}`, {
      skip,
    }, async (t) => {
      const sh = await boot(t, options, ['wasm-bash', 'wasm-coreutils']);
      assert.equal(
        await sh(`umask ${mask}; echo x > new; echo x >> app; stat -c '%n %a' new app`),
        `new ${want}\napp ${want}\n`
      );
    });

  test(`a child shell creates files under the umask it inherits and the one it sets, ${mode}`, {
    skip,
  }, async (t) => {
    const sh = await boot(t, options, ['wasm-bash', 'wasm-coreutils']);
    const script = [
      'umask 002',
      '(echo x > sub)',
      `bash -c 'umask; echo x > child; echo x >> childapp; umask 007; echo x > own'`,
      'echo x > parent',
      `stat -c '%n %a' sub child childapp own parent`,
    ].join('; ');
    assert.equal(await sh(script), '0002\nsub 664\nchild 664\nchildapp 664\nown 660\nparent 664\n');
  });
}

test("coreutils, whose umask() is Emscripten's own, creates with the umask it inherits and the one it sets", async (t) => {
  const sh = await boot(t, { emscripten: 'glue' }, ['wasm-bash', 'wasm-coreutils']);
  assert.equal(
    await sh(
      `umask 002; touch file; mkdir dir; umask 077; mkdir -m 775 wide; mkfifo -m 664 pipe; stat -c '%n %a' file dir wide pipe`
    ),
    'file 664\ndir 775\nwide 775\npipe 664\n'
  );
});

for (const [mask, file, exec] of [
  ['002', '664', '775'],
  ['022', '644', '755'],
])
  test(`git checks out files and writes its index with the modes umask ${mask} leaves`, async (t) => {
    const sh = await boot(t, { emscripten: 'glue' }, ['wasm-bash', 'wasm-coreutils', 'wasm-git']);
    const script = [
      `umask ${mask}`,
      'git init -q -b main g',
      'cd g',
      'echo 1 > plain',
      'echo 1 > run',
      'chmod 755 run',
      'git add plain run',
      'rm plain run',
      'git checkout -q -- plain run',
      `stat -c '%n %a' plain run .git/index`,
    ].join(' && ');
    assert.equal(await sh(script), `plain ${file}\nrun ${exec}\n.git/index ${file}\n`);
  });
