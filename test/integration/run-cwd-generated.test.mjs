import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const JS = `export default async (ctx) => {
  await ctx.write(1, ctx.cwd + ' ' + (await ctx.fs.readdir('.')).includes('status'));
}`;
const PYTHON = "import os; print(os.getcwd(), 'status' in os.listdir('.'))";

for (const { name, options, js, skip } of HOSTS)
  test(`a program starts in a folder of /proc, /sys or /dev the kernel makes (${name}, #2989)`, {
    timeout: 120_000,
    skip,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasi-ripgrep', 'wasix-python');
    if (js) await program(kernel, 'jslook', JS);
    for (const user of ['cone', 'eve']) await kernel.users.add({ name: user });
    const holder = await attachKernel(await kernel.connect({ user: 'cone' }));
    t.after(() => holder.close());
    const work = '/home/cone/work';
    await holder.fs.mkdir(work);
    const sleeper = await holder.spawn(['sleep', '100'], { cwd: work });
    const at = `/proc/${sleeper.pid}`;
    const client = async (options) => {
      const made = await attachKernel(await kernel.connect(options));
      t.after(() => made.close());
      return made;
    };
    const eve = await client({ user: 'eve' });
    const limited = await client({ user: 'cone', folders: ['/usr', '/bin', '/node_modules'] });
    const all = [kernel, eve, holder, limited];
    for (const cwd of [
      '/proc',
      at,
      '/sys',
      '/sys/class/tty',
      '/dev',
      '/dev/pts',
      '/proc/sys/kernel',
    ])
      for (const [i, from] of all.entries()) {
        if (from === eve && cwd === at) continue;
        const r = await from.run(['bash', '-c', '/bin/pwd'], { cwd });
        assert.deepEqual([r.status, r.stdout, r.stderr], [0, `${cwd}\n`, ''], `${cwd} ${i}`);
      }
    for (const from of all) {
      const own = await from.run(['bash', '-c', 'echo $$; /bin/pwd; cat comm; true'], {
        cwd: '/proc/self',
      });
      const pid = own.stdout.split('\n')[0];
      assert.deepEqual([own.stdout, own.stderr], [`${pid}\n/proc/${pid}\nbash\n`, '']);
      const python = await from.run(['python3', '-c', PYTHON], { cwd: '/proc/self' });
      assert.match(python.stdout, /^\/proc\/\d+ True\n$/, python.stderr);
      const listed = await from.run(['rg', '--files', '-g', 'comm'], { cwd: '/proc/self' });
      assert.equal(listed.stdout, 'comm\n', listed.stderr);
      if (js)
        assert.match(
          (await from.run(['jslook'], { cwd: '/proc/self' })).stdout,
          /^\/proc\/\d+ true$/
        );
    }
    await kernel.run(['ln', '-s', at, '/srv-link'], { cwd: '/' });
    for (const [cwd, want] of [
      ['/srv-link', at],
      [`${at}/cwd`, work],
    ]) {
      const r = await holder.run(['bash', '-c', '/bin/pwd'], { cwd });
      assert.deepEqual([r.stdout, r.stderr], [`${want}\n`, ''], cwd);
    }

    const code = (from, cwd, more) =>
      from.run(['bash', '-c', 'true'], { cwd, ...more }).then(
        () => 'started',
        (err) => err.code
      );
    for (const [from, cwd, want] of [
      [kernel, '/proc/999999', 'ENOENT'],
      [kernel, '/sys/none', 'ENOENT'],
      [kernel, '/dev/none', 'ENOENT'],
      [kernel, '/proc/version', 'ENOTDIR'],
      [eve, at, 'ENOENT'],
      [eve, `${at}/cwd`, 'ENOENT'],
      [limited, `${at}/cwd`, 'ENOENT'],
      [limited, `${at}/root/srv`, 'ENOENT'],
      [limited, `${at}/../../home`, 'ENOENT'],
    ])
      for (const cwdMissing of ['create', 'error'])
        assert.equal(await code(from, cwd, { cwdMissing }), want, `${cwd} ${cwdMissing}`);
    assert.equal(await code(kernel, '/srv/new/deep'), 'started');
    const made = await kernel.run(['ls', '/srv/new'], { cwd: '/' });
    assert.equal(made.stdout, 'deep\n');

    let shown = '';
    const terminal = await holder.openTerminal(['bash', '-c', '/bin/pwd'], {
      cwd: at,
      onData: (bytes) => {
        shown += new TextDecoder().decode(bytes);
      },
    });
    await terminal.exited;
    assert.equal(shown.trim(), at);
  });
