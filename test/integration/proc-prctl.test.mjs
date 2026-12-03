import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const TARGET = `export default async function main(ctx) {
  const owners = async () => {
    const dir = await ctx.fs.stat('/dev/fd');
    const link = ctx.sync.fs.lstat('/dev/fd/1');
    return [dir.uid, dir.gid, link.uid, link.gid];
  };
  if (await ctx.prctl(3) !== 1 || ctx.sync.prctl(4, 0) !== 0 || ctx.sync.prctl(3) !== 0) return 11;
  const hidden = await owners();
  if (await ctx.prctl(4, 1) !== 0 || await ctx.prctl(3) !== 1) return 12;
  await ctx.write(1, JSON.stringify([hidden, await owners()]));
  try { ctx.sync.prctl(4, 2); } catch (e) { return e.code === 'EINVAL' ? 0 : 13; }
  return 14;
}`;

async function install(k, name, base, files) {
  for (const file of files) {
    await k.writeFile('/node_modules/' + name + '/' + file, await readFile(new URL(file, base)));
  }
}

for (const [abi, blocking] of [
  ['js', 'sync'],
  ['glue', 'sync'],
  ['kernel', 'sync'],
  ['kernel', 'async'],
]) {
  test(`prctl changes which proc links a matching peer can read (${abi}/${blocking}, #2276)`, {
    timeout: 60000,
    skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const k = await createNodeKernel({
      users: 'enforce',
      blocking,
      emscripten: abi === 'js' ? 'kernel' : abi,
    });
    t.after(() => k.terminate());
    const { uid, gid } = await k.users.add({ name: 'cone' });
    const root = '/node_modules/prctl-test';
    const core = '@ai-ecoverse/wasm-coreutils';
    await install(k, core, new URL('../../node_modules/' + core + '/', import.meta.url), [
      'package.json',
      'bin/coreutils',
      'bin/coreutils.wasm',
    ]);
    if (abi === 'js') {
      await k.writeFile(
        root + '/package.json',
        JSON.stringify({ slicc: { commands: { probe: { abi: 'js', module: 'target.mjs' } } } })
      );
      await k.writeFile(root + '/target.mjs', TARGET);
    } else {
      await install(k, 'emprctl', new URL('fixtures/emprctl/', import.meta.url), [
        'package.json',
        'bin/emprctl',
        'bin/emprctl.wasm',
      ]);
    }
    const gates = [3, 5].map((call) => ({
      call,
      paused: Promise.withResolvers(),
      resume: Promise.withResolvers(),
    }));
    let targetPid,
      calls = 0;
    setTestSyscallHook(async (c) => {
      if (c.pid !== targetPid || c.op !== 'proc-prctl') return;
      calls++;
      const gate = gates.find((g) => g.call === calls);
      if (gate) {
        gate.paused.resolve();
        await gate.resume.promise;
      }
    });
    const opts = { user: 'cone', cwd: '/tmp' };
    const target = k.run([abi === 'js' ? 'probe' : 'emprctl'], {
      ...opts,
      onStarted: (pid) => {
        targetPid = pid;
      },
    });
    try {
      for (const gate of gates) {
        await Promise.race([
          gate.paused.promise,
          target.then((r) => {
            throw Error(`target ended at call ${calls}: ${r.status} ${r.stderr}`);
          }),
        ]);
        const exe = abi === 'js' ? root + '/target.mjs' : '/node_modules/emprctl/bin/emprctl';
        const links = [
          ['exe', exe],
          ['root', '/'],
          ['cwd', '/tmp'],
        ];
        for (const [leaf, value] of links) {
          const path = `/proc/${targetPid}/${leaf}`;
          const peer = await k.run(['readlink', '-v', path], opts);
          if (abi === 'glue' && leaf === 'cwd') {
            assert.deepEqual(peer, {
              status: 1,
              stdout: '',
              stderr: `readlink: ${path}: No such file or directory\n`,
            });
            continue;
          }
          assert.deepEqual(
            peer,
            gate.call === 3
              ? { status: 1, stdout: '', stderr: `readlink: ${path}: Permission denied\n` }
              : { status: 0, stdout: value + '\n', stderr: '' }
          );
        }
        gate.resume.resolve();
      }
      const r = await target;
      assert.equal(r.status, 0, r.stderr);
      if (abi === 'js')
        assert.deepEqual(JSON.parse(r.stdout), [
          [0, 0, 0, 0],
          [uid, gid, uid, gid],
        ]);
    } finally {
      setTestSyscallHook(undefined);
      for (const gate of gates) gate.resume.resolve();
    }
  });
}
