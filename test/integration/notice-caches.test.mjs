import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { parentMissOperation } from './notice-parent-probe.mjs';

const chrome = await launch();
after(() => chrome.close());

const py = (lines) =>
  `python3 -c "$(echo ${Buffer.from(['import fcntl, os', ...lines].join('\n')).toString('base64')} | base64 -d)"`;

const clock = (page, change) =>
  page.evaluate(async (c) => {
    const control = new BroadcastChannel('notice-caches-clock');
    const id = Math.random();
    const done = new Promise((resolve) => {
      control.onmessage = ({ data }) => data.done === id && resolve();
    });
    control.postMessage({ ...c, id });
    await done;
    control.close();
  }, change);

const freeze = (page) => clock(page, { freeze: true });
const advance = (page, ms) => clock(page, { advance: ms });

async function pair(page) {
  await page.evaluate(async () => {
    await window.secondKernel({ worker: new URL('/notice/frozen-worker.js', location.href) }, 'a');
    await window.secondKernel({ worker: new URL('/notice/deaf-worker.js', location.href) }, 'b');
  });
  const sh = (name) => (script) =>
    page.evaluate((n, s) => window[n].run(['bash', '-c', s], { cwd: '/' }), name, script);
  assert.deepEqual(await sh('a')('cat /proc/sys/kernel/slicc_shared_root'), ok('1\n'));
  return { mine: sh('a'), other: sh('b') };
}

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

async function waiting(page, lines) {
  await page.evaluate(
    async (s) => {
      const decoder = new TextDecoder();
      window.held = { out: '' };
      const term = await window.a.openTerminal(['python3', '-c', s], {
        cwd: '/',
        onData: (bytes) => {
          window.held.out += decoder.decode(bytes, { stream: true });
        },
      });
      window.held.term = term;
      window.held.ended = term.ended;
    },
    ['import os, sys', ...lines].join('\n')
  );
  for (let i = 0; ; i++) {
    const out = await page.evaluate(() => window.held.out);
    if (out.includes('primed')) break;
    if (i === 1200) throw new Error(`python never looked the name up: ${JSON.stringify(out)}`);
    await sleep(50);
  }
  return async () => {
    await page.evaluate(() => window.held.term.write('go\r'));
    const { status } = await page.evaluate(() => window.held.ended);
    return { status, out: await page.evaluate(() => window.held.out) };
  };
}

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

for (const op of ['link', 'rename']) {
  test(`os.${op} rechecks only the missed destination parent after a peer creates it (#1786)`, async (t) => {
    const { page, bash } = await booted(chrome, t);
    await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
    const root = '/tmp/parent-miss-' + op;
    assert.deepEqual(await bash(`mkdir -p ${root} && echo kept > ${root}/src`, { cwd: '/' }), ok());
    const { other } = await pair(page);
    await freeze(page);
    const go = await waiting(page, [
      'import errno',
      'src = ' + JSON.stringify(root + '/src'),
      'parent = ' + JSON.stringify(root + '/parent'),
      'os.stat(src)',
      'try: os.lstat(parent)',
      'except FileNotFoundError: pass',
      "else: raise AssertionError('parent exists')",
      "print('primed',flush=True)",
      'sys.stdin.readline()',
      ...parentMissOperation(op),
    ]);
    assert.deepEqual(await other(`mkdir ${root}/parent`), ok());
    const result = await go();
    assert.equal(result.status, 0, result.out);
    assert.match(
      result.out,
      op === 'rename' ? /result ENOENT ok\r?\n/ : /result ENOENT EPERM\r?\n/
    );
    const verify =
      op === 'rename' ? 'test ! -e src && cat parent/leaf' : 'test ! -e parent/leaf && cat src';
    assert.deepEqual(await other(`cd ${root} && ${verify}`), ok('kept\n'));
  });
}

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

