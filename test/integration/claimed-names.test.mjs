import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inProcessMount } from '../../dist/driver.js';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { tmpfs } from '../../src/mount/tmpfs.ts';

const MODES = [
  ['with its glue', {}],
  ["with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];
const CAPABILITIES = {
  ...Object.fromEntries(
    'checkedMkdir checkedCreate symlinks links chmod owners linkTimes ranges growth fifos'
      .split(' ')
      .map((name) => [name, true])
  ),
  attrTtl: 0,
};
const ROOT = '/srv/w';
const MOUNT = '/mnt/m';
const JSPI = typeof WebAssembly.Suspending === 'function';
const skipped = ({ blocking }) => (blocking && !JSPI ? 'JSPI unavailable' : false);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ROUND_MS = 30_000;
const ROUNDS_ROW_MS = 720_000;

async function within(started, where, calls) {
  const open = new Set(Object.keys(calls));
  const all = Promise.all(
    Object.entries(calls).map(async ([call, work]) => {
      const end = await work;
      open.delete(call);
      return end;
    })
  );
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(
      () => {
        reject(
          new Error(`${where}: not ended after ${ROUND_MS / 1000} s: ${[...open].join(', ')}`)
        );
      },
      started + ROUND_MS - performance.now()
    );
  });
  return Promise.race([all, late]).finally(() => clearTimeout(timer));
}

const code = (work) =>
  work.then(
    () => 'ok',
    (err) => err.code ?? String(err)
  );

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const to = `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`;
    await kernel.writeFile(to, await readFile(file));
  }
}

async function booted(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  const hooks = { before: undefined };
  const handlers = Object.fromEntries(
    Object.entries(tmpfs()).map(([name, call]) => [
      name,
      async (...args) => {
        await hooks.before?.(name, ...args);
        return call(...args);
      },
    ])
  );
  await kernel.run(['mkdir', '-p', ROOT, MOUNT], { cwd: '/' });
  await kernel.mount(
    inProcessMount(
      { type: 'slow', source: 'none', target: MOUNT },
      { handlers, capabilities: CAPABILITIES }
    )
  );
  await kernel.run(['chown', 'cone', ROOT, MOUNT], { cwd: '/' });
  const client = await attachKernel(await kernel.connect({ user: 'cone' }));
  const sh = async (script, cwd = ROOT) => {
    const r = await client.run(['bash', '-c', script], { cwd });
    return `${r.stdout}${r.stderr}`.trim();
  };
  const state = async () => (await kernel.mounts()).find((m) => m.target === MOUNT).state;
  return { client, fs: client.fs, hooks, sh, state };
}

