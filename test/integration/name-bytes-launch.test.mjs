import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const latin1 = (bytes) => Buffer.from(bytes).toString('latin1');
const PATH = '/usr/bin:/bin';

async function boot(t, options, ...packages) {
  const kernel = await createNodeKernel({ users: 'off', ...options });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils', ...packages);
  return kernel;
}

const LINKS = String.raw`
for t in $'caf\xe9' $'\xc0\xae/\xff' $'\xf4\x8f\x9f\xa9' é plain; do
  ln -s "$t" "$1/l" && stat -c %s "$1/l" && ls -ld "$1/l" | (read -r _ _ _ _ size _; echo "$size") && rm "$1/l"
done`;
const SIZES = [4, 4, 4, 2, 5].flatMap((n) => [n, n]);

const LINK_PY = String.raw`
import os
for t in [b'caf\xe9', b'\xc0\xae/\xff', b'\xf4\x8f\x9f\xa9', b'\xc3\xa9', b'plain']:
    os.symlink(t, '/tmp/l')
    print(os.lstat('/tmp/l').st_size)
    with os.scandir('/tmp') as found: print(next(e for e in found if e.name == 'l').stat(follow_symlinks=False).st_size)
    os.unlink('/tmp/l')
`;

const LINK_JS = `export default async (ctx) => {
  const sizes = [];
  for (const target of ['caf\u{10F7E9}', '\u{10F7C0}\u{10F7AE}/\u{10F7FF}', '\u{10F7F4}\u{10F78F}\u{10F79F}\u{10F7A9}', 'é', 'plain']) {
    await ctx.fs.symlink(target, '/tmp/l');
    sizes.push((await ctx.fs.lstat('/tmp/l')).size, ctx.sync.fs.lstat('/tmp/l').size);
    await ctx.fs.rm('/tmp/l');
  }
  await ctx.write(1, sizes.join(' '));
}`;

for (const host of HOSTS)
  test(`lstat gives the bytes of a link's target as its size, ${host.name} (#2979)`, {
    skip: host.skip,
  }, async (t) => {
    const kernel = await boot(t, host.options);
    for (const dir of ['/tmp', '/dev/shm']) {
      const got = await kernel.run(['bash', '-c', LINKS, 'x', dir]);
      assert.deepEqual([got.status, got.stderr], [0, '']);
      assert.deepEqual(got.stdout.trim().split('\n').map(Number), SIZES, dir);
    }
  });

test("lstat gives the bytes of a link's target as its size, in Python, a JS program and a client (#2979)", async (t) => {
  const kernel = await boot(t, {}, 'wasix-python');
  const python = await kernel.run(['python3', '-c', LINK_PY]);
  assert.deepEqual([python.status, python.stderr], [0, '']);
  assert.deepEqual(python.stdout.trim().split('\n').map(Number), SIZES);
  await program(kernel, 'links', LINK_JS);
  const js = await kernel.run(['links']);
  assert.deepEqual([js.stdout, js.stderr], [SIZES.join(' '), '']);
  const client = await attachKernel(await kernel.connect());
  t.after(() => client.close());
  await client.fs.symlink('caf\u{10F7E9}', '/tmp/l');
  assert.equal((await client.fs.lstat('/tmp/l')).size, 4);
});

const SCRIPT = Buffer.from('#!/tmp/bin/caf\xe9 \xff\xc0\xae\n', 'latin1');
const ENV_SCRIPT = Buffer.from('#!/usr/bin/env -S /tmp/bin/caf\xe9 a \xe8\xa0 \n', 'latin1');
const RAN = '\xff\xc0\xae /tmp/bin/run \xe8\n';
const ENV_RAN = 'a \xe8\xa0 /tmp/bin/env \xe8\n';

async function scripts(kernel) {
  const links = String.raw`mkdir /tmp/bin && ln -s /usr/bin/echo $'/tmp/bin/caf\xe9' && ln -s /usr/bin/true $'/tmp/bin/caf\ufffd'`;
  assert.equal((await kernel.run(['bash', '-c', links])).stderr, '');
  await kernel.writeFile('/tmp/bin/run', SCRIPT, { mode: 0o755 });
  await kernel.writeFile('/tmp/bin/env', ENV_SCRIPT, { mode: 0o755 });
}

const both = String.raw`/tmp/bin/run $'\xe8' && /tmp/bin/env $'\xe8'`;
const env = { PATH: `/tmp/bin:${PATH}` };

for (const host of HOSTS)
  test(`the #! line of a script keeps its bytes, ${host.name} (#2979)`, {
    skip: host.skip,
  }, async (t) => {
    const kernel = await boot(t, host.options);
    await scripts(kernel);
    const run = async (script) => {
      const got = await kernel.run(['bash', '-c', `(${script}) > /tmp/out`], { env });
      assert.deepEqual([got.status, got.stderr], [0, '']);
      return latin1(await kernel.readFile('/tmp/out'));
    };
    assert.equal(await run(both), RAN + ENV_RAN);
    assert.equal(await run(String.raw`exec /tmp/bin/run $'\xe8'`), RAN);
  });

