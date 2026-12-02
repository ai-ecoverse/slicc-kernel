import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { advance, freeze, pair, py, waiting } from './notice-caches.mjs';

const chrome = await launch();
after(() => chrome.close());

test("a name another kernel creates while its notice is lost stays missing to a lookup for at most 256 of this kernel's lookups and 100 ms of its clock (#984, #1425)", async (t) => {
  const { page, bash } = await booted(chrome, t);
  assert.deepEqual(await bash('rm -rf /tmp/nl && mkdir /tmp/nl', { cwd: '/' }), ok());
  const { mine, other } = await pair(page);
  await freeze(page);
  assert.deepEqual(await mine('[ -e /tmp/nl/f ] || echo missing'), ok('missing\n'));
  assert.deepEqual(await other('echo made > /tmp/nl/f'), ok());
  assert.deepEqual(await mine('[ -e /tmp/nl/f ] || echo missing'), ok('missing\n'));
  await advance(page, 50);
  assert.deepEqual(await mine('[ -e /tmp/nl/f ] || echo missing'), ok('missing\n'));
  assert.deepEqual(
    await mine('for i in $(seq 300); do [ -e /tmp/nl/x ]; done; cat /tmp/nl/f'),
    ok('made\n')
  );
  assert.deepEqual(await mine('[ -e /tmp/nl/g ] || echo missing'), ok('missing\n'));
  assert.deepEqual(await other('echo late > /tmp/nl/g'), ok());
  await advance(page, 101);
  assert.deepEqual(await mine('cat /tmp/nl/g'), ok('late\n'));
});

test('O_CREAT whose parent and name this kernel cached as missing succeeds once the parent is there, even before the create notice (#1777)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  assert.deepEqual(await bash('rm -rf /tmp/e1777 && mkdir /tmp/e1777', { cwd: '/' }), ok());
  const { mine, other } = await pair(page);
  await freeze(page);
  assert.deepEqual(
    await mine('[ -e /tmp/e1777/ap ] || echo d; [ -e /tmp/e1777/ap/log ] || echo f'),
    ok('d\nf\n')
  );
  assert.deepEqual(await other('mkdir -p /tmp/e1777/ap && echo made'), ok('made\n'));
  assert.deepEqual(
    await mine('[ -e /tmp/e1777/ap ] || echo d; [ -e /tmp/e1777/ap/log ] || echo f'),
    ok('d\nf\n')
  );
  const opened = await mine(
    py([
      'fd = os.open("/tmp/e1777/ap/log", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)',
      'os.write(fd, b"x\\n")',
      'os.close(fd)',
      'print("ok")',
    ])
  );
  assert.deepEqual(opened, ok('ok\n'), JSON.stringify(opened));
  assert.deepEqual(await other('cat /tmp/e1777/ap/log'), ok('x\n'));
});

test('O_CREAT of a name another kernel made just after this kernel looked it up opens that file, even before the create notice (#1627)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  assert.deepEqual(await bash('rm -rf /tmp/e1627 && mkdir -p /tmp/e1627/ap', { cwd: '/' }), ok());
  const { other } = await pair(page);
  await freeze(page);
  const go = await waiting(page, [
    "p = '/tmp/e1627/ap/log'",
    'first = os.path.exists(p)',
    "print('primed', flush=True)",
    'sys.stdin.readline()',
    'stale = os.path.exists(p)',
    'fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)',
    "os.write(fd, b'x\\n')",
    'os.close(fd)',
    "print('result', first, stale, 'opened', flush=True)",
  ]);
  assert.deepEqual(await other('echo y > /tmp/e1627/ap/log && echo made'), ok('made\n'));
  const opened = await go();
  assert.equal(opened.status, 0, opened.out);
  assert.match(opened.out, /result False False opened\r?\n/);
  assert.deepEqual(await other('cat /tmp/e1627/ap/log'), ok('y\nx\n'));
});

test('os.makedirs with exist_ok of a directory another kernel made just after this kernel looked it up succeeds, even before the create notice (#1627)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  assert.deepEqual(await bash('rm -rf /tmp/m1627 && mkdir -p /tmp/m1627', { cwd: '/' }), ok());
  const { other } = await pair(page);
  await freeze(page);
  const go = await waiting(page, [
    "p = '/tmp/m1627/d'",
    'first = os.path.exists(p)',
    "print('primed', flush=True)",
    'sys.stdin.readline()',
    'stale = os.path.exists(p)',
    'os.makedirs(p, exist_ok=True)',
    "print('result', first, stale, os.path.isdir(p), flush=True)",
  ]);
  assert.deepEqual(await other('mkdir /tmp/m1627/d && echo made'), ok('made\n'));
  const made = await go();
  assert.equal(made.status, 0, made.out);
  assert.match(made.out, /result False False True\r?\n/);
  assert.deepEqual(await other('test -d /tmp/m1627/d && echo there'), ok('there\n'));
});

test('mkdir under an existing parent does not refresh via readdir of the grandparent (#1780)', async (t) => {
  const { bash } = await booted(chrome, t);
  assert.deepEqual(await bash('rm -rf /tmp/e1780f && mkdir -p /tmp/e1780f/ap', { cwd: '/' }), ok());
  assert.deepEqual(
    await bash(
      'read -r b < /proc/sys/kernel/slicc_create_parent_refresh; mkdir /tmp/e1780f/ap/d; read -r a < /proc/sys/kernel/slicc_create_parent_refresh; echo "$b $a"',
      { cwd: '/' }
    ),
    ok('0 0\n')
  );
});

