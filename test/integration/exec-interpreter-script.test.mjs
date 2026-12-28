import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const SPAWN = `export default async (ctx) => {
  try {
    const child = await ctx.spawn({ argv: ctx.argv.slice(1) });
    await child.wait();
  } catch (err) {
    await ctx.write(1, err.code + '\\n');
  }
}`;
const INNER = '#!/usr/bin/bash\necho "$0: $*"\n';
const SCRIPTS = {
  inner: INNER,
  outer: '#!/opt/t/inner x\n',
  relative: '#!t/inner x\n',
  split: '#!/usr/bin/env -S /opt/t/inner x y\n',
  linked: '#!/opt/t/link x\n',
  one: '#!/opt/t/inner 1\n',
  two: '#!/opt/t/one 2\n',
  three: '#!/opt/t/two 3\n',
  four: '#!/opt/t/three 4\n',
  five: '#!/opt/t/four 5\n',
  self: '#!/opt/t/self\n',
  lost: '#!/opt/t/nowhere\n',
  nowhere: '#!/nope\n',
  shut: '#!/opt/t/closed\n',
};
const RUNS = {
  outer: '/opt/t/inner: x /opt/t/outer a\n',
  relative: 't/inner: x /opt/t/relative a\n',
  split: '/opt/t/inner: x y /opt/t/split a\n',
  linked: '/opt/t/link: x /opt/t/linked a\n',
  four: '/opt/t/inner: 1 /opt/t/one 2 /opt/t/two 3 /opt/t/three 4 /opt/t/four a\n',
};
const PYTHON = `import errno, subprocess, sys
try: print(subprocess.run(sys.argv[1:], capture_output=True, text=True).stdout, end='')
except OSError as err: print(errno.errorcode[err.errno])`;

for (const { name, options, js, skip } of HOSTS)
  for (const users of ['off', 'enforce']) {
    const booted = async (t, more = {}) => {
      const kernel = await createNodeKernel({ users, ...options, ...more });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
      if (js) await program(kernel, 'jsspawn', SPAWN);
      if (users === 'enforce') await kernel.users.add({ name: 'eve', groups: ['sudo'] });
      for (const [file, text] of Object.entries(SCRIPTS))
        await kernel.writeFile(`/opt/t/${file}`, text, { mode: 0o755 });
      await kernel.writeFile('/opt/t/closed', INNER, { mode: 0o644 });
      const made = await kernel.run(['bash', '-c', 'ln -s inner /opt/t/link'], { cwd: '/' });
      assert.equal(made.status, 0, made.stderr);
      return kernel;
    };
    const as = { cwd: '/opt', ...(users === 'enforce' && { user: 'eve' }) };
    const row = (title, run) =>
      test(`${title} (${name}, users ${users}, #3009)`, { timeout: 120_000, skip }, run);
    const answers = async (kernel, file) => {
      const got = {};
      const spawners = { python: ['python3', '-c', PYTHON], ...(js && { js: ['jsspawn'] }) };
      for (const [by, argv] of Object.entries(spawners))
        got[by] = (await kernel.run([...argv, file, 'a'], as)).stdout;
      return got;
    };
    const both = (text) => ({ python: text, ...(js && { js: text }) });

    row('a script runs whose interpreter is a script, up to four levels deep', async (t) => {
      const kernel = await booted(t);
      for (const [file, stdout] of Object.entries(RUNS)) {
        const path = `/opt/t/${file}`;
        for (const argv of [
          [path, 'a'],
          ['bash', '-c', `${path} a`],
        ])
          assert.deepEqual(await kernel.run(argv, as), { status: 0, stdout, stderr: '' }, path);
        assert.deepEqual(await answers(kernel, path), both(stdout), path);
      }
    });

    row('a fifth level, and a script that names itself, are ELOOP', async (t) => {
      const kernel = await booted(t);
      for (const path of ['/opt/t/five', '/opt/t/self']) {
        await assert.rejects(kernel.run([path, 'a'], as), { code: 'ELOOP' }, path);
        assert.equal((await kernel.run(['bash', '-c', `${path} a`], as)).status, 126, path);
        assert.deepEqual(await answers(kernel, path), both('ELOOP\n'), path);
      }
    });

    row('a missing interpreter at the end of the chain is ENOENT', async (t) => {
      const kernel = await booted(t);
      assert.equal((await kernel.run(['/opt/t/lost'], as)).status, 127);
      assert.deepEqual(await answers(kernel, '/opt/t/lost'), both('ENOENT\n'));
    });

    if (users === 'off') continue;

    row('an interpreter script the user may not run is EACCES', async (t) => {
      const kernel = await booted(t);
      await assert.rejects(kernel.run(['/opt/t/shut'], as), { code: 'EACCES' });
      assert.deepEqual(await answers(kernel, '/opt/t/shut'), both('EACCES\n'));
    });

    if (!js) continue;

    row('sudo binds every script of the chain to its bytes', async (t) => {
      const asked = [];
      let changed;
      const kernel = await booted(t, {
        approve: async (req) => {
          asked.push(req);
          if (changed) await kernel.writeFile(changed, `${INNER}echo changed\n`);
          return 'once';
        },
      });
      const home = '/home/eve';
      const own = { inner: INNER, middle: `#!${home}/inner m\n`, outer: `#!${home}/middle o\n` };
      const paths = Object.keys(own).map((file) => `${home}/${file}`);
      const write = async () => {
        for (const [file, text] of Object.entries(own))
          await kernel.writeFile(`${home}/${file}`, text, { mode: 0o755 });
        const args = ['chown', 'eve', ...paths];
        assert.equal((await kernel.run(args, { cwd: '/' })).status, 0);
      };
      await write();
      const run = () => kernel.run(['sudo', `${home}/outer`, 'a'], as);
      const { status, stdout, stderr } = await run();
      assert.deepEqual([status, stderr], [0, '']);
      assert.match(
        stdout,
        /^(\/dev\/fd\/\d+): m (?!\1)(\/dev\/fd\/\d+) o (?!\1|\2)\/dev\/fd\/\d+ a\n$/
      );
      for (const path of paths) assert.ok(JSON.stringify(asked[0]).includes(`"${path}"`), path);
      for (changed of paths) {
        await write();
        const refused = await run();
        assert.deepEqual([refused.status, refused.stdout], [1, ''], changed);
        assert.match(refused.stderr, /changed since it was approved/, changed);
      }
      assert.equal(asked.length, 1 + paths.length);
      const rooted = await kernel.run(['sudo', '/opt/t/outer', 'a'], as);
      assert.equal(rooted.stdout, RUNS.outer, rooted.stderr);
    });
  }
