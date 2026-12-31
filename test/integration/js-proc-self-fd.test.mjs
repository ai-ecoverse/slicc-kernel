import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const LOOK = `export default async (ctx) => {
  const { fs, sync } = ctx;
  const text = (bytes) => new TextDecoder().decode(bytes);
  const shown = (got) =>
    got instanceof Uint8Array ? text(got) : got?.mode === undefined ? got : got.mode.toString(8);
  const out = {};
  for (const path of ctx.argv.slice(1).map((arg) => arg.replace('PID', ctx.pid))) {
    const said = (out[path.replace(ctx.pid, 'PID')] = {});
    for (const op of ['readlink', 'lstat', 'stat', 'exists', 'readdir', 'readFile']) {
      const got = await fs[op](path).then(shown, (err) => err.code);
      let same;
      try {
        same = shown(sync.fs[op](path));
      } catch (err) {
        same = err.code;
      }
      said[op] = JSON.stringify(got) === JSON.stringify(same) ? got : [got, same];
    }
  }
  await ctx.write(2, new TextEncoder().encode(JSON.stringify(out)));
}`;
const WRITE = `export default async (ctx) => {
  await ctx.fs.writeFile('/proc/self/fd/1', 'one ');
  ctx.sync.fs.writeFile('/proc/self/fd/1', 'two ');
  await ctx.fs.writeFile('/tmp/out', 'three');
}`;
const FILE = {
  readlink: '/tmp/input',
  lstat: '120777',
  stat: '100640',
  exists: true,
  readdir: 'ENOTDIR',
  readFile: 'hello',
};
const FOLDER = {
  readlink: 'EINVAL',
  lstat: '40500',
  stat: '40500',
  exists: true,
  readdir: ['0', '1', '2'],
  readFile: 'EISDIR',
};
const NOTHING = {
  readlink: 'ENOENT',
  lstat: 'ENOENT',
  stat: 'ENOENT',
  exists: false,
  readdir: 'ENOENT',
  readFile: 'ENOENT',
};

for (const { name, options } of HOSTS.filter(({ js }) => js))
  for (const users of ['off', 'enforce']) {
    const boot = async (t) => {
      const kernel = await createNodeKernel({ users, ...options });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils');
      await program(kernel, 'look', LOOK);
      await program(kernel, 'write', WRITE);
      if (users === 'enforce') await kernel.users.add({ name: 'cone' });
      const as = { cwd: '/', ...(users === 'enforce' && { user: 'cone' }) };
      return (line) => kernel.run(['bash', '-c', line], as);
    };
    const row = (title, run) =>
      test(`${title} (${name}, users ${users}, #3186)`, { timeout: 120_000 }, run);

    row('a JS program finds its open files in /proc/self/fd', async (t) => {
      const bash = await boot(t);
      const made = await bash(
        'printf hello > /tmp/input; chmod 640 /tmp/input; ln -s /proc/self/fd/0 /tmp/link'
      );
      assert.equal(made.status, 0, made.stderr);
      const look = async (...paths) => {
        const { stderr } = await bash(`look ${paths.join(' ')} < /tmp/input`);
        return JSON.parse(stderr);
      };
      const own = await look('/proc/self/fd/0', '/proc/PID/fd/0', '/dev/fd/0', '/dev/stdin');
      assert.deepEqual(own['/proc/self/fd/0'], FILE);
      assert.deepEqual(own['/proc/PID/fd/0'], FILE);
      assert.deepEqual(own['/dev/fd/0'], FILE);
      assert.deepEqual(own['/dev/stdin'], { ...FILE, readlink: '/proc/self/fd/0' });
      const { '/tmp/link': link } = await look('/tmp/link');
      assert.deepEqual(link, { ...FILE, readlink: '/proc/self/fd/0' });
      const rest = await look('/proc/self/fd', '/proc/PID/fd', '/proc/self/fd/99', '/proc/1/fd/0');
      assert.deepEqual(rest['/proc/self/fd'], FOLDER);
      assert.deepEqual(rest['/proc/PID/fd'], FOLDER);
      assert.deepEqual(rest['/proc/self/fd/99'], NOTHING);
      assert.equal(rest['/proc/1/fd/0'].exists, false);
      const { '/proc/self': self } = await look('/proc/self');
      assert.ok(self.readdir.includes('fd'));
    });

    row('readlink of /proc/self/fd/0 names a device and a pipe', async (t) => {
      const bash = await boot(t);
      for (const [line, target] of [
        ['look /proc/self/fd/0 < /dev/null', /^\/dev\/null$/],
        ['echo | look /proc/self/fd/0', /^pipe:\[\d+\]$/],
      ]) {
        const { stderr } = await bash(line);
        assert.match(JSON.parse(stderr)['/proc/self/fd/0'].readlink, target);
      }
    });

    row('writeFile of /proc/self/fd/1 writes to stdout, through a link too', async (t) => {
      const bash = await boot(t);
      const { stdout, stderr } = await bash('ln -s /proc/self/fd/1 /tmp/out; write | cat');
      assert.deepEqual([stdout, stderr], ['one two three', '']);
    });
  }
