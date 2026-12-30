import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const HOSTS = {
  'on the ordinary host': {},
  "with emscripten: 'kernel'": { emscripten: 'kernel' },
  'on the async host': { emscripten: 'kernel', blocking: 'async' },
};
const REFUSED = 'Operation not permitted';

const SHELL = `
try() { if said=$("$@" 2>&1); then echo "$1 ok"; else echo "$1 \${said##*: }"; fi; }
for f in $1 /dev/null /dev/ptmx; do
  try chown 5:6 $f
  try chmod 600 $f
  try touch $f
  stat -c '%u:%g %a' $f
done
`;
const PYTHON = `
import os, sys
def say(what, make):
    try: make(); print(what, 'ok')
    except OSError as e: print(what, e.strerror)
for f in sys.argv[1], '/dev/null', '/dev/ptmx':
    say('chown', lambda: os.chown(f, 5, 6))
    say('chmod', lambda: os.chmod(f, 0o600))
    say('touch', lambda: os.utime(f))
    s = os.stat(f); print('%d:%d %o' % (s.st_uid, s.st_gid, s.st_mode & 0o777))
null = os.open('/dev/null', os.O_RDWR)
for fd in 0, null:
    say('fchown', lambda: os.fchown(fd, 7, 8))
    say('fchmod', lambda: os.fchmod(fd, 0o640))
s = os.stat(sys.argv[1]); print('%d:%d %o' % (s.st_uid, s.st_gid, s.st_mode & 0o777))
`;
const JS = `export default async (ctx) => {
  const said = [];
  const say = async (what, make) => said.push(what + ' ' + (await make().then(() => 'ok', (e) => (e.code === 'EPERM' ? 'Operation not permitted' : e.code))));
  for (const f of [ctx.argv[1], '/dev/null', '/dev/ptmx']) {
    await say('chown', () => ctx.fs.chown(f, 5, 6));
    await say('chmod', () => ctx.fs.chmod(f, 0o600));
    const s = await ctx.fs.stat(f);
    said.push(s.uid + ':' + s.gid + ' ' + (s.mode & 0o777).toString(8));
  }
  await ctx.write(1, said.join('\\n'));
  return 0;
};`;

const PROGRAMS = {
  'an Emscripten program': 'bash /tmp/devices.sh $f',
  Python: 'python3 /tmp/devices.py $f',
  'a JS program': 'devices $f',
};

const all = (chown, chmod, touch, shows) => [
  `chown ${chown}`,
  `chmod ${chmod}`,
  `touch ${touch}`,
  shows,
];
const says = {
  root: [
    ...all('ok', 'ok', 'ok', '5:6 600'),
    ...all('ok', 'ok', 'ok', '0:0 666'),
    ...all('ok', 'ok', 'ok', '0:0 666'),
  ],
  ada: [
    ...all(REFUSED, 'ok', 'ok', '1000:1000 600'),
    ...all(REFUSED, REFUSED, 'ok', '0:0 666'),
    ...all(REFUSED, REFUSED, 'ok', '0:0 666'),
  ],
};
const held = {
  root: ['fchown ok', 'fchmod ok', 'fchown ok', 'fchmod ok', '7:8 640'],
  ada: [
    `fchown ${REFUSED}`,
    'fchmod ok',
    `fchown ${REFUSED}`,
    `fchmod ${REFUSED}`,
    '1000:1000 640',
  ],
};

async function boot(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await kernel.writeFile('/tmp/devices.sh', SHELL);
  await kernel.writeFile('/tmp/devices.py', PYTHON);
  await kernel.writeFile('/node_modules/devices/main.mjs', JS);
  await kernel.writeFile(
    '/node_modules/devices/package.json',
    JSON.stringify({ slicc: { commands: { devices: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.users.add({ name: 'ada' });
  return kernel;
}

async function onTerminal(kernel, script, user) {
  const decoder = new TextDecoder();
  let said = '';
  const term = await kernel.openTerminal(['bash', '-c', script], {
    user,
    onData: (bytes) => {
      said += decoder.decode(bytes, { stream: true });
    },
  });
  await term.exited;
  return said.trimEnd().split('\r\n');
}

for (const [host, options] of Object.entries(HOSTS))
  for (const [program, command] of Object.entries(PROGRAMS)) {
    if (options.blocking && program === 'a JS program') continue;
    const skip = options.blocking && !JSPI ? 'this Node has no JSPI' : false;
    test(`${program} changes owner and mode of its terminal; for /dev/null and /dev/ptmx root is let through without effect, others are refused, ${host}`, {
      timeout: 180_000,
      skip,
    }, async (t) => {
      const kernel = await boot(t, options);
      for (const user of ['root', 'ada']) {
        const said = await onTerminal(kernel, `f=$(tty); ${command}`, user);
        const want = [
          ...says[user].filter((line) => program !== 'a JS program' || !line.startsWith('touch')),
          ...(program === 'Python' ? held[user] : []),
        ];
        assert.deepEqual([user, said], [user, want]);
      }
      const pts = `exec 8<>/dev/ptmx; f=/dev/pts/0; ${command}`;
      const { stdout } = await kernel.run(['bash', '-c', pts], { user: 'root' });
      assert.deepEqual(stdout.split('\n').slice(0, 2), ['chown ok', 'chmod ok']);
      assert.ok(stdout.includes('5:6 600'), stdout);
    });
  }

for (const [host, options] of Object.entries(HOSTS).slice(0, 2))
  test(`a user can't open root's terminal after its mode was taken back, ${host}`, {
    timeout: 180_000,
  }, async (t) => {
    const kernel = await boot(t, options);
    const reached = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const term = await kernel.openTerminal(
      ['bash', '-c', 'chmod 666 $(tty); tty; read; chmod 600 $(tty); echo closed; read'],
      {
        user: 'root',
        onData: (bytes) => {
          const text = new TextDecoder().decode(bytes);
          reached.resolve(text);
          if (text.includes('closed')) closed.resolve();
        },
      }
    );
    const name = (await reached.promise).trim();
    const opens = () => kernel.run(['bash', '-c', `: < ${name}`], { user: 'ada' });
    assert.equal((await opens()).status, 0);
    term.write('\n');
    await closed.promise;
    assert.equal((await opens()).status, 1);
    term.close();
  });