test('the #! line of a script keeps its bytes when Python, a JS program, the page, a client or sudo starts it (#2979)', async (t) => {
  const kernel = await boot(t, { users: 'enforce', approve: () => 'once' }, 'wasix-python');
  await scripts(kernel);
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  const out = async () => latin1(await kernel.readFile('/tmp/out'));
  const python = String.raw`import os, subprocess
with open('/tmp/out', 'wb') as out:
    subprocess.run(['/tmp/bin/run', b'\xe8'], stdout=out, check=True); out.flush()
    os.dup2(out.fileno(), 1); os.execv('/tmp/bin/env', ['env', b'\xe8'])`;
  const py = await kernel.run(['python3', '-c', python], { env });
  assert.deepEqual([py.status, py.stderr], [0, '']);
  assert.equal(await out(), RAN + ENV_RAN);

  await program(
    kernel,
    'starts',
    `export default async (ctx) => {
      const argv = ['/tmp/bin/run', '\u{10F7E8}'];
      const child = await ctx.spawn({ argv, stdout: 'pipe' });
      const parts = [];
      for await (const part of child.stdout) parts.push(...part);
      await ctx.wait(child.pid);
      parts.push(...ctx.sync.run({ argv }).stdout);
      await ctx.fs.writeFile('/tmp/out', Uint8Array.from(parts));
    }`
  );
  const js = await kernel.run(['starts'], { env });
  assert.deepEqual([js.status, js.stderr], [0, '']);
  assert.equal(await out(), RAN + RAN);

  const client = await attachKernel(await kernel.connect());
  t.after(() => client.close());
  for (const by of [kernel, client]) {
    const chunks = [];
    const onStdout = (bytes) => chunks.push(typeof bytes === 'string' ? bytes : latin1(bytes));
    const got = await by.run(['/tmp/bin/run', '\u{10F7E8}'], { env, onStdout });
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.stdout, '\uFFFD\uFFFD\uFFFD /tmp/bin/run \uFFFD\n');
  }
  await kernel.writeFile(
    '/tmp/bin/asked',
    Buffer.from('#!/usr/bin/echo \xff\xc0\xae\n', 'latin1'),
    {
      mode: 0o755,
    }
  );
  const asked = await kernel.run(['bash', '-c', String.raw`sudo /tmp/bin/asked $'\xe8' > out`], {
    user: 'cone',
    cwd: '/home/cone',
  });
  assert.deepEqual([asked.status, asked.stderr], [0, '']);
  const got = latin1(await kernel.readFile('/home/cone/out'));
  assert.match(got, /^\xff\xc0\xae \/\S+ \xe8\n$/);
});

const MADE_UP = '\u{10F7C3}\u{10F7A9}';
const KEPT = 'caf\u{10F7E9}';
const ASKED = [`a${MADE_UP}`, KEPT, `\u{10F7E2}\u{10F782}\u{10F7AC}${KEPT}`];
const GOT = ['aé', KEPT, `€${KEPT}`];
const TELL = `export default async (ctx) => {
  await ctx.fs.writeFile('/tmp/told', JSON.stringify([ctx.argv.slice(1), Object.entries(ctx.env).filter(([k]) => k.startsWith('X'))]));
}`;
const GIVEN = { [`X${MADE_UP}`]: ASKED[0], XK: KEPT };
const TOLD = [
  GOT,
  [
    ['Xé', GOT[0]],
    ['XK', KEPT],
  ],
];

test('made-up characters in an argument or a variable arrive as the characters they spell, whoever starts the program (#2979)', async (t) => {
  const kernel = await boot(t, { users: 'enforce', approve: () => 'once' });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await program(kernel, 'tell', TELL);
  const told = async (how) => {
    const got = JSON.parse(Buffer.from(await kernel.readFile('/tmp/told')).toString());
    await kernel.writeFile('/tmp/told', '');
    assert.deepEqual(got, TOLD, how);
  };
  const argv = ['tell', ...ASKED];
  const client = await attachKernel(await kernel.connect());
  t.after(() => client.close());
  for (const [who, by] of Object.entries({ page: kernel, client })) {
    assert.equal((await by.run(argv, { env: GIVEN })).status, 0);
    await told(`${who} run`);
    await (await by.openTerminal(argv, { env: GIVEN })).ended;
    await told(`${who} openTerminal`);
  }
  await (await client.spawn(argv, { env: GIVEN })).ended;
  await told('client spawn');
  await program(
    kernel,
    'starts',
    `export default async (ctx) => {
      const given = { argv: ${JSON.stringify(argv)}, env: { PATH: ctx.env.PATH, ...${JSON.stringify(GIVEN)} } };
      const how = ctx.argv[1];
      if (how === 'spawn') await ctx.wait((await ctx.spawn(given)).pid);
      if (how === 'sync') await ctx.wait(ctx.sync.spawn(given).pid);
      if (how === 'run') ctx.sync.run(given);
    }`
  );
  for (const how of ['spawn', 'sync', 'run']) {
    const got = await kernel.run(['starts', how], { env: { PATH } });
    assert.deepEqual([got.status, got.stderr], [0, ''], how);
    await told(`JS ${how}`);
  }
});

