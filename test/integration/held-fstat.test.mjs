import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const TIMEOUT = { timeout: 300_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const NO_JSPI = JSPI ? false : 'this Node has no WebAssembly.Suspending (JSPI)';
const ASYNC = { emscripten: 'kernel', blocking: 'async' };
const MODES = [
  ['in its glue', {}, false],
  ['the kernel runs itself', { emscripten: 'kernel' }, false],
  ['on the async (JSPI) host', ASYNC, NO_JSPI],
];

const FIXTURES = new Set(['pathfd', 'fallocfd', 'fallocpass']);

async function booted(t, options, ...packages) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  for (const name of packages) {
    if (!FIXTURES.has(name)) await install(kernel, name);
    else
      for (const file of ['package.json', `bin/${name}`, `bin/${name}.wasm`])
        await kernel.writeFile(
          `/node_modules/${name}/${file}`,
          await readFile(new URL(`fixtures/${name}/${file}`, import.meta.url))
        );
  }
  return async (argv, cwd = '/home/cone') => {
    const r = await kernel.run(argv, { user: 'cone', cwd });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(r.stderr, '');
    return r.stdout.trimEnd().split('\n');
  };
}

const GONE = `for how in unlink rename replace over; do
  rm -f gone moved
  printf abcdef > gone
  chmod 640 gone
  was=$(stat -c '%d %i %a %u %g' gone)
  exec 7<>gone
  case $how in
    unlink) rm gone ;;
    rename) mv gone moved ;;
    replace) rm gone; printf 1234 > gone ;;
    over) printf 1234 > other; mv other gone ;;
  esac
  seen=$how
  for is in -e -f -s; do [ $is /dev/fd/7 ] && seen="$seen $is"; done
  for name in gone moved; do [ /dev/fd/7 -ef $name ] && seen="$seen $name"; done
  [ "$(stat -L -c '%d %i %a %u %g' /dev/fd/7)" = "$was" ] && seen="$seen same"
  echo "$seen $(stat -L -c '%h %s %b' /dev/fd/7)"
  exec 7>&-
done`;

const ORDERS = ['after the pass', 'before the pass', 'by the child'].flatMap((when) =>
  ['unlink', 'rename', 'replace', 'over'].map((how) => `${how} ${when} ok`)
);

const NAMES = 'printf abcdef > gone; chmod 640 gone; ln gone moved; exec pathfd links $1';

const LINKED = `printf abcdef > gone
ln gone moved
exec 7<>gone
stat -L -c %h /dev/fd/7
rm gone
[ /dev/fd/7 -ef moved ] && stat -L -c %h /dev/fd/7
rm moved
[ -s /dev/fd/7 ] && stat -L -c %h /dev/fd/7`;

const PYTHON = `import os, sys, threading
def seen(fd): s = os.fstat(fd); return s.st_ino, s.st_dev, s.st_mode, s.st_size
def run(code):
    sys.stdout.flush()
    pid = os.posix_spawn('/usr/bin/python3', ['python3', '-c', 'import os; ' + code], os.environ)
    assert os.waitpid(pid, 0)[1] == 0
for when in ['before', 'after', 'child']:
    fd = os.open(when, os.O_CREAT | os.O_RDWR, 0o640)
    os.write(fd, b'abcdef')
    os.set_inheritable(fd, True)
    was = seen(fd)
    if when == 'before': os.unlink(when)
    run('os.unlink("child")' if when == 'child' else 'pass')
    if when == 'after': os.unlink(when)
    def show(who): print(when, who, seen(fd) == was, os.fstat(fd).st_nlink)
    show('parent')
    t = threading.Thread(target=show, args=['thread']); t.start(); t.join()
    run('s = os.fstat(%d); print("%s child", s.st_ino == %d, s.st_nlink)' % (fd, when, was[0]))
`;

