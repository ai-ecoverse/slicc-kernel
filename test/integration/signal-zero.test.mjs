import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const fixtures = new URL('./fixtures/', import.meta.url);
const JSPI = typeof WebAssembly.Suspending === 'function';
const HOSTS = [
  ['with the glue', {}],
  ["with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];

const CHILD = "{ argv: ['sigzero'], stdin: 'null', stdout: 'null', stderr: 'null' }";

const IMPORTS = `function* steps(ctx, out) {
  const { pid } = yield () => ctx.spawn(${CHILD});
  const state = (r) => r.processes.find((p) => p.pid === pid)?.state;
  while (state(yield () => ctx.syscall({ op: 'proc-list' })) !== 'Z')
    yield () => ctx.syscall({ op: 'sig-timeout', timeoutMs: 5 });
  for (const when of ['ended', 'waited for']) {
    for (const sig of [0, 15, 9]) {
      try {
        yield () => ctx.kill(pid, sig);
        out.push(when + ' ' + sig + ' ok');
      } catch (err) {
        out.push(when + ' ' + sig + ' ' + err.code);
      }
    }
    if (when === 'ended') out.push('status ' + (yield () => ctx.wait(pid)).status);
  }
}
const namespace = (ctx, out, call) => ({
  host_call: {
    call,
    take: (at) => void new TextEncoder().encodeInto(out.join(', '), new Uint8Array(ctx.memory().buffer, at)),
  },
});
export function createImports(ctx) {
  const out = [];
  return namespace(ctx, out, () => {
    const work = steps(ctx, out);
    for (let s = work.next(); !s.done; ) {
      let value, failed;
      try { value = s.value(); } catch (err) { failed = err; }
      s = failed ? work.throw(failed) : work.next(value);
    }
    return out.join(', ').length;
  });
}
export function createAsyncImports(ctx) {
  const out = [];
  return namespace(ctx, out, async () => {
    const work = steps(ctx, out);
    for (let s = work.next(); !s.done; ) {
      let value, failed;
      try { value = await s.value(); } catch (err) { failed = err; }
      s = failed ? work.throw(failed) : work.next(value);
    }
    return out.join(', ').length;
  });
}`;

const JS = `export default async (ctx) => {
  const child = await ctx.spawn(${CHILD});
  const { pid } = child;
  const stat = async () => new TextDecoder().decode(await ctx.fs.readFile('/proc/' + pid + '/stat'));
  while (!/\\) Z /.test(await stat())) await new Promise((done) => setTimeout(done, 5));
  const out = [];
  const ways = {
    'child.kill': (sig) => child.kill(sig),
    'ctx.kill': (sig) => ctx.kill(pid, sig),
    'ctx.sync.kill': async (sig) => ctx.sync.kill(pid, sig),
  };
  for (const when of ['ended', 'waited for']) {
    for (const [name, kill] of Object.entries(ways))
      for (const sig of [0, 'SIGTERM'])
        out.push([when, name, sig, await kill(sig).then(() => 'ok', (err) => err.code)].join(' '));
    if (when === 'ended') out.push('status ' + (await child.wait()).status);
  }
  await ctx.write(1, out.join('\\n') + '\\n');
  return 0;
};`;

async function booted(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const file of ['package.json', 'bin/sigzero.wasm'])
    await kernel.writeFile(
      `/node_modules/sigzero/${file}`,
      await readFile(new URL(`sigzero/${file}`, fixtures))
    );
  return kernel;
}

const ok = (...lines) => ({ status: 0, stdout: `${lines.join('\n')}\n`, stderr: '' });

for (const [where, options] of HOSTS) {
  const skip = options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;

  test(`a signal to a child that has ended is accepted until the child is waited for, ${where} (#2942)`, {
    timeout: 120_000,
    skip,
  }, async (t) => {
    const kernel = await booted(t, options);
    const run = (...argv) => kernel.run(argv, { cwd: '/' });
    assert.deepEqual(
      await run('sigzero', 'child'),
      ok(
        'state Z',
        'ended: 0 ok, TERM ok, KILL ok, 99 EINVAL, all ok',
        'waited: exited 3, signal 0',
        'waited for: 0 ESRCH, TERM ESRCH, KILL ESRCH, 99 EINVAL, all ESRCH'
      ),
      'a WASIX program'
    );

    await install(kernel, 'wasm-procps');
    for (const signal of ['-0', '-TERM'])
      assert.deepEqual(
        await run('sigzero', 'hold', 'kill', signal),
        ok('ended: 0', 'waited: exited 3, signal 0', 'waited for: 1'),
        `an Emscripten program, kill ${signal}`
      );

    const wasi = { commands: { wasikill: { abi: 'wasi', wasm: 'a.wasm', imports: 'a.mjs' } } };
    await kernel.writeFile('/node_modules/wasikill/package.json', JSON.stringify({ slicc: wasi }));
    await kernel.writeFile('/node_modules/wasikill/a.mjs', IMPORTS);
    await kernel.writeFile(
      '/node_modules/wasikill/a.wasm',
      await readFile(new URL('hostcall/bin/hostcall.wasm', fixtures))
    );
    assert.deepEqual(
      await run('wasikill', 'go'),
      ok(
        'ended 0 ok, ended 15 ok, ended 9 ok, status 2, waited for 0 ESRCH, waited for 15 ESRCH, waited for 9 ESRCH'
      ),
      'a WASI program'
    );

    if (options.blocking) return;
    const js = { commands: { jskill: { abi: 'js', module: 'main.mjs' } } };
    await kernel.writeFile('/node_modules/jskill/package.json', JSON.stringify({ slicc: js }));
    await kernel.writeFile('/node_modules/jskill/main.mjs', JS);
    const each = (when, code) =>
      ['child.kill', 'ctx.kill', 'ctx.sync.kill'].flatMap((way) =>
        [0, 'SIGTERM'].map((sig) => `${when} ${way} ${sig} ${code}`)
      );
    assert.deepEqual(
      await run('jskill'),
      ok(...each('ended', 'ok'), 'status 2', ...each('waited for', 'ESRCH')),
      'a JS program'
    );
  });
}

test("the page and the child's own user may signal a child that has ended, another user may not (#2942)", async (t) => {
  const kernel = await booted(t, { users: 'enforce' });
  await install(kernel, 'wasm-procps');
  for (const name of ['ana', 'ben']) await kernel.users.add({ name });
  const page = await attachKernel(await kernel.connect());
  const { promise: shown, resolve } = Promise.withResolvers();
  const parent = await page.spawn(['sigzero', 'park', '/tmp/go'], {
    cwd: '/tmp',
    user: 'ana',
    onStdout: (bytes) => resolve(Number(new TextDecoder().decode(bytes))),
  });
  const pid = await shown;
  const kill = async (user, signal) => {
    const r = await kernel.run(['kill', signal, String(pid)], { cwd: '/', user });
    return [r.status, r.stderr.trim().split(': ').at(-1)];
  };
  for (const signal of ['-0', '-KILL']) {
    assert.deepEqual(await kill('ana', signal), [0, '']);
    assert.deepEqual(await kill('ben', signal), [1, 'Operation not permitted']);
  }
  await page.kill(pid, 'SIGTERM');
  await kernel.writeFile('/tmp/go', '');
  assert.equal(await parent.exited, 0);
  await assert.rejects(page.kill(pid, 'SIGTERM'), { code: 'ESRCH' });
  assert.deepEqual(await kill('ben', '-0'), [1, 'No such process']);
});

for (const blocking of ['sync', 'async'])
  test(`signal 0 to a thread of the same program is accepted while that thread is alive, on the ${blocking} host (#2942)`, {
    timeout: 120_000,
    skip: blocking === 'async' && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const kernel = await booted(t, blocking === 'async' ? { blocking } : {});
    assert.deepEqual(
      await kernel.run(['sigzero', 'thread'], { cwd: '/' }),
      ok(
        'just created: 0 ok',
        'just created: 0 ok',
        'alive: 0 ok, 99 EINVAL',
        'itself: 0 ok, raise ok',
        'from a thread: main ok, another ok',
        'ended: ESRCH ESRCH',
        'never started: ESRCH ESRCH ESRCH'
      )
    );
    assert.deepEqual(
      await kernel.run(['sigzero', 'many', '300'], { cwd: '/' }),
      ok('300 threads, last ended: ESRCH')
    );
  });
