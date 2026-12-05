import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

async function installDir(kernel, dir, at, skip) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    if (skip?.test(relative(dir, file))) continue;
    await kernel.writeFile(`${at}/${relative(dir, file)}`, await readFile(file));
  }
}

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixture = (name) => fileURLToPath(new URL(`fixtures/${name}/`, import.meta.url));

const chain = (dir, n, end) => [
  ...Array.from({ length: n - 1 }, (_, i) => [`${dir}/l${i + 1}`, `${dir}/l${i}`]),
  [end, `${dir}/l${n - 1}`],
];

const dirs = ['/end/sub'];
const links = [];
const rows = [];
for (const n of [39, 40, 41]) {
  dirs.push(`/p${n}`, `/d${n}`);
  links.push(...chain(`/p${n}`, n, '/end/f'));
  links.push(...chain(`/d${n}`, n - 1, '/end/sub'), [`/d${n}/l0/../f`, `/d${n}/q`]);
  rows.push([`/p${n}/l0`, n], [`/d${n}/q`, n]);
}

for (const users of ['enforce', 'off']) {
  test(`40 symlinks in one lookup resolve and 41 are ELOOP, in the WASI, JS and kernel walks (users: ${users})`, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasi-ripgrep']) {
      await installDir(
        kernel,
        fileURLToPath(new URL(`${name}/`, modules)),
        `/node_modules/@ai-ecoverse/${name}`
      );
    }
    await installDir(kernel, fixture('readtest'), '/node_modules/readtest');
    const bash = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
    const made = await bash(`mkdir -p ${dirs.join(' ')} && printf E > /end/f`);
    assert.equal(made.status, 0, made.stderr);
    const linked = await kernel.run(['linkall', ...links.flat()], { cwd: '/' });
    assert.equal(linked.status, 0, linked.stderr);
    for (const [path, n] of rows) {
      const ok = n <= 40;
      const rg = await bash(`rg -c E ${path}`);
      assert.deepEqual([path, rg.status, rg.stdout], [path, ok ? 0 : 2, ok ? '1\n' : '']);
      const js = await kernel.run(['readtest', path], { cwd: '/' });
      assert.deepEqual([path, js.stdout], [path, ok ? 'E E\n' : 'ELOOP ELOOP\n']);
      const api = await kernel.readFile(path).then(
        (b) => new TextDecoder().decode(b),
        (e) => e.code
      );
      assert.deepEqual([path, api], [path, ok ? 'E' : 'ELOOP']);
      if (n === 40) continue;
      const cat = await bash(`cat ${path}`);
      assert.deepEqual([path, cat.status, cat.stdout], [path, ok ? 0 : 1, ok ? 'E' : '']);
    }
  });
}

test('WASI counts the proc root in the same link budget as its suffix', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  for (const name of ['wasix-python'])
    await installDir(
      kernel,
      fileURLToPath(new URL(name + '/', modules)),
      '/node_modules/@ai-ecoverse/' + name
    );
  await installDir(kernel, fixture('readtest'), '/node_modules/readtest');
  await kernel.writeFile('/w/end', 'ok');
  const made = await kernel.run(['linkall', ...chain('/w', 40, '/w/end').flat()]);
  assert.equal(made.status, 0, made.stderr);
  const r = await kernel.run([
    'python3',
    '-c',
    [
      'import os, errno',
      'for prefix,skip in [(str(os.getpid()),0),("self",1)]:',
      ' for start in [skip+1,skip]:',
      '  p=f"/proc/{prefix}/root/w/l{start}"',
      '  try: print(open(p).read())',
      '  except OSError as e: print(errno.errorcode[e.errno])',
    ].join('\n'),
  ]);
  assert.deepEqual([r.status, r.stdout], [0, 'ok\nELOOP\nok\nELOOP\n'], r.stderr);
});

