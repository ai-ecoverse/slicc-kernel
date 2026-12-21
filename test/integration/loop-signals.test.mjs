import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import wabt from 'wabt';
import { asyncProcessEntry } from '../../dist/async-process.js';
import { createNodeKernel } from '../../dist/node.js';

const fixture = new URL('fixtures/loopsig/', import.meta.url);
const perlPackage = new URL('../../node_modules/@ai-ecoverse/wasix-perl/', import.meta.url);
const jspi = typeof WebAssembly.Suspending === 'function';
const HOSTS = [
  ['sync', {}],
  ['async', { blocking: 'async' }],
];
const BOUND_MS = 20_000;
const decoder = new TextDecoder();

const NO_CATCH = `(module
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 16) "done\\n")
  (func (export "_start") (local $i i32)
    (loop $again
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $again (i32.lt_u (local.get $i) (i32.const 100000))))
    (i32.store (i32.const 0) (i32.const 16))
    (i32.store (i32.const 4) (i32.const 5))
    (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 32)))))`;

const PERL_ALARM =
  'eval { local $SIG{ALRM} = sub { die "t\\n" }; alarm 1; $i++ while 1 }; print "got=$@"';
const PERL_TERM =
  '$| = 1; $SIG{TERM} = sub { print "term\\n"; exit 3 }; print "ready\\n"; $i++ while 1';

async function installLoopsig(kernel) {
  for (const file of [
    'package.json',
    'bin/loopsig.wasm',
    'bin/loopsig-pie.wasm',
    'lib/libloopspin.so',
  ]) {
    await kernel.writeFile(`/node_modules/loopsig/${file}`, await readFile(new URL(file, fixture)));
  }
}

async function installPerl(kernel) {
  const manifest = JSON.parse(await readFile(new URL('package.json', perlPackage), 'utf8'));
  manifest.slicc.commands.perl.loopSignals = true;
  const at = '/node_modules/@ai-ecoverse/wasix-perl/';
  await kernel.writeFile(`${at}package.json`, JSON.stringify(manifest));
  await kernel.writeFile(
    `${at}bin/perl.wasm`,
    await readFile(new URL('bin/perl.wasm', perlPackage))
  );
}

async function booted(t, options = {}) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  await installLoopsig(kernel);
  return kernel;
}

async function bounded(kernel, argv, { send, after = 'spinning', ms = BOUND_MS } = {}) {
  let out = '';
  const term = await kernel.openTerminal(argv, {
    cwd: '/tmp',
    onData: (bytes) => {
      out += decoder.decode(bytes);
    },
  });
  const started = Date.now();
  const shown = () => out.replaceAll('\r\n', '\n');
  if (send) {
    while (!shown().includes(`${after}\n`) && Date.now() - started < ms)
      await new Promise((resolve) => setTimeout(resolve, 10));
    term.signal(send);
  }
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms - (Date.now() - started)));
  });
  const ended = await Promise.race([term.ended, late]);
  clearTimeout(timer);
  if (ended === undefined) {
    term.signal('SIGKILL');
    await term.ended;
  }
  return { ended: ended ?? `still running after ${ms} ms`, out: shown() };
}

const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

