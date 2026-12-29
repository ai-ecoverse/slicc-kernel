import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestRootChannel } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';

const JSPI = typeof WebAssembly.Suspending === 'function';
const TIMEOUT = { timeout: 300_000 };
const WAIT = 20_000;
const POLL = 5;
const NOTICED = 20;
const NATIVE = ['directoryIdAt', 'createExclusiveChild', 'discardEmptyClaim', 'getUniqueId'];

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (!e.isFile() || /^lib\/libpython[^/]*\.a$/.test(file)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

function withoutNativeCreate(dir) {
  return new Proxy(dir, {
    get(target, key) {
      if (NATIVE.includes(key)) return undefined;
      if (key === 'getDirectoryHandle')
        return async (...args) => withoutNativeCreate(await target.getDirectoryHandle(...args));
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const inTime = (promise, what) =>
  Promise.race([
    promise,
    sleep(WAIT, undefined, { ref: false }).then(() => {
      throw new Error(`waited too long for ${what}`);
    }),
  ]);

async function isLocked(name, how) {
  const locks = await navigator.locks.query();
  return (locks[how] ?? []).some((lock) => lock.name === name);
}

async function endsOrWaits(acting, lock) {
  const held = await isLocked(lock, 'held');
  const work = acting();
  let ended = false;
  const end = work.then(() => {
    ended = true;
  });
  for (const started = performance.now(); performance.now() - started < WAIT; ) {
    await Promise.race([end, sleep(POLL)]);
    if (ended) return { work, waits: false };
    if (held && (await isLocked(lock, 'pending'))) return { work, waits: true };
  }
  throw new Error(`the other tab neither ended nor waits for ${lock}`);
}

const OPENER = `export default async function main(ctx) {
  const [, path, how, ...more] = ctx.argv;
  const options = { read: true, write: true, create: true, mode: 0o640 };
  for (const name of more) options[name] = true;
  try {
    const f = how === 'sync' ? ctx.sync.open(path, options) : await ctx.open(path, options);
    await ctx.write(1, 'size ' + (await f.size()));
    await f.close();
  } catch (err) {
    await ctx.write(1, String(err.code ?? err));
  }
}`;

let roots = 0;

async function tabs(t, { root = memoryRoot(), options = {}, packages = [] } = {}) {
  const store = new MemoryMeta();
  const hold = { path: undefined, at: 0, seen: 0 };
  const meta = new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      if (key !== 'get' && key !== 'fresh') return value.bind(target);
      return async (paths) => {
        const got = await value.call(target, paths);
        if (paths.includes(hold.path) && ++hold.seen === hold.at) {
          hold.reached.resolve(true);
          await hold.resume.promise;
        }
        return got;
      };
    },
  });
  t.after(() => hold.resume?.resolve());
  const channel = `slicc-kernel-dirs:create-${process.pid}-${roots++}`;
  setTestRootChannel(channel);
  const kernel = await createNodeKernel({ root, meta, ...options });
  t.after(() => kernel.terminate());
  const other = await createNodeKernel({ root, meta: store, ...options });
  setTestRootChannel(undefined);
  t.after(() => other.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  await kernel.writeFile(
    '/node_modules/opener/package.json',
    JSON.stringify({
      name: 'opener',
      slicc: { commands: { opener: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/opener/main.mjs', OPENER);
  await kernel.run(['bash', '-c', 'mkdir -p /tmp && chmod 777 /tmp'], { cwd: '/' });
  const stored = async (name) => {
    try {
      const file = await (await root.getDirectoryHandle('tmp')).getFileHandle(name);
      return await (await file.getFile()).text();
    } catch (err) {
      return err.name === 'NotFoundError' ? 'absent' : String(err);
    }
  };
  const facts = async (path) => {
    const r = await inTime(other.run(['stat', '-c', '%u %a', path], { cwd: '/' }), 'stat');
    return r.stdout.trim();
  };
  let files = 0;
  const held = async (argv, at, act, more = {}, before) => {
    const name = `f${files++}`;
    const path = `/tmp/${name}`;
    if (before) await before(path);
    Object.assign(hold, { path, at, seen: 0 });
    hold.reached = Promise.withResolvers();
    hold.resume = Promise.withResolvers();
    const run = kernel.run(argv(path), { cwd: '/tmp', ...more });
    const ended = run.then(() => false);
    if (!(await inTime(Promise.race([hold.reached.promise, ended]), 'the open'))) {
      const { stdout, stderr } = await run;
      return { ended: true, says: stdout.trim() + stderr, bytes: await stored(name), path };
    }
    const found = await stored(name);
    const lock = `slicc-excl:${channel}:${path}`;
    const { work, waits } = await endsOrWaits(() => act(path, found), lock);
    if (!waits) await sleep(NOTICED);
    const made = waits ? undefined : await facts(path);
    hold.resume.resolve();
    const { stdout, stderr } = await inTime(run, 'the program');
    await inTime(work, 'the other tab');
    return {
      says: stdout.trim() + stderr,
      found,
      bytes: await stored(name),
      keptFacts: waits || (await facts(path)) === made,
      waits,
    };
  };
  const everywhere = async (argv, act, more, before) => {
    const all = [];
    for (let at = 1; at < 200; at++) {
      const got = await held(argv, at, act, more, before);
      if (got.ended) return all;
      all.push({ at, ...got });
    }
    throw new Error('the open never ended');
  };
  return { kernel, other, held, everywhere, facts };
}

const opener =
  (how, ...more) =>
  (path) => ['opener', path, how, ...more];
const making = (create) => async (path, found) => (found === 'absent' ? create(path) : undefined);

const wrong = (all, ok) =>
  all.filter((got) => got.found === 'absent' && !ok(got)).map(({ found, ...got }) => got);

const ROOTS = [
  ['whose root creates files exclusively', () => memoryRoot()],
  ['whose root, like Chrome’s, has no exclusive create', () => withoutNativeCreate(memoryRoot())],
];

for (const [where, root] of ROOTS) {
  test(
    `an open that may create a file never empties or relabels one another tab makes during it, in tabs ${where}: whichever lookup the other tab's create falls in, the open finds that file and its bytes, exclusive create answers EEXIST, and truncate empties it but leaves its owner and mode (#2815)`,
    TIMEOUT,
    async (t) => {
      const k = await tabs(t, { root: root() });
      const creators = {
        'whole-file write': making((path) => k.other.writeFile(path, 'PEER')),
        'shell redirect': making((path) =>
          k.other.run(['bash', '-c', `printf PEER > ${path}`], { cwd: '/' })
        ),
      };
      const kept = (says) => (got) =>
        got.keptFacts && got.bytes === 'PEER' && (got.waits || got.says === says);
      const got = {};
      const reached = {};
      for (const [who, act] of Object.entries(creators))
        for (const [what, argv, ok] of [
          ['create', opener('async'), kept('size 4')],
          ['create through ctx.sync', opener('sync'), kept('size 4')],
          ['exclusive create', opener('async', 'exclusive'), kept('EEXIST')],
          [
            'create and truncate',
            opener('async', 'truncate'),
            (r) => r.keptFacts && (r.waits || (r.says === 'size 0' && r.bytes === '')),
          ],
        ]) {
          const all = await k.everywhere(argv, act);
          got[`${what}, ${who}`] = wrong(all, ok);
          reached[`${what}, ${who}`] = all.filter((r) => r.found === 'absent' && !r.waits).length;
        }
      assert.deepEqual(got, Object.fromEntries(Object.keys(got).map((key) => [key, []])));
      for (const [key, n] of Object.entries(reached)) assert.ok(n > 5, `${key}: ${n} lookups`);
    }
  );
}

test(
  'an open that may create a file makes an empty one with the mode asked for when there is none, keeps the bytes and mode of one that is there, and makes it again when another tab removes it during the open (#2815)',
  TIMEOUT,
  async (t) => {
    const k = await tabs(t);
    const none = async () => undefined;
    const alone = await k.held(opener('async'), 0, none);
    assert.deepEqual([alone.says, alone.bytes, await k.facts(alone.path)], ['size 0', '', '0 640']);
    const there = await k.held(opener('async'), 0, none, {}, (path) =>
      k.kernel.writeFile(path, 'THERE')
    );
    assert.deepEqual(
      [there.says, there.bytes, await k.facts(there.path)],
      ['size 5', 'THERE', '0 644']
    );
    const removed = await k.everywhere(
      opener('async'),
      (path) => k.other.run(['rm', '-f', path], { cwd: '/' }),
      {},
      (path) => k.kernel.writeFile(path, 'THERE')
    );
    assert.ok(removed.length > 5);
    assert.deepEqual(
      removed.filter((got) => !/^size [05]$/.test(got.says)),
      []
    );
  }
);

const GOING = {
  removes: (k) => (path) => k.other.run(['rm', '-f', path], { cwd: '/' }),
  'renames it away': (k) => (path) =>
    k.other.run(['bash', '-c', `[ ! -e ${path} ] || mv ${path} ${path}.gone`], { cwd: '/' }),
};

const ends = async (k, argv, act) => {
  const all = await k.everywhere(argv, act, { user: 'cone' });
  return all.filter((got) => got.found !== 'absent').length;
};

for (const how of ['async', 'sync'])
  test(
    `with users enforced, an open that creates a file ends when another tab removes or renames that file before it has, at whichever lookup that falls, ${how === 'sync' ? 'through ctx.sync' : 'through ctx.open'} (#3075)`,
    TIMEOUT,
    async (t) => {
      const k = await tabs(t, { options: { users: 'enforce' } });
      await k.kernel.users.add({ name: 'cone' });
      for (const [what, act] of Object.entries(GOING))
        assert.ok((await ends(k, opener(how), act(k))) > 0, what);
    }
  );

test(
  'with users enforced, an open that may create a file is checked against the file another tab made during it, and leaves that file as it is (#2815)',
  TIMEOUT,
  async (t) => {
    const k = await tabs(t, { options: { users: 'enforce' } });
    await k.kernel.users.add({ name: 'cone' });
    const act = making((path) =>
      k.other.run(['bash', '-c', `umask 077; printf PEER > ${path}`], { cwd: '/' })
    );
    const all = await k.everywhere(opener('async'), act, { user: 'cone' });
    assert.ok(all.filter((got) => got.found === 'absent' && !got.waits).length > 5);
    assert.deepEqual(
      wrong(
        all,
        (got) => got.keptFacts && got.bytes === 'PEER' && (got.waits || got.says === 'EACCES')
      ),
      []
    );
  }
);

const PYTHON = (thread) => (path) => [
  'python3',
  '-c',
  [
    'import os, threading',
    'def main():',
    `    fd = os.open('${path}', os.O_RDWR | os.O_CREAT, 0o640)`,
    "    print('size', os.fstat(fd).st_size)",
    ...(thread ? ['t = threading.Thread(target=main)', 't.start()', 't.join()'] : ['main()']),
  ].join('\n'),
];

const SPAWN = (path) => [
  'python3',
  '-c',
  [
    'import os',
    `actions = [(os.POSIX_SPAWN_OPEN, 1, '${path}', os.O_RDWR | os.O_CREAT, 0o640)]`,
    "pid = os.posix_spawn('/usr/bin/true', ['true'], os.environ, file_actions=actions)",
    'os.waitpid(pid, 0)',
    `print('size', os.stat('${path}').st_size)`,
  ].join('\n'),
];

const PROGRAMS = {
  'an Emscripten shell appending': (path) => [
    'bash',
    '-c',
    `exec 3>>${path}; echo size $(stat -c %s ${path})`,
  ],
  'a WASIX program': PYTHON(false),
  'a WASIX program’s thread': PYTHON(true),
  'a WASIX posix_spawn file action': SPAWN,
};

const WASI_OPENER = `(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get" (func $args (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    (local $end i32)
    (drop (call $args (i32.const 0) (i32.const 64)))
    (local.set $end (i32.load (i32.const 4)))
    (loop $next
      (local.set $end (i32.add (local.get $end) (i32.const 1)))
      (br_if $next (i32.load8_u (local.get $end))))
    (call $exit (call $open (i32.const 3) (i32.const 0) (i32.load (i32.const 4)) (i32.sub (local.get $end) (i32.load (i32.const 4))) (i32.const 1) (i64.const 0x1fffffff) (i64.const 0x1fffffff) (i32.const 0) (i32.const 32)))))`;

async function installWasiOpener(kernel) {
  const mod = (await wabtInit()).parseWat('wasi-opener.wat', WASI_OPENER);
  await kernel.writeFile(
    '/node_modules/wasi-opener/package.json',
    JSON.stringify({ slicc: { abi: 'wasi', commands: { 'wasi-opener': { wasm: 'main.wasm' } } } })
  );
  await kernel.writeFile(
    '/node_modules/wasi-opener/main.wasm',
    new Uint8Array(mod.toBinary({}).buffer)
  );
  mod.destroy();
}

const OPENERS = {
  ...PROGRAMS,
  'a WASI program': (path) => ['wasi-opener', path.slice('/tmp/'.length)],
};

const HOSTS = [
  ['with the Emscripten glue', {}],
  ['with Emscripten run by the kernel', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];

for (const [where, options] of HOSTS)
  test(`an Emscripten or WASIX program's open that may create a file keeps the bytes, owner and mode of one another tab makes during it, ${where} (#2815)`, {
    ...TIMEOUT,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const k = await tabs(t, { options, packages: ['wasix-python'] });
    const act = making((path) => k.other.writeFile(path, 'PEER'));
    const got = {};
    for (const [who, argv] of Object.entries(PROGRAMS)) {
      const all = await k.everywhere(argv, act);
      assert.ok(all.length > 0, who);
      got[who] = wrong(
        all,
        (r) => r.keptFacts && r.bytes === 'PEER' && (r.waits || r.says === 'size 4')
      );
    }
    assert.deepEqual(got, Object.fromEntries(Object.keys(PROGRAMS).map((who) => [who, []])));
  });

for (const [where, options] of HOSTS)
  test(`with users enforced, an Emscripten, WASI or WASIX program's open that creates a file ends when another tab removes that file before it has, ${where} (#3075)`, {
    ...TIMEOUT,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const k = await tabs(t, {
      options: { users: 'enforce', ...options },
      packages: ['wasix-python'],
    });
    await installWasiOpener(k.kernel);
    await k.kernel.users.add({ name: 'cone' });
    let made = 0;
    for (const argv of Object.values(OPENERS)) made += await ends(k, argv, GOING.removes(k));
    assert.ok(made > 5, `${made} lookups after the file was made`);
  });
