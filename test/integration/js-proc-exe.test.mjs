import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const LOOK = `export default async (ctx) => {
  const { fs, sync } = ctx;
  const own = '/node_modules/look/main.mjs';
  const shown = ({ isFile, isSymbolicLink, size, mode, ino }) =>
    [isFile, isSymbolicLink, size, mode, ino].join(' ');
  const out = [];
  const file = shown(await fs.stat(own));
  for (const path of ['/proc/self/exe', '/proc/' + ctx.pid + '/exe', '/tmp/exe'])
    out.push(shown(await fs.stat(path)) === file, shown(sync.fs.stat(path)) === file);
  const link = await fs.lstat('/proc/self/exe');
  out.push(link.isSymbolicLink === true, link.size === own.length);
  if (ctx.argv[1])
    out.push(await fs.stat('/proc/' + ctx.argv[1] + '/exe').then((st) => st.size, (err) => err.code));
  await ctx.write(1, out.join(' '));
}`;
const OTHER = `import os, subprocess, sys
def look(): print(subprocess.run(['look', str(os.getpid())], capture_output=True, text=True).stdout)
look()
os.rename(sys.argv[1], sys.argv[1] + '.old')
open(sys.argv[1], 'w').write('another')
look()`;

for (const { name, options } of HOSTS.filter(({ js }) => js))
  for (const users of ['off', 'enforce'])
    test(`stat of /proc/self/exe in a JS program describes the file it was started from (${name}, users ${users}, #3194)`, {
      timeout: 120_000,
    }, async (t) => {
      const kernel = await createNodeKernel({ users, ...options });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-coreutils', 'wasix-python');
      await program(kernel, 'look', LOOK);
      if (users === 'enforce') await kernel.users.add({ name: 'cone' });
      const as = { cwd: '/', ...(users === 'enforce' && { user: 'cone' }) };
      const linked = await kernel.run(['ln', '-s', '/proc/self/exe', '/tmp/exe'], as);
      assert.equal(linked.status, 0, linked.stderr);
      const same = Array(8).fill('true').join(' ');
      const own = await kernel.run(['look'], as);
      assert.equal(own.stdout, same, own.stderr);
      const python = '/node_modules/@ai-ecoverse/wasix-python/bin/python.wasm';
      const { size } = await stat(new URL(`../..${python}`, import.meta.url));
      const other = await kernel.run(['python3', '-c', OTHER, python], { cwd: '/' });
      assert.equal(other.stdout, `${same} ${size}\n${same} ENOENT\n`, other.stderr);
    });
