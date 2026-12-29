import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { holdMoves, start, tell } from './rename-hold-page.mjs';
import { joined } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const PYTHON = `
import errno, os, sys, threading
def change():
    try: os.chmod('new', 0o666); print('changed')
    except OSError as err: print(errno.errorcode[err.errno])
if sys.argv[1:]:
    t = threading.Thread(target=change); t.start(); t.join()
else: change()
`;
const JS = `export default async function main(ctx) {
  const change = () => ctx.argv[1] === 'sync'
    ? ctx.sync.fs.chmod('/srv/new', 0o666) : ctx.fs.chmod('/srv/new', 0o666);
  try { await change(); await ctx.write(1, 'changed'); } catch (err) { await ctx.write(1, err.code); }
}`;

const HOSTS = [
  ['programs in their Emscripten glue', {}],
  ["Emscripten programs with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { emscripten: 'kernel', blocking: 'async' }],
];

for (const [host, options] of HOSTS)
  test(`in OPFS nobody changes the mode of a file that another tab is about to replace, and it is its owner's again once that tab is closed: ${host}`, {
    timeout: 600_000,
  }, async (t) => {
    const { page } = await booted(chrome, t);
    await installPackage(page, 'wasm-coreutils');
    await installPackage(page, 'wasi-ripgrep');
    await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
    await page.evaluate(
      async (main, manifest) => {
        await window.opfs.write('node_modules/jschmod/main.mjs', main);
        await window.opfs.write('node_modules/jschmod/package.json', manifest);
      },
      JS,
      JSON.stringify({
        name: 'jschmod',
        slicc: { commands: { jschmod: { abi: 'js', module: 'main.mjs' } } },
      })
    );
    const kernel = async (tab, more, hold) => {
      await tab.evaluate(
        async (given, held) => {
          window.kernel?.terminate();
          const worker = held && new URL('/rename/hold-move-worker.js', location.href);
          await window.secondKernel(
            { users: 'enforce', ...given, ...(held && { worker }) },
            'kernel'
          );
        },
        more,
        hold
      );
    };
    await kernel(page, options, false);
    await page.evaluate(async () => {
      for (const name of ['alice', 'bob'])
        if (!(await window.kernel.users.list()).some((user) => user.name === name))
          await window.kernel.users.add({ name });
    });
    const run = (tab, user, argv) =>
      tab.evaluate((a, u) => window.kernel.run(a, { cwd: '/srv', user: u }), argv, user);
    const as = (user, script, tab = page) => run(tab, user, ['bash', '-c', script]);
    const made = await page.evaluate(() =>
      window.kernel.run(['bash', '-c', 'rm -rf /srv && mkdir -m 777 /srv'], { cwd: '/' })
    );
    assert.deepEqual(made, ok());

    const programs = {
      coreutils: ['chmod', '666', 'new'],
      wasix: ['python3', '-c', PYTHON],
      pthread: ['python3', '-c', PYTHON, 'thread'],
      ...(options.blocking !== 'async' && {
        async: ['jschmod', 'async'],
        sync: ['jschmod', 'sync'],
      }),
    };
    const tried = async (coreutils, code) => {
      for (const [name, argv] of Object.entries(programs)) {
        const { stdout, stderr } = await run(page, 'alice', argv);
        if (name === 'coreutils') assert.match(stderr, coreutils);
        else assert.equal(stdout.trim(), code, `${name}: ${stderr}`);
      }
    };
    const read = {
      coreutils: ['cat', 'new'],
      wasi: ['rg', '--no-config', '-N', '.', 'new'],
      wasix: ['python3', '-c', "print(open('new').read(), end='')"],
    };

    assert.deepEqual(await as('alice', 'echo sent > old && chmod 600 old'), ok());
    assert.deepEqual(await as('bob', 'echo replaced > new && chmod 600 new'), ok());
    const { stdout: numbers } = await as('alice', 'stat -c %i old new');

    const other = await page.tab();
    await other.goto('/');
    await other.until(() => typeof window.boot === 'function');
    await kernel(other, {}, true);
    await joined(page);
    await holdMoves(other);
    await other.evaluate(() => {
      window.moved = window.kernel.run(['mv', '-f', 'old', 'new'], { cwd: '/srv', user: 'alice' });
    });
    await other.until(() => window.steps.has('moving'));

    await tried(/busy/i, 'EBUSY');
    for (const user of ['alice', 'bob']) {
      const seen = await as(user, 'cat new');
      assert.equal(seen.stdout, '', user);
      assert.match(seen.stderr, /Permission denied/, user);
    }

    await other.close();
    await page.until(() =>
      window.kernel
        .run(['stat', '-c', '%U %a', 'new'], { cwd: '/srv' })
        .then(({ stdout }) => stdout === 'bob 600\n')
    );
    await tried(/not permitted/i, 'EPERM');
    for (const [name, argv] of Object.entries(read)) {
      const bobs = await run(page, 'bob', argv);
      assert.equal(bobs.stdout, 'replaced\n', `${name}: ${bobs.stderr}`);
      assert.equal((await run(page, 'alice', argv)).stdout, '', name);
    }
    assert.deepEqual(await as('alice', "cat old; stat -c '%n %U %a' *; stat -c %i old new"), {
      ...ok(`sent\nnew bob 600\nold alice 600\n${numbers}`),
    });
    assert.deepEqual(await as('alice', 'mv -f old new && cat new && ls'), ok('sent\nnew\n'));
  });

for (const [what, make, mode] of [
  ['writes a file', 'umask 077; echo new > old', '600'],
  ['copies a file', 'umask 077; echo new > made; cp made old; rm made', '600'],
  ['makes a folder', 'mkdir -m 700 old', '700'],
])
  test(`in OPFS a renamed file keeps its own owner and mode when another tab ${what} at the old name before the rename is stored, and so does what is new`, {
    timeout: 300_000,
  }, async (t) => {
    const { page } = await booted(chrome, t);
    await installPackage(page, 'wasm-coreutils');
    await start(page);
    const as = (user, script, tab = page) =>
      tab.evaluate(
        (s, u) => window.kernel.run(['bash', '-c', s], { cwd: '/srv', user: u }),
        script,
        user
      );
    const empty = await page.evaluate(() =>
      window.kernel.run(['bash', '-c', 'rm -rf /srv && mkdir -m 777 /srv'], { cwd: '/' })
    );
    assert.deepEqual(empty, ok());
    assert.deepEqual(await as('alice', 'echo sent > old && chmod 600 old'), ok());

    const other = await page.tab();
    await other.goto('/');
    await other.until(() => typeof window.boot === 'function');
    await other.evaluate(() => window.secondKernel({ users: 'enforce' }, 'kernel'));
    await joined(page);
    assert.deepEqual(await as('alice', 'cat old', other), ok('sent\n'));

    await tell(page, 'hold after', 'holding after');
    await page.evaluate(() => {
      const script = 'exec 3>>old; mv old new; echo more >&3 && exec 3>&-';
      window.moved = window.kernel.run(['bash', '-c', script], { cwd: '/srv', user: 'alice' });
    });
    await page.until(() => window.steps.has('moved'));
    assert.deepEqual(await as('bob', make, other), ok());
    const moved = await page.evaluate(() => {
      window.channel.postMessage('go on');
      return window.moved;
    });
    assert.deepEqual(moved, ok());
    const look = "stat -c '%n %U %a' new old; cat new";
    const seen = ok(`new alice 600\nold bob ${mode}\nsent\nmore\n`);
    for (const tab of [page, other]) assert.deepEqual(await as('alice', look, tab), seen);
    await start(page);
    assert.deepEqual(await as('alice', look), seen);
    await other.close();
  });
