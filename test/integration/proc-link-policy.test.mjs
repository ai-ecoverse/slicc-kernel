import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TIMEOUT = { timeout: 300_000 };
const NO_JSPI = typeof WebAssembly.Suspending !== 'function';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`,
      await readFile(file)
    );
  }
}

const SHAPES = [
  ['no physical /proc', false],
  ['a physical /proc', true],
];

const CONE = [
  'import os',
  "os.mkdir('/home/cone/w')",
  "for target, name in [('/proc/version', 'l'), ('/proc/self/comm', 'c'), ('/proc', 'd'), ('/home/cone/w/reg', 'o')]:",
  "    os.symlink(target, '/home/cone/w/' + name)",
  "open('/home/cone/w/reg', 'w').write('regular\\n')",
].join('\n');

const DOT = [
  'import os',
  "open('/tmp/plain', 'w').write('plain\\n')",
  "os.symlink('/home/cone/../../proc/version', '/tmp/k')",
  "os.symlink('/home/cone/../../tmp/plain', '/tmp/k2')",
].join('\n');

async function booted(t, options, physical, packages) {
  const kernel = await createNodeKernel({ ...options, users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of packages) await install(kernel, name);
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.users.add({ name: 'dot' });
  await kernel.writeFile('/etc/sudoers.d/cone', 'NOPASSWD cone Cmnd *\n');
  await kernel.chmod('/etc/sudoers.d/cone', 0o440);
  if (physical) await kernel.writeFile('/proc/version', 'PHYSICAL\n');
  const py = (code, user) =>
    kernel.run(['python3', '-c', code], { cwd: '/', ...(user && { user }) });
  for (const [code, user] of [
    [CONE, 'cone'],
    [DOT, 'dot'],
    ["import os; os.symlink('/proc/version', '/tmp/rl')"],
    ["import os; os.chmod('/home/cone', 0o700)", 'cone'],
  ]) {
    const r = await py(code, user);
    assert.deepEqual([r.status, r.stderr], [0, ''], code);
  }
  return kernel;
}

async function untouched(kernel, physical) {
  const proc = await kernel.root.getDirectoryHandle('proc').catch(() => undefined);
  const names = [];
  if (proc) for await (const [name] of proc.entries()) names.push(name);
  const file = proc && (await (await proc.getFileHandle('version')).getFile());
  assert.deepEqual(
    [names, file ? await file.text() : null],
    physical ? [['version'], 'PHYSICAL\n'] : [[], null]
  );
}

const SUDO = ['/home/cone/w/l', '/home/cone/w/c', '/home/cone/w/d/version', '/home/cone/w/o'];
const TRUSTED = ['/tmp/rl', '/proc/version'];
const SEARCH = ['/tmp/k', '/tmp/k2', '/proc/version'];
const OWN = ['=/home/cone/w/l', '=/home/cone/w/c', '=/home/cone/w/d/version', '/home/cone/w/o'];
const PY_OWN = [
  '/home/cone/w/l 0o100444 -',
  '/home/cone/w/c 0o100444 -',
  '/home/cone/w/d/version 0o100444 -',
  '/home/cone/w/o 0o100644 regular',
  '',
].join('\n');
const SH_OWN = [
  '/home/cone/w/l 444 -',
  '/home/cone/w/c 444 -',
  '/home/cone/w/d/version 444 -',
  '/home/cone/w/o 644 regular',
  '',
].join('\n');

const PY_PROBE = [
  'import errno, os, sys, threading',
  "if sys.argv[1] == 'thread':",
  '    threading.Thread(target=lambda: None).start()',
  'def seen(step):',
  '    try:',
  '        return step()',
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  'for x in sys.argv[2:]:',
  "    at = x.lstrip('=')",
  "    read = '-' if x.startswith('=') else seen(lambda: open(at).read()[:13].strip())",
  '    print(at, seen(lambda: oct(os.stat(at).st_mode)), read)',
].join('\n');

const LINE = {
  denied: (x) => `${x} EACCES EACCES`,
  shown: (x) => `${x} 0o100444 ${x.endsWith('c') ? 'python3' : 'Linux version'}`,
};

for (const [name, options] of [
  ['WASIX', {}],
  ['WASIX on the async host', { blocking: 'async' }],
]) {
  test(`${name}: a link into /proc is followed with the caller's search permission, a directory left by .. included, and under sudo only when root owns it, with and without a physical /proc (#2558)`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    for (const [shape, physical] of SHAPES) {
      const kernel = await booted(t, options, physical, ['wasix-python']);
      await kernel.writeFile('/tmp/probe.py', PY_PROBE);
      for (const thread of ['-', 'thread']) {
        const as = (user, paths) =>
          kernel.run(['python3', '/tmp/probe.py', thread, ...paths], { cwd: '/', user });
        const dot = await as('dot', SEARCH);
        assert.deepEqual(
          [dot.stderr, dot.stdout],
          [
            '',
            `${LINE.denied('/tmp/k')}\n${LINE.denied('/tmp/k2')}\n${LINE.shown('/proc/version')}\n`,
          ],
          `${shape} ${thread}`
        );
        const own = await as('cone', OWN);
        assert.deepEqual([own.stderr, own.stdout], ['', PY_OWN], `${shape} ${thread}`);
        if (options.blocking) continue;
        const late = !physical && thread === '-' ? '=' : '';
        const sudo = await kernel.run(
          ['sudo', 'python3', '/tmp/probe.py', thread, ...SUDO, `${late}/tmp/rl`, '/proc/version'],
          { cwd: '/', user: 'cone' }
        );
        assert.deepEqual(
          [sudo.stderr, sudo.stdout.split('\n')],
          [
            '',
            [
              ...SUDO.map(LINE.denied),
              late ? '/tmp/rl 0o100444 -' : LINE.shown('/tmp/rl'),
              LINE.shown('/proc/version'),
              '',
            ],
          ],
          `${shape} ${thread}`
        );
      }
      await untouched(kernel, physical);
    }
  });
}

