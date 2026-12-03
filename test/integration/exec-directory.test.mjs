import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createNodeKernel } from '../../dist/node.js';
import { SYNC_SAB_REQ_MSG } from '../../src/realm/sync-sab-wire.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

const SPAWNER = `export default async function main(ctx) {
  for (const file of ctx.argv.slice(1)) {
    try {
      const child = await ctx.spawn({ argv: [file] });
      await ctx.write(1, 'spawned ' + (await child.wait()).status + '\\n');
    } catch (err) {
      await ctx.write(1, (err.code ?? err.message) + '\\n');
    }
  }
}
`;

test('ordinary WASIX executable paths do not allocate a spawn frame (#2347)', {
  timeout: 90000,
}, async (t) => {
  const k = await createNodeKernel({ users: 'enforce' });
  t.after(() => k.terminate());
  await install(k, 'wasix-python');
  await k.users.add({ name: 'cone' });
  await k.writeFile('/scratch/before', '');
  await k.mount({ type: 'tmpfs', target: '/scratch', source: 'tmpfs' });
  const wasm = await readFile(new URL('fixtures/exetest/bin/exetest.wasm', import.meta.url));
  await k.writeFile('/scratch/prog', wasm, { mode: 0o755 });
  const linked = await k.run(
    ['python3', '-c', 'import os; os.symlink("/proc/self/root", "/scratch/root-link")'],
    { cwd: '/' }
  );
  assert.equal(linked.status, 0, linked.stderr);
  const emit = Worker.prototype.emit;
  const calls = [];
  t.mock.method(Worker.prototype, 'emit', function (event, msg, ...rest) {
    if (
      event === 'message' &&
      msg?.type === SYNC_SAB_REQ_MSG &&
      ['spawn-enter', 'spawn-step', 'spawn-leave', 'proc-spawn'].includes(msg.req?.op)
    )
      calls.push(msg.req.op === 'proc-spawn' ? msg.req.file : msg.req.op);
    return emit.call(this, event, msg, ...rest);
  });
  const run = async (paths) => {
    calls.length = 0;
    const py = [
      'import os',
      'for path in ' + JSON.stringify(paths) + ':',
      ' p=os.posix_spawn(path,[path],{})',
      ' assert os.waitstatus_to_exitcode(os.waitpid(p,0)[1])==0',
    ].join('\n');
    const r = await k.run(['python3', '-c', py], { cwd: '/scratch', user: 'cone' });
    assert.equal(r.status, 0, r.stderr);
    return [...calls];
  };
  assert.deepEqual(await run(['./prog', '/scratch/./prog', './root-link/scratch/prog']), [
    './prog',
    '/scratch/prog',
    './root-link/scratch/prog',
  ]);
  const framed = await run(['/proc/self/root/scratch/prog']);
  assert.equal(framed[0], 'spawn-enter');
  assert.equal(framed.at(-1), 'spawn-leave');
});

