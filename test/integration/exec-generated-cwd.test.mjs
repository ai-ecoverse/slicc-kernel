import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const SPAWN = `export default async (ctx) => {
  const [, cwd, file] = ctx.argv;
  try {
    const child = await ctx.spawn({ argv: [file, 'y'], cwd });
    await child.wait();
  } catch (err) {
    await ctx.write(1, err.code + '\\n');
  }
}`;
const PYTHON = "import subprocess; subprocess.run(['./echo', 'y'], cwd='/usr/bin')";

const PYTHON_FD = `import ctypes as c, os
lib = c.CDLL(None)
actions, pid = c.create_string_buffer(256), c.c_int()
lib.posix_spawn_file_actions_init(actions)
lib.posix_spawn_file_actions_addfchdir_np(actions, os.open('/usr/bin', os.O_RDONLY))
argv = (c.c_char_p * 3)(b'./echo', b'y', None)
err = lib.posix_spawn(c.byref(pid), b'./echo', actions, None, argv, None)
assert err == 0, os.strerror(err)
os.waitpid(pid.value, 0)`;

const WAITING = `cd /usr/bin; ./echo y; >/tmp/ready
while ! test -e /tmp/go; do sleep 0.05; done
readlink /proc/$$/cwd; ./echo z; stat -c %i .; /bin/pwd`;
const WAITING_FD = `import ctypes, os, subprocess, time
fd = b'/proc/self/fd/%d' % os.open('/usr/bin', os.O_RDONLY)
assert ctypes.CDLL(None).__wasi_chdir(fd, len(fd)) == 0
print(subprocess.run(['./echo', 'y'], capture_output=True, text=True).stdout, end='')
open('/tmp/ready', 'w').close()
while not os.path.exists('/tmp/go'): time.sleep(0.05)
print(os.readlink('/proc/self/cwd'))
print(subprocess.run(['./echo', 'z'], capture_output=True, text=True).stdout, end='')
print(os.stat('.').st_ino)
print(os.getcwd())`;
const APPEAR = {
  'the kernel writes into it': (kernel) => kernel.writeFile('/usr/bin/mine', ''),
  'a folder is renamed to it': (kernel) =>
    kernel.run(
      ['python3', '-c', "import os; os.mkdir('/tmp/new'); os.rename('/tmp/new', '/usr/bin')"],
      { cwd: '/' }
    ),
};

const COMMANDS = [
  'cd /usr/bin && ./echo y',
  'cd /usr/bin && ../bin/echo y',
  'cd /usr/bin && PATH=. && env echo y',
  'cd /bin && ./echo y',
  'cd /srv/link && ./echo y',
  'cd /usr/bin && (cd .. && bin/echo y)',
  'cd /usr/bin && /proc/self/cwd/echo y',
  'env -C /usr/bin ./echo y',
];

const until = async (ready) => {
  while (!(await ready())) await new Promise((resolve) => setTimeout(resolve, 50));
};

for (const { name, options, js, skip } of HOSTS)
  for (const users of ['off', 'enforce']) {
    const booted = async (t) => {
      const kernel = await createNodeKernel({ users, ...options });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
      if (js) await program(kernel, 'jsspawn', SPAWN);
      if (users === 'enforce') await kernel.users.add({ name: 'eve' });
      const made = await kernel.run(
        ['bash', '-c', 'mkdir -p /srv /tmp && chmod 1777 /tmp && ln -s /usr/bin /srv/link'],
        {
          cwd: '/',
        }
      );
      assert.equal(made.status, 0, made.stderr);
      return kernel;
    };
    const row = (title, run) =>
      test(`${title} (${name}, users ${users}, #3012)`, { timeout: 120_000, skip }, run);

    row('a relative command runs in the /usr/bin the kernel makes', async (t) => {
      const kernel = await booted(t);
      const as = { cwd: '/', ...(users === 'enforce' && { user: 'eve' }) };
      const calls = COMMANDS.map((script) => ['bash', '-c', script]);
      if (js)
        for (const [cwd, file] of [
          ['/usr/bin', './echo'],
          ['/usr/bin', '../bin/echo'],
          ['/bin', './echo'],
        ])
          calls.push(['jsspawn', cwd, file]);
      calls.push(['python3', '-c', PYTHON], ['python3', '-c', PYTHON_FD]);
      const got = [];
      for (const argv of calls) {
        const { status, stdout, stderr } = await kernel.run(argv, as);
        got.push([argv.join(' '), status, stdout, stderr]);
      }
      assert.deepEqual(
        got,
        calls.map((argv) => [argv.join(' '), 0, 'y\n', ''])
      );
    });

    for (const [how, appear] of Object.entries(APPEAR))
      row(`a program in the /usr/bin the kernel makes stays there when ${how}`, async (t) => {
        for (const argv of [
          ['bash', '-c', WAITING],
          ['python3', '-c', WAITING_FD],
        ]) {
          const kernel = await booted(t);
          const waiting = kernel.run(argv, { cwd: '/' });
          const ready = () =>
            kernel.readFile('/tmp/ready').then(
              () => true,
              () => false
            );
          await Promise.race([until(ready), waiting]);
          await appear(kernel);
          const { stdout } = await kernel.run(['stat', '-c', '%i', '/usr/bin'], { cwd: '/' });
          await kernel.writeFile('/tmp/go', '');
          assert.deepEqual(
            await waiting,
            { status: 0, stdout: `y\n/usr/bin\nz\n${stdout}/usr/bin\n`, stderr: '' },
            argv[0]
          );
        }
      });
  }
