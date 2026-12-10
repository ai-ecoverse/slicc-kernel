import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const MODES = [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

async function boot(t, options, users) {
  const kernel = await createNodeKernel({ users, ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  const sh = (script, user) =>
    kernel.run(['bash', '-c', script], { cwd: '/tmp', ...(user ? { user } : {}) });
  return { kernel, sh };
}

const COPY = [
  'mkdir -p /tmp/w/s/d /tmp/w/t && cd /tmp/w && echo x > s/d/f && ln -s d/f s/a && ln -s missing dl',
  'cp -a s/. t/; echo "tree $?"',
  'cp -a dl dl2; echo "single $?"',
  'chown -h 0:0 dl; echo "lchown $?"',
  'chown 0:0 dl; echo "chown $?"',
  'readlink t/a dl2',
  "stat -c '%n %F' t/a dl2 t/d t/d/f",
  'test -e dl2; echo "exists $?"',
].join('\n');

for (const [mode, options] of MODES) {
  const skip = options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;
  for (const users of ['off', 'report', 'enforce']) {
    test(`coreutils in ${mode} mode, users ${users}: cp -a copies a symlink ahead of its target and a dangling one, chown -h changes a dangling link, and chown still follows to ENOENT (#2623)`, {
      skip,
    }, async (t) => {
      const { kernel, sh } = await boot(t, options, users);
      const run = await sh(COPY);
      assert.equal(run.stderr, "chown: cannot dereference 'dl': No such file or directory\n");
      assert.deepEqual(run.stdout.trimEnd().split('\n'), [
        'tree 0',
        'single 0',
        'lchown 0',
        'chown 1',
        'd/f',
        'missing',
        't/a symbolic link',
        'dl2 symbolic link',
        't/d directory',
        't/d/f regular file',
        'exists 1',
      ]);
      assert.equal(run.status, 0);
      assert.deepEqual(await kernel.readFile('/tmp/w/t/d/f'), new TextEncoder().encode('x\n'));
    });
  }

  test(`coreutils in ${mode} mode, users enforce: chown -h and cp -a set a link's own owner, dangling or not, leave its target's alone, and keep chown's EPERM (#2623)`, {
    skip,
  }, async (t) => {
    const { sh } = await boot(t, options, 'enforce');
    const ids = await sh('echo "$(id -u cone):$(id -g cone)"');
    const cone = ids.stdout.trim();
    assert.match(cone, /^[1-9]\d*:[1-9]\d*$/);
    const root = await sh(
      [
        'mkdir -p /tmp/o/t && cd /tmp/o && echo y > f && ln -s f l && ln -s gone g',
        'chown -h cone:cone l g; echo "lchown $?"',
        "stat -c '%n %u:%g' l g f",
        "stat -L -c '%n %u:%g' l",
        'cp -a l g t/; echo "cp $?"',
        "stat -c '%n %u:%g' t/l t/g",
        'readlink t/l t/g',
        'cat f',
      ].join('\n')
    );
    assert.equal(root.stderr, '');
    assert.deepEqual(root.stdout.trimEnd().split('\n'), [
      'lchown 0',
      `l ${cone}`,
      `g ${cone}`,
      'f 0:0',
      'l 0:0',
      'cp 0',
      `t/l ${cone}`,
      `t/g ${cone}`,
      'f',
      'gone',
      'y',
    ]);
    assert.equal(root.status, 0);
    const user = await sh(
      [
        'cd && ln -s nowhere z && mkdir c',
        'cp -a z c/; echo "cp $?"',
        "stat -c '%n %u:%g' z c/z",
        'chown -h 0 z; echo "lchown $?"',
        'chown cone z; echo "chown $?"',
        "stat -c '%n %u:%g' z",
      ].join('\n'),
      'cone'
    );
    assert.equal(
      user.stderr,
      "chown: changing ownership of 'z': Operation not permitted\nchown: cannot dereference 'z': No such file or directory\n"
    );
    assert.deepEqual(user.stdout.trimEnd().split('\n'), [
      'cp 0',
      `z ${cone}`,
      `c/z ${cone}`,
      'lchown 1',
      'chown 1',
      `z ${cone}`,
    ]);
    assert.equal(user.status, 0);
  });
}