test('mkdir whose parent this kernel cached as missing succeeds once the parent is there, even before the create notice (#1780)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  assert.deepEqual(await bash('rm -rf /tmp/e1780m && mkdir /tmp/e1780m', { cwd: '/' }), ok());
  const { mine, other } = await pair(page);
  await freeze(page);
  assert.deepEqual(
    await mine('[ -e /tmp/e1780m/ap ] || echo d; [ -e /tmp/e1780m/ap/d ] || echo c'),
    ok('d\nc\n')
  );
  assert.deepEqual(await other('mkdir -p /tmp/e1780m/ap && echo made'), ok('made\n'));
  assert.deepEqual(
    await mine('[ -e /tmp/e1780m/ap ] || echo d; [ -e /tmp/e1780m/ap/d ] || echo c'),
    ok('d\nc\n')
  );
  assert.deepEqual(await mine('mkdir /tmp/e1780m/ap/d && echo ok'), ok('ok\n'));
  assert.deepEqual(await other('test -d /tmp/e1780m/ap/d && echo there'), ok('there\n'));
});

test('O_EXCL create whose parent this kernel cached as missing succeeds once the parent is there, even before the create notice (#1780)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  assert.deepEqual(await bash('rm -rf /tmp/e1780e && mkdir /tmp/e1780e', { cwd: '/' }), ok());
  const { mine, other } = await pair(page);
  await freeze(page);
  assert.deepEqual(
    await mine('[ -e /tmp/e1780e/ap ] || echo d; [ -e /tmp/e1780e/ap/f ] || echo f'),
    ok('d\nf\n')
  );
  assert.deepEqual(await other('mkdir -p /tmp/e1780e/ap && echo made'), ok('made\n'));
  assert.deepEqual(
    await mine('[ -e /tmp/e1780e/ap ] || echo d; [ -e /tmp/e1780e/ap/f ] || echo f'),
    ok('d\nf\n')
  );
  assert.deepEqual(await mine('set -C; echo x > /tmp/e1780e/ap/f && echo ok'), ok('ok\n'));
  assert.deepEqual(await other('cat /tmp/e1780e/ap/f'), ok('x\n'));
});

test('symlink whose parent this kernel cached as missing succeeds once the parent is there, even before the create notice (#1780)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  assert.deepEqual(await bash('rm -rf /tmp/e1780s && mkdir /tmp/e1780s', { cwd: '/' }), ok());
  const { mine, other } = await pair(page);
  await freeze(page);
  assert.deepEqual(
    await mine('[ -e /tmp/e1780s/ap ] || echo d; [ -e /tmp/e1780s/ap/l ] || echo l'),
    ok('d\nl\n')
  );
  assert.deepEqual(await other('mkdir -p /tmp/e1780s/ap && echo made'), ok('made\n'));
  assert.deepEqual(
    await mine('[ -e /tmp/e1780s/ap ] || echo d; [ -e /tmp/e1780s/ap/l ] || echo l'),
    ok('d\nl\n')
  );
  assert.deepEqual(await mine('ln -s target /tmp/e1780s/ap/l && echo ok'), ok('ok\n'));
  assert.deepEqual(await other('readlink /tmp/e1780s/ap/l'), ok('target\n'));
});

test('mkdir with a cwd-relative path whose parent was a cached miss succeeds (#1780)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  assert.deepEqual(await bash('rm -rf /tmp/e1780c && mkdir /tmp/e1780c', { cwd: '/' }), ok());
  const { mine, other } = await pair(page);
  await freeze(page);
  assert.deepEqual(await mine('[ -e /tmp/e1780c/ap ] || echo d'), ok('d\n'));
  assert.deepEqual(await other('mkdir -p /tmp/e1780c/ap && echo made'), ok('made\n'));
  assert.deepEqual(await mine('[ -e /tmp/e1780c/ap ] || echo d'), ok('d\n'));
  assert.deepEqual(await mine('cd /tmp/e1780c && mkdir ap/d && echo ok'), ok('ok\n'));
  assert.deepEqual(await other('test -d /tmp/e1780c/ap/d && echo there'), ok('there\n'));
});

test('mkdir with cwd-relative ../d whose parent was a cached miss succeeds (#1780)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  assert.deepEqual(
    await bash('rm -rf /tmp/e1780u /tmp/d && mkdir -p /tmp/e1780u', { cwd: '/' }),
    ok()
  );
  const { mine, other } = await pair(page);
  await freeze(page);
  assert.deepEqual(await mine('[ -e /tmp/d ] || echo d'), ok('d\n'));
  assert.deepEqual(await other('mkdir -p /tmp/d && echo made'), ok('made\n'));
  assert.deepEqual(await mine('[ -e /tmp/d ] || echo d'), ok('d\n'));
  assert.deepEqual(await mine('cd /tmp/e1780u && mkdir ../d/x && echo ok'), ok('ok\n'));
  assert.deepEqual(await other('test -d /tmp/d/x && echo there'), ok('there\n'));
});

test('mkdir with ap/../x/y whose parent was a cached miss succeeds (#1780)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  assert.deepEqual(await bash('rm -rf /tmp/e1780v && mkdir -p /tmp/e1780v/ap', { cwd: '/' }), ok());
  const { mine, other } = await pair(page);
  await freeze(page);
  assert.deepEqual(await mine('[ -e /tmp/e1780v/x ] || echo d'), ok('d\n'));
  assert.deepEqual(await other('mkdir -p /tmp/e1780v/x && echo made'), ok('made\n'));
  assert.deepEqual(await mine('[ -e /tmp/e1780v/x ] || echo d'), ok('d\n'));
  assert.deepEqual(await mine('cd /tmp/e1780v && mkdir ap/../x/y && echo ok'), ok('ok\n'));
  assert.deepEqual(await other('test -d /tmp/e1780v/x/y && echo there'), ok('there\n'));
});
