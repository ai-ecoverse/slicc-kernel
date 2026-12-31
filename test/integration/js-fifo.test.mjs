import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { install } from './cut-guests.mjs';

const PACKAGE = JSON.stringify({
  name: 'jsp',
  slicc: { commands: { jsp: { abi: 'js', module: 'bin/jsp.mjs' } } },
});

const PROGRAM = `const enc = new TextEncoder();
const dec = new TextDecoder();
export default async function main(ctx) {
  const [, how, path] = ctx.argv;
  if (ctx.thread.tid) {
    ctx.thread.port.postMessage('waiting');
    ctx.sync.open(path, { read: true });
  }
  const say = (line) => ctx.sync.write(1, line + '\\n');
  const code = async (run) => {
    try {
      const got = await run();
      return got instanceof Uint8Array ? JSON.stringify(dec.decode(got)) : String(got);
    } catch (err) {
      return err.code ?? err.name;
    }
  };
  const all = async (file) => {
    let text = '';
    for (;;) {
      const part = await file.read(0, 3);
      if (part.length === 0) return text;
      text += dec.decode(part);
    }
  };
  const api = how.startsWith('sync-') ? ctx.sync : ctx;
  const ready = () => ctx.sync.fs.writeFile('/tmp/ready', 'yes');
  const mode = how.replace(/^(sync|async)-/, '');
  if (mode === 'read') {
    const file = await api.open(path, { read: true });
    say(await all(file));
    await file.close();
  } else if (mode === 'write' || mode === 'append') {
    const file = await api.open(path, mode === 'append' ? { append: true, create: true } : { write: true });
    await file.write(0, enc.encode('js '));
    await file.write(0, enc.encode(mode));
    await file.close();
  } else if (mode === 'stdin') {
    const { type, seekable } = await ctx.fdStatus(0);
    say(type + ' ' + seekable);
    say(await all({ read: (_, max) => ctx.sync.read(0, max) }));
  } else if (mode === 'readFile') say(dec.decode(await api.fs.readFile(path)));
  else if (mode === 'writeFile') await api.fs.writeFile(path, 'js writeFile');
  else if (mode === 'edges') {
    const other = path + '.other';
    say('write alone ' + (await code(() => api.open(path, { write: true, nonblock: true }))));
    const r = await api.open(path, { read: true, nonblock: true });
    say('no writer ' + (await code(() => r.read(0, 8))));
    const w = await api.open(path, { write: true, nonblock: true });
    say('empty ' + (await code(() => r.read(0, 8))));
    say('wrote ' + (await w.write(0, enc.encode('abc'))));
    say('read ' + (await code(() => r.read(0, 8))));
    let room = 0;
    const full = await code(async () => {
      for (;;) room += await w.write(0, new Uint8Array(100000));
    });
    say('full ' + full + ' ' + (room > 0));
    const { type, seekable } = await ctx.fdStatus(r.fd);
    const st = await api.fs.stat('/dev/fd/' + r.fd);
    say([type, seekable, st.isFifo, st.isFile, st.size, await r.size()].join(' '));
    say('seek ' + (await code(() => r.read(5, 1))) + ' ' + (await code(() => w.write(5, enc.encode('x')))));
    say('wrong end ' + (await code(() => w.read(0, 1))));
    await ctx.signals.ignore('SIGPIPE');
    await r.close();
    say('no reader ' + (await code(() => w.write(0, enc.encode('x')))));
    await w.close();
    const both = await api.open(other, { read: true, write: true });
    await both.write(0, enc.encode('self'));
    say('both ' + (await code(() => both.read(0, 8))));
    await both.close();
    say('exclusive ' + (await code(() => api.open(path, { write: true, create: true, exclusive: true }))));
    say('named ' + (await api.fs.stat(path)).size);
  } else if (mode === 'thread') {
    const thread = await ctx.thread.spawn();
    await new Promise((heard) => (thread.port.onmessage = heard));
    await new Promise((over) => setTimeout(over, 200));
    await thread.terminate();
    say(await code(() => api.open(path, { write: true, nonblock: true })));
  } else if (mode === 'pipe') {
    const w = await api.open(path, { write: true });
    for (;;) await w.write(0, new Uint8Array(4096));
  } else if (mode === 'handled') {
    await ctx.signals.on('SIGUSR1', () => say('handled'));
    ready();
    say(await all(await api.open(path, { read: true })));
  } else if (mode === 'again') {
    await ctx.signals.on('SIGUSR1', () => say('handled'));
    const first = await api.open(path, { read: true });
    say(await all(first));
    ready();
    say(await all(await api.open('/dev/fd/' + first.fd, { read: true })));
  }
}
`;

