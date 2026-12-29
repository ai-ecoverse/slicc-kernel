import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel } from '../../dist/index.js';
import { createNodeKernel } from '../../dist/node.js';

const SPOOL = '/var/spool/cron/crontabs';
const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixtures = new URL('./fixtures/', import.meta.url);

const JS = `export default async function main(ctx) {
  await ctx.write(1, 'up\\n');
  for (;;) await new Promise((resolve) => setTimeout(resolve, 1000));
}`;
const DROPS = `export default async function main(ctx) {
  const uid = Number(ctx.argv[1]);
  try {
    ctx.sync.setcred({ ruid: uid, euid: uid, suid: uid });
  } catch (err) {
    await ctx.write(1, err.code + '\\n');
    return 1;
  }
  await ctx.write(1, 'up\\n');
  for (;;) await new Promise((resolve) => setTimeout(resolve, 1000));
}`;

async function install(kernel, base, name) {
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

async function boot(t, options = {}) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils'])
    await install(kernel, new URL(`${name}/`, modules), `@ai-ecoverse/${name}`);
  await install(kernel, new URL('killspin/', fixtures), 'killspin');
  const commands = {
    jsloop: { abi: 'js', module: 'loop.mjs' },
    drops: { abi: 'js', module: 'drops.mjs' },
  };
  await kernel.writeFile(
    '/node_modules/jsloop/package.json',
    JSON.stringify({ slicc: { commands } })
  );
  await kernel.writeFile('/node_modules/jsloop/loop.mjs', JS);
  await kernel.writeFile('/node_modules/jsloop/drops.mjs', DROPS);
  const start = async (argv, user) => {
    const up = Promise.withResolvers();
    const program = { ended: undefined };
    program.done = kernel
      .run(argv, { cwd: '/', user, onStdout: (bytes) => bytes.length > 0 && up.resolve() })
      .then((result) => (program.ended = result));
    await Promise.race([
      up.promise,
      program.done.then((r) => assert.fail(`${argv.join(' ')} ended early: ${JSON.stringify(r)}`)),
    ]);
    return program;
  };
  return { kernel, start };
}

async function running(kernel, uid) {
  const script =
    'for f in /proc/[0-9]*/status; do s=$(cat $f 2>/dev/null); [[ $s == *"State:"*Z* ]] || printf "%s\\n" "$s"; done';
  const { stdout } = await kernel.run(['bash', '-c', script], { cwd: '/' });
  return stdout.split('\n').filter((line) => line.startsWith('Uid:') && line.includes(String(uid)));
}

async function told(kernel, programs) {
  const alive = programs.filter(({ pid, end }) => pid !== undefined && end === undefined);
  const script = 'cat /proc/[0-9]*/status 2>/dev/null';
  const { stdout } = await kernel.run(['bash', '-c', script], { cwd: '/' });
  const states = new Map(
    [...stdout.matchAll(/^State:\s*(.*)$[\s\S]*?^Pid:\s*(\d+)$/gm)].map(([, state, pid]) => [
      +pid,
      state,
    ])
  );
  const count = (is) => programs.filter(is).length;
  return [
    `${programs.length} programs were asked for`,
    `${count(({ pid }) => pid !== undefined)} had started`,
    `${count(({ wrote }) => wrote)} had written`,
    `${alive.length} still alive`,
    ...alive.map(
      ({ pid, wrote }) =>
        `pid ${pid}: ${states.get(pid) ?? 'not in /proc'}, wrote ${wrote ? 'up' : 'nothing'}`
    ),
  ].join('; ');
}

const LOOP = ['bash', '-c', "trap '' TERM HUP INT; echo up; while :; do :; done"];
const FORKS = ['bash', '-c', 'echo up; while :; do (sleep 0.01) & wait $!; done'];
const STARTS = 20;
const FIRST_OUTPUT_MS = 45_000;

for (const [host, options] of [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
  [" with users: 'off'", { users: 'off' }],
  [" with users: 'report'", { users: 'report' }],
]) {
  test(`removing a user stops each kind of program it runs, and no other user's${host}`, {
    timeout: 120_000,
    skip: options.blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const { kernel, start } = await boot(t, options);
    const scripted = options.blocking !== 'async';
    const { uid } = await kernel.users.add({ name: 'cone' });
    await kernel.users.add({ name: 'dot' });
    const theirs = [await start(LOOP, 'cone'), await start(FORKS, 'cone')];
    theirs.push(await start(['killspin'], 'cone'));
    if (scripted) {
      theirs.push(await start(['jsloop'], 'cone'));
      theirs.push(await start(['drops', String(uid)], 'root'));
    }
    const others = [await start(LOOP, 'dot'), await start(LOOP, 'root')];
    assert.equal(await kernel.users.remove('cone'), true);
    assert.deepEqual(await running(kernel, uid), []);
    for (const program of theirs) assert.equal((await program.done).signal, 'SIGKILL');
    for (const program of others) assert.equal(program.ended, undefined);
    await assert.rejects(kernel.run(['true'], { cwd: '/', user: 'cone' }), { code: 'ENOENT' });
    if (scripted) {
      const late = await kernel.run(['drops', String(uid)], { cwd: '/' });
      assert.deepEqual([late.status, late.stdout], [1, 'EPERM\n']);
    }
  });
}

