import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const fixture = new URL('fixtures/stdiopath/', import.meta.url);
const FILES = ['bin/stdiopath', 'bin/stdiopath.wasm', 'package.json'];
const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const MODES = [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const SLOTS = ['0', '1', '2', 'high'];
const PLACES = ['0', '1', '2'].flatMap((n) => [
  [n, n],
  [n, 'high'],
]);
const LINKS = ['0', '1', '2'].map((n) => `std link ${n}: lnk 15`);
const OPENS = [
  'path',
  'path-nofollow',
  'path-directory',
  'path-cloexec',
  'read',
  'write',
  'read-nofollow',
];
const ALIASES = ['proc', 'pid'];
const ROW = /^(\S+) (\d+|high) (\S+) (\S+): (.*)$/;
const HELD = {
  'pipe-read': 'fifo same',
  'pipe-write': 'fifo same',
  null: /^chr (same|other)$/,
  file: 'reg same',
  dir: 'dir same',
  devdir: 'dir same',
};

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

async function probe(t, options, argv, extra = {}) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const file of FILES) {
    await kernel.writeFile(
      `/node_modules/stdiopath/${file}`,
      await readFile(new URL(file, fixture))
    );
  }
  if (argv[0] === 'bash') await install(kernel, 'wasm-bash');
  await kernel.users.add({ name: 'cone' });
  const calls = { 'proc-fork': 0, 'proc-exec': 0 };
  setTestSyscallHook(({ op }) => {
    if (op in calls) calls[op]++;
  });
  t.after(() => setTestSyscallHook(undefined));
  const run = await kernel.run(argv, { user: 'cone', cwd: '/home/cone', ...extra });
  setTestSyscallHook(undefined);
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stderr.trimEnd().split('\n');
  const rows = new Map();
  for (const line of lines) {
    const m = ROW.exec(line);
    if (m) rows.set(m.slice(1, 5).join(' '), m[5]);
  }
  return { lines, rows, calls };
}

function agreeing(rows) {
  let checked = 0;
  for (const [key, got] of rows) {
    const [what, slot, spelling, flag] = key.split(' ');
    if (!ALIASES.includes(spelling) || slot === 'high') continue;
    assert.equal(got, rows.get(`${what} ${slot} dev ${flag}`), `${key} as through /dev/fd/${slot}`);
    assert.equal(got, rows.get(`${what} high ${spelling} ${flag}`), `${key} as above fd 2`);
    checked++;
  }
  return checked;
}

function pathOnly(got, held, key) {
  const m = /^(\S+ \S+) path inert (keep|cloexec)$/.exec(got ?? '');
  assert.ok(m, `${key}: ${got}`);
  if (held instanceof RegExp) assert.match(m[1], held, key);
  else assert.equal(m[1], held, key);
  assert.equal(m[2], key.endsWith('cloexec') ? 'cloexec' : 'keep', key);
}

