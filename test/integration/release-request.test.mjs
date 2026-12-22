import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as kernels from '../../dist/node.js';
import * as testing from '../../dist/testing.js';

const { createNodeKernel, memoryRoot } = kernels;
const requestRelease = (...args) => kernels.requestRelease(...args);
const setTestRootChannel = (name) => testing.setTestRootChannel?.(name);

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const TIMEOUT = { timeout: 600_000 };

const ASYNC_HOLDER = `export default async function main(ctx) {
  const [, path, dir] = ctx.argv;
  const enc = (s) => new TextEncoder().encode(s);
  const wait = async (name) => {
    while (!(await ctx.fs.exists(dir + '/' + name))) await new Promise((r) => setTimeout(r, 5));
  };
  const tried = async (op) => {
    try {
      return (await op()) ?? 'ok';
    } catch (err) {
      return String(err?.code ?? err);
    }
  };
  const f = await ctx.open(path, { read: true, write: true });
  await f.write(0, enc('HELD-1'));
  await f.sync();
  await ctx.fs.writeFile(dir + '/opened', '');
  await wait('made');
  const w = await tried(async () => void (await f.write(6, enc('H2')), await f.sync()));
  const c = await tried(() => f.close());
  await ctx.fs.writeFile(dir + '/closed', 'write=' + w + ' close=' + c);
}
`;

const SYNC_HOLDER = `export default async function main(ctx) {
  const [, path, dir] = ctx.argv;
  const s = ctx.sync;
  const enc = (t) => new TextEncoder().encode(t);
  const nap = new Int32Array(new SharedArrayBuffer(4));
  const wait = (name) => {
    while (!s.fs.exists(dir + '/' + name)) Atomics.wait(nap, 0, 0, 5);
  };
  const tried = (op) => {
    try {
      return op() ?? 'ok';
    } catch (err) {
      return String(err?.code ?? err);
    }
  };
  const f = s.open(path, { read: true, write: true });
  f.write(0, enc('HELD-1'));
  f.sync();
  s.fs.writeFile(dir + '/opened', '');
  wait('made');
  const w = tried(() => void (f.write(6, enc('H2')), f.sync()));
  const c = tried(() => f.close());
  s.fs.writeFile(dir + '/closed', 'write=' + w + ' close=' + c);
}
`;

const OPENER = (dir) => `exec 4<>${dir}/k; : > ${dir}/reopened; printf LATER >&4; exec 4>&-`;

const PYTHON = (dir, threaded) =>
  [
    'import os, time, threading',
    `d = '${dir}'`,
    "fd = os.open(d + '/k', os.O_RDWR)",
    "os.write(fd, b'HELD-1')",
    'os.fsync(fd)',
    'def tried(op):',
    '    try:',
    '        return op()',
    '    except OSError as e:',
    "        return 'errno%d' % e.errno",
    'out = {}',
    'def late():',
    '    while not os.path.exists(d + "/made"): time.sleep(0.005)',
    "    out['w'] = tried(lambda: (os.pwrite(fd, b'H2', 6), os.fsync(fd)) and 'ok')",
    ...(threaded ? ['t = threading.Thread(target=late)', 't.start()'] : []),
    "open(d + '/opened', 'w').close()",
    threaded ? 't.join()' : 'late()',
    "c = tried(lambda: os.close(fd) or 'ok')",
    "open(d + '/closed', 'w').write('write=%s close=%s' % (out['w'], c))",
  ].join('\n');

const BASH = (dir) =>
  `exec 3<>${dir}/k; printf HELD-1 >&3; : > ${dir}/opened; until [ -e ${dir}/made ]; do :; done; printf H2 >&3 2>/dev/null; exec 3>&-; : > ${dir}/closed`;

async function install(kernel, name, skip) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    if (skip?.test(rel)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

let rooms = 0;

async function booted(t, options = {}, python = false) {
  const metadata = `release-${process.pid}-${rooms++}`;
  setTestRootChannel(`slicc-kernel-dirs:${metadata}`);
  const root = memoryRoot();
  const kernel = await createNodeKernel({ root, ...options });
  setTestRootChannel(undefined);
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  if (python) await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  for (const [name, source] of [
    ['holder', ASYNC_HOLDER],
    ['syncholder', SYNC_HOLDER],
  ]) {
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ name, slicc: { commands: { [name]: { abi: 'js', module: 'main.mjs' } } } })
    );
    await kernel.writeFile(`/node_modules/${name}/main.mjs`, source);
  }
  return { root, kernel, metadata, n: 0 };
}