const OWN_CWD = [
  'import os, errno, sys, threading',
  "os.mkdir('w')",
  "os.chdir('w')",
  "open('end', 'w').write('ok')",
  "os.makedirs('sub/x')",
  "os.symlink('../end', 'sub/ln')",
  'for i in range(39):',
  "    os.symlink(f'l{i + 1}', f'l{i}')",
  "    os.symlink(f'd{i + 1}', f'd{i}')",
  "os.symlink('end', 'l39')",
  "os.symlink('sub', 'd39')",
  'def code(f):',
  '    try:',
  '        f()',
  "        return 'ok'",
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  "prefixes = [('pid', f'/proc/{os.getpid()}/cwd', 1), ('self', '/proc/self/cwd', 2)]",
  'for name, p, k in prefixes:',
  '    for j in (k, k - 1):',
  "        print(name, j, code(lambda: open(f'{p}/l{j}').read()),",
  "              code(lambda: open(f'{p}/sub/x/../../l{j}').read()),",
  "              code(lambda: os.lstat(f'{p}/d{j}/ln')), code(lambda: os.lstat(f'{p}/l0')))",
  'out = []',
  'def threaded():',
  '    for name, p, k in prefixes:',
  "        out.append(' '.join([name] + [code(lambda: open(f'{p}/l{j}').read()) for j in (k, k - 1)]))",
  't = threading.Thread(target=threaded)',
  't.start()',
  't.join()',
  "print('thread', *out)",
  'child = \'import os,sys\\nos.execvp("rg",["rg","-q","ok",sys.argv[1].replace("PID",str(os.getpid()))])\'',
  "quiet = [(os.POSIX_SPAWN_OPEN, n, '/dev/null', os.O_WRONLY, 0) for n in (1, 2)]",
  "env = dict(os.environ, PATH='/usr/bin:/bin')",
  'def rg(path):',
  '    argv = [sys.executable, "-c", child, path]',
  '    pid = os.posix_spawn(sys.executable, argv, env, file_actions=quiet)',
  '    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])',
  "for name, p, k in [('pid', '/proc/PID/cwd', 1), ('self', '/proc/self/cwd', 2)]:",
  "    print('rg', name, rg(f'{p}/l{k}'), rg(f'{p}/l{k - 1}'))",
].join('\n');

const NO_JSPI = typeof WebAssembly.Suspending !== 'function';

for (const [name, options] of [
  ['users: enforce', { users: 'enforce' }],
  ['users: off', { users: 'off' }],
  ['the async host', { users: 'enforce', blocking: 'async' }],
]) {
  test(`WASI counts its own proc cwd in the same link budget as its suffix (${name})`, {
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    const users = options.users;
    const kernel = await createNodeKernel(options);
    t.after(() => kernel.terminate());
    for (const pkg of ['wasix-python', 'wasi-ripgrep'])
      await installDir(
        kernel,
        fileURLToPath(new URL(pkg + '/', modules)),
        '/node_modules/@ai-ecoverse/' + pkg,
        /^lib\/libpython[^/]*\.a$/
      );
    if (users === 'enforce') await kernel.users.add({ name: 'cone' });
    const r = await kernel.run(
      ['python3', '-c', OWN_CWD],
      users === 'enforce' ? { user: 'cone', cwd: '/home/cone' } : { cwd: '/tmp' }
    );
    assert.deepEqual(
      [r.status, r.stdout.split('\n')],
      [
        0,
        [
          'pid 1 ok ok ok ok',
          'pid 0 ELOOP ELOOP ELOOP ok',
          'self 2 ok ok ok ok',
          'self 1 ELOOP ELOOP ELOOP ok',
          'thread pid ok ELOOP self ok ELOOP',
          'rg pid 0 2',
          'rg self 0 2',
          '',
        ],
      ],
      r.stderr
    );
  });
}

test('an executable or shebang has one 40-link budget across the directory before .. and the final name', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await installDir(kernel, fixture('readtest'), '/node_modules/readtest');
  await kernel.writeFile('/work/a/b/marker', '');
  await kernel.writeFile(
    '/work/a/probe',
    await readFile(join(fixture('exetest'), 'bin/exetest.wasm')),
    { mode: 0o755 }
  );
  const links = [...chain('/work', 20, '/work/a/b'), ...chain('/work/a', 21, '/work/a/probe')];
  const made = await kernel.run(['linkall', ...links.flat()], { cwd: '/' });
  assert.equal(made.status, 0, made.stderr);
  for (const [leaf, hops] of [
    ['l1', 40],
    ['l0', 41],
  ]) {
    const path = `/work/l0/../${leaf}`;
    await kernel.writeFile('/work/input', `#!${path}\n`, { mode: 0o755 });
    for (const file of [path, '/work/input']) {
      const run = kernel.run([file], { cwd: '/' });
      if (hops === 40) assert.equal((await run).status, 0, file);
      else await assert.rejects(run, { code: 'ELOOP' }, file);
    }
  }
});
