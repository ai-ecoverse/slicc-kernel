import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { HOSTS, install } from './packages.mjs';

const SETUP = `cd /tmp; ln -s /sys/class/tty tty; ln -s /sys/class/tty/ttyUSB3/dev dev; ln -s dev again
ln -s /proc proc; ln -s /proc/version version; echo > plain; ln -s plain toplain; mkdir folder`;
const PYTHON = `import errno, os, sys, threading
def said(what):
  try: what()
  except OSError as err: return errno.errorcode[err.errno]
  return 'ok'
def tried(path, follow=True):
  calls = [
    lambda: os.utime(path, (7, 7), follow_symlinks=follow),
    lambda: os.utime(path, follow_symlinks=follow),
    lambda: os.chown(path, os.getuid(), os.getgid(), follow_symlinks=follow),
  ]
  if follow: calls.append(lambda: os.chmod(path, 0o600))
  return ' '.join(said(call) for call in calls)
def run():
  for path in sys.argv[2:]: print(path, tried(path))
  print('entry', tried('tty/ttyUSB3/dev', False), tried('proc/version', False), tried('dev', False))
  print('no entry', tried('tty/none', False), tried('proc/none', False))
  for path in ('dev', 'plain', 'folder'):
    fd = os.open(path, os.O_RDONLY)
    for name in ('/dev/fd/', '/proc/self/fd/'):
      time = 11 if name == '/dev/fd/' else 12
      done = said(lambda: os.utime(name + str(fd), (time, time)))
      print(path, name, done, os.stat(path).st_mtime == time)
    os.close(fd)
    print(path, 'closed', said(lambda: os.utime('/dev/fd/' + str(fd))))
if sys.argv[1] == 'thread':
  thread = threading.Thread(target=run)
  thread.start()
  thread.join()
else: run()`;
const BEHIND = ['tty', 'tty/ttyUSB3/dev', 'dev', 'again', 'proc/version', 'version'];
const MISSING = ['tty/none', 'proc/none', 'none'];
const each = (paths, answer) => paths.map((path) => `${path} ${Array(4).fill(answer).join(' ')}`);
const refused = Array(3).fill('EROFS').join(' ');
const missing = Array(3).fill('ENOENT').join(' ');
const FOUND = [
  ...each(BEHIND, 'EROFS'),
  ...each(MISSING, 'ENOENT'),
  ...each(['toplain'], 'ok'),
  `entry ${refused} ${refused} ok ok ok`,
  `no entry ${missing} ${missing}`,
  'dev /dev/fd/ EROFS False',
  'dev /proc/self/fd/ EROFS False',
  'dev closed ENOENT',
  ...['plain', 'folder'].flatMap((path) => [
    `${path} /dev/fd/ ok True`,
    `${path} /proc/self/fd/ ok True`,
    `${path} closed ENOENT`,
  ]),
];

for (const { name, options, skip } of HOSTS)
  for (const users of ['off', 'enforce']) {
    const boot = async (t) => {
      const kernel = await createNodeKernel({ users, ...options, devices: { open() {} } });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
      await kernel.devices.add({ path: 'ttyUSB3' });
      if (users === 'enforce') await kernel.users.add({ name: 'cone' });
      const as = { cwd: '/tmp', ...(users === 'enforce' && { user: 'cone' }) };
      const bash = (line) => kernel.run(['bash', '-c', line], as);
      const made = await bash(SETUP);
      assert.equal(made.status, 0, made.stderr);
      return { bash, python: (...args) => kernel.run(['python3', '-c', PYTHON, ...args], as) };
    };
    const row = (title, run) =>
      test(`${title} (${name}, users ${users}, #3200)`, { timeout: 120_000, skip }, run);

    row(
      'WASIX: times, owner and mode of a /sys or /proc file behind a link are EROFS',
      async (t) => {
        const { python } = await boot(t);
        for (const how of ['main', 'thread']) {
          const { stdout, stderr } = await python(how, ...BEHIND, ...MISSING, 'toplain');
          assert.deepEqual([stdout.trim().split('\n'), stderr], [FOUND, ''], how);
        }
      }
    );

    row('Emscripten: touch and chown of a /sys file behind a link are refused', async (t) => {
      const { bash } = await boot(t);
      const glue = options.emscripten === 'glue';
      const paths = glue ? BEHIND.filter((path) => !/proc|version/.test(path)) : BEHIND;
      for (const path of paths)
        for (const command of ['touch -c', 'touch -c -d @7', 'chown "$(id -u)"', 'chmod 600']) {
          const { status, stderr } = await bash(`${command} ${path}`);
          assert.equal(status, 1, `${command} ${path}`);
          assert.match(stderr, /Read-only file system\n$/, `${command} ${path}`);
        }
      for (const path of MISSING)
        assert.deepEqual(await bash(`touch -c ${path}`), { status: 0, stdout: '', stderr: '' });
      if (glue) return;
      const held = await bash('exec 3< dev; touch -c /dev/fd/3 || touch -c /dev/stdin < dev');
      assert.equal(held.status, 1);
      assert.match(held.stderr, /^(touch: .*: Read-only file system\n){2}$/);
      const times = 'touch -c -d @7 /dev/fd/3; stat -c %Y plain; touch -c -d @8 /proc/self/fd/3';
      const plain = await bash(
        `exec 3< plain; ${times}; stat -c %Y plain; touch /dev/stdin < /tmp`
      );
      assert.deepEqual([plain.stdout, plain.stderr], ['7\n8\n', '']);
      const inside = 'echo > folder/in; exec 3< folder; touch -c -d @9 /proc/self/fd/3/in';
      assert.equal((await bash(`${inside}; stat -c %Y folder/in`)).stdout, '9\n');
    });
  }
