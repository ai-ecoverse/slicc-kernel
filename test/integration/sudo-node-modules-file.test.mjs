import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install } from './packages.mjs';

const WASM = new URL('fixtures/exetest/bin/exetest.wasm', import.meta.url);
const SCRIPT = '#!/usr/bin/bash\necho "ran $*"\n';
const PROGRAMS = [
  '/proj/node_modules/.bin/tool',
  '/proj/node_modules/tool',
  '/proj/node_modules/pkg/bin/tool',
  '/node_modules/.bin/tool',
  '/node_modules/tool',
  '/node_modules/pkg/tool',
];
const SCRIPTS = ['/proj/node_modules/.bin/script', '/node_modules/.bin/script'];

for (const { name, options } of HOSTS.filter(({ js }) => js)) {
  const boot = async (t) => {
    const asked = [];
    const box = { approve: () => 'once' };
    const kernel = await createNodeKernel({
      users: 'enforce',
      ...options,
      approve: (req) => {
        asked.push(req);
        return box.approve(req);
      },
    });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash', 'wasm-coreutils');
    await kernel.users.add({ name: 'cone', groups: ['sudo'] });
    const wasm = await readFile(WASM);
    for (const path of PROGRAMS) await kernel.writeFile(path, wasm, { mode: 0o755 });
    for (const path of SCRIPTS) await kernel.writeFile(path, SCRIPT, { mode: 0o755 });
    const own = 'chown -R cone /proj; chmod -R a+rX /proj /node_modules';
    const made = await kernel.run(['bash', '-c', own], { cwd: '/' });
    assert.equal(made.status, 0, made.stderr);
    const as = { cwd: '/', user: 'cone' };
    const sudo = (path) => kernel.run(['bash', '-c', `sudo ${path} x`], as);
    return { kernel, asked, box, sudo, as };
  };
  const row = (title, run) => test(`${title} (${name}, #3188)`, { timeout: 120_000 }, run);

  row('sudo runs a program file in node_modules that has no package.json', async (t) => {
    const { asked, sudo } = await boot(t);
    for (const path of PROGRAMS) {
      const { status, stdout, stderr } = await sudo(path);
      assert.deepEqual([status, stdout], [0, `exe=${path} argv0=${path}\n`], stderr);
      const bound = asked.at(-1).userWritable?.map((file) => file.path) ?? [];
      assert.deepEqual(bound, path.startsWith('/proj') ? [path] : []);
    }
    for (const path of SCRIPTS) {
      const { status, stdout, stderr } = await sudo(path);
      assert.deepEqual([status, stdout], [0, 'ran x\n'], stderr);
    }
  });

  row('the file stays bound to its bytes, and so does a package.json that is there', async (t) => {
    const { kernel, asked, box, sudo, as } = await boot(t);
    const client = await attachKernel(await kernel.connect(), { locks: null });
    t.after(() => client.close());
    const script = '/proj/node_modules/.bin/script';
    box.approve = async () => {
      await client.fs.writeFile(script, `${SCRIPT}echo changed\n`);
      return 'once';
    };
    const changed = await sudo(script);
    assert.deepEqual([changed.status, changed.stdout], [1, '']);
    assert.match(changed.stderr, /changed since it was approved/);

    const manifest = '/proj/node_modules/pkg/package.json';
    const program = '/proj/node_modules/pkg/bin/tool';
    await kernel.writeFile(manifest, '{"name":"pkg"}');
    const owned = await kernel.run(['chown', 'cone', manifest], { cwd: '/' });
    assert.equal(owned.status, 0, owned.stderr);
    box.approve = async () => {
      await client.fs.writeFile(manifest, '{"name":"other"}');
      return 'once';
    };
    const other = await sudo(program);
    assert.deepEqual([other.status, other.stdout], [1, '']);
    assert.match(other.stderr, /changed since it was approved/);
    const bound = asked.at(-1).userWritable.map((file) => file.path);
    assert.deepEqual(bound.sort(), [program, manifest].sort());

    const dangling = await kernel.run(['ln', '-sf', '/proj/none', manifest], as);
    assert.equal(dangling.status, 0, dangling.stderr);
    const n = asked.length;
    assert.equal((await sudo(program)).status, 1);
    assert.equal(asked.length, n);
  });

  row('a package.json that appears while the request waits is a change', async (t) => {
    const { kernel, box, sudo } = await boot(t);
    const client = await attachKernel(await kernel.connect(), { locks: null });
    t.after(() => client.close());
    box.approve = async () => {
      await client.fs.writeFile('/proj/node_modules/.bin/package.json', '{}');
      return 'once';
    };
    const { status, stdout, stderr } = await sudo(PROGRAMS[0]);
    assert.deepEqual([status, stdout], [1, '']);
    assert.match(stderr, /changed since it was approved/);
  });
}
