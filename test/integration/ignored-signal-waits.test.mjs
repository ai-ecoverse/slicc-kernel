import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const NO_JSPI = typeof WebAssembly.Suspending !== 'function';

async function boot(t, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  t.after(() => setTestSyscallHook(undefined));
  for (const [from, to] of [
    ['fixtures/ignoredwait', 'ignoredwait'],
    ['../../node_modules/@ai-ecoverse/wasm-bash', '@ai-ecoverse/wasm-bash'],
  ]) {
    const base = join(import.meta.dirname, from);
    for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      await kernel.writeFile(`/node_modules/${to}/${relative(base, file)}`, await readFile(file));
    }
  }
  return kernel;
}

const OUT = {
  wait: 'waitpid 7\n',
  read: 'read x\nwaitpid 7\n',
};
const BLOCKS = { wait: 'proc-wait', read: 'fd-read' };

for (const [route, options] of [
  ['the sync host', {}],
  ['the async host', { emscripten: 'kernel', blocking: 'async' }],
]) {
  const row = { timeout: 60_000, skip: options.blocking === 'async' && NO_JSPI };

  for (const [call, op] of Object.entries(BLOCKS)) {
    for (const [what, trap, how, handled] of [
      [
        'ignored at the start of a WASIX program whose libc reports no dispositions',
        "trap '' USR1; ",
        '',
        '',
      ],
      ['that the first thread of a WASIX program handles', '', ' catch', 'handled 1\n'],
    ])
      test(
        `a signal ${what} doesn't end a ${call} in another thread, on ${route} (#3032)`,
        row,
        async (t) => {
          const kernel = await boot(t, options);
          let forks = 0;
          let forked;
          let due = true;
          const { promise: sent, resolve } = Promise.withResolvers();
          setTestSyscallHook(async (c) => {
            if (c.op === 'proc-fork' && forks++ === 1) forked = c.pid;
            if (forked && c.pid === forked + 1) await sent;
            if (!forked || c.pid !== forked || c.op !== op || !due) return;
            due = false;
            const kill = ['bash', '-c', `kill -USR1 ${c.pid}`];
            c.onBlock(() => resolve(kernel.run(kill, { cwd: '/tmp' })));
          });
          const script = `${trap}ignoredwait thread ${call} 50${how}; echo $?`;
          const got = await kernel.run(['bash', '-c', script], { cwd: '/tmp' });
          setTestSyscallHook(undefined);
          assert.deepEqual(await sent, { status: 0, stdout: '', stderr: '' });
          assert.deepEqual(got, { status: 0, stdout: `${OUT[call]}${handled}0\n`, stderr: '' });
        }
      );

    test(
      `Ctrl-C, ignored at the start of a WASIX program whose libc reports no dispositions, doesn't end its next ${call} when it comes between calls, on ${route} (#3032)`,
      row,
      async (t) => {
        const kernel = await boot(t, options);
        let out = '';
        const ready = Promise.withResolvers();
        const script = `trap '' INT; ignoredwait keys ${call} 800; echo $?`;
        const term = await kernel.openTerminal(['bash', '-c', script], {
          cwd: '/tmp',
          onData(data) {
            out += typeof data === 'string' ? data : new TextDecoder().decode(data);
            if (out.includes('ready')) ready.resolve();
          },
        });
        await ready.promise;
        term.write('\x03');
        await term.exited;
        assert.equal(out.replaceAll('\r', '').replace('^C', ''), `ready\n${OUT[call]}0\n`);
      }
    );
  }
}