test('a name another kernel created is found by O_EXCL, mkdir, symlink, link and rename-over even while a lookup still has it as missing (#984, #942)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  assert.deepEqual(
    await bash('rm -rf /tmp/nx && mkdir /tmp/nx && echo moved > /tmp/nx/g', { cwd: '/' }),
    ok()
  );
  const { mine, other } = await pair(page);
  await freeze(page);
  const names = ['e', 'd', 's', 'h', 'r'];
  const primed = names.map((n) => `[ -e /tmp/nx/${n} ] || echo ${n}`).join('; ');
  assert.deepEqual(await mine(primed), ok('e\nd\ns\nh\nr\n'));
  assert.deepEqual(await other(names.map((n) => `echo theirs > /tmp/nx/${n}`).join(' && ')), ok());
  assert.deepEqual(await mine(primed), ok('e\nd\ns\nh\nr\n'));
  const tries = [
    'set -C; { echo mine > /tmp/nx/e; } 2>/dev/null && echo excl-made || echo excl-refused',
    'case "$(mkdir /tmp/nx/d 2>&1)" in *exists*) echo mkdir-refused ;; *) echo mkdir-made ;; esac',
    'case "$(ln -s g /tmp/nx/s 2>&1)" in *exists*) echo symlink-refused ;; *) echo symlink-made ;; esac',
    'case "$(ln /tmp/nx/g /tmp/nx/h 2>&1)" in *exists*) echo link-refused ;; *) echo link-other ;; esac',
    'mv /tmp/nx/g /tmp/nx/r && cat /tmp/nx/r && ls /tmp/nx',
  ];
  assert.deepEqual(
    await mine(tries.join('; ')),
    ok('excl-refused\nmkdir-refused\nsymlink-refused\nlink-refused\nmoved\nd\ne\nh\nr\ns\n')
  );
});

test("a lock granted after another kernel's write sees the new size even while that kernel's notice is lost (#984, #949)", async (t) => {
  const { page, bash } = await booted(chrome, t);
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  assert.deepEqual(
    await bash('rm -rf /tmp/nk && mkdir /tmp/nk && echo 1 > /tmp/nk/c', { cwd: '/' }),
    ok()
  );
  const { mine, other } = await pair(page);
  await freeze(page);
  assert.deepEqual(await mine('stat -c %s /tmp/nk/c'), ok('2\n'));
  assert.deepEqual(
    await other(
      py([
        "f = open('/tmp/nk/c', 'r+')",
        'fcntl.lockf(f, fcntl.LOCK_EX)',
        "f.write('12345\\n')",
        'f.close()',
      ])
    ),
    ok()
  );
  assert.deepEqual(
    await mine(
      py([
        "f = open('/tmp/nk/c', 'r+')",
        'fcntl.lockf(f, fcntl.LOCK_EX)',
        "print(os.stat('/tmp/nk/c').st_size, f.read().strip())",
      ])
    ),
    ok('6 12345\n')
  );
});

test('a file another kernel saves by writing a temporary and renaming it over shows the new contents and size at once (#984)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  assert.deepEqual(
    await bash('rm -rf /tmp/ns && mkdir /tmp/ns && echo old > /tmp/ns/f', { cwd: '/' }),
    ok()
  );
  await page.evaluate(() => window.secondKernel({}));
  const other = (script) =>
    page.evaluate((s) => window.second.run(['bash', '-c', s], { cwd: '/' }), script);
  let text = 'old';
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(
      await bash('stat -c %s /tmp/ns/f; cat /tmp/ns/f', { cwd: '/' }),
      ok(`${text.length + 1}\n${text}\n`)
    );
    text = `saved${'x'.repeat(i)}`;
    assert.deepEqual(
      await other(`echo ${text} > /tmp/ns/.f.tmp && mv /tmp/ns/.f.tmp /tmp/ns/f`),
      ok()
    );
  }
  assert.deepEqual(
    await bash('cat /tmp/ns/f; ls -a /tmp/ns', { cwd: '/' }),
    ok(`${text}\n.\n..\nf\n`)
  );
});