for (const [mode, options] of MODES) {
  const skip = options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;
  const kernel = options.emscripten === 'kernel';

  test(`an Emscripten program in ${mode} mode opens /proc/self/fd/N with O_PATH for N 0, 1 or 2 holding a pipe end, /dev/null, a file or a directory, as /dev/fd/N and a descriptor above 2 on the same object do`, {
    skip,
  }, async (t) => {
    const { lines, rows } = await probe(t, options, [
      'stdiopath',
      'matrix',
      '/tmp/stdiopath.XXXXXX',
    ]);
    const links = lines.filter((line) => line.startsWith('std link '));
    assert.deepEqual(links, LINKS);
    assert.equal(agreeing(rows), 6 * 3 * ALIASES.length * OPENS.length);
    for (const [what, held] of Object.entries(HELD)) {
      for (const [placed, slot] of PLACES) {
        const at = `${what}@${placed} ${slot}`;
        assert.match(rows.get(`${at} fd fstat`), /^\S+ same (r|w|rw)$/, at);
        for (const spelling of [...ALIASES, 'dev']) {
          const key = `${at} ${spelling}`;
          pathOnly(rows.get(`${key} path`), held, `${key} path`);
          pathOnly(rows.get(`${key} path-cloexec`), held, `${key} path-cloexec`);
          assert.equal(rows.get(`${key} path-nofollow`), 'lnk other path inert keep', key);
          const directory = rows.get(`${key} path-directory`);
          if (held === 'dir same') pathOnly(directory, held, `${key} path-directory`);
          else if (kernel || what !== 'null') assert.equal(directory, 'ENOTDIR', key);
        }
      }
    }
  });

  test(`an Emscripten program in ${mode} mode keeps an O_PATH reopen of a pipe end through /proc/self/fd/N, for N 0, 1, 2 and above, path-only, no writer of the pipe, and on that pipe after N closes or holds the reopen itself`, {
    skip,
  }, async (t) => {
    const { lines } = await probe(t, options, ['stdiopath', 'lifetime', '/tmp/stdiopath.XXXXXX']);
    assert.deepEqual(
      lines,
      SLOTS.flatMap((slot) => [
        `lifetime ${slot} reopen: path path inert`,
        `lifetime ${slot} close source: ok`,
        `lifetime ${slot} reader: eof`,
        `lifetime ${slot} after: fifo same path`,
        `lifetime ${slot} closed pipe: fifo same`,
        `lifetime ${slot} cycle: fifo same path inert keep`,
        `lifetime ${slot} cycle fstat: fifo same`,
      ])
    );
  });

  test(`an Emscripten program in ${mode} mode gets EBADF from every open of /proc/self/fd/N, /proc/<pid>/fd/N and /dev/fd/N once N is closed, for N 0, 1, 2 and above`, {
    skip,
  }, async (t) => {
    const { lines } = await probe(t, options, ['stdiopath', 'closed', '/tmp/stdiopath.XXXXXX']);
    assert.deepEqual(
      lines,
      SLOTS.flatMap((slot) =>
        ['proc', 'pid', 'dev'].flatMap((spelling) =>
          OPENS.map((flag) => `closed ${slot} ${spelling} ${flag}: EBADF`)
        )
      )
    );
  });

  test(`an Emscripten program in ${mode} mode reopens with O_PATH what fd 0, 1 or 2 holds now, after it was closed and reused, while an earlier reopen stays on the old pipe`, {
    skip,
  }, async (t) => {
    const { lines } = await probe(t, options, ['stdiopath', 'reused', '/tmp/stdiopath.XXXXXX']);
    const device = lines.find((line) => line.startsWith('reused high null: '));
    assert.match(device, /^reused high null: chr (same|other) path inert keep$/);
    assert.deepEqual(
      lines,
      SLOTS.flatMap((slot) => [
        `reused ${slot} first: fifo same`,
        `reused ${slot} closed: EBADF`,
        `reused ${slot} distinct: fifo other`,
        `reused ${slot} pipe: fifo same path inert keep`,
        `reused ${slot} first kept: fifo same`,
        `reused ${slot} file: reg same path inert keep`,
        device.replace('high', slot),
      ])
    );
  });

  test(`an Emscripten program in ${mode} mode reopens stdin the kernel feeds from bytes and its captured stdout and stderr through /proc/self/fd/N with O_PATH as through /dev/fd/N, path-only`, {
    skip,
  }, async (t) => {
    const { rows } = await probe(t, options, ['stdiopath', 'stdio', 'b'], { stdin: 'bytes in\n' });
    assert.equal(agreeing(rows), 3 * ALIASES.length * OPENS.length);
    for (const slot of ['0', '1', '2']) {
      for (const spelling of ALIASES) {
        const key = `b@${slot} ${slot} ${spelling}`;
        assert.match(rows.get(`${key} path`), /^fifo (same|other) path inert keep$/, key);
        assert.equal(rows.get(`${key} path-nofollow`), 'lnk other path inert keep', key);
      }
    }
  });

  test(`an Emscripten program bash runs in a pipeline in ${mode} mode reopens its pipe ends on fd 0 and 1 through /proc/self/fd/N with O_PATH as through /dev/fd/N, and still can't reach its parent's descriptors`, {
    skip,
    timeout: 120000,
  }, async (t) => {
    const { lines, rows, calls } = await probe(t, options, [
      'bash',
      '-c',
      'stdiopath stdio w | stdiopath stdio r',
    ]);
    assert.equal(calls['proc-fork'], 2, 'bash forks each command of the pipeline');
    assert.equal(calls['proc-exec'], 2, 'and each fork execs stdiopath');
    assert.equal(agreeing(rows), 2 * 3 * ALIASES.length * OPENS.length);
    const end = kernel ? /^fifo same path inert keep$/ : /^fifo (same|other) path inert keep$/;
    for (const spelling of ALIASES) {
      assert.match(rows.get(`w@1 1 ${spelling} path`), end);
      assert.match(rows.get(`r@0 0 ${spelling} path`), end);
    }
    for (const who of ['w', 'r']) {
      for (const slot of ['0', '1', '2']) {
        assert.ok(lines.includes(`${who}@${slot} parent path: ENOENT`), `${who}@${slot} parent`);
      }
    }
  });
}
