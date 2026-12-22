import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const JSPI = typeof WebAssembly.Suspending === 'function';
const HELD = 'printf OLD > f; exec 3<f; mv f g';
const FILES = 'for n in f g; do echo "$n=$(cat $n 2>&1)"; done; echo "held=$(cat <&3)"';
const AFTER = ['f=NEW', 'g=OLD', 'held=OLD'];

const CASES = {
  'the shell makes a new file at the old name': [
    `${HELD}; printf NEW > f; echo "rc $?"; ${FILES}`,
    ['rc 0', ...AFTER],
  ],
  'the shell appends to a new file at the old name': [
    `${HELD}; printf NEW >> f; echo "rc $?"; ${FILES}`,
    ['rc 0', ...AFTER],
  ],
  'a child makes a new file there and the shell writes over it': [
    `${HELD}; bash -c 'printf CHILD > f'; printf NEW > f; echo "rc $?"; ${FILES}`,
    ['rc 0', ...AFTER],
  ],
  'a child makes an empty file there and the shell tests its size': [
    `${HELD}; bash -c ': > f'; if [ -s f ]; then echo bytes; else echo empty; fi; cat g`,
    ['empty', 'OLD'],
  ],
  'a child makes a new file there and the shell reads it': [
    `${HELD}; bash -c 'printf "NEW\\n" > f'; read -r x < f; echo "$x"; cat g`,
    ['NEW', 'OLD'],
  ],
  'the shell writes through the descriptor, which reaches the renamed file': [
    `printf OLD > f; exec 3>>f; mv f g; printf NEW > f; printf MORE >&3; cat f; echo; cat g`,
    ['NEW', 'OLDMORE'],
  ],
  'the child renames the directory of the file': [
    `mkdir d; printf OLD > d/f; exec 3<d/f; mv d e; mkdir d; printf NEW > d/f; echo "rc $?"; cat d/f; echo; cat e/f`,
    ['rc 0', 'NEW', 'OLD'],
  ],
  'nothing holds the file': [
    'printf OLD > f; mv f g; printf NEW > f; echo "rc $?"; cat f; echo; cat g',
    ['rc 0', 'NEW', 'OLD'],
  ],
};

const EXPECTED = Object.fromEntries(Object.entries(CASES).map(([name, [, out]]) => [name, out]));

const said = ({ stdout, stderr }) => (stdout + stderr).trim().split('\n');

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, path)}`,
      await readFile(path)
    );
  }
}

async function shell(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  return async (cwd) => {
    const got = {};
    for (const [name, [script]] of Object.entries(CASES)) {
      const made = await kernel.run(['bash', '-c', `mkdir -p ${cwd}; cd ${cwd}; rm -rf d e f g`], {
        cwd: '/',
      });
      assert.equal(made.status, 0, made.stderr);
      got[name] = said(await kernel.run(['bash', '-c', script], { cwd }));
    }
    return got;
  };
}

for (const [where, options] of [
  ['with the Emscripten glue', {}],
  ['with Emscripten run by the kernel', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
]) {
  const how = {
    timeout: 120_000,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  };

  test(
    `in a top-level directory, a name that a child renamed a file away from is free for the shell that still holds the file, and what is made there is what the shell sees, ${where} (#2817)`,
    how,
    async (t) => {
      const run = await shell(t, options);
      assert.deepEqual(
        { '/tmp': await run('/tmp'), '/fresh': await run('/fresh') },
        { '/tmp': EXPECTED, '/fresh': EXPECTED }
      );
    }
  );

  test(
    `in a directory below that, a name that a child renamed a file away from is free for the shell that still holds the file, ${where} (#2817)`,
    how,
    async (t) => {
      const run = await shell(t, options);
      assert.deepEqual(await run('/tmp/made'), EXPECTED);
    }
  );
}

test('the host’s own bash answers the same (#2817)', {
  skip: platform() === 'win32' ? 'Windows has no bash of its own' : false,
}, async () => {
  const got = {};
  for (const [name, [script]] of Object.entries(CASES)) {
    const cwd = await mkdtemp(join(tmpdir(), 'held-name-'));
    got[name] = said(spawnSync('bash', ['-c', script], { cwd, encoding: 'utf8' }));
    await rm(cwd, { recursive: true });
  }
  assert.deepEqual(got, EXPECTED);
});