const PACKAGES = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];
const WAYS = ['sync', 'async'];
const WAITING = 'until [ -s ready ]; do sleep 0.05; done; rm ready; sleep 0.3';
const PLACES = [
  ['the root', '/tmp'],
  ['a tmpfs', '/dev/shm'],
];
const PY_READ = `python3 -c "print(open('p').read())"`;
const PY_WRITE = `python3 -c "open('p', 'w').write('from python')"`;

async function booted(t, options = {}) {
  const kernel = await createNodeKernel({ users: 'off', ...options });
  t.after(() => kernel.terminate());
  for (const name of PACKAGES) await install(kernel, name);
  await kernel.writeFile('/node_modules/jsp/package.json', PACKAGE);
  await kernel.writeFile('/node_modules/jsp/bin/jsp.mjs', PROGRAM);
  return kernel;
}

const ok = (...lines) => ({ status: 0, stdout: `${lines.join('\n')}\n`, stderr: '' });
const at = (kernel, cwd) => (script) => kernel.run(['bash', '-c', script], { cwd });

for (const users of ['off', 'enforce'])
  for (const [where, dir] of PLACES)
    test(`a FIFO on ${where} that a JS program opens is the pipe that every other program gets there, users ${users} (#3206)`, {
      timeout: 180_000,
    }, async (t) => {
      const kernel = await booted(t, { users });
      const sh = at(kernel, dir);
      await sh('mkfifo p e e.other');
      for (const way of WAYS) {
        for (const read of ['read', 'readFile']) {
          for (const [writer, text] of [
            ['echo from bash > p', 'from bash\n'],
            [PY_WRITE, 'from python'],
            [`jsp ${way}-write p`, 'js write'],
          ])
            assert.deepEqual(await sh(`${writer} & jsp ${way}-${read} p; wait`), ok(text), writer);
        }
        for (const write of ['write', 'append', 'writeFile']) {
          for (const reader of ['cat p; echo', PY_READ, `jsp ${way}-readFile p`])
            assert.deepEqual(
              await sh(`jsp ${way}-${write} p & ${reader}; wait`),
              ok(`js ${write}`),
              reader
            );
        }
        assert.deepEqual(
          await sh(`jsp ${way}-edges e`),
          ok(
            'write alone ENXIO',
            'no writer ""',
            'empty EAGAIN',
            'wrote 3',
            'read "abc"',
            'full EAGAIN true',
            'pipe false true false 0 0',
            'seek ESPIPE ESPIPE',
            'wrong end EBADF',
            'no reader EPIPE',
            'both "self"',
            'exclusive EEXIST',
            'named 0'
          )
        );
      }
      assert.deepEqual(
        await sh('jsp sync-writeFile /dev/stdout > p & jsp sync-stdin < p; wait'),
        ok('pipe false', 'js writeFile')
      );
      assert.equal((await sh("stat -c '%F %s' p e")).stdout, 'fifo 0\nfifo 0\n');
    });

