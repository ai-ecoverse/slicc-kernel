import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const READLINK = `export default async (ctx) => {
  const said = [];
  for (const path of ctx.argv.slice(1)) {
    said.push(await ctx.fs.readlink(path).catch((err) => err.code));
    try {
      said.push(ctx.sync.fs.readlink(path));
    } catch (err) {
      said.push(err.code);
    }
  }
  await ctx.write(1, said.join(' '));
}`;
const PYTHON = `import errno, os, sys
for path in sys.argv[1:]:
  try: print(os.readlink(path))
  except OSError as err: print(errno.errorcode[err.errno])`;
const LINES = {
  'realpath /usr/bin/echo /bin/echo /usr/bin/sudo': '/usr/bin/echo\n/bin/echo\n/usr/bin/sudo\n',
  'realpath -e /usr/bin/bash': '/usr/bin/bash\n',
  'readlink -f /usr/bin/echo': '/usr/bin/echo\n',
  'readlink -e /tmp/command': '/usr/bin/echo\n',
  'realpath /tmp/folder/echo': '/usr/bin/echo\n',
  'realpath /usr/bin/nope': '/usr/bin/nope\n',
  'cd /usr/bin; realpath echo ../bin/echo': '/usr/bin/echo\n/usr/bin/echo\n',
  'realpath /usr /bin /usr/bin': '/usr\n/bin\n/usr/bin\n',
};

for (const { name, options, js, skip } of HOSTS)
  for (const users of ['off', 'enforce'])
    test(`a command in /usr/bin is a file and no link for readlink, so realpath finds it (${name}, users ${users}, #3185)`, {
      timeout: 120_000,
      skip,
    }, async (t) => {
      const kernel = await createNodeKernel({ users, ...options });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
      if (js) await program(kernel, 'links', READLINK);
      if (users === 'enforce') await kernel.users.add({ name: 'cone' });
      const as = { cwd: '/', ...(users === 'enforce' && { user: 'cone' }) };
      const bash = (line) => kernel.run(['bash', '-c', line], as);
      const made = await bash('ln -s /usr/bin/echo /tmp/command; ln -s /usr/bin /tmp/folder');
      assert.equal(made.status, 0, made.stderr);
      for (const [line, stdout] of Object.entries(LINES))
        assert.deepEqual(await bash(line), { status: 0, stdout, stderr: '' }, line);
      const missing = await bash('realpath -e /usr/bin/nope');
      assert.deepEqual([missing.status, missing.stdout], [1, '']);
      const paths = ['/usr/bin/echo', '/usr/bin', '/tmp/folder/echo', '/usr/bin/nope'];
      const codes = ['EINVAL', 'EINVAL', 'EINVAL', 'ENOENT'];
      const python = await kernel.run(['python3', '-c', PYTHON, ...paths], as);
      assert.deepEqual(python.stdout.trim().split('\n'), codes, python.stderr);
      if (js) {
        const { stdout } = await kernel.run(['links', ...paths], as);
        assert.equal(stdout, codes.flatMap((code) => [code, code]).join(' '));
      }
      const client = await attachKernel(await kernel.connect(), { locks: null });
      t.after(() => client.close());
      for (const [i, path] of paths.entries())
        await assert.rejects(client.fs.readlink(path), { code: codes[i] }, path);
    });
