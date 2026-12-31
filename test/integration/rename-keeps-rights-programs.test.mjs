import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { clock } from './rename-cut-short.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';

const JS = `export default async function main(ctx) {
  const [, how, from, to] = ctx.argv;
  try {
    if (how === 'sync') ctx.sync.fs.rename(from, to);
    else await ctx.fs.rename(from, to);
  } catch (err) { await ctx.write(1, err.code); }
}`;

const PYTHON = `
import errno, os, sys, threading
def move():
    try: os.rename(sys.argv[1], sys.argv[2])
    except OSError as err: print(errno.errorcode[err.errno], end='')
if sys.argv[3:]:
    t = threading.Thread(target=move); t.start(); t.join()
else: move()
`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "path_rename"
    (func $rename (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "wasi-oldwasi-new")
  (func (export "_start")
    (call $exit (call $rename (i32.const 3) (i32.const 0) (i32.const 8)
      (i32.const 3) (i32.const 8) (i32.const 8)))))`;
const WASI_ENOSPC = 51;

const HOSTS = [
  ['programs in their Emscripten glue', {}],
  ["Emscripten programs with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['the async host', { blocking: 'async', emscripten: 'kernel' }],
];

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || /^libpython.*\.a$/.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`,
      await readFile(file)
    );
  }
}

async function command(kernel, name, abi, file, bytes) {
  const commands = { [name]: { abi, [abi === 'js' ? 'module' : 'wasm']: file } };
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ name, slicc: { commands } })
  );
  await kernel.writeFile(`/node_modules/${name}/${file}`, bytes);
}

function foldersStay(t, root) {
  const proto = Object.getPrototypeOf(root);
  const { move } = proto;
  proto.move = undefined;
  t.after(() => {
    proto.move = move;
  });
}

class FullMeta extends MemoryMeta {
  full = false;
  slow = 0;
  late = false;
  cut;
  go = { promise: new Promise(() => {}) };

  async update(path, change) {
    if (this.late && path.startsWith('/.slicc-renames/') && (await this.get([path]))[0])
      throw new DOMException('no room for metadata', 'QuotaExceededError');
    return super.update(path, change);
  }

  async move(...args) {
    if (this.cut?.(args[0])) await this.go.promise;
    if (this.full && this.slow) await setTimeout(this.slow);
    if (this.full) throw new DOMException('no room for metadata', 'QuotaExceededError');
    return super.move(...args);
  }
}