test("a JS program's waiting open of a FIFO ends when it is killed, runs a signal's handler and waits on, and other programs go on (#3206)", {
  timeout: 180_000,
}, async (t) => {
  const sh = at(await booted(t), '/tmp');
  await sh('mkfifo p');
  for (const way of WAYS) {
    for (const [signal, status] of [
      ['TERM', 143],
      ['KILL', 137],
    ])
      assert.deepEqual(
        await sh(
          `jsp ${way}-handled p & ${WAITING}; echo others go on; kill -${signal} $!; wait $! 2>/dev/null; echo $?; python3 -c "
import os
try: os.open('p', os.O_WRONLY | os.O_NONBLOCK)
except OSError as e: print(e.strerror)"`
        ),
        ok('others go on', status, 'No such device or address')
      );
    assert.deepEqual(
      await sh(
        `jsp ${way}-handled p & ${WAITING}; kill -USR1 $!; sleep 0.3; echo waited > p; wait $!`
      ),
      ok('handled', 'waited\n')
    );
    assert.deepEqual(
      await sh(
        `jsp ${way}-again p & echo one > p; ${WAITING}; kill -USR1 $!; sleep 0.3; echo two > p; wait $!`
      ),
      ok('one\n', 'handled', 'two\n')
    );
    assert.deepEqual(await sh(`jsp ${way}-pipe p & head -c 2 p | wc -c; wait $!; echo $?`), {
      ...ok(2, 141),
    });
  }
});

test('bytes that an older kernel stored in a FIFO are never read, and the page gets ENXIO at once (#3206)', {
  timeout: 120_000,
}, async (t) => {
  const root = memoryRoot();
  const kernel = await booted(t, { root });
  const sh = at(kernel, '/tmp');
  await sh('mkfifo p');
  const tmp = await root.getDirectoryHandle('tmp');
  const stored = await (await tmp.getFileHandle('p')).createWritable();
  await stored.write('stale');
  await stored.close();
  await assert.rejects(kernel.readFile('/tmp/p'), /ENXIO/);
  await assert.rejects(kernel.writeFile('/tmp/p', 'x'), /ENXIO/);
  assert.equal((await sh("stat -c '%F %s' p")).stdout, 'fifo 0\n');
  for (const way of WAYS)
    for (const read of ['read', 'readFile'])
      assert.deepEqual(await sh(`echo fresh > p & jsp ${way}-${read} p; wait`), ok('fresh\n'));
  assert.deepEqual(await sh('echo fresh > p & cat p; wait'), ok('fresh'));
});

test('a FIFO that takes the place of a file, or a file that takes the place of a FIFO, while a JS program opens it is opened as what it is (#3206)', {
  timeout: 120_000,
}, async (t) => {
  for (const [where, dir] of PLACES) {
    const kernel = await booted(t);
    const sh = at(kernel, dir);
    t.after(() => setTestSyscallHook(undefined));
    let swap;
    setTestSyscallHook(async ({ op }) => {
      if (op !== 'fd-open-vfs' || !swap) return;
      const script = swap;
      swap = undefined;
      await sh(script);
    });
    const swapped = (script, run) => {
      swap = script;
      return kernel.run(['jsp', ...run], { cwd: dir });
    };
    for (const way of WAYS) {
      await sh('echo file > p');
      const reading = sh('until [ -p p ]; do sleep 0.05; done; cat p; echo');
      assert.deepEqual(await swapped('rm p; mkfifo p', [`${way}-write`, 'p']), {
        status: 0,
        stdout: '',
        stderr: '',
      });
      assert.deepEqual(await reading, ok('js write'), where);
      assert.deepEqual(
        await swapped('rm p; printf "a file" > p', [`${way}-readFile`, 'p']),
        ok('a file'),
        where
      );
      await sh('rm p; mkfifo p');
      assert.deepEqual(await swapped('rm p; : > p', [`${way}-writeFile`, 'p']), {
        status: 0,
        stdout: '',
        stderr: '',
      });
      assert.deepEqual(await sh('cat p; echo; rm p'), ok('js writeFile'), where);
    }
    setTestSyscallHook(undefined);
  }
});

test('a thread of a JS program that is terminated while it waits in ctx.sync.open is no reader of the FIFO (#3206)', {
  timeout: 120_000,
}, async (t) => {
  const sh = at(await booted(t), '/tmp');
  await sh('mkfifo p');
  assert.deepEqual(await sh('jsp thread p'), ok('ENXIO'));
});
