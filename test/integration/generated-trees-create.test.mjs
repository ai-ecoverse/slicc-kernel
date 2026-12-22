import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (!e.isFile() || /^lib\/libpython[^/]*\.a$/.test(file)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

async function stored(dir, at = '') {
  const names = [];
  for await (const [name, handle] of dir.entries()) {
    const path = `${at}/${name}`;
    if (!at && !['dev', 'proc', 'sys'].includes(name)) continue;
    names.push(path);
    if (handle.kind === 'directory' && path !== '/dev/shm')
      names.push(...(await stored(handle, path)));
  }
  return names.sort();
}

const SHELL = {
  redirect: 'echo x > link',
  append: 'echo x >> link',
  'redirect below': 'echo x > dir/NAME',
  mkdir: 'mkdir dir/NAME',
  'mkdir -p': 'mkdir -p dir/NAME/sub',
  symlink: 'ln -s x dir/NAME',
  move: 'mv file dir/NAME',
  copy: 'cp file dir/NAME',
  mkfifo: 'mkfifo dir/NAME',
};

const PY = `import os, sys
name = sys.argv[1]
def put(path, mode='w'):
    with open(path, mode) as f: f.write('x')
for what, make in {
    'open': lambda: put('link'),
    'append': lambda: put('link', 'a'),
    'below': lambda: put('dir/' + name),
    'exclusive': lambda: put('dir/' + name, 'x'),
    'mkdir': lambda: os.mkdir('dir/' + name),
    'symlink': lambda: os.symlink('x', 'dir/' + name),
    'rename': lambda: os.rename('file', 'dir/' + name),
    'mkfifo': lambda: os.mkfifo('dir/' + name),
}.items():
    try: make()
    except OSError: continue
    print('py ' + what + ' made ' + name)
`;

const JS = `export default async function main(ctx) {
  const at = 'dir/' + ctx.argv[1];
  const opened = async (path, append) => {
    const f = await ctx.open(path, { write: true, create: true, append });
    await ctx.write(f.fd, 'x');
    await f.close();
  };
  for (const [what, make] of Object.entries({
    open: () => opened('link', false),
    append: () => opened('link', true),
    below: () => opened(at, false),
    writeFile: () => ctx.fs.writeFile('link', 'x'),
    'writeFile below': () => ctx.fs.writeFile(at, 'x'),
    mkdir: () => ctx.fs.mkdir(at),
    symlink: () => ctx.fs.symlink('x', at),
    rename: () => ctx.fs.rename('file', at),
    'sync writeFile': () => ctx.sync.fs.writeFile('link', 'x'),
    'sync mkdir': () => ctx.sync.fs.mkdir(at),
    'sync symlink': () => ctx.sync.fs.symlink('x', at),
    'sync rename': () => ctx.sync.fs.rename('file', at),
  })) {
    const failed = await Promise.resolve().then(make).then(() => false, () => true);
    if (!failed) await ctx.write(1, 'js ' + what + ' made ' + ctx.argv[1] + '\\n');
  }
}`;

const MODES = [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const opts = (options) => ({
  skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
  timeout: 240_000,
});

async function boot(t, options, packages) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  await kernel.users.add({ name: 'cone' }).catch((err) => {
    if (options.users !== 'off') throw err;
  });
  return kernel;
}

for (const [mode, options] of MODES)
  for (const [who, users, user] of [
    ['root', 'enforce'],
    ['a user', 'enforce', 'cone'],
    ['anyone, users off', 'off'],
  ])
    test(
      `nothing a program makes through a link lands under the generated /dev, /proc or /sys: it fails, in ${mode} mode, as ${who} (#2778)`,
      opts(options),
      async (t) => {
        const kernel = await boot(t, { ...options, users }, ['wasix-python']);
        await kernel.writeFile('/tmp/make.py', PY);
        await kernel.writeFile('/node_modules/jsmake/main.mjs', JS);
        await kernel.writeFile(
          '/node_modules/jsmake/package.json',
          JSON.stringify({ slicc: { commands: { jsmake: { abi: 'js', module: 'main.mjs' } } } })
        );
        const before = await stored(kernel.root);
        for (const [n, target] of ['/dev', '/dev/pts', '/proc', '/proc/self', '/sys'].entries()) {
          const name = `made${n}`;
          const lines = Object.entries(SHELL).map(
            ([what, script]) =>
              `rm -f link dir; ln -s ${target}/${name} link; ln -s ${target} dir; echo f > file; ` +
              `if { ${script.replaceAll('NAME', name)}; } 2>/dev/null; then echo "bash ${what} made ${name}"; fi`
          );
          const script = [
            `mkdir /tmp/${name} && cd /tmp/${name} || exit 9`,
            ...lines,
            `echo f > file; python3 /tmp/make.py ${name}`,
            options.blocking ? ':' : `jsmake ${name}`,
            'echo ended',
          ].join('\n');
          const r = await kernel.run(['bash', '-c', script], { cwd: '/', ...(user && { user }) });
          assert.deepEqual(r, { status: 0, stdout: 'ended\n', stderr: '' }, target);
        }
        assert.deepEqual(await stored(kernel.root), before);
      }
    );

const DEVICES = {
  null: 'ln -s /dev/null l; echo x > l; echo x >> l; echo "rc $?"; cat l',
  full: 'ln -s /dev/full l; { echo x > l; } 2>/dev/null; echo "rc $?"',
  shm: 'ln -s /dev/shm d; ln -s /dev/shm/a l; echo one > l; echo two >> l; mkdir d/b; ln -s ../a d/b/c; mv d/a d/b/a; cat d/b/a; rm -r d/b',
};

for (const [mode, options] of MODES)
  test(
    `root still writes to a device and to /dev/shm through a link in ${mode} mode (#2778)`,
    opts(options),
    async (t) => {
      const kernel = await boot(t, options, ['wasix-python']);
      const before = await stored(kernel.root);
      const got = {};
      for (const [name, script] of Object.entries(DEVICES)) {
        const r = await kernel.run([
          'bash',
          '-c',
          `mkdir /tmp/${name}; cd /tmp/${name}; ${script}`,
        ]);
        got[name] = r.stdout + r.stderr;
      }
      const py = "f = open('/tmp/null/l', 'w'); f.write('x'); f.close(); print('ok')";
      got.python = (await kernel.run(['python3', '-c', py])).stdout;
      assert.deepEqual(got, { null: 'rc 0\n', full: 'rc 1\n', shm: 'one\ntwo\n', python: 'ok\n' });
      assert.deepEqual(await stored(kernel.root), before);
    }
  );

for (const [mode, options] of MODES.slice(1))
  test(
    `root's output through a link to /dev/stdout arrives in ${mode} mode (#2778)`,
    opts(options),
    async (t) => {
      const kernel = await boot(t, options, []);
      const script =
        'cd /tmp; ln -s /dev/stdout l; ln -s l m; { echo one > l; echo two >> l; echo three >> m; } | cat; echo old > f; { echo add >> l; } >> f; cat f';
      assert.deepEqual(await kernel.run(['bash', '-c', script]), {
        status: 0,
        stdout: 'one\ntwo\nthree\nold\nadd\n',
        stderr: '',
      });
      assert.deepEqual(await stored(kernel.root), ['/dev', '/dev/shm']);
    }
  );