async function dirOf(root, path, create = false) {
  let at = root;
  for (const part of path.split('/').filter(Boolean))
    at = await at.getDirectoryHandle(part, { create });
  return at;
}

async function stored(root, path) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  try {
    const dir = await dirOf(root, path.slice(0, path.lastIndexOf('/')));
    return await (await (await dir.getFileHandle(name)).getFile()).text();
  } catch (err) {
    return err?.name === 'NotFoundError' ? 'absent' : String(err);
  }
}

async function put(root, path, text) {
  const dir = await dirOf(root, path.slice(0, path.lastIndexOf('/')), true);
  const file = await dir.getFileHandle(path.slice(path.lastIndexOf('/') + 1), { create: true });
  const w = await file.createWritable();
  await w.write(text);
  await w.close();
}

async function until(root, path) {
  for (let i = 0; i < 24000; i++) {
    if ((await stored(root, path)) !== 'absent') return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`${path} never appeared`);
}

const HOLDERS = {
  js: (dir) => ['holder', `${dir}/k`, dir],
  jssync: (dir) => ['syncholder', `${dir}/k`, dir],
  bash: (dir) => ['bash', '-c', BASH(dir)],
  python: (dir) => ['python3', '-c', PYTHON(dir, false)],
  pthread: (dir) => ['python3', '-c', PYTHON(dir, true)],
};

const STALE = {
  js: 'write=ESTALE close=ok',
  jssync: 'write=ESTALE close=ok',
  bash: '',
  python: /^write=errno72 /,
  pthread: /^write=errno72 /,
};

async function released(k, holder, reason) {
  const dir = `/w${k.n++}`;
  await k.kernel.writeFile(`${dir}/k`, 'ORIGINAL');
  const held = k.kernel.run(HOLDERS[holder](dir), { cwd: '/' });
  await until(k.root, `${dir}/opened`);
  let opener;
  const wrote = await requestRelease(`${dir}/k`, { reason, metadata: k.metadata }, async () => {
    opener = k.kernel.run(['bash', '-c', OPENER(dir)], { cwd: '/' });
    await new Promise((r) => setTimeout(r, 100));
    const early = await stored(k.root, `${dir}/reopened`);
    if (reason === 'replace') await put(k.root, `${dir}/k`, 'RESTORED');
    else await (await dirOf(k.root, dir)).removeEntry('k');
    return early;
  });
  await k.kernel.writeFile(`${dir}/made`, '');
  await until(k.root, `${dir}/closed`);
  const h = await held;
  assert.equal(h.status, 0, h.stderr);
  const o = await opener;
  return {
    reopenedEarly: wrote !== 'absent',
    old: await stored(k.root, `${dir}/closed`),
    opener: o.status === 0 ? 'ok' : o.stderr.trim(),
    at: await stored(k.root, `${dir}/k`),
  };
}

const told = (want, got) =>
  (typeof want === 'string' ? want === got : want.test(got)) ? 'ESTALE' : got;

