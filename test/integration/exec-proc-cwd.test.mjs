import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const SPAWN = `export default async (ctx) => {
  const [, cwd, ...argv] = ctx.argv;
  try {
    const child = await ctx.spawn({ argv, cwd });
    await child.wait();
  } catch (err) {
    await ctx.write(1, err.code + '\\n');
  }
}`;
const POSIX_SPAWN = `import ctypes as c, os, sys
how, cwd, file = sys.argv[1:]
lib = c.CDLL(None)
actions, pid = c.create_string_buffer(256), c.c_int()
lib.posix_spawn_file_actions_init(actions)
if how == 'fd': lib.posix_spawn_file_actions_addfchdir_np(actions, os.open(cwd, os.O_RDONLY))
else: lib.posix_spawn_file_actions_addchdir_np(actions, cwd.encode())
argv = (c.c_char_p * 3)(file.encode(), b'y', None)
err = lib.posix_spawn(c.byref(pid), file.encode(), actions, None, argv, None)
assert err == 0, os.strerror(err)
os.waitpid(pid.value, 0)`;
const TRY = `import os, subprocess, sys
def attempt(file):
    try: return subprocess.run([file, 'y'], capture_output=True, text=True).stdout.strip()
    except OSError as err: return type(err).__name__
`;
const ENDED = `${TRY}
child = subprocess.Popen(['sleep', '100'])
os.chdir('/proc/%d' % child.pid)
files = ['../../usr/bin/echo', 'root/usr/bin/echo', '../self/root/usr/bin/echo']
print([attempt(f) for f in files])
child.kill()
child.wait()
later = [subprocess.Popen(['true']) for _ in range(3)]
print([attempt(f) for f in files], child.pid in [p.pid for p in later])
for p in later: p.wait()
print(attempt('/usr/bin/echo'))`;
const DROPPED = `${TRY}
os.chdir(sys.argv[1])
os.setgroups([])
os.setgid(int(sys.argv[2]))
os.setuid(int(sys.argv[2]))
print([attempt(f) for f in ['../../usr/bin/echo', 'root/usr/bin/echo', 'cwd/run', '/usr/bin/echo']])`;

const FILE = '../../usr/bin/echo';
const FAILING = [
  `cd /proc/self && ${FILE} y`,
  'cd /proc/self && root/usr/bin/echo y',
  'cd /proc && PATH=../usr/bin && env echo y',
  'cd /proc && ../usr/bin/echo y',
  'cd /proc/sys/kernel && ../../../usr/bin/echo y',
  'cd /sys && ../usr/bin/echo y',
  'cd /sys/class/tty && ../../../usr/bin/echo y',
  `cd /dev/pts && ${FILE} y`,
  'cd /proc/self && (cd .. && ../usr/bin/echo y)',
  `env -C /proc/self ${FILE} y`,
  `cd /proc/self && env ${FILE} y`,
  'cd /proc/self && /opt/script y',
];
const WORKING = [
  'cd /dev && ../usr/bin/echo y',
  `cd /tmp && mkdir -p a && cd a && ${FILE} y`,
  'cd /sys && /usr/bin/echo y',
  `cd /proc/self && exec ${FILE} y`,
];