const SH_PROBE =
  'for x; do at=${x#=}; s=$(stat -L -c %a "$at" 2>&1); r=-; [ "$x" = "$at" ] && r=$( { read -r v <"$at" && echo "${v:0:13}"; } 2>&1 ); echo "$at ${s##*: } ${r##*: }"; done';

const SH_LINE = {
  denied: (x) => `${x} Permission denied Permission denied`,
  shown: (x) => `${x} 444 ${x.endsWith('c') ? 'bash' : 'Linux version'}`,
};

async function shells(kernel, physical, { sudo, late }) {
  const dot = await kernel.run(['bash', '-c', SH_PROBE, 'bash', ...SEARCH], {
    cwd: '/',
    user: 'dot',
  });
  assert.deepEqual(dot, {
    status: 0,
    stdout: `${SH_LINE.denied('/tmp/k')}\n${SH_LINE.denied('/tmp/k2')}\n${SH_LINE.shown('/proc/version')}\n`,
    stderr: '',
  });
  const own = await kernel.run(['bash', '-c', SH_PROBE, 'bash', ...OWN], {
    cwd: '/',
    user: 'cone',
  });
  assert.deepEqual(own, { status: 0, stdout: SH_OWN, stderr: '' });
  if (!sudo) return;
  const rl = late && !physical ? '=/tmp/rl' : '/tmp/rl';
  const run = await kernel.run(
    ['sudo', 'bash', '-c', SH_PROBE, 'bash', ...SUDO, rl, '/proc/version'],
    {
      cwd: '/',
      user: 'cone',
    }
  );
  assert.deepEqual(
    [run.stderr, run.stdout.split('\n')],
    [
      '',
      [
        ...SUDO.map(SH_LINE.denied),
        rl === '/tmp/rl' ? SH_LINE.shown('/tmp/rl') : '/tmp/rl 444 -',
        SH_LINE.shown('/proc/version'),
        '',
      ],
    ]
  );
}

for (const [mode, options] of [
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`Emscripten in ${mode} mode: a link into /proc is followed with the caller's search permission, a directory left by .. included, and under sudo only when root owns it, with and without a physical /proc (#2558)`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    for (const [, physical] of SHAPES) {
      const kernel = await booted(t, options, physical, [
        'wasm-bash',
        'wasm-coreutils',
        'wasix-python',
      ]);
      await shells(kernel, physical, { sudo: !options.blocking, late: true });
      await untouched(kernel, physical);
    }
  });
}

test(
  'bash in its glue, a control: the same links are refused and followed the same way, with and without a physical /proc',
  TIMEOUT,
  async (t) => {
    for (const [, physical] of SHAPES) {
      const kernel = await booted(t, {}, physical, ['wasm-bash', 'wasm-coreutils', 'wasix-python']);
      await shells(kernel, physical, { sudo: true, late: false });
      await untouched(kernel, physical);
    }
  }
);
