import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { attachKernel, createNodeKernel, memoryRoot } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const PRIVATE = '/home/alice/private';
const SOURCES = [
  ['home', '/home/alice'],
  ['in', PRIVATE],
  ['link', '/srv/link'],
  ['host', '/Users/someone/work'],
  ['open', '/srv/open'],
  ['file', '/srv/open/image'],
  ['device', '/dev/sda1'],
  ['name', 'project'],
  ['url', 's3://bucket/dir'],
];
const HIDDEN = new Set(['home', 'in', 'link', 'host']);

const JS = `export default async (ctx) => {
  await ctx.write(1, await ctx.fs.readFile('/proc/mounts'));
}`;
const PYTHON = `import threading
show = lambda: print(open('/proc/mounts').read(), end='')
show()
t = threading.Thread(target=show)
t.start()
t.join()`;

const SPAWN = `import os
opened = [(os.POSIX_SPAWN_OPEN, 0, '/proc/mounts', os.O_RDONLY, 0)]
os.waitpid(os.posix_spawn('/usr/bin/cat', ['cat'], os.environ, file_actions=opened), 0)`;

const all = (hidden = new Set()) =>
  SOURCES.map(([at, source]) => `${hidden.has(at) ? 'none' : source} /mnt/${at}`);
const listed = (text) =>
  text
    .split('\n')
    .map((line) => line.split(' ').slice(0, 2).join(' '))
    .filter((line) => line.includes(' /mnt/'));

async function boot(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasi-ripgrep', 'wasix-python');
  for (const name of ['alice', 'eve']) await kernel.users.add({ name });
  const setup = await kernel.run(
    [
      'bash',
      '-c',
      `mkdir -p ${PRIVATE} /srv/open ${SOURCES.map(([at]) => `/mnt/${at}`).join(' ')}
      chown -R alice /home/alice; chmod 700 /home/alice; chmod 755 ${PRIVATE}
      touch /srv/open/image; ln -s ${PRIVATE} /srv/link`,
    ],
    { cwd: '/' }
  );
  assert.equal(setup.status, 0, setup.stderr);
  for (const [at, source] of SOURCES)
    await kernel.mount({ type: 'tmpfs', source, target: `/mnt/${at}` });
  return kernel;
}

for (const { name, options, js, skip } of HOSTS)
  test(`the mount list names a source only to a user who can enter it (${name}, #2937)`, {
    timeout: 120_000,
    skip,
  }, async (t) => {
    const kernel = await boot(t, options);
    if (js) await program(kernel, 'jsmounts', JS);
    for (const [user, hidden] of [
      ['eve', HIDDEN],
      ['alice', new Set(['host'])],
      ['root', new Set()],
    ]) {
      const want = all(hidden);
      const run = async (...argv) => {
        const r = await kernel.run(argv, { cwd: '/tmp', user });
        assert.equal(r.status, 0, `${argv}: ${r.stderr}`);
        return listed(r.stdout);
      };
      const read = 'while read -r line; do echo "$line"; done';
      assert.deepEqual(await run('cat', '/proc/mounts'), want, `cat, ${user}`);
      assert.deepEqual(await run('cat', '/etc/mtab'), want, `mtab, ${user}`);
      assert.deepEqual(await run('bash', '-c', `${read} < /proc/mounts`), want, `bash, ${user}`);
      assert.deepEqual(
        await run('rg', '--no-line-number', '.', '/proc/mounts'),
        want,
        `rg, ${user}`
      );
      assert.deepEqual(await run('python3', '-c', PYTHON), [...want, ...want], `python, ${user}`);
      assert.deepEqual(await run('python3', '-c', SPAWN), want, `spawned, ${user}`);
      if (js) assert.deepEqual(await run('jsmounts'), want, `js, ${user}`);
      const df = await kernel.run(['df', '-a', '--output=source,target'], { cwd: '/tmp', user });
      const table = listed(df.stdout.replaceAll(/ +/g, ' '));
      assert.deepEqual(table, want, `df, ${user}: ${df.stderr}`);
      const client = await attachKernel(await kernel.connect({ user }));
      const mounts = (await client.mounts()).map(({ source, target }) => `${source} ${target}`);
      assert.deepEqual(mounts, want, `client, ${user}`);
      await client.close();
    }
  });

test('a connection limited to folders gets no source off its list, not even as root (#2937)', async (t) => {
  const kernel = await boot(t);
  const folders = ['/mnt', '/srv/open', '/usr', '/bin', '/node_modules'];
  const client = await attachKernel(await kernel.connect({ user: 'root', folders }));
  const mounts = (await client.mounts()).map(({ source, target }) => `${source} ${target}`);
  assert.deepEqual(mounts, all(HIDDEN));
  const r = await client.run(['cat', '/proc/mounts'], { cwd: '/mnt' });
  assert.deepEqual(listed(r.stdout), all(HIDDEN), r.stderr);
});

test('the page and a kernel that does not check modes list every source (#2937)', async (t) => {
  for (const users of ['enforce', 'report', 'off']) {
    const kernel = await boot(t, { users, onDenial: () => assert.fail('nothing was denied') });
    const mounts = (await kernel.mounts()).map(({ source, target }) => `${source} ${target}`);
    assert.deepEqual(mounts, all(), users);
    const r = await kernel.run(['cat', '/proc/mounts'], { cwd: '/tmp', user: 'eve' });
    assert.deepEqual(listed(r.stdout), all(users === 'enforce' ? HIDDEN : undefined), users);
  }
});

test('the reason a folder is not mounted names a private source to nobody else (#2937)', async (t) => {
  const root = memoryRoot();
  const first = await createNodeKernel({ root });
  await first.writeFile('/etc/fstab', '/Users/someone/work /mnt/h hostfs rw 0 0\n');
  await first.writeFile('/mnt/h/.keep', '');
  await first.users.add({ name: 'eve' });
  first.terminate();
  const refuse = () => ({ refused: true });
  const kernel = await createNodeKernel({ root, hostfsOrigins: true, hostfs: refuse });
  t.after(() => kernel.terminate());
  const entry = async (user) => {
    const client = await attachKernel(await kernel.connect({ user }));
    const found = (await client.mounts()).find(({ target }) => target === '/mnt/h');
    client.close();
    return found;
  };
  while (!(await entry('root'))?.error) await delay(20);
  const { error, source, ...rest } = await entry('root');
  assert.match(error, /\/Users\/someone\/work/);
  assert.equal(source, '/Users/someone/work');
  assert.deepEqual(await entry('eve'), { ...rest, source: 'none' });
});
