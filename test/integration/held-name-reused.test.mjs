import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const JSPI = typeof WebAssembly.Suspending === 'function';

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

const SHOW =
  'echo "rc $?"; for n in f g; do if [ -e $n ]; then echo "$n=$(cat $n)"; else echo "$n absent"; fi; done';

const CASES = {
  'nothing held': `printf OLD > f; mv f g; printf NEW > f; ${SHOW}`,
  'held for reading': `printf OLD > f; exec 3<f; mv f g; printf NEW > f; ${SHOW}; echo "held=$(cat <&3)"`,
  'held for reading and writing': `printf OLD > f; exec 3<>f; mv f g; printf NEW > f; ${SHOW}; echo "held=$(cat <&3)"`,
  'held for appending, then written through it': `printf OLD > f; exec 3>>f; mv f g; printf NEW > f; ${SHOW}; printf more >&3; echo "g=$(cat g)"`,
  'the new file appended to': `printf OLD > f; exec 3<f; mv f g; printf NEW >> f; ${SHOW}`,
  'made in a subshell': `printf OLD > f; exec 3<f; mv f g; (printf NEW > f); ${SHOW}`,
  'made by a child': `printf OLD > f; exec 3<f; mv f g; bash -c 'printf NEW > f'; ${SHOW}`,
  'the name looked at first': `printf OLD > f; exec 3<f; mv f g; [ -e f ] && echo there || echo gone; printf NEW > f; ${SHOW}`,
  'let go of first': `printf OLD > f; exec 3<f; mv f g; exec 3<&-; printf NEW > f; ${SHOW}`,
  'removed instead of renamed': `printf OLD > f; exec 3<f; rm f; printf NEW > f; ${SHOW}; echo "held=$(cat <&3)"`,
};

const DIRS = { '/tmp': 'true', '/home': 'true', '/tmp/made': 'mkdir -p /tmp/made' };

const said = (r) => (r.stdout + r.stderr).trim().split('\n');

async function native() {
  const out = {};
  for (const [name, script] of Object.entries(CASES)) {
    const cwd = await mkdtemp(join(tmpdir(), 'held-name-'));
    out[name] = said(spawnSync('bash', ['-c', script], { cwd, encoding: 'utf8' }));
    await rm(cwd, { recursive: true });
  }
  return out;
}

for (const [where, options] of [
  ['with the Emscripten glue', {}],
  ['with Emscripten run by the kernel', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
])
  test(`a shell that holds a file its child renamed or removed makes a new file at the old name, as on Linux, in a directory that was there at boot and in one made later, ${where} (#2817)`, {
    timeout: 120_000,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const kernel = await createNodeKernel(options);
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    const expected = await native();
    const got = {};
    for (const [cwd, make] of Object.entries(DIRS)) {
      await kernel.run(['bash', '-c', make], { cwd: '/' });
      got[cwd] = {};
      for (const [name, script] of Object.entries(CASES)) {
        await kernel.run(['rm', '-f', 'f', 'g'], { cwd });
        got[cwd][name] = said(await kernel.run(['bash', '-c', script], { cwd }));
      }
    }
    assert.deepEqual(got, Object.fromEntries(Object.keys(DIRS).map((cwd) => [cwd, expected])));
  });
