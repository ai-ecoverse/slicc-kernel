import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const SPAWN = `export default async (ctx) => {
  try {
    const child = await ctx.spawn({ argv: ctx.argv.slice(1) });
    await child.wait();
  } catch (err) {
    await ctx.write(1, err.code + '\\n');
  }
}`;
const PYTHON = `import errno, subprocess, sys
try: print(subprocess.run(sys.argv[1:], capture_output=True, text=True).stdout, end='')
except OSError as err: print(errno.errorcode[err.errno])`;
const FILES = {
  inner: 'echo "inner: $0 $*"\n',
  empty: '',
  env: '#!/usr/bin/env inner\n',
  words: '#!/usr/bin/env -S A=1 inner x\n',
  path: '#!/usr/bin/env /opt/t/inner\n',
  nothing: '#!/usr/bin/env empty\n',
  outer: '#!/opt/t/env\n',
  direct: '#!/opt/t/inner\necho "direct: $*"\n',
  deeper: '#!/opt/t/direct\necho "deeper: $*"\n',
  lost: '#!/opt/t/nowhere\n',
  shut: '#!/opt/t/closed\n',
};
const RUNS = {
  env: 'inner: /opt/t/inner /opt/t/env a\n',
  words: 'inner: /opt/t/inner x /opt/t/words a\n',
  path: 'inner: /opt/t/inner /opt/t/path a\n',
  outer: 'inner: /opt/t/inner /opt/t/env /opt/t/outer a\n',
  nothing: '',
};

for (const { name, options, js, skip } of HOSTS)
  for (const users of ['off', 'enforce']) {
    const row = (title, run) =>
      test(`${title} (${name}, users ${users}, #3189)`, { timeout: 120_000, skip }, run);
    const as = {
      cwd: '/',
      env: { PATH: '/usr/bin:/opt/t' },
      ...(users === 'enforce' && { user: 'cone' }),
    };
    const boot = async (t, more = {}) => {
      const kernel = await createNodeKernel({ users, ...options, ...more });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
      if (js) await program(kernel, 'jsspawn', SPAWN);
      if (users === 'enforce') await kernel.users.add({ name: 'cone', groups: ['sudo'] });
      for (const [file, text] of Object.entries(FILES))
        await kernel.writeFile(`/opt/t/${file}`, text, { mode: 0o755 });
      await kernel.writeFile('/opt/t/closed', FILES.inner, { mode: 0o644 });
      return kernel;
    };
    const spawned = async (kernel, path) => {
      const got = [(await kernel.run(['python3', '-c', PYTHON, path, 'a'], as)).stdout];
      if (js) got.push((await kernel.run(['jsspawn', path, 'a'], as)).stdout);
      return got;
    };
    const each = (text) => (js ? [text, text] : [text]);
    const bash = (kernel, line) => kernel.run(['bash', '-c', line], as);

    row('#!/usr/bin/env gives a script without #! to /bin/sh', async (t) => {
      const kernel = await boot(t);
      for (const [file, stdout] of Object.entries(RUNS)) {
        const path = `/opt/t/${file}`;
        const ran = { status: 0, stdout, stderr: '' };
        assert.deepEqual(await kernel.run([path, 'a'], as), ran, file);
        assert.deepEqual(await bash(kernel, `${path} a`), ran, file);
        assert.deepEqual(await spawned(kernel, path), each(stdout), file);
      }
    });

    row(
      'a script without #! as the interpreter is ENOEXEC, and bash runs the script',
      async (t) => {
        const kernel = await boot(t);
        for (const [path, stdout] of [
          ['/opt/t/inner', 'inner: /opt/t/inner a\n'],
          ['/opt/t/direct', 'direct: a\n'],
          ['/opt/t/deeper', 'deeper: a\n'],
        ]) {
          assert.deepEqual(await spawned(kernel, path), each('ENOEXEC\n'), path);
          assert.deepEqual(
            await bash(kernel, `${path} a`),
            { status: 0, stdout, stderr: '' },
            path
          );
        }
        assert.deepEqual(await spawned(kernel, '/opt/t/lost'), each('ENOENT\n'));
        if (users === 'enforce')
          assert.deepEqual(await spawned(kernel, '/opt/t/shut'), each('EACCES\n'));
      }
    );

    row('a start from the page says Exec format error', async (t) => {
      const kernel = await boot(t);
      const client = await attachKernel(await kernel.connect(), { locks: null });
      t.after(() => client.close());
      for (const path of ['/opt/t/inner', '/opt/t/direct', '/opt/t/empty']) {
        const refused = await kernel.run([path], as);
        const stderr = `${path}: Exec format error\n`;
        assert.deepEqual(refused, { status: 126, stdout: '', stderr });
        await assert.rejects(client.run([path], { cwd: '/' }), { code: 'ENOEXEC' }, path);
        for (const by of [kernel, client])
          await assert.rejects(by.openTerminal([path], { cwd: '/' }), /Exec format error/, path);
      }
      assert.equal((await kernel.run(['/opt/t/nowhere'], as)).status, 127);
      await assert.rejects(client.run(['/opt/t/nowhere'], { cwd: '/' }), { code: 'ENOENT' });
    });

    if (users === 'off' || !js) continue;

    row('sudo binds the script that env gives to /bin/sh to its bytes', async (t) => {
      const box = {};
      const asked = [];
      const kernel = await boot(t, {
        approve: async (req) => {
          asked.push(req);
          await box.change?.();
          return 'once';
        },
      });
      const own = '/home/cone/plain';
      const write = async () => {
        await kernel.writeFile(own, 'echo "own: $*"\n', { mode: 0o755 });
        const made = await kernel.run(['chown', 'cone', own], { cwd: '/' });
        assert.equal(made.status, 0, made.stderr);
      };
      await write();
      await kernel.writeFile('/opt/t/sudo', `#!/usr/bin/env ${own}\n`, { mode: 0o755 });
      const ran = await bash(kernel, 'sudo /opt/t/sudo a');
      assert.deepEqual([ran.status, ran.stdout], [0, 'own: /opt/t/sudo a\n'], ran.stderr);
      assert.deepEqual(
        asked[0].userWritable.map(({ path }) => path),
        [own]
      );
      box.change = () => kernel.writeFile(own, 'echo changed\n');
      const refused = await bash(kernel, 'sudo /opt/t/sudo a');
      assert.deepEqual([refused.status, refused.stdout], [1, '']);
      assert.match(refused.stderr, /changed since it was approved/);
    });
  }