test('sudo decides about the bytes a program gets, also for made-up characters (#2979)', async (t) => {
  const asked = [];
  const kernel = await boot(t, {
    users: 'enforce',
    approve: (req) => {
      asked.push(req);
      return 'deny';
    },
  });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/cone', 'cone ALL=(ALL) NOPASSWD: /usr/bin/printf é\n', {
    mode: 0o440,
  });
  await program(kernel, 'tell', TELL);
  await program(
    kernel,
    'asks',
    `export default async (ctx) => {
      for (const argv of [['printf', '${MADE_UP}'], ['printf', 'é${MADE_UP}'], ['tell', 'a${MADE_UP}']])
        await ctx.wait((await ctx.spawn({ argv: ['sudo', ...argv] })).pid);
    }`
  );
  const got = await kernel.run(['asks'], { user: 'cone', cwd: '/home/cone' });
  assert.equal(got.stdout, 'é');
  assert.deepEqual(
    asked.map(({ argv }) => argv.slice(1)),
    [['éé'], ['aé']]
  );
  const replayed = await kernel.sudoRun({ ...asked[1], argv: ['tell', `a${MADE_UP}`] });
  assert.deepEqual(await replayed.ended, { status: 0 });
  const [told] = JSON.parse(Buffer.from(await kernel.readFile('/tmp/told')).toString());
  assert.deepEqual(told, ['aé']);
});

test('a made-up name of a program is refused, and does not start another one (#2979)', async (t) => {
  const kernel = await boot(t, {});
  await kernel.writeFile('/tmp/bin/é', '#!/usr/bin/bash\necho started > /tmp/started\n', {
    mode: 0o755,
  });
  const client = await attachKernel(await kernel.connect());
  t.after(() => client.close());
  for (const by of [kernel, client]) {
    await assert.rejects(by.run([`/tmp/bin/${MADE_UP}`]), { code: 'EILSEQ' });
    await assert.rejects(by.run([`./${MADE_UP}`], { cwd: '/tmp/bin' }), { code: 'EILSEQ' });
    await assert.rejects(by.openTerminal([`/tmp/bin/${MADE_UP}`]), { code: 'EILSEQ' });
    await assert.rejects(by.run([MADE_UP], { env }), { code: 'EILSEQ' });
    await assert.rejects(by.run(['pwd'], { cwd: `/tmp/${MADE_UP}` }), { code: 'EILSEQ' });
  }
  const listed = [];
  for await (const name of (await kernel.root.getDirectoryHandle('tmp')).keys()) listed.push(name);
  assert.deepEqual(listed, ['bin']);
  await assert.rejects(kernel.readFile('/tmp/started'), { code: 'ENOENT' });
});

test('a line of /etc/fstab keeps its bytes, written as they are or in octal (#2979)', async (t) => {
  const seed = await boot(t, {});
  const targets = ['caf\xe9', 'caf\xe8 x', '\xc0\xae', 'größe'];
  const table = [
    '# caf\xe9',
    'none /mnt/caf\xe9 tmpfs defaults 0 0',
    'none /mnt/caf\\350\\040x tmpfs ro 0 0',
    'none /mnt/\xc0\\256 tmpfs',
    `none /mnt/${latin1(Buffer.from('größe'))} tmpfs`,
  ];
  await seed.writeFile('/etc/fstab', Buffer.from(`${table.join('\n')}\n`, 'latin1'));
  const made = await seed.run([
    'bash',
    '-c',
    String.raw`mkdir -p /mnt && cd /mnt && mkdir $'caf\xe9' $'caf\xe8 x' $'\xc0\xae' größe && for d in *; do echo under > "$d/f"; done`,
  ]);
  assert.deepEqual([made.status, made.stderr], [0, '']);
  seed.terminate();
  const kernel = await createNodeKernel({ users: 'off', root: seed.root });
  t.after(() => kernel.terminate());
  const mounts = async () => (await kernel.mounts()).map(({ target, state }) => [target, state]);
  const wanted = ['caf\u{10F7E9}', 'caf\u{10F7E8} x', '\u{10F7C0}\u{10F7AE}', 'größe'];
  const lines = async () => (await mounts()).filter(([target]) => target.startsWith('/mnt/'));
  const settled = (found) => found.length > 0 && found.every(([, state]) => state !== 'pending');
  for (let i = 0; i < 100 && !settled(await lines()); i++) await delay(20);
  assert.deepEqual(
    await lines(),
    wanted.map((name) => [`/mnt/${name}`, 'ok'])
  );
  const seen = await kernel.run([
    'bash',
    '-c',
    `cd /mnt && for d in *; do [ -e "$d/f" ] || printf '%s\\0' "$d"; done > /tmp/empty`,
  ]);
  assert.deepEqual([seen.status, seen.stderr], [0, '']);
  const empty = latin1(await kernel.readFile('/tmp/empty'))
    .split('\0')
    .slice(0, -1);
  const raw = targets.slice(0, 3).concat(latin1(Buffer.from('größe')));
  assert.deepEqual(empty.sort(), raw.sort());
});