for (const [host, options] of HOSTS) {
  const skip = host === 'async' && !jspi;

  test(`a caught SIGALRM ends a WASIX loop that makes no WASI calls, in a package that opts in with loopSignals, ${host} (#2730)`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    assert.deepEqual(await bounded(kernel, ['loopsig', 'alarm']), {
      ended: { status: 0 },
      out: 'the loop ended on signal 14\n',
    });
  });

  test(`kill -TERM reaches the handler of a busy WASIX loop, ${host} (#2730)`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    assert.deepEqual(await bounded(kernel, ['loopsig', 'kill'], { send: 'SIGTERM' }), {
      ended: { status: 0 },
      out: 'spinning\nthe loop ended on signal 15\n',
    });
  });

  test(`a thread spinning with SIGALRM unblocked runs the handler while the main thread blocks it, ${host} (#2730)`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    assert.deepEqual(await bounded(kernel, ['loopsig', 'thread']), {
      ended: { status: 0 },
      out: "the thread's loop ended on signal 14, handled on the thread\n",
    });
  });

  test(`a blocked SIGALRM stays pending through a loop that checks for signals and runs its handler on unblock, ${host} (#2730)`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    assert.deepEqual(await bounded(kernel, ['loopsig', 'mask']), {
      ended: { status: 0 },
      out: 'during the loop 0, after unblocking 14\n',
    });
  });

  test(`a forked child of an opted-in program ends its loop on its own SIGALRM, ${host} (#2730)`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    assert.deepEqual(await bounded(kernel, ['loopsig', 'fork']), {
      ended: { status: 0 },
      out: "the child's loop ended on signal 14\n",
    });
  });

  test(`default actions in an opted-in loop are unchanged: SIGTERM and SIGKILL end it, an ignored SIGALRM does nothing, ${host} (#2730)`, {
    skip,
    timeout: 180_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    assert.deepEqual(await bounded(kernel, ['loopsig', 'default'], { send: 'SIGTERM' }), {
      ended: { status: 143, signal: 'SIGTERM' },
      out: 'spinning\n',
    });
    assert.deepEqual(await bounded(kernel, ['loopsig', 'default'], { send: 'SIGKILL' }), {
      ended: { status: 137, signal: 'SIGKILL' },
      out: 'spinning\n',
    });
    assert.deepEqual(await bounded(kernel, ['loopsig', 'ignored']), {
      ended: { status: 0 },
      out: 'still running after an ignored SIGALRM\n',
    });
  });

  test(`a program that does not opt in still gets its signal only at its next WASI call, and one that opts in during the loop, ${host} (#2730)`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    assert.deepEqual(await bounded(kernel, ['loopsig-plain', 'late']), {
      ended: { status: 0 },
      out: 'during the loop 0, after a call 14\n',
    });
    assert.deepEqual(await bounded(kernel, ['loopsig', 'late']), {
      ended: { status: 0 },
      out: 'during the loop 14, after a call 14\n',
    });
  });

  test(`perl's alarm one-liner prints got=t with loopSignals set on perl, ${host} (#2730)`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    await installPerl(kernel);
    assert.deepEqual(await bounded(kernel, ['perl', '-e', PERL_ALARM]), {
      ended: { status: 0 },
      out: 'got=t\n',
    });
  });

  test(`kill -TERM reaches a busy perl's $SIG{TERM} handler with loopSignals set on perl, ${host} (#2730)`, {
    skip,
    timeout: 120_000,
  }, async (t) => {
    const kernel = await booted(t, options);
    await installPerl(kernel);
    assert.deepEqual(
      await bounded(kernel, ['perl', '-e', PERL_TERM], { send: 'SIGTERM', after: 'ready' }),
      { ended: { status: 3 }, out: 'ready\nterm\n' }
    );
  });
}

test('the loopSignals kernel option makes every program that can catch a signal check in its loops, without its package opting in (#2730)', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await booted(t, { loopSignals: true });
  assert.deepEqual(await bounded(kernel, ['loopsig-plain', 'alarm']), {
    ended: { status: 0 },
    out: 'the loop ended on signal 14\n',
  });
});

test('a loop in a library an opted-in program loads with dlopen ends on a caught SIGALRM (#2730)', {
  timeout: 120_000,
}, async (t) => {
  const kernel = await booted(t);
  assert.deepEqual(
    await bounded(kernel, ['loopsig-pie', 'dlopen', '/node_modules/loopsig/lib/libloopspin.so']),
    { ended: { status: 0 }, out: "the library's loop ended on signal 14\n" }
  );
});

test('the kernel runs the unchanged module of a program that does not opt in, and of one that opts in but cannot catch a signal (#2730)', {
  skip: !jspi,
  timeout: 120_000,
}, async (t) => {
  const images = [];
  const kernel = await createNodeKernel({
    blocking: 'async',
    asyncProcess: {
      inline: (link, deps) =>
        asyncProcessEntry(link, {
          ...deps,
          module: (image) => {
            images.push(image);
            return deps.module(image);
          },
        }),
    },
  });
  t.after(() => kernel.terminate());
  await installLoopsig(kernel);
  const plain = await readFile(new URL('bin/loopsig.wasm', fixture));
  const tools = await wabt();
  const nocatch = tools.parseWat('nocatch.wat', NO_CATCH).toBinary({}).buffer;
  await kernel.writeFile('/node_modules/nocatch/bin/nocatch.wasm', nocatch);
  await kernel.writeFile(
    '/node_modules/nocatch/package.json',
    JSON.stringify({
      name: 'nocatch',
      slicc: {
        abi: 'wasi',
        commands: { nocatch: { wasm: 'bin/nocatch.wasm', loopSignals: true } },
      },
    })
  );
  assert.equal((await bounded(kernel, ['loopsig-plain', 'late'])).ended.status, 0);
  assert.deepEqual(images, [sha256(plain)]);
  assert.equal((await bounded(kernel, ['loopsig', 'late'])).ended.status, 0);
  assert.equal(images.length, 2);
  assert.notEqual(images[1], sha256(plain));
  assert.deepEqual(await bounded(kernel, ['nocatch']), { ended: { status: 0 }, out: 'done\n' });
  assert.deepEqual(images.slice(2), [sha256(nocatch)]);
});