test('a program the user started with sudo stops with it, one root started for itself goes on', async (t) => {
  const { kernel, start } = await boot(t);
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/cone', 'NOPASSWD cone Cmnd *\n', { mode: 0o440 });
  const theirs = await start(['sudo', ...LOOP], 'cone');
  const root = await start(['bash', '-c', 'echo up; sleep 600'], 'root');
  await kernel.users.remove('cone');
  assert.equal((await theirs.done).signal, 'SIGKILL');
  assert.equal(root.ended, undefined);
});

test('programs that start while their user is removed do not outlive it', {
  timeout: 90_000,
}, async (t) => {
  const { kernel } = await boot(t);
  const { uid } = await kernel.users.add({ name: 'cone' });
  const programs = [];
  const up = Promise.withResolvers();
  const start = () => {
    const program = { pid: undefined, wrote: false, end: undefined };
    const run = kernel.run(['jsloop'], {
      cwd: '/',
      user: 'cone',
      onStarted: (pid) => (program.pid = pid),
      onStdout: () => up.resolve((program.wrote = true)),
    });
    program.over = run.catch((err) => err.code).then((end) => (program.end = end));
    programs.push(program);
  };
  let removing = false;
  const removal = async () => {
    const silent = AbortSignal.timeout(FIRST_OUTPUT_MS);
    silent.addEventListener('abort', () =>
      up.reject(new Error(`no program wrote anything within ${FIRST_OUTPUT_MS} ms`))
    );
    await up.promise;
    removing = true;
    start();
    const began = performance.now();
    await kernel.users.remove('cone').catch((err) => {
      const after = Math.round(performance.now() - began);
      throw new Error(`the removal failed after ${after} ms: ${err.message}`);
    });
  };
  let failed;
  let over = false;
  const removed = removal()
    .catch((err) => (failed = err))
    .finally(() => (over = true));
  while (!over) {
    if (removing || programs.length < STARTS) start();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await removed;
  if (failed) assert.fail(`${failed.message}; ${await told(kernel, programs)}`);
  assert.deepEqual(await running(kernel, uid), []);
  const ends = await Promise.all(programs.map((program) => program.over));
  assert.ok(ends.some((end) => end.signal === 'SIGKILL'));
  for (const end of ends)
    assert.ok(end.signal === 'SIGKILL' || ['EPERM', 'ENOENT'].includes(end), JSON.stringify(end));
  assert.deepEqual(await running(kernel, uid), []);
});

test("removing a user deletes its crontab, and a later user of that name doesn't get it", async (t) => {
  const { kernel } = await boot(t);
  for (const name of ['cone', 'dot']) {
    await kernel.users.add({ name });
    const script = "echo '* * * * * echo hi' | crontab -";
    const options = { cwd: '/', user: name, tag: 'agent' };
    assert.equal((await kernel.run(['bash', '-c', script], options)).status, 0);
  }
  await kernel.users.remove('cone');
  assert.deepEqual(await kernel.run(['ls', '-A', SPOOL], { cwd: '/' }), {
    status: 0,
    stdout: 'dot\n',
    stderr: '',
  });
  const tags = JSON.parse(new TextDecoder().decode(await kernel.readFile('/var/spool/cron/tags')));
  assert.deepEqual(Object.keys(tags), ['v', `${SPOOL}/dot`]);
  await kernel.users.add({ name: 'cone' });
  const listed = await kernel.run(['crontab', '-l'], { cwd: '/', user: 'cone' });
  assert.deepEqual([listed.status, listed.stderr], [1, 'no crontab for cone\n']);
});

test('a removed uid goes to no later user, of the same name or another, also after a restart', async (t) => {
  const first = await createNodeKernel();
  t.after(() => first.terminate());
  const add = async (kernel, name) => (await kernel.users.add({ name })).uid;
  assert.deepEqual([await add(first, 'a'), await add(first, 'b')], [1000, 1001]);
  await first.users.remove('b');
  assert.equal(await add(first, 'b'), 1002);
  await first.users.remove('a');
  await first.users.remove('b');
  first.terminate();
  const second = await createNodeKernel({ root: first.root });
  t.after(() => second.terminate());
  assert.deepEqual([await add(second, 'c'), await add(second, 'a')], [1003, 1004]);
});

test('two kernels on one root: removing a user in one stops its programs in the other', async (t) => {
  const first = await boot(t);
  const { uid } = await first.kernel.users.add({ name: 'cone' });
  const second = await boot(t, { root: first.kernel.root });
  const theirs = await second.start(LOOP, 'cone');
  const root = await second.start(LOOP, 'root');
  await first.kernel.users.remove('cone');
  assert.deepEqual(await running(second.kernel, uid), []);
  assert.equal((await theirs.done).signal, 'SIGKILL');
  assert.equal(root.ended, undefined);
  assert.equal((await second.kernel.users.add({ name: 'dot' })).uid, uid + 1);
});

test('a client connected as a user starts nothing once the user is removed', async (t) => {
  const { kernel } = await boot(t);
  await kernel.users.add({ name: 'cone' });
  const client = await attachKernel(await kernel.connect({ user: 'cone' }));
  t.after(() => client.close());
  assert.equal((await client.run(['id', '-un'], { cwd: '/' })).stdout, 'cone\n');
  await kernel.users.remove('cone');
  await assert.rejects(client.run(['id', '-u'], { cwd: '/' }), { code: 'EPERM' });
  await kernel.users.add({ name: 'cone' });
  await assert.rejects(client.run(['id', '-u'], { cwd: '/' }), { code: 'EPERM' });
});