async function prepared(t, options) {
  const root = memoryRoot();
  const meta = new FullMeta();
  let kernel;
  const start = async () => {
    await kernel?.terminate();
    kernel = await createNodeKernel({ root, meta, users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    return kernel;
  };
  await start();
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await command(kernel, 'jsmv', 'js', 'main.mjs', JS);
  const wabt = await wabtInit();
  const wasm = wabt.parseWat('move.wat', WASI).toBinary({}).buffer;
  await command(kernel, 'wasimv', 'wasi', 'move.wasm', new Uint8Array(wasm));
  for (const name of ['alice', 'bob']) await kernel.users.add({ name });
  const ok = { status: 0, stdout: '', stderr: '' };
  assert.deepEqual(await kernel.run(['mkdir', '-m', '777', '/srv'], { cwd: '/' }), ok);

  const as = (user, script, cwd = '/srv', on = kernel) =>
    on.run(['bash', '-c', script], { user, cwd });
  const run = (argv) => (cwd) => kernel.run(argv, { user: 'alice', cwd });
  const python = (name, ...more) =>
    run(['python3', '-c', PYTHON, `${name}-old`, `${name}-new`, ...more]);
  const js = (how) => (cwd) => run(['jsmv', how, `${cwd}/${how}-old`, `${cwd}/${how}-new`])(cwd);
  const programs = {
    mv: run(['mv', 'mv-old', 'mv-new']),
    wasi: run(['wasimv']),
    wasix: python('wasix'),
    pthread: python('pthread', 'thread'),
    ...(options.blocking !== 'async' && { async: js('async'), sync: js('sync') }),
  };
  return { root, meta, start, as, programs, names: Object.keys(programs), ok };
}

const NO_SPACE = /No space left on device/;
async function fails(name, { status, stdout, stderr }, said = NO_SPACE) {
  if (name === 'mv') assert.match(stderr, said);
  else if (name === 'wasi') assert.equal(status, WASI_ENOSPC, stderr);
  else assert.equal(stdout, 'ENOSPC', `${name}: ${stderr}`);
}

for (const [host, options] of HOSTS)
  test(`a folder that ${host} rename without room for its metadata stays its owner's, and a later start finishes it`, {
    timeout: 300_000,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const root = memoryRoot();
    foldersStay(t, root);
    const meta = new FullMeta();
    const start = async () => {
      const kernel = await createNodeKernel({ root, meta, users: 'enforce', ...options });
      t.after(() => kernel.terminate());
      return kernel;
    };
    const kernel = await start();
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
    await command(kernel, 'jsmv', 'js', 'main.mjs', JS);
    const wabt = await wabtInit();
    const wasm = wabt.parseWat('move.wat', WASI).toBinary({}).buffer;
    await command(kernel, 'wasimv', 'wasi', 'move.wasm', new Uint8Array(wasm));
    for (const name of ['alice', 'bob']) await kernel.users.add({ name });

    const as = (user, argv, on = kernel) => on.run(argv, { user, cwd: '/srv' });
    const python = (name, ...more) => [
      'python3',
      '-c',
      PYTHON,
      `${name}-old`,
      `${name}-new`,
      ...more,
    ];
    const js = (how) => ['jsmv', how, `/srv/${how}-old`, `/srv/${how}-new`];
    const programs = {
      mv: ['mv', 'mv-old', 'mv-new'],
      wasi: ['wasimv'],
      wasix: python('wasix'),
      pthread: python('pthread', 'thread'),
      ...(options.blocking !== 'async' && { async: js('async'), sync: js('sync') }),
    };
    const names = Object.keys(programs);
    const made = await kernel.run(['bash', '-c', 'mkdir -m 777 /srv'], { cwd: '/' });
    assert.deepEqual(made, { status: 0, stdout: '', stderr: '' });
    const folders = await as('alice', [
      'bash',
      '-c',
      `for n in ${names.join(' ')}; do
        mkdir -m 700 $n-old && mkdir -m 755 $n-old/open && mkdir -m 700 $n-old/open/private &&
        echo secret > $n-old/key && echo secret > $n-old/open/private/key || exit 1
      done`,
    ]);
    assert.deepEqual(folders, { status: 0, stdout: '', stderr: '' });

    meta.full = true;
    for (const [name, argv] of Object.entries(programs)) {
      const r = await as('alice', argv);
      if (name === 'mv') assert.match(r.stderr, NO_SPACE);
      else if (name === 'wasi') assert.equal(r.status, WASI_ENOSPC, r.stderr);
      else assert.equal(r.stdout, 'ENOSPC', `${name}: ${r.stderr}`);
    }
    const look = `for n in ${names.join(' ')}; do
      stat -c '%n %U %a' $n-new $n-new/open $n-new/open/private; cat $n-new/key; done`;
    const expected = names
      .map(
        (n) =>
          `${n}-new alice 700\n${n}-new/open alice 755\n${n}-new/open/private alice 700\nsecret\n`
      )
      .join('');
    assert.deepEqual(await as('alice', ['bash', '-c', look]), {
      status: 0,
      stdout: expected,
      stderr: '',
    });
    for (const name of names) {
      const bob = await as('bob', [
        'bash',
        '-c',
        `cat ${name}-new/key ${name}-new/open/private/key; ls ${name}-new`,
      ]);
      assert.equal(bob.stdout, '', name);
      assert.equal(bob.stderr.match(/Permission denied/g)?.length, 3, bob.stderr);
    }

    meta.full = false;
    await kernel.terminate();
    const later = await start();
    assert.deepEqual(await as('alice', ['bash', '-c', look], later), {
      status: 0,
      stdout: expected,
      stderr: '',
    });
    const all = names.flatMap((n) =>
      ['', '/key', '/open', '/open/private', '/open/private/key'].map((at) => `${n}-new${at}`)
    );
    const listed = await as('alice', ['bash', '-c', 'shopt -s globstar; printf "%s\\n" **'], later);
    assert.deepEqual(listed.stdout.trim().split('\n').sort(), all.sort());
    assert.deepEqual(await meta.under('/.slicc-renames'), []);
  });

for (const [host, options] of HOSTS)
  test(`the old name of a folder that ${host} rename without room for the end of the move is gone, also for a second try, and a later start removes what is left of it`, {
    timeout: 300_000,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    clock(t);
    const { root, meta, start, as, programs, names, ok } = await prepared(t, options);
    foldersStay(t, root);
    const made = await as(
      'alice',
      `for n in ${names.join(' ')}; do
        mkdir -m 755 $n-old && echo open > $n-old/open && echo secret > $n-old/key && chmod 600 $n-old/key || exit 1
      done`
    );
    assert.deepEqual(made, ok);

    meta.late = true;
    const gone = /No space left on device|cannot stat 'mv-old'/;
    for (const name of names) await fails(name, await programs[name]('/srv'), gone);
    for (const n of names) {
      const again = await as('alice', `mv ${n}-old ${n}-new`);
      assert.match(again.stderr, /cannot stat/, n);
    }
    const seen = await as('alice', "shopt -s globstar; stat -c '%n %U %a' **; cat *-new/key");
    const all = names
      .flatMap((n) => [`${n}-new alice 755`, `${n}-new/key alice 600`, `${n}-new/open alice 644`])
      .sort();
    const secrets = names.map(() => 'secret');
    assert.deepEqual(seen.stdout.trim().split('\n').sort(), [...all, ...secrets].sort());
    const bob = await as('bob', 'cat *-new/key');
    assert.equal(bob.stdout, '');
    assert.equal(bob.stderr.match(/Permission denied/g)?.length, names.length, bob.stderr);

    meta.late = false;
    const later = await start();
    const left = await as('alice', "shopt -s globstar; stat -c '%n %U %a' **", '/srv', later);
    assert.deepEqual(left.stdout.trim().split('\n').sort(), all);
  });

for (const [host, options] of HOSTS)
  test(`the files of a folder that ${host} rename with little room for its records keep their modes, also when its owner opens it and moves and copies files out of it before the rename is finished`, {
    timeout: 300_000,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    clock(t);
    const { root, meta, start, as, programs, names, ok } = await prepared(t, options);
    foldersStay(t, root);
    const each = names.join(' ');
    const made = `for n in ${each}; do
      mkdir $n-other && mkdir -m 755 $n-old && for i in {1..12}; do echo mine > $n-old/f$i; done && chmod 600 $n-old/f* || exit 1
    done`;
    assert.deepEqual(await as('alice', made), ok);
    meta.full = true;
    for (const name of names) {
      meta.limit = (await meta.all()).length + 6;
      await fails(name, await programs[name]('/srv'));
    }
    const uses = ['rm -r $n-old', 'mv $n-old $n-new', 'mv -T $n-other $n-old'];
    for (const use of uses) {
      const { stderr } = await as('alice', `for n in ${each}; do ${use}; done`);
      const said = stderr.trim().split('\n');
      assert.ok(said.length >= names.length, stderr);
      for (const line of said) assert.match(line, NO_SPACE, use);
    }
    meta.full = false;
    meta.limit = Number.POSITIVE_INFINITY;
    const opens = `for n in ${each}; do
      chmod 755 $n-new && mv $n-new/f1 $n-out && cp $n-new/f2 $n-copy || exit 1
    done`;
    assert.deepEqual(await as('alice', opens), ok);
    const look = `for n in ${each}; do stat -c '%U %a' $n-new/f3 $n-out $n-copy; done | sort | uniq -c`;
    const same = { ...ok, stdout: `${String(3 * names.length).padStart(7)} alice 600\n` };
    const closed = async (kernel) => {
      assert.deepEqual(await as('alice', look, '/srv', kernel), same);
      const read = names.map((n) => `cat ${n}-new/f3 ${n}-out ${n}-copy`).join('; ');
      const bob = await as('bob', read, '/srv', kernel);
      assert.equal(bob.stdout, '');
      assert.equal(bob.stderr.match(/Permission denied/g)?.length, 3 * names.length, bob.stderr);
    };
    await closed();
    assert.deepEqual(await as('alice', `mv ${names[0]}-old ${names[0]}-new && ls`), {
      ...ok,
      stdout: names
        .flatMap((n) => ['copy', 'new', 'other', 'out'].map((end) => `${n}-${end}\n`))
        .sort()
        .join(''),
    });
    await closed();
    await closed(await start());
  });

const FINISHES = {
  'a later start': (start) => start(),
  'a program that looks once there is room': async (_start, as, names) => {
    const all = 'alice 755\n'.repeat(names.length);
    const look = "stat -c '%U %a' *-new";
    for (let i = 0; (await as('alice', look)).stdout !== all; i++) {
      assert.ok(i < 300);
      await setTimeout(100);
    }
  },
};

for (const [host, options] of HOSTS)
  for (const [how, finish] of Object.entries(FINISHES))
    test(`a folder with another user's private file that ${host} rename with little room for metadata is closed to its owner until ${how} gives it back`, {
      timeout: 300_000,
      skip: options.blocking === 'async' && !JSPI,
    }, async (t) => {
      const { root, meta, start, as, programs, names, ok } = await prepared(t, options);
      foldersStay(t, root);
      const each = names.join(' ');
      const made = await as(
        'alice',
        `for n in ${each}; do
        mkdir -m 755 $n-old && mkdir -m 777 $n-old/open && for i in {1..12}; do echo mine > $n-old/f$i; done &&
        chmod 600 $n-old/f* || exit 1
      done`
      );
      assert.deepEqual(made, ok);
      const theirs = `for n in ${each}; do echo secret > $n-old/open/bobs && chmod 600 $n-old/open/bobs; done`;
      assert.deepEqual(await as('bob', theirs), ok);

      meta.full = true;
      meta.slow = 150;
      const ends = [];
      for (const name of names) {
        meta.limit = (await meta.all()).length + 6;
        ends.push([name, await programs[name]('/srv')]);
      }
      meta.limit = (await meta.all()).length;
      const there = await as('root', `for n in ${each}; do cat $n-{old,new}/{open/bobs,f1}; done`);
      assert.deepEqual(there, { ...ok, stdout: 'secret\nmine\n'.repeat(2 * names.length) });
      const look = "stat -c '%n %U %a' *-new | sort";
      const shut = names.map((n) => `${n}-new root 700\n`).sort();
      for (const user of ['alice', 'bob']) {
        assert.deepEqual(await as(user, look), { ...ok, stdout: shut.join('') }, user);
        const read = names.map((n) => `cat ${n}-new/open/bobs ${n}-new/f1`).join('; ');
        const tried = await as(user, read);
        assert.equal(tried.stdout, '', user);
        assert.equal(
          tried.stderr.match(/Permission denied/g)?.length,
          2 * names.length,
          tried.stderr
        );
      }

      meta.full = false;
      meta.limit = Number.POSITIVE_INFINITY;
      const later = await finish(start, as, names);
      const kept = names.map((n) => `${n}-new alice 755\n${n}-new/open/bobs bob 600\n`);
      const again = `for n in ${each}; do stat -c '%n %U %a' $n-new $n-new/open/bobs; done; cat *-new/open/bobs`;
      const alice = await as('alice', again, '/srv', later);
      assert.equal(alice.stdout, kept.join(''));
      assert.equal(alice.stderr.match(/Permission denied/g)?.length, names.length, alice.stderr);
      const bob = await as('bob', again, '/srv', later);
      assert.deepEqual(bob, { ...ok, stdout: kept.join('') + 'secret\n'.repeat(names.length) });
      const said = /^mv: cannot stat 'mv-new\/mv-old': Permission denied\n$/;
      for (const [name, end] of ends) await fails(name, end, said);
    });

const SHARED_FOLDER = `mkdir -m 755 $n-old && mkdir -m 777 $n-old/open &&
  for i in {1..12}; do echo mine > $n-old/f$i; done && chmod 600 $n-old/f* && ln -s f1 $n-old/link || exit 1`;

for (const [host, options] of HOSTS)
  test(`a folder with another user's private file that ${host} move in one step stays at its old name without room for its metadata, and a later start finishes a move that was cut off`, {
    timeout: 300_000,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const { meta, start, as, programs, names, ok } = await prepared(t, options);
    const each = names.join(' ');
    const loop = (body) => `for n in ${each}; do ${body}; done`;
    assert.deepEqual(await as('alice', loop(SHARED_FOLDER)), ok);
    const theirs = 'echo secret > $n-old/open/bobs && chmod 600 $n-old/open/bobs';
    assert.deepEqual(await as('bob', loop(theirs)), ok);
    const tight = async () => {
      meta.limit = (await meta.all()).length + 6;
    };
    const look = (at) =>
      loop(`stat -c '%n %U %a' $n-${at} $n-${at}/open/bobs; cat $n-${at}/link $n-${at}/open/bobs`);
    const whole = async (at, kernel) => {
      const kept = names.map((n) => `${n}-${at} alice 755\n${n}-${at}/open/bobs bob 600\n`);
      const alice = await as('alice', look(at), '/srv', kernel);
      assert.equal(alice.stdout, kept.map((lines) => `${lines}mine\n`).join(''));
      assert.equal(alice.stderr.match(/Permission denied/g)?.length, names.length, alice.stderr);
      const bob = await as('bob', look(at), '/srv', kernel);
      assert.equal(bob.stdout, kept.map((lines) => `${lines}secret\n`).join(''));
      const list = await as('alice', 'ls', '/srv', kernel);
      assert.deepEqual(list, {
        ...ok,
        stdout: names
          .map((n) => `${n}-${at}\n`)
          .sort()
          .join(''),
      });
    };

    meta.full = true;
    for (const name of names) {
      await tight();
      await fails(name, await programs[name]('/srv'));
    }
    await whole('old');

    meta.full = false;
    const reached = new Map(names.map((name) => [`/srv/${name}-old`, Promise.withResolvers()]));
    meta.cut = (from) => {
      reached.get(from)?.resolve();
      return reached.has(from);
    };
    for (const name of names) {
      await tight();
      void programs[name]('/srv').catch(() => {});
      await reached.get(`/srv/${name}-old`).promise;
    }
    meta.limit = (await meta.all()).length;
    const shut = async (kernel) => {
      const mine = names.map((n) => `${n}-new root 700\n`).join('');
      for (const user of ['alice', 'bob']) {
        const tried = await as(
          user,
          loop("stat -c '%n %U %a' $n-new; cat $n-new/f1 $n-new/open/bobs"),
          '/srv',
          kernel
        );
        assert.equal(tried.stdout, mine, user);
        assert.equal(tried.stderr.match(/Permission denied/g)?.length, 2 * names.length, user);
      }
    };

    meta.cut = undefined;
    meta.full = true;
    await shut(await start());
    meta.full = false;
    meta.limit = Number.POSITIVE_INFINITY;
    await whole('new', await start());
  });

const NEW_AT_OLD = [
  ['echo new > $n-old', '600'],
  ['echo new > $n-made && cp $n-made $n-old && rm $n-made', '600'],
  ['mkdir $n-old', '700'],
  ['echo new > $n-made && mv $n-made $n-old', '600'],
  ['set -C; echo new > $n-old', '600'],
  ['ln -s nowhere $n-old', '777'],
];

for (const [host, options] of HOSTS)
  test(`a file that ${host} rename keeps its own owner and mode when another tab makes something new at the old name, and so does what is new`, {
    timeout: 300_000,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    setTestRootChannel(crypto.randomUUID());
    t.after(() => setTestRootChannel(undefined));
    const { root, meta, as, programs, names, ok } = await prepared(t, options);
    const other = await createNodeKernel({ root, meta, users: 'enforce', ...options });
    t.after(() => other.terminate());
    for (let from = 0; from < 2; from++) {
      const made = `rm -rf *; for n in ${names.join(' ')}; do echo sent > $n-old && chmod 600 $n-old; done`;
      assert.deepEqual(await as('root', 'rm -rf *'), ok);
      assert.deepEqual(await as('alice', made), ok);
      for (const [i, name] of names.entries()) {
        const [make, mode] = NEW_AT_OLD[(i + from * 3) % NEW_AT_OLD.length];
        const reached = Promise.withResolvers();
        meta.go = Promise.withResolvers();
        meta.cut = (path) => {
          if (path !== `/srv/${name}-old`) return false;
          meta.cut = undefined;
          reached.resolve();
          return true;
        };
        const renaming = programs[name]('/srv');
        await reached.promise;
        const making = await as('bob', `umask 077; n=${name}; ${make}`, '/srv', other);
        assert.deepEqual(making, ok, `${name}: ${make}`);
        meta.go.resolve();
        assert.equal((await renaming).status, 0, name);
        const look = `stat -c '%n %U %a' ${name}-new ${name}-old; cat ${name}-new`;
        const seen = `${name}-new alice 600\n${name}-old bob ${mode}\nsent\n`;
        for (const kernel of [undefined, other])
          assert.deepEqual(await as('alice', look, '/srv', kernel), { ...ok, stdout: seen }, make);
      }
    }
  });

for (const users of ['report', 'off'])
  test(`what a program renames and what another one of the same tab makes at its old name before the rename is stored both keep their own owner and mode: users: ${users}`, {
    timeout: 300_000,
  }, async (t) => {
    const meta = new FullMeta();
    const kernel = await createNodeKernel({ root: memoryRoot(), meta, users });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    if (users === 'report') for (const name of ['alice', 'bob']) await kernel.users.add({ name });
    const as = (user, script) =>
      kernel.run(['bash', '-c', script], { cwd: '/srv', ...(users === 'report' && { user }) });
    const ok = { status: 0, stdout: '', stderr: '' };
    assert.deepEqual(await kernel.run(['mkdir', '-m', '777', '/srv'], { cwd: '/' }), ok);
    const [alice, bob] = users === 'report' ? ['alice', 'bob'] : ['root', 'root'];
    for (const folder of [false, true])
      for (const [make, mode] of NEW_AT_OLD) {
        assert.deepEqual(await as('alice', 'rm -rf *'), ok);
        const old = folder
          ? 'mkdir -m 750 old && echo sent > old/f && chmod 640 old/f && ln -s f old/link'
          : 'echo sent > old && chmod 640 old';
        assert.deepEqual(await as('alice', old), ok);
        const reached = Promise.withResolvers();
        meta.go = Promise.withResolvers();
        meta.cut = (path) => {
          if (path !== '/srv/old') return false;
          meta.cut = undefined;
          reached.resolve();
          return true;
        };
        const renaming = as('alice', 'mv old new');
        await reached.promise;
        const making = as('bob', `umask 077; ${make.replaceAll('$n-', '')}`);
        await setTimeout(300);
        meta.go.resolve();
        assert.deepEqual([await renaming, await making], [ok, ok], make);
        const look = `stat -c '%n %U %a' new old; cat new${folder ? '/link; stat -c %a new/f' : ''}`;
        const seen = `new ${alice} ${folder ? 750 : 640}\nold ${bob} ${mode}\nsent\n${folder ? '640\n' : ''}`;
        assert.deepEqual(await as('alice', look), { ...ok, stdout: seen }, `${folder} ${make}`);
      }
  });

for (const [host, options] of HOSTS)
  test(`${host} can't make the old name of a folder again while its rename is unfinished, so its symlinks stay with it, and can once there is room`, {
    timeout: 300_000,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const { meta, as, programs, names, ok } = await prepared(t, options);
    const each = names.join(' ');
    const made = await as(
      'alice',
      `for n in ${each}; do
        mkdir $n-new $n-moved $n-old && echo mine > $n-new/key && ln -s key $n-new/link && echo other > $n-old/other || exit 1
      done`
    );
    assert.deepEqual(made, ok);
    meta.full = true;
    const moved = await as('alice', `for n in ${each}; do mv -T $n-new $n-moved; done`);
    assert.equal(moved.stderr.match(/No space left/g)?.length, names.length, moved.stderr);

    for (const name of names) {
      const { status, stdout, stderr } = await programs[name]('/srv');
      if (name === 'mv') assert.match(stderr, NO_SPACE);
      else if (name === 'wasi') assert.equal(status, WASI_ENOSPC, stderr);
      else assert.equal(stdout, 'ENOSPC', `${name}: ${stderr}`);
    }
    const others = [
      'mkdir',
      'mkdir -p',
      ': >',
      'echo x >',
      'ln -s key',
      'mkfifo',
      'cp mv-old/other',
    ];
    const tried = await as('alice', others.map((make) => `${make} mv-new`).join('\n'));
    assert.equal(tried.stderr.match(/No space left/g)?.length, others.length, tried.stderr);

    meta.full = false;
    for (const name of names)
      for (let i = 0; ; i++) {
        const { status, stdout } = await programs[name]('/srv');
        if (status === 0 && stdout === '') break;
        assert.ok(i < 100, name);
        await setTimeout(50);
      }
    const look = `for n in ${each}; do cat $n-new/other $n-moved/link; readlink $n-moved/link; done; ls`;
    const all = names.flatMap((n) => [`${n}-moved\n`, `${n}-new\n`]).sort();
    assert.deepEqual(await as('alice', look), {
      ...ok,
      stdout: 'other\nmine\nkey\n'.repeat(names.length) + all.join(''),
    });
  });

for (const [host, options] of HOSTS)
  test(`a file that ${host} rename without room for its metadata stays its owner's: at its old name, or, where it has replaced a file, at the new one, which a later start finishes`, {
    timeout: 300_000,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const { meta, start, as, programs, names, ok } = await prepared(t, options);
    const each = names.join(' ');
    const made = await as(
      'alice',
      `mkdir -m 777 free taken && for d in free taken; do for n in ${each}; do
        echo secret > $d/$n-old && chmod 600 $d/$n-old || exit 1
      done; done; ls -i */*-old | sort`
    );
    assert.equal(made.stderr, '');
    assert.deepEqual(await as('bob', `for n in ${each}; do echo old > taken/$n-new; done`), ok);

    meta.full = true;
    for (const dir of ['free', 'taken'])
      for (const name of names) await fails(name, await programs[name](`/srv/${dir}`));
    const there = await as('alice', 'ls free taken');
    const lines = (end) => names.map((n) => `${n}-${end}\n`).sort();
    const places = `free:\n${lines('old').join('')}\ntaken:\n${lines('new').join('')}`;
    assert.deepEqual(there, { ...ok, stdout: places });
    const look = `stat -c '%U %a' */* | sort | uniq -c; cat */* | sort | uniq -c`;
    const count = String(2 * names.length).padStart(7);
    const expected = { ...ok, stdout: `${count} alice 600\n${count} secret\n` };
    assert.deepEqual(await as('alice', look), expected);
    const bob = await as('bob', 'cat */*');
    assert.equal(bob.stdout, '');
    assert.equal(bob.stderr.match(/Permission denied/g)?.length, 2 * names.length, bob.stderr);

    meta.full = false;
    const later = await start();
    assert.deepEqual(await as('alice', look, '/srv', later), expected);
    const listed = await as('alice', 'ls -i */* | sort', '/srv', later);
    assert.equal(listed.stdout, made.stdout.replaceAll(/(taken.*)-old/g, '$1-new'));
  });

for (const [host, options] of HOSTS)
  test(`mv of a folder with more owned files than there are free metadata rows still succeeds: ${host}`, {
    timeout: 300_000,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const root = memoryRoot();
    const meta = new FullMeta();
    const kernel = await createNodeKernel({ root, meta, users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await kernel.users.add({ name: 'alice' });
    const as = (user, script) => kernel.run(['bash', '-c', script], { user, cwd: '/srv' });
    const ok = { status: 0, stdout: '', stderr: '' };
    assert.deepEqual(await kernel.run(['mkdir', '-m', '777', '/srv'], { cwd: '/' }), ok);
    assert.deepEqual(
      await as(
        'alice',
        'mkdir old && cd old && for i in {1..60}; do echo $i > f$i; done && chmod 600 f*'
      ),
      ok
    );
    const before = (await meta.all()).length;
    meta.limit = before + 8;
    assert.deepEqual(await as('alice', 'mv old new'), ok);
    const seen = await as('alice', "stat -c '%U %a' new new/f* | sort | uniq -c; cat new/f60; ls");
    assert.deepEqual(seen, {
      status: 0,
      stdout: '     60 alice 600\n      1 alice 755\n60\nnew\n',
      stderr: '',
    });
  });

for (const users of ['off', 'enforce'])
  test(`an open file is neither removed nor replaced when its metadata has no room, and both names stay as they were: users: ${users}`, async (t) => {
    const meta = new FullMeta();
    const kernel = await createNodeKernel({ root: memoryRoot(), meta, users });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    const run = (script) => kernel.run(['bash', '-c', script], { cwd: '/srv' });
    await kernel.run(['mkdir', '/srv'], { cwd: '/' });
    const files = 'stat -c "%n %a %i" *; cat *';
    const { stdout: before } = await run(
      `echo removed > a; echo replaced > b; echo new > c; chmod 600 *; ${files}`
    );
    meta.full = true;
    const tried = await run('exec 3<a 4<b; rm a; echo $?; mv c b; echo $?; cat <&3; cat <&4');
    assert.deepEqual(tried, {
      status: 0,
      stdout: '1\n1\nremoved\nreplaced\n',
      stderr: "rm: cannot remove 'a': Resource busy\nmv: cannot move 'c' to 'b': Resource busy\n",
    });
    assert.deepEqual(await run(files), { status: 0, stdout: before, stderr: '' });
    meta.full = false;
    const later = await run('exec 3<a; rm a; mv c b; cat <&3; stat -c "%n %a" *; cat *');
    assert.deepEqual(later, { status: 0, stdout: 'removed\nb 600\nnew\n', stderr: '' });
  });
