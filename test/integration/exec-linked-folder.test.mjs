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
const OWN = '.local/share/pnpm/global/5/g1/node_modules/own-tool';
const SETUP = `mkdir -p /opt/t /opt/shut /srv/a
ln -s /usr/bin /opt/t/dir
ln -s /bin /opt/t/bin
ln -s /usr /opt/t/usr
ln -s ../../usr/bin /opt/t/relative
ln -s /srv/../usr/bin /opt/t/dots
ln -s /usr/bin/../bin /opt/t/within
ln -s dir /opt/t/again
ln -s dir/echo /opt/t/echo
ln -s /usr/bin /opt/shut/dir
chmod 700 /opt/shut
printf '#!/opt/t/dir/echo\\n' > /opt/t/script
printf '#!/opt/t/dir/bash\\necho "$0 $*"\\n' > /opt/t/inbash
printf '#!/usr/bin/bash\\necho plain $1\\n' > /srv/a/plain
chmod 755 /opt/t/script /opt/t/inbash /srv/a/plain
ln -s /srv/a /opt/t/a
i=0; to=/usr/bin
while [ $i -lt 41 ]; do ln -s $to /srv/l$i; to=/srv/l$i; i=$((i + 1)); done`;
const python = (file) =>
  `import subprocess; print(subprocess.run(['${file}', 'y'], capture_output=True, text=True).stdout, end='')`;

const FOLDERS = ['dir', 'bin', 'usr/bin', 'relative', 'dots', 'within', 'again', 'dir/../bin'];
const FILES = [...FOLDERS.map((folder) => `/opt/t/${folder}/echo`), '/opt/t/echo', '/srv/l39/echo'];