for (const [name, options] of MODES) {
  const row = { timeout: 120_000, skip: skipped(options) };

  test(
    `a rename next to a slow recursive remove on a mount waits for it and succeeds, ${name}`,
    row,
    async (t) => {
      const { fs, hooks, sh } = await booted(t, options);
      await sh('mkdir d; touch d/1 d/2 d/3; echo kept > file', MOUNT);
      const started = Promise.withResolvers();
      hooks.before = async (call) => {
        if (call !== 'unlink') return;
        started.resolve();
        await sleep(400);
      };
      const removed = code(fs.rm(`${MOUNT}/d`, true));
      await started.promise;
      const renamed = await code(fs.rename(`${MOUNT}/file`, `${MOUNT}/d`));
      hooks.before = undefined;
      assert.deepEqual([await removed, renamed, await sh('cat d', MOUNT)], ['ok', 'ok', 'kept']);
    }
  );

  test(
    `a program that waits to open a FIFO keeps nobody from renaming it or its folder, ${name}`,
    row,
    async (t) => {
      const { fs, sh } = await booted(t, options);
      for (const base of [ROOT, MOUNT]) {
        await sh('mkdir ff; mkfifo ff/p', base);
        const reader = sh('echo waiting > up; cat ff/p', base);
        while (!(await sh('cat up 2> /dev/null', base))) await sleep(20);
        await sleep(300);
        await fs.writeFile(`${base}/ff/beside`, 'x');
        await fs.rename(`${base}/ff`, `${base}/gg`);
        await fs.rename(`${base}/gg/p`, `${base}/gg/q`);
        await sh('echo through > gg/q', base);
        assert.equal(await reader, 'through', base);
      }
    }
  );

  test(`renames in opposite directions, in a ring and against a recursive remove all end, ${name}`, {
    ...row,
    timeout: ROUNDS_ROW_MS,
  }, async (t) => {
    const { fs, sh } = await booted(t, options);
    for (const base of [ROOT, MOUNT]) {
      const at = (path) => `${base}/${path}`;
      const ended = [];
      for (let round = 0; round < 10; round++) {
        const where = `${base}, round ${round + 1} of 10`;
        const started = performance.now();
        const setup = 'rm -rf r; mkdir -p r/a/d r/b r/c; touch r/a/f r/b/f r/c/f r/a/d/f';
        await within(started, where, { [setup]: sh(setup, base) });
        const calls = Object.fromEntries(
          [
            ['r/a/f', 'r/b/f'],
            ['r/b/f', 'r/a/f'],
            ['r/b/f', 'r/c/f'],
            ['r/c/f', 'r/a/f'],
            ['r/a/d', 'r/b/d'],
            ['r/b', 'r/a/b'],
          ].map(([from, to]) => [`rename ${from} ${to}`, code(fs.rename(at(from), at(to)))])
        );
        const shell = 'mv r/b/f r/a/g; mv r/a/g r/b/h; rm -rf r/a';
        calls[shell] = sh(shell, base).then(() => 'ok');
        calls['remove r/a'] = code(fs.rm(at('r/a'), true));
        ended.push(...(await within(started, where, calls)));
      }
      assert.equal(ended.length, 80);
      assert.deepEqual(
        ended.filter((end) => !['ok', 'ENOENT'].includes(end)),
        [],
        base
      );
      const last = 'rm -rf r && mkdir r && rmdir r && echo free';
      const after = { [last]: sh(last, base) };
      assert.deepEqual(await within(performance.now(), `${base}, after the rounds`, after), [
        'free',
      ]);
    }
  });

  test(`a program killed inside a rename leaves the names free, ${name}`, row, async (t) => {
    const { client, fs, hooks, sh } = await booted(t, options);
    await sh('mkdir k; echo x > k/f', MOUNT);
    const inside = Promise.withResolvers();
    const go = Promise.withResolvers();
    hooks.before = async (call) => {
      if (call !== 'rename') return;
      inside.resolve();
      await go.promise;
    };
    const mv = await client.spawn(['mv', '-T', `${MOUNT}/k`, `${MOUNT}/k2`], { cwd: '/' });
    const behind = inside.promise.then(() =>
      client.spawn(['mv', '-T', `${MOUNT}/k`, `${MOUNT}/k3`], { cwd: '/' })
    );
    const second = await behind;
    await sleep(500);
    await mv.signal('SIGKILL');
    await second.signal('SIGKILL');
    assert.deepEqual(await Promise.all([mv.exited, second.exited]), [137, 137]);
    go.resolve();
    hooks.before = undefined;
    await fs.writeFile(`${MOUNT}/k/g`, 'y').catch(() => undefined);
    assert.equal(await sh('rm -rf k k2 k3; mkdir k && mv k k2 && ls', MOUNT), 'k2');
  });
}

test('a driver that renames on its own mount while it answers gets EBUSY, and the mount stays up', {
  timeout: 120_000,
}, async (t) => {
  const { fs, hooks, sh, state } = await booted(t, {});
  await sh('mkdir a b; echo x > a/f', MOUNT);
  let inner;
  hooks.before = async (call) => {
    if (call !== 'rename' || inner) return;
    inner = code(fs.rename(`${MOUNT}/b`, `${MOUNT}/a/g`));
    await inner;
  };
  assert.equal(await code(fs.rename(`${MOUNT}/a`, `${MOUNT}/c`)), 'ok');
  assert.equal(await inner, 'EBUSY');
  assert.equal(await state(), 'ok');
  assert.equal(await sh('ls -R . | tr "\\n" " "', MOUNT), '.: b c  ./b:  ./c: f');
});