test('spawn planning distinguishes the parent cwd from the child cwd in direct and PATH launches (#2292)', async (t) => {
  const k = await createNodeKernel({ users: 'enforce' });
  t.after(() => k.terminate());
  await k.users.add({ name: 'cone' });
  await k.writeFile(
    '/node_modules/procplanner/package.json',
    JSON.stringify({ slicc: { commands: { procplanner: { abi: 'js', module: 'main.mjs' } } } })
  );
  await k.writeFile(
    '/node_modules/procplanner/main.mjs',
    `export default async function(ctx){
      const parent='/proc/'+ctx.pid+'/cwd',self='/proc/self/cwd';
      const run=(file,PATH='/bin')=>{const r=ctx.sync.run({argv:[file],cwd:'/tmp/child',env:{PATH}});return r.error?.code ?? r.status;};
      await ctx.write(1,JSON.stringify([run(parent+'/parent-only'),run(self+'/child-only'),run('parent-only',parent),run('child-only',self)]));
    }`
  );
  const probe = await readFile(new URL('fixtures/exetest/bin/exetest.wasm', import.meta.url));
  await k.writeFile('/tmp/parent/parent-only', probe, { mode: 0o755 });
  await k.writeFile('/tmp/child/child-only', probe, { mode: 0o755 });
  const r = await k.run(['procplanner'], { cwd: '/tmp/parent', user: 'cone' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [0, 0, 0, 0]);
});

for (const blocking of ['sync', 'async']) {
  test(`WASIX file actions see the launched PID and execv keeps it (${blocking}, #2292)`, {
    timeout: 90000,
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const k = await createNodeKernel({ users: 'enforce', blocking });
    t.after(() => k.terminate());
    await install(k, 'wasix-python');
    const py = [
      'import os,sys',
      'action=(os.POSIX_SPAWN_OPEN,0,"/proc/self/stat",os.O_RDONLY,0)',
      'check="import os,sys; print(os.getpid()==int(open(0).read().split()[0]),flush=True)"',
      'child=os.posix_spawn(sys.executable,[sys.executable,"-c",check],dict(os.environ),file_actions=[action])',
      'assert os.waitpid(child,0)[1]==0',
      'check="import os,sys;print(os.getpid()==int(sys.argv[1]),flush=True)"',
      'os.execv("/proc/self/root"+sys.executable,[sys.executable,"-c",check,str(os.getpid())])',
    ].join('\n');
    assert.deepEqual(await k.run(['python3', '-c', py], { cwd: '/tmp' }), {
      status: 0,
      stdout: 'True\nTrue\n',
      stderr: '',
    });
  });
}

for (const users of ['off', 'enforce']) {
  test(`a direct launch walks its proc root and initial task directories (users: ${users})`, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-coreutils');
    if (users === 'enforce') await kernel.users.add({ name: 'cone' });
    const opts = { cwd: '/tmp', ...(users === 'enforce' ? { user: 'cone' } : {}) };
    const out = [];
    for (const dir of [
      '/proc/self/root',
      '/proc/self/root/..',
      '/proc//./self//./root',
      '/proc/self/task/../../..',
      '/proc/self/task/1/../../../..',
    ]) {
      const r = await kernel.run([`${dir}/bin/echo`, 'ok'], opts);
      out.push([r.status, r.stdout, r.stderr]);
    }
    assert.deepEqual(out, Array(5).fill([0, 'ok\n', '']));
    await kernel.writeFile('/tmp/interpreted', '#!/proc/self/root/bin/true\n', { mode: 0o755 });
    assert.equal((await kernel.run(['/tmp/interpreted'], opts)).status, 0);
    assert.equal(
      (await kernel.run(['ln', '-s', '/proc/self/root', '/tmp/root-link'], opts)).status,
      0
    );
    const alias = await kernel.run(['/tmp/root-link/bin/echo', 'ok'], opts);
    assert.deepEqual([alias.status, alias.stdout], [0, 'ok\n'], alias.stderr);
    const absent = await kernel.run(['/proc/self/task/999/../../../../bin/true'], opts);
    assert.equal(absent.status, 127, absent.stderr);
  });

  test(`running a directory fails as on Linux: EACCES, "Is a directory", 126 (users: ${users})`, async (t) => {
    const kernel = await createNodeKernel({
      users,
      devices: {
        open() {
          throw new Error('not opened');
        },
      },
    });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    await kernel.writeFile(
      '/node_modules/spawner/package.json',
      JSON.stringify({
        name: 'spawner',
        slicc: { commands: { spawner: { abi: 'js', module: 'main.mjs' } } },
      })
    );
    await kernel.writeFile('/node_modules/spawner/main.mjs', SPAWNER);
    await kernel.run(['mkdir', '-p', '/tmp/dd'], { cwd: '/' });
    const sh = await kernel.run(['bash', '-c', '/tmp/dd; echo $?; /tmp/missing; echo $?'], {
      cwd: '/',
    });
    assert.equal(sh.stdout, '126\n127\n');
    assert.match(sh.stderr, /\/tmp\/dd: Is a directory/);
    assert.match(sh.stderr, /\/tmp\/missing: No such file or directory/);
    const js = await kernel.run(['spawner', '/tmp/dd', '/tmp/missing'], { cwd: '/' });
    assert.equal(js.stdout, 'EACCES\nENOENT\n');
    const direct = await kernel.run(['/tmp'], { cwd: '/' });
    assert.equal(direct.status, 126);
    assert.match(direct.stderr, /\/tmp: Is a directory/);
    assert.equal((await kernel.run(['/tmp/missing'], { cwd: '/' })).status, 127);
    assert.deepEqual(await kernel.run(['bash', '-c', '/proc/../bin/echo ok'], { cwd: '/' }), {
      status: 0,
      stdout: 'ok\n',
      stderr: '',
    });
    assert.equal((await kernel.run(['/dev/serial/../../bin/true'])).status, 127);
    await kernel.devices.add({ path: 'ttyUSB0', links: ['exec-test'] });
    for (const command of [
      '/proc/self/../../bin/true',
      '/sys/class/../../bin/true',
      '/dev/pts/../../bin/true',
      '/dev/fd/../../../bin/true',
      '/dev/serial/by-id/../../../bin/true',
    ]) {
      const direct = await kernel.run([command]);
      assert.equal(direct.status, 0, command + ': ' + direct.stderr);
    }
    assert.equal((await kernel.run(['/dev/fd/../../bin/true'])).status, 127);
    const paths = await kernel.run([
      'spawner',
      '/proc/self/../../bin/true',
      '/proc/sys/../../bin/true',
      '/proc/missing/../../bin/true',
      '/proc/meminfo/../../bin/true',
    ]);
    assert.equal(paths.stdout, 'spawned 0\nspawned 0\nENOENT\nENOTDIR\n', paths.stderr);
    const proc = await kernel.run([
      'spawner',
      '/proc/self/root/bin/true',
      '/proc/self/task/1/../../../../bin/true',
      '/proc/self/exe/../bin/true',
    ]);
    assert.equal(proc.stdout, 'spawned 0\nspawned 0\nENOTDIR\n', proc.stderr);
  });
}