for (const [where, options, skip] of MODES) {
  const how = { ...TIMEOUT, skip };

  test(
    `Emscripten programs ${where}: once a child was passed a file and its name is unlinked, renamed, taken by a new file or renamed over, fstat in the parent and in a later child answers for the open file: type, mode, owner, device, inode, size, blocks and links (#2779)`,
    how,
    async (t) => {
      const run = await booted(t, options, 'wasm-bash', 'wasm-coreutils');
      assert.deepEqual(await run(['bash', '-c', GONE]), [
        'unlink -e -f -s same 0 6 8',
        'rename -e -f -s moved same 1 6 8',
        'replace -e -f -s same 0 6 8',
        'over -e -f -s same 0 6 8',
      ]);
    }
  );

  test(
    `Emscripten programs ${where}: on a file system with hard links, fstat on a passed-on file counts the names left: two, one, none (#2779)`,
    how,
    async (t) => {
      const run = await booted(t, options, 'wasm-bash', 'wasm-coreutils');
      assert.deepEqual(await run(['bash', '-c', LINKED], '/dev/shm'), ['2', '1', '0']);
    }
  );

  for (const pass of ['spawn', 'fork'])
    test(
      `an Emscripten program ${where} and the child it passes a file to by ${pass} get the same answers from fstat, with O_PATH and after a write too, whether the name goes before the pass, after it or by the child, and count the names left on a file system with hard links (#2779)`,
      how,
      async (t) => {
        const run = await booted(t, options, 'pathfd', 'wasm-bash', 'wasm-coreutils');
        assert.deepEqual(await run(['pathfd', 'gone', pass]), ORDERS);
        const left = await run(['bash', '-c', NAMES, 'sh', pass], '/dev/shm');
        assert.deepEqual(left, ['two names ok', 'one name ok', 'no name ok']);
      }
    );
}

test(
  'posix_fallocate in a glue program grows a file it passed to a child, once its name is unlinked or renamed (#2779)',
  TIMEOUT,
  async (t) => {
    const run = await booted(t, {}, 'fallocfd', 'fallocpass');
    for (const how of ['unlink', 'rename'])
      assert.deepEqual(await run(['fallocpass', how]), ['ok', 'ok'], how);
  }
);

for (const [where, options, skip] of [
  ['', {}, false],
  [' on the async (JSPI) host', { blocking: 'async' }, NO_JSPI],
])
  test(`WASIX${where}: fstat on a file passed to a child and unlinked before it, after it or by the child keeps the inode and shows 0 links, in the parent, its thread and a later child (#2779)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const run = await booted(t, options, 'wasix-python');
    assert.deepEqual(
      await run(['python3', '-c', PYTHON]),
      ['before', 'after', 'child'].flatMap((when) =>
        ['parent', 'thread', 'child'].map((who) => `${when} ${who} True 0`)
      )
    );
  });

const JS = `export default async (ctx) => {
  const seen = ({ ino, size, nlink }) => [ino, size, nlink].join(' ');
  const path = '/dev/fd/7';
  const [plain, sync] = [seen(await ctx.fs.stat(path)), seen(ctx.sync.fs.stat(path))];
  await ctx.write(1, plain + (plain === sync ? '' : ', but ctx.sync ' + sync) + '\\n');
  return 0;
};`;

const PASSED = `printf abcdef > gone
was=$(stat -c %i gone)
ln gone moved 2>/dev/null
exec 7<>gone
seen() { echo "$(jsstat | sed "s/^$was /same /")"; }
seen
rm gone
seen
rm -f moved
seen`;

test(
  'a JS program that stats /dev/fd/N of a file its shell passed on gets the open file from ctx.fs and ctx.sync.fs: 0 links once its name is unlinked, and on a file system with hard links the names left (#2779)',
  TIMEOUT,
  async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce' });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasm-sed']) await install(kernel, name);
    const slicc = { commands: { jsstat: { abi: 'js', module: 'main.mjs' } } };
    await kernel.writeFile('/node_modules/jsstat/package.json', JSON.stringify({ slicc }));
    await kernel.writeFile('/node_modules/jsstat/main.mjs', JS);
    const got = {};
    for (const cwd of ['/tmp', '/dev/shm']) {
      const { stdout, stderr } = await kernel.run(['bash', '-c', PASSED], { cwd });
      got[cwd] = (stdout + stderr).trimEnd().split('\n');
    }
    assert.deepEqual(got, {
      '/tmp': ['same 6 ', 'same 6 0', 'same 6 0'],
      '/dev/shm': ['same 6 2', 'same 6 1', 'same 6 0'],
    });
  }
);