for (const { name, options, js, skip } of HOSTS)
  for (const users of ['off', 'enforce']) {
    const booted = async (t) => {
      const kernel = await createNodeKernel({ users, ...options });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
      if (js) await program(kernel, 'jsspawn', SPAWN);
      if (users === 'enforce') await kernel.users.add({ name: 'eve' });
      const made = await kernel.run(['bash', '-c', SETUP], { cwd: '/' });
      assert.equal(made.status, 0, made.stderr);
      return kernel;
    };
    const as = { cwd: '/opt', ...(users === 'enforce' && { user: 'eve' }) };
    const row = (title, run) =>
      test(`${title} (${name}, users ${users}, #3011)`, { timeout: 120_000, skip }, run);
    const all = async (kernel, calls) => {
      const got = [];
      for (const [argv] of calls) {
        const { status, stdout, stderr } = await kernel.run(argv, as);
        got.push([argv, stdout, status, stderr]);
      }
      assert.deepEqual(
        got,
        calls.map(([argv, stdout]) => [argv, stdout, 0, ''])
      );
    };

    row('a command runs through a symlink to its folder', async (t) => {
      const kernel = await booted(t);
      const calls = [];
      for (const file of FILES) {
        calls.push([[file, 'y'], 'y\n'], [['bash', '-c', `${file} y`], 'y\n']);
        calls.push([['python3', '-c', python(file)], 'y\n']);
        if (js) calls.push([['jsspawn', file, 'y'], 'y\n']);
      }
      calls.push(
        [['t/dir/echo', 'y'], 'y\n'],
        [['bash', '-c', 'cd t && dir/echo y'], 'y\n'],
        [['bash', '-c', 'PATH=/opt/t/dir; env echo y'], 'y\n'],
        [['/opt/t/script', 'y'], '/opt/t/script y\n'],
        [['bash', '-c', '/opt/t/script y'], '/opt/t/script y\n'],
        [['/opt/t/inbash', 'y'], '/opt/t/inbash y\n'],
        [['/opt/t/dir/bash', '-c', 'echo $0'], 'bash\n']
      );
      await all(kernel, calls);
    });

    row('a command is seen and read through a symlink to its folder', async (t) => {
      const kernel = await booted(t);
      await kernel.writeFile(
        '/node_modules/tool/package.json',
        JSON.stringify({ name: 'tool', slicc: { commands: { tool: { script: 'tool.sh' } } } })
      );
      await kernel.writeFile('/node_modules/tool/tool.sh', 'tool', { mode: 0o755 });
      await all(
        kernel,
        FOLDERS.map((folder) => [
          [
            'bash',
            '-c',
            'cd $0; test -x echo; stat -Lc %F $0 $0/tool; cat $0/tool',
            `/opt/t/${folder}`,
          ],
          'directory\nregular file\ntool',
        ])
      );
    });

    row('a command runs through a link to its folder that crosses a mount', async (t) => {
      const kernel = await booted(t);
      await kernel.run(['mkdir', '/mnt'], { cwd: '/' });
      await kernel.mount({ type: 'tmpfs', source: 'none', target: '/mnt' });
      const links =
        'chmod 755 /mnt; ln -s /usr/bin /mnt/dir; ln -s /opt/t/dir /mnt/two; ln -s /mnt/dir /opt/t/mnt';
      const made = await kernel.run(['bash', '-c', links], { cwd: '/' });
      assert.equal(made.status, 0, made.stderr);
      const calls = [];
      for (const folder of ['/mnt/dir', '/mnt/two', '/opt/t/mnt'])
        calls.push(
          [[`${folder}/echo`, 'y'], 'y\n'],
          [['bash', '-c', `${folder}/echo y`], 'y\n'],
          [['bash', '-c', `PATH=${folder}; env echo y`], 'y\n']
        );
      await all(kernel, calls);
    });

    row('a script of its own runs through a symlink to its folder', async (t) => {
      const kernel = await booted(t);
      const listed = '#!/usr/bin/bash\necho listed\n';
      await kernel.writeFile('/usr/bin/unlisted', listed, { mode: 0o755 });
      await all(kernel, [
        [['/opt/t/a/plain', 'y'], 'plain y\n'],
        [['bash', '-c', '/opt/t/dir/unlisted'], 'listed\n'],
      ]);
    });

    row('a missing name, and one link too many, fail through a linked folder', async (t) => {
      const kernel = await booted(t);
      const missing = await kernel.run(['/opt/t/dir/nosuch'], as);
      assert.deepEqual(missing, {
        status: 127,
        stdout: '',
        stderr: '/opt/t/dir/nosuch: command not found\n',
      });
      await assert.rejects(kernel.run(['/srv/l40/echo', 'y'], as), { code: 'ELOOP' });
    });

    if (users === 'off') continue;

    row("a user's own command runs through a symlink to its folder", async (t) => {
      const kernel = await booted(t);
      const commands = { ownscript: { script: 'tool.sh' }, owntool: { module: 'tool.mjs' } };
      const slicc = { abi: 'js', commands };
      const own = `/home/eve/${OWN}`;
      await kernel.writeFile(`${own}/package.json`, JSON.stringify({ name: 'own-tool', slicc }));
      await kernel.writeFile(
        `${own}/tool.mjs`,
        "export default async (ctx) => { await ctx.write(1, 'own ran\\n'); }"
      );
      await kernel.writeFile(`${own}/tool.sh`, '#!/usr/bin/bash\necho own ran\n', { mode: 0o755 });
      const made = await kernel.run(
        ['bash', '-c', 'ln -s ~/.local/share/pnpm/bin /home/eve/mybin'],
        as
      );
      assert.equal(made.status, 0, made.stderr);
      const calls = [];
      for (const name of js ? ['ownscript', 'owntool'] : ['ownscript']) {
        const file = `/home/eve/mybin/${name}`;
        calls.push([[file], 'own ran\n'], [['bash', '-c', file], 'own ran\n']);
        calls.push([['python3', '-c', python(file)], 'own ran\n']);
        if (js) calls.push([['jsspawn', file], 'own ran\n']);
      }
      await all(kernel, calls);
    });

    row('a linked folder the user may not search refuses the command', async (t) => {
      const kernel = await booted(t);
      await assert.rejects(kernel.run(['/opt/shut/dir/echo', 'y'], as), { code: 'EACCES' });
      const shell = await kernel.run(['bash', '-c', '/opt/shut/dir/echo y'], as);
      assert.equal(shell.status, 126, shell.stderr);
      assert.match(shell.stderr, /Permission denied/);
    });

    if (!js) continue;

    row('sudo runs a command and a script through a linked folder', async (t) => {
      const kernel = await booted(t);
      const rule = 'eve ALL=(ALL) NOPASSWD: ALL\n';
      await kernel.writeFile('/etc/sudoers.d/eve', rule, { mode: 0o440 });
      await all(kernel, [
        [['sudo', '/opt/t/inbash', 'y'], '/opt/t/inbash y\n'],
        [['sudo', '/opt/t/dir/echo', 'y'], 'y\n'],
      ]);
    });
  }