for (const { name, options, js, skip } of HOSTS)
  for (const users of ['off', 'enforce']) {
    const booted = async (t) => {
      const kernel = await createNodeKernel({ users, ...options });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
      if (js) await program(kernel, 'jsspawn', SPAWN);
      await kernel.writeFile('/opt/script', '#!../../usr/bin/bash\necho $1\n', { mode: 0o755 });
      if (users === 'enforce')
        for (const user of ['cone', 'eve']) await kernel.users.add({ name: user });
      return kernel;
    };
    const as = { cwd: '/', ...(users === 'enforce' && { user: 'cone' }) };
    const row = (title, run) =>
      test(`${title} (${name}, users ${users}, #3018)`, { timeout: 120_000, skip }, run);
    const all = async (kernel, calls) => {
      const got = [];
      for (const [argv, how] of calls) {
        const { status, stdout, stderr } = await kernel.run(argv, { ...as, ...how });
        got.push([argv.join(' '), status, stdout, stderr]);
      }
      assert.deepEqual(
        got,
        calls.map(([argv]) => [argv.join(' '), 0, 'y\n', ''])
      );
    };

    row('a relative command runs from a folder of /proc, /sys or /dev/pts', async (t) => {
      const kernel = await booted(t);
      const calls = FAILING.map((script) => [['bash', '-c', script]]);
      calls.push([
        [
          'python3',
          '-c',
          `import os, subprocess; os.chdir('/proc/self'); subprocess.run(['${FILE}', 'y'])`,
        ],
      ]);
      for (const cwd of ['/proc/self', '/sys/class', '/dev/pts']) {
        for (const how of ['fd', 'path'])
          calls.push([['python3', '-c', POSIX_SPAWN, how, cwd, FILE]]);
        if (js) calls.push([['jsspawn', cwd, FILE, 'y']]);
      }
      calls.push([['bash', '-c', `${FILE} y; true`], { cwd: '/proc/self' }]);
      await all(kernel, calls);
    });

    row('the calls that worked from such a folder still do', async (t) => {
      const kernel = await booted(t);
      await all(kernel, [
        ...WORKING.map((script) => [['bash', '-c', script]]),
        [[FILE, 'y'], { cwd: '/proc/self' }],
        [
          [
            'python3',
            '-c',
            `import subprocess; subprocess.run(['${FILE}', 'y'], cwd='/proc/self')`,
          ],
        ],
      ]);
    });

    row('the folder of a process that has ended starts nothing', async (t) => {
      const kernel = await booted(t);
      const { stdout, stderr } = await kernel.run(['python3', '-c', ENDED], as);
      const gone = "'FileNotFoundError'";
      assert.equal(stdout, `['y', 'y', 'y']\n[${gone}, ${gone}, ${gone}] False\ny\n`, stderr);
    });

    if (users === 'off') continue;

    row('such a folder gives a user no more than the absolute path', async (t) => {
      const kernel = await booted(t);
      const cone = await attachKernel(await kernel.connect({ user: 'cone' }));
      t.after(() => cone.close());
      const run = '#!/usr/bin/bash\necho ran\n';
      const setup =
        "mkdir work && printf '#!/usr/bin/bash\\necho ran\\n' > work/run && chmod 755 work/run && chmod 700 work";
      const made = await cone.run(['bash', '-c', setup], { cwd: '/home/cone' });
      assert.equal(made.status, 0, made.stderr);
      const { pid } = await cone.spawn(['sleep', '100'], { cwd: '/home/cone/work' });
      const own = await cone.run(['bash', '-c', `cd /proc/${pid} && cwd/run; true`]);
      assert.deepEqual([own.stdout, own.stderr], ['ran\n', '']);

      const uid = (await kernel.run(['id', '-u', 'eve'], { cwd: '/' })).stdout.trim();
      const dropped = await kernel.run(['python3', '-c', DROPPED, `/proc/${pid}`, uid], {
        cwd: '/',
      });
      const gone = "'FileNotFoundError'";
      assert.equal(dropped.stdout, `[${gone}, ${gone}, ${gone}, 'y']\n`, dropped.stderr);

      const eve = (script) => kernel.run(['bash', '-c', script], { cwd: '/', user: 'eve' });
      for (const file of ['../../home/cone/work/run', 'root/home/cone/work/run'])
        assert.deepEqual(
          [(await eve(`cd /proc/self && ${file}; echo $?`)).stdout],
          [(await eve('/home/cone/work/run; echo $?')).stdout],
          file
        );
      if (js)
        for (const cwd of [`/proc/${pid}`, `/proc/${pid}/cwd`, `/proc/${pid}/root`])
          for (const file of [FILE, './run', 'usr/bin/echo']) {
            const argv = ['jsspawn', cwd, file, 'y'];
            const { stdout } = await kernel.run(argv, { cwd: '/', user: 'eve' });
            assert.equal(stdout, 'ENOENT\n', `${cwd} ${file}`);
          }

      await kernel.writeFile('/srv/hidden', run, { mode: 0o755 });
      const folders = ['/usr', '/bin', '/node_modules'];
      const limited = await attachKernel(await kernel.connect({ user: 'cone', folders }));
      t.after(() => limited.close());
      const tried = await limited.run([
        'bash',
        '-c',
        `cd /proc/self && ${FILE} y; ../../srv/hidden; echo $?; root/srv/hidden; echo $?`,
      ]);
      assert.equal(tried.stdout, 'y\n127\n127\n', tried.stderr);
    });
  }