const RUNTIMES = [
  ['Emscripten glue', {}],
  ['Emscripten kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];

for (const [runtime, options] of RUNTIMES)
  for (const holder of Object.keys(HOLDERS)) {
    if (runtime === 'JSPI' && holder.startsWith('js')) continue;
    test(`${runtime}: requestRelease to replace a file ${holder} holds open lets the page write it once every kernel tab has let go: the open descriptor answers ESTALE after, its write never reaches the new bytes, and a new open waits for the request to end (#2676)`, {
      ...TIMEOUT,
      skip: runtime === 'JSPI' && !JSPI && 'this Node has no WebAssembly.Suspending (JSPI)',
    }, async (t) => {
      const k = await booted(t, options, holder.startsWith('p'));
      const got = await released(k, holder, 'replace');
      assert.deepEqual(
        { ...got, old: told(STALE[holder], got.old) },
        {
          reopenedEarly: false,
          old: 'ESTALE',
          opener: 'ok',
          at: 'LATERRED',
        }
      );
    });
  }

test(
  'requestRelease to remove a file a JS program holds open lets the page remove it, and the descriptor answers ESTALE after (#2676)',
  TIMEOUT,
  async (t) => {
    const k = await booted(t);
    const got = await released(k, 'js', 'remove');
    assert.deepEqual(got, {
      reopenedEarly: false,
      old: 'write=ESTALE close=ok',
      opener: 'ok',
      at: 'LATER',
    });
  }
);

function fakeTab(name, { speaks, answers = false }) {
  const tab = crypto.randomUUID();
  const ends = [];
  const hold = (lock) =>
    new Promise((granted) => {
      void navigator.locks.request(lock, () => {
        granted();
        return new Promise((end) => ends.push(end));
      });
    });
  const channel = new BroadcastChannel(name);
  if (answers)
    channel.onmessage = ({ data }) => {
      if (data?.releaseAsk)
        channel.postMessage({ releaseAnswer: data.releaseAsk.id, tab, ok: true });
      if (data?.releaseCommit)
        channel.postMessage({ releaseCommitted: data.releaseCommit, tab, ok: true });
    };
  return {
    ready: Promise.all([
      ...(speaks ? [hold(`${name}#release:${tab}`)] : []),
      hold(`${name}:${tab}`),
    ]),
    close: () => {
      for (const end of ends) end();
      channel.close();
    },
  };
}

test(
  'requestRelease with no kernel tab on the root writes at once, with an older kernel tab refuses with NoModificationAllowedError, with a tab that never answers gives up with TimeoutError, waits for a tab that dies, and an aborted signal stops it; the write runs only when every tab let go (#2676)',
  TIMEOUT,
  async (t) => {
    const metadata = `release-fake-${process.pid}`;
    const name = `slicc-kernel-dirs:${metadata}:watch`;
    const runs = [];
    const ask = (extra = {}) =>
      requestRelease('/f', { reason: 'replace', metadata, ...extra }, async () => {
        runs.push(extra.label ?? 'write');
        return 'wrote';
      }).then(
        (v) => v,
        (err) => err.name
      );
    const got = { alone: await ask({ label: 'alone' }) };
    const older = fakeTab(name, { speaks: false });
    await older.ready;
    got.older = await ask({ label: 'older' });
    older.close();
    const silent = fakeTab(name, { speaks: true });
    await silent.ready;
    got.silent = await ask({ label: 'silent', timeoutMs: 300 });
    const dying = fakeTab(name, { speaks: true });
    await dying.ready;
    setTimeout(() => dying.close(), 200);
    silent.close();
    got.dying = await ask({ label: 'dying', timeoutMs: 5000 });
    const answering = fakeTab(name, { speaks: true, answers: true });
    await answering.ready;
    got.answered = await ask({ label: 'answered' });
    const stop = new AbortController();
    const quiet = fakeTab(name, { speaks: true });
    await quiet.ready;
    setTimeout(() => stop.abort(), 100);
    got.aborted = await ask({ label: 'aborted', signal: stop.signal, timeoutMs: 5000 });
    quiet.close();
    answering.close();
    t.after(() => undefined);
    assert.deepEqual(
      [got, runs],
      [
        {
          alone: 'wrote',
          older: 'NoModificationAllowedError',
          silent: 'TimeoutError',
          dying: 'wrote',
          answered: 'wrote',
          aborted: 'AbortError',
        },
        ['alone', 'dying', 'answered'],
      ]
    );
  }
);

test(
  'a kernel tab refuses a release request of a protocol version it does not speak (#2676)',
  TIMEOUT,
  async (t) => {
    const k = await booted(t);
    const name = `slicc-kernel-dirs:${k.metadata}:watch`;
    const channel = new BroadcastChannel(name);
    t.after(() => channel.close());
    const answer = new Promise((resolve) => {
      channel.onmessage = ({ data }) => {
        if (data?.releaseAnswer === 'v2') resolve(data.refused ?? 'ok');
      };
    });
    channel.postMessage({
      releaseAsk: { id: 'v2', path: '/f', reason: 'replace', asker: `${name}#asker:v2`, v: 2 },
    });
    const late = new Promise((resolve) => setTimeout(() => resolve('no answer'), 5000).unref());
    assert.equal(await Promise.race([answer, late]), 'version');
  }
);

const nap = (ms) => new Promise((r) => setTimeout(r, ms));

const KEPT = {
  js: 'write=ok close=ok',
  jssync: 'write=ok close=ok',
  bash: '',
  python: 'write=ok close=ok',
  pthread: 'write=ok close=ok',
};

const BUSY = {
  js: 'write=EBUSY close=ok',
  jssync: 'write=EBUSY close=ok',
  bash: '',
  python: /^write=errno10 /,
  pthread: /^write=errno10 /,
};

function refusingTab(name) {
  const tab = crypto.randomUUID();
  const ends = [];
  const seen = { kernel: false };
  const hold = (lock) =>
    new Promise((granted) => {
      void navigator.locks.request(lock, () => {
        granted();
        return new Promise((end) => ends.push(end));
      });
    });
  const channel = new BroadcastChannel(name);
  channel.onmessage = ({ data }) => {
    if (data?.releaseAnswer === undefined || data.tab === tab || data.ok !== true) return;
    seen.kernel = true;
    channel.postMessage({ releaseAnswer: data.releaseAnswer, tab, refused: 'busy' });
  };
  return {
    seen,
    ready: Promise.all([hold(`${name}#release:${tab}`), hold(`${name}:${tab}`)]),
    close: () => {
      for (const end of ends) end();
      channel.close();
    },
  };
}

async function refusedRelease(k, holder) {
  const dir = `/w${k.n++}`;
  await k.kernel.writeFile(`${dir}/k`, 'ORIGINAL');
  const held = k.kernel.run(HOLDERS[holder](dir), { cwd: '/' });
  await until(k.root, `${dir}/opened`);
  const refuser = refusingTab(`slicc-kernel-dirs:${k.metadata}:watch`);
  await refuser.ready;
  const got = await requestRelease(
    `${dir}/k`,
    { reason: 'replace', metadata: k.metadata },
    async () => {
      await put(k.root, `${dir}/k`, 'RESTORED');
      return 'wrote';
    }
  ).then(
    (v) => v,
    (err) => err.name
  );
  refuser.close();
  await k.kernel.writeFile(`${dir}/made`, '');
  await until(k.root, `${dir}/closed`);
  const h = await held;
  assert.equal(h.status, 0, h.stderr);
  return {
    got,
    kernelAnswered: refuser.seen.kernel,
    old: await stored(k.root, `${dir}/closed`),
    at: await stored(k.root, `${dir}/k`),
  };
}

async function outlasted(k, holder) {
  const dir = `/w${k.n++}`;
  await k.kernel.writeFile(`${dir}/k`, 'ORIGINAL');
  const held = k.kernel.run(HOLDERS[holder](dir), { cwd: '/' });
  await until(k.root, `${dir}/opened`);
  const got = await requestRelease(
    `${dir}/k`,
    { reason: 'replace', metadata: k.metadata },
    async () => {
      await put(k.root, `${dir}/made`, '');
      const started = Date.now();
      const o = await Promise.race([
        k.kernel.run(['bash', '-c', `exec 4<>${dir}/k && printf X >&4`], { cwd: '/' }),
        nap(6000).then(() => ({ status: -1, stderr: 'still waiting' })),
      ]);
      await Promise.race([until(k.root, `${dir}/closed`), nap(6000)]);
      const waited = Date.now() - started;
      await put(k.root, `${dir}/k`, 'RESTORED');
      return { opener: o.status === 0 ? 'ok' : o.stderr.trim(), waited };
    }
  );
  const h = await held;
  assert.equal(h.status, 0, h.stderr);
  const old = await stored(k.root, `${dir}/closed`);
  return {
    opener: /busy/i.test(got.opener) ? 'EBUSY' : got.opener,
    waitedTheLease: got.waited >= 1900,
    old: typeof BUSY[holder] === 'string' || !BUSY[holder].test(old) ? old : 'EBUSY',
    at: await stored(k.root, `${dir}/k`),
  };
}

for (const [runtime, options] of RUNTIMES)
  for (const holder of Object.keys(HOLDERS)) {
    if (runtime === 'JSPI' && holder.startsWith('js')) continue;
    const skip = runtime === 'JSPI' && !JSPI && 'this Node has no WebAssembly.Suspending (JSPI)';
    test(`${runtime}: a requestRelease another tab refuses after this kernel tab answered leaves the file ${holder} holds open alone: the request fails with NoModificationAllowedError without writing, and the descriptor's next write lands with no ESTALE (#2676)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      const k = await booted(t, options, holder.startsWith('p'));
      assert.deepEqual(await refusedRelease(k, holder), {
        got: 'NoModificationAllowedError',
        kernelAnswered: true,
        old: KEPT[holder],
        at: 'HELD-1H2',
      });
    });
    test(`${runtime}: while a committed requestRelease writes for longer than the lease, a write through the descriptor ${holder} holds open and a new open of the path each answer EBUSY after the lease instead of reaching the old file (#2676)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      const k = await booted(t, options, holder.startsWith('p'));
      assert.deepEqual(await outlasted(k, holder), {
        opener: 'EBUSY',
        waitedTheLease: true,
        old: typeof BUSY[holder] === 'string' ? BUSY[holder] : 'EBUSY',
        at: 'RESTORED',
      });
    });
  }

test(
  'a kernel tab ends a release by itself: when its requester goes away before commit nothing changes, when it goes away after commit the descriptors answer ESTALE, and an ask nobody commits ends after the lease and a late commit is answered expired (#2676)',
  TIMEOUT,
  async (t) => {
    const k = await booted(t);
    const name = `slicc-kernel-dirs:${k.metadata}:watch`;
    const channel = new BroadcastChannel(name);
    t.after(() => channel.close());
    const heard = [];
    channel.onmessage = ({ data }) => heard.push(data);
    const next = async (match) => {
      for (let i = 0; i < 2000; i++) {
        const found = heard.find(match);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error('no answer');
    };
    const asked = async (id) => {
      const dir = `/w${k.n++}`;
      await k.kernel.writeFile(`${dir}/k`, 'ORIGINAL');
      const held = k.kernel.run(HOLDERS.js(dir), { cwd: '/' });
      await until(k.root, `${dir}/opened`);
      const asker = `${name}#asker:${id}`;
      let leave;
      await new Promise((granted) => {
        void navigator.locks.request(asker, () => {
          granted();
          return new Promise((end) => {
            leave = end;
          });
        });
      });
      channel.postMessage({
        releaseAsk: { id, path: `${dir}/k`, reason: 'replace', asker, v: 1 },
      });
      const answer = await next((d) => d.releaseAnswer === id);
      const finish = async () => {
        await k.kernel.writeFile(`${dir}/made`, '');
        await until(k.root, `${dir}/closed`);
        assert.equal((await held).status, 0);
        return stored(k.root, `${dir}/closed`);
      };
      return { answer: answer.ok === true ? 'ok' : answer.refused, leave, finish };
    };
    const commit = async (id) => {
      channel.postMessage({ releaseCommit: id });
      const got = await next((d) => d.releaseCommitted === id);
      return got.ok === true ? 'ok' : got.refused;
    };
    const before = await asked('before');
    before.leave();
    await new Promise((r) => setTimeout(r, 300));
    const after = await asked('after');
    const afterCommit = await commit('after');
    after.leave();
    await new Promise((r) => setTimeout(r, 300));
    const lease = await asked('lease');
    await new Promise((r) => setTimeout(r, 2300));
    const late = await commit('lease');
    const leased = await lease.finish();
    lease.leave();
    assert.deepEqual(
      {
        before: [before.answer, await before.finish()],
        after: [after.answer, afterCommit, await after.finish()],
        lease: [lease.answer, late, leased],
      },
      {
        before: ['ok', 'write=ok close=ok'],
        after: ['ok', 'ok', 'write=ESTALE close=ok'],
        lease: ['ok', 'expired', 'write=ok close=ok'],
      }
    );
  }
);

const SPAWNER = (dir) =>
  [
    'import os, time, threading',
    `d = '${dir}'`,
    "fd = os.open(d + '/k', os.O_RDWR)",
    "os.write(fd, b'HELD-1')",
    'os.fsync(fd)',
    "open(d + '/opened', 'w').close()",
    'while not os.path.exists(d + "/made"): time.sleep(0.005)',
    't = threading.Thread(target=lambda: None)',
    'try:',
    '    t.start()',
    '    t.join()',
    "    got = 'started'",
    'except RuntimeError:',
    "    got = 'refused'",
    'os.close(fd)',
    "open(d + '/closed', 'w').write('thread=' + got)",
  ].join('\n');

for (const [runtime, options] of RUNTIMES)
  test(`${runtime}: a WASI program that starts a thread while a committed requestRelease of a file it holds open writes for longer than the lease gets EAGAIN from pthread_create instead of being killed, and starts one after the request ends (#2676)`, {
    ...TIMEOUT,
    skip: runtime === 'JSPI' && !JSPI && 'this Node has no WebAssembly.Suspending (JSPI)',
  }, async (t) => {
    const k = await booted(t, options, true);
    const run = async (stall) => {
      const dir = `/w${k.n++}`;
      await k.kernel.writeFile(`${dir}/k`, 'ORIGINAL');
      const held = k.kernel.run(['python3', '-c', SPAWNER(dir)], { cwd: '/' });
      await until(k.root, `${dir}/opened`);
      await requestRelease(`${dir}/k`, { reason: 'replace', metadata: k.metadata }, async () => {
        if (!stall) return;
        await put(k.root, `${dir}/made`, '');
        await Promise.race([until(k.root, `${dir}/closed`), held, nap(6000)]);
      });
      if (!stall) await k.kernel.writeFile(`${dir}/made`, '');
      const h = await held;
      return [h.status, await stored(k.root, `${dir}/closed`), h.status === 0 ? '' : h.stderr];
    };
    assert.deepEqual(
      { during: await run(true), after: await run(false) },
      { during: [0, 'thread=refused', ''], after: [0, 'thread=started', ''] }
    );
  });

const ASYNC_READER = `export default async function main(ctx) {
  const [, path, out] = ctx.argv;
  let got;
  try {
    const f = await ctx.open(path, { read: true });
    got = new TextDecoder().decode(await f.read(0, 64));
    await f.close();
  } catch (err) {
    got = String(err?.code ?? err);
  }
  await ctx.fs.writeFile(out, got);
}
`;

const SYNC_READER = `export default async function main(ctx) {
  const [, path, out] = ctx.argv;
  const s = ctx.sync;
  let got;
  try {
    const f = s.open(path, { read: true });
    got = new TextDecoder().decode(f.read(0, 64));
    f.close();
  } catch (err) {
    got = String(err?.code ?? err);
  }
  s.fs.writeFile(out, got);
}
`;

const READERS = {
  js: (path, out) => ['reader', path, out],
  jssync: (path, out) => ['syncreader', path, out],
  bash: (path, out) => ['bash', '-c', `IFS= read -r x < ${path}; printf "%s" "$x" > ${out}`],
  python: (path, out) => [
    'python3',
    '-c',
    [
      'import os',
      'try:',
      `    fd = os.open('${path}', os.O_RDONLY)`,
      '    got = os.read(fd, 64).decode()',
      '    os.close(fd)',
      'except OSError as e:',
      "    got = 'errno%d' % e.errno",
      `open('${out}', 'w').write(got)`,
    ].join('\n'),
  ],
};

const READ_BUSY = { js: 'EBUSY', jssync: 'EBUSY', python: 'errno10' };

async function prepared(t, python) {
  setTestRootChannel(`slicc-kernel-dirs:prep-${process.pid}-${rooms++}`);
  const root = memoryRoot();
  const prep = await createNodeKernel({ root });
  setTestRootChannel(undefined);
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(prep, name);
  if (python) await install(prep, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  for (const [name, source] of [
    ['reader', ASYNC_READER],
    ['syncreader', SYNC_READER],
  ]) {
    await prep.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ name, slicc: { commands: { [name]: { abi: 'js', module: 'main.mjs' } } } })
    );
    await prep.writeFile(`/node_modules/${name}/main.mjs`, source);
  }
  await prep.writeFile('/node_modules/pkg/data', 'OLDPKG');
  prep.terminate();
  const metadata = `release-join-${process.pid}-${rooms++}`;
  const kernels = [];
  t.after(() => {
    for (const kernel of kernels) kernel.terminate();
  });
  const boot = async (options = {}) => {
    setTestRootChannel(`slicc-kernel-dirs:${metadata}`);
    const kernel = await createNodeKernel({ root, ...options });
    setTestRootChannel(undefined);
    kernels.push(kernel);
    return kernel;
  };
  return { root, metadata, boot };
}

async function readOnBoot(room, options, reader, dir, text, hold) {
  const seen = `${dir}/seen-${text}`;
  let run;
  const during = await requestRelease(
    `${dir}/k`,
    { reason: 'replace', metadata: room.metadata },
    async () => {
      const late = await room.boot(options);
      const plain = await late.run(['bash', '-c', 'printf plain'], { cwd: '/' });
      const started = Date.now();
      run = late.run(READERS[reader](`${dir}/k`, seen), { cwd: '/' });
      await Promise.race([until(room.root, seen), nap(hold)]);
      const early = await stored(room.root, seen);
      await put(room.root, `${dir}/k`, text);
      return { plain: plain.stdout, early, waited: Date.now() - started };
    }
  );
  const r = await run;
  const got = await stored(room.root, seen);
  const busy = READ_BUSY[reader] ?? '';
  return {
    plain: during.plain,
    early: during.early === 'absent' ? 'absent' : 'read',
    seen: got === busy && (busy !== '' || /busy/i.test(r.stderr)) ? 'EBUSY' : got,
    waitedTheLease: during.waited >= 1900,
  };
}

for (const lone of [false, true])
  for (const [runtime, options] of RUNTIMES)
    for (const reader of Object.keys(READERS)) {
      if (runtime === 'JSPI' && reader.startsWith('js')) continue;
      const others = lone ? 'no kernel tab is open on the root' : 'another kernel tab is open';
      test(`${runtime}: a kernel that boots while requestRelease writes, when ${others}, boots and runs programs, and ${reader} opening the released file there waits for the request and reads only the new bytes, or answers EBUSY after the lease (#2676)`, {
        ...TIMEOUT,
        skip: runtime === 'JSPI' && !JSPI && 'this Node has no WebAssembly.Suspending (JSPI)',
      }, async (t) => {
        const room = await prepared(t, reader === 'python');
        const dir = '/w';
        await put(room.root, `${dir}/k`, 'ORIGINAL');
        if (!lone) await room.boot(options);
        const waits = await readOnBoot(room, options, reader, dir, 'RESTORED', 300);
        const busy = await readOnBoot(room, options, reader, dir, 'SECOND', 6000);
        assert.deepEqual(
          { waits, busy, at: await stored(room.root, `${dir}/k`) },
          {
            waits: { plain: 'plain', early: 'absent', seen: 'RESTORED', waitedTheLease: false },
            busy: { plain: 'plain', early: 'read', seen: 'EBUSY', waitedTheLease: true },
            at: 'SECOND',
          }
        );
      });
    }

for (const lone of [false, true])
  test(
    `a kernel that boots while requestRelease replaces a tree under /node_modules, when ${lone ? 'no kernel tab is open on the root' : 'another kernel tab is open'}, finishes booting, and a program reading the tree there waits for the request and sees only the new bytes (#2676)`,
    TIMEOUT,
    async (t) => {
      const room = await prepared(t, false);
      if (!lone) await room.boot();
      let run;
      const early = await requestRelease(
        '/node_modules',
        { reason: 'replace', metadata: room.metadata },
        async () => {
          const late = await room.boot();
          run = late.run(['bash', '-c', 'cat /node_modules/pkg/data'], { cwd: '/' });
          await nap(300);
          const dir = await dirOf(room.root, '/node_modules/pkg');
          await dir.removeEntry('data');
          await put(room.root, '/node_modules/pkg/data', 'NEWPKG');
          return 'booted';
        }
      );
      const r = await run;
      assert.deepEqual([early, r.status, r.stdout], ['booted', 0, 'NEWPKG']);
    }
  );
