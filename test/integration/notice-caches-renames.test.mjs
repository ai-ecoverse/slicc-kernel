import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { freeze, pair, py, waiting } from './notice-caches.mjs';
import { parentMissOperation } from './notice-parent-probe.mjs';

const chrome = await launch();
after(() => chrome.close());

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
