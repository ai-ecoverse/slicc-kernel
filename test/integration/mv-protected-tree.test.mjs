import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel, memoryRoot } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const RENAME = `export default async (ctx) => {
  const [from, to] = ctx.argv.slice(-2);
  await ctx.write(1, await ctx.fs.rename(from, to).then(() => 'moved', (e) => e.code) + '\\n');
}`;
const PYTHON = `import errno, os, sys, threading
def move():
    try:
        os.rename(sys.argv[1], sys.argv[2])
        print('moved')
    except OSError as e:
        print(errno.errorcode[e.errno])
move()
t = threading.Thread(target=move)
t.start()
t.join()`;
const quoted = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

const CALLERS = [
  {
    who: 'with protected paths, which root',
    protect: { paths: ['/etc/crontab', '/srv/tree/in/kept', '/dev/shm/tree/kept'] },
    trees: ['/etc', '/srv/tree', '/dev/shm/tree'],
    code: 'EROFS',
    text: 'Read-only file system',
  },
  {
    who: 'with cron tables, which a tagged root',
    tag: 'agent',
    trees: ['/etc', '/var/spool', '/var'],
    code: 'EACCES',
    text: 'Permission denied',
  },
];

for (const { name, options, js, skip } of HOSTS)
  for (const { who, protect, tag, trees, code, text } of CALLERS)
    test(`mv of a tree ${who} may not move leaves it whole and copies nothing (${name}, #2881)`, {
      timeout: 120_000,
      skip,
    }, async (t) => {
      const root = memoryRoot();
      const first = await createNodeKernel({ root });
      await install(first, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
      if (js) await program(first, 'jsrename', RENAME);
      for (const path of [
        '/srv/tree/a',
        '/srv/tree/in/b',
        '/srv/tree/in/kept',
        '/var/spool/cron/crontabs/root',
        '/var/spool/other',
        '/one/dir/f',
        '/two/f',
      ])
        await first.writeFile(path, path);
      first.terminate();
      const kernel = await createNodeKernel({
        users: 'enforce',
        root,
        ...options,
        ...(protect && { protect }),
      });
      t.after(() => kernel.terminate());
      await kernel.writeFile('/dev/shm/tree/a', 'a');
      const sh = async (script, more = {}) => {
        const r = await kernel.run(['bash', '-c', script], { cwd: '/', ...more });
        return { status: r.status, stdout: r.stdout, stderr: r.stderr };
      };
      const list = async () => (await sh(`ls -AR ${trees.join(' ')} /two /dev/shm`)).stdout;
      const before = await list();
      for (const from of trees)
        for (const to of ['/moved', '/two/moved', '/dev/shm/moved']) {
          const moved = await sh(`mv ${from} ${to}`, { tag });
          assert.equal(moved.status, 1, `${from} ${to}: ${moved.stderr}`);
          assert.match(moved.stderr, new RegExp(`^mv: cannot move .*: (${text}|Resource busy)\n$`));
          assert.equal(await list(), before, `${from} ${to}`);
          assert.equal((await sh(`ls -d ${to}`)).stdout, '');
          const python = await sh(`python3 -c ${quoted(PYTHON)} ${from} ${to}`, { tag });
          assert.equal(python.stdout, `${code}\n${code}\n`, python.stderr);
          if (js) assert.equal((await sh(`jsrename ${from} ${to}`, { tag })).stdout, `${code}\n`);
        }
      const client = await attachKernel(await kernel.connect({ user: 'root', tag }));
      for (const from of trees)
        await assert.rejects(client.fs.rename(from, '/moved'), { code }, from);
      if (tag) {
        const table = '/var/spool/cron/crontabs/root';
        for (const to of ['/etc/crontab', table])
          await assert.rejects(client.fs.rename('/two/f', to), { code }, to);
      }
      await client.fs.rename('/two/f', '/two/g');
      await client.fs.rename('/two/g', '/two/f');
      await client.close();
      assert.equal(await list(), before);

      assert.deepEqual(
        await sh(
          'mv /one/dir /two/dir && cat /two/dir/f && mv /two/dir /dev/shm/dir && cat /dev/shm/dir/f && ls /one',
          { tag }
        ),
        { status: 0, stdout: '/one/dir/f/one/dir/f', stderr: '' }
      );
    });

test('mv still copies one top-level folder to the name of another (glue, #2881)', async (t) => {
  const kernel = await createNodeKernel({ protect: { paths: ['/etc/crontab'] } });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils');
  await kernel.writeFile('/one/dir/f', 'whole');
  const r = await kernel.run(['bash', '-c', 'mv /one /three && cat /three/dir/f; ls -d /one'], {
    cwd: '/',
  });
  assert.equal(r.stdout, 'whole', r.stderr);
});

test('mv keeps the tree without checked modes too (glue, #2881)', async (t) => {
  for (const users of ['report', 'off']) {
    const root = memoryRoot();
    const first = await createNodeKernel({ root });
    await install(first, 'wasm-bash', 'wasm-coreutils');
    for (const name of ['a', 'kept']) await first.writeFile(`/etc/${name}`, name);
    first.terminate();
    const kernel = await createNodeKernel({ root, users, protect: { paths: ['/etc/kept'] } });
    t.after(() => kernel.terminate());
    const r = await kernel.run(['bash', '-c', 'mv /etc /moved; cat /etc/a /etc/kept; ls /moved'], {
      cwd: '/',
    });
    assert.equal(r.stdout, 'akept', users);
    assert.match(r.stderr, /cannot move .*: Read-only file system/, users);
  }
});

test("a tagged client's rename gives the same answer as a program's where modes are not enforced", async (t) => {
  for (const [users, want] of [
    ['report', 'EACCES'],
    ['off', 'moved'],
  ]) {
    const kernel = await createNodeKernel({ users, onDenial: () => {} });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash');
    await program(kernel, 'jsrename', RENAME);
    for (const name of ['a', 'b']) await kernel.writeFile(`/srv/${name}`, '');
    const client = await attachKernel(await kernel.connect({ tag: 'agent' }));
    const ran = await client.run(['jsrename', '/srv/a', '/etc/crontab'], { cwd: '/' });
    assert.equal(ran.stdout, `${want}\n`, users);
    const asked = client.fs.rename('/srv/b', '/etc/crontab').then(
      () => 'moved',
      (err) => err.code
    );
    assert.equal(await asked, want, users);
    client.close();
  }
});
