import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { attachKernel, createNodeKernel } from '../../dist/node.js';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (!e.isFile() || /^lib\/libpython[^/]*\.a$/.test(file)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

const OLD = 'old contents\n';
const CUT = 'new\n';
const OVER = 'new\ncontents\n';

const DROP = `import os, sys
if sys.argv[1] != '0': os.setuid(int(sys.argv[1]))
os.execvp(sys.argv[2], sys.argv[2:])
`;

const PY = `import os, sys
path, how = sys.argv[1:]
f = os.open(path, os.O_WRONLY | (os.O_TRUNC if how == 'trunc' else 0))
os.write(f, b'new\\n')
`;

const JS = `export default async function main(ctx) {
  const [path, how] = ctx.argv.slice(1);
  try {
    if (how === 'read') {
      const f = await ctx.open(path, { read: true });
      await ctx.write(1, await ctx.read(f.fd, 64));
      return 0;
    }
    const f = await ctx.open(path, { write: true, truncate: how === 'trunc' });
    await ctx.write(f.fd, 'new\\n');
    await f.close();
  } catch (err) {
    await ctx.write(2, err.code);
    return 1;
  }
}`;

const wasi = (path, oflags) => `(module
  (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 32) "new\\0a")
  (data (i32.const 48) "\\20\\00\\00\\00\\04\\00\\00\\00")
  (data (i32.const 128) "${path}")
  (func $check (param $err i32) (if (local.get $err) (then (call $exit (local.get $err)))))
  (func (export "_start")
    (call $check (call $open (i32.const 3) (i32.const 1) (i32.const 128) (i32.const ${path.length}) (i32.const ${oflags}) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 64)))
    (call $check (call $write (i32.load (i32.const 64)) (i32.const 48) (i32.const 1) (i32.const 72)))))`;

const PATHS = { '/dev/stdout': 'stdout', '/dev/fd/1': 'devfd', '/proc/self/fd/1': 'procfd' };
const FILE = '/tmp/d/f';

async function boot(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
  const { uid } = await kernel.users.add({ name: 'cone' });
  await kernel.writeFile('/tmp/drop.py', DROP);
  await kernel.writeFile('/tmp/open.py', PY);
  await kernel.writeFile('/node_modules/held/main.mjs', JS);
  const commands = { heldjs: { abi: 'js', module: 'main.mjs' } };
  const wabt = await wabtInit();
  for (const [path, name] of [...Object.entries(PATHS), [FILE, 'direct']])
    for (const [how, oflags] of [
      ['trunc', 8],
      ['plain', 0],
    ]) {
      const mod = wabt.parseWat('held.wat', wasi(path, oflags));
      const wasm = new Uint8Array(mod.toBinary({}).buffer);
      mod.destroy();
      await kernel.writeFile(`/node_modules/held/${name}-${how}.wasm`, wasm);
      commands[`held-${name}-${how}`] = { abi: 'wasi', wasm: `${name}-${how}.wasm` };
    }
  await kernel.writeFile(
    '/node_modules/held/package.json',
    JSON.stringify({ slicc: { commands } })
  );
  const root = (script) => kernel.run(['bash', '-c', script], { cwd: '/tmp' });
  const bytes = async (path = FILE) => new TextDecoder().decode(await kernel.readFile(path));
  const run = async (command, { redirect = '1<>', dir = '700', file = '666', as = uid } = {}) => {
    const made = `rm -rf /tmp/d; mkdir /tmp/d; printf 'old contents\\n' > ${FILE}`;
    const modes = `chmod ${file} ${FILE}; chmod ${dir} /tmp/d`;
    const r = await root(
      `${made}; ${modes}; exec python3 /tmp/drop.py ${as} ${command} ${redirect}${FILE}`
    );
    return { ...r, bytes: await bytes() };
  };
  return { kernel, root, run, bytes, uid };
}

const quoted = (script) => `bash -c '${script}'`;

function programs(path, how, js) {
  const name = PATHS[path] ?? 'direct';
  const kept = how === 'trunc' ? '' : 'conv=notrunc ';
  return {
    WASIX: `python3 /tmp/open.py ${path} ${how}`,
    WASI: `held-${name}-${how}`,
    dd: quoted(`echo new | dd of=${path} ${kept}status=none`),
    ...(js && { JS: `heldjs ${path} ${how}` }),
    ...(how === 'trunc' && path !== '/dev/stdout' && { bash: quoted(`echo new > ${path}`) }),
  };
}

for (const [mode, options] of [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  const js = !options.blocking;
  const opts = {
    skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
    timeout: 240_000,
  };

  test(
    `opening stdout by its descriptor path needs the file's permission, not its directory's, in ${mode} mode (#2835)`,
    opts,
    async (t) => {
      const { run } = await boot(t, options);
      const got = {};
      const want = {};
      for (const how of ['trunc', 'plain']) {
        for (const path of Object.keys(PATHS))
          for (const [program, command] of Object.entries(programs(path, how, js))) {
            const { status, bytes } = await run(command);
            got[`${program} ${how} ${path}`] = [status, bytes];
            want[`${program} ${how} ${path}`] = [0, how === 'trunc' ? CUT : OVER];
          }
        for (const [program, command] of Object.entries(programs(FILE, how, js))) {
          const { status, bytes } = await run(command);
          got[`${program} ${how} by name`] = [status !== 0, bytes];
          want[`${program} ${how} by name`] = [true, OLD];
        }
      }
      assert.deepEqual(got, want);
    }
  );

  test(
    `a user who may not write the file on stdout is still refused, in ${mode} mode (#2835)`,
    opts,
    async (t) => {
      const { run } = await boot(t, options);
      const got = {};
      const want = {};
      for (const redirect of ['1<>', '1<'])
        for (const how of ['trunc', 'plain'])
          for (const [path, dir] of [
            ['/dev/fd/1', '700'],
            ['/dev/stdout', '755'],
            ['/proc/self/fd/1', '755'],
          ])
            for (const [program, command] of Object.entries(programs(path, how, js))) {
              const keeps = how === 'plain' && program.startsWith('WASI');
              if (keeps && redirect === '1<>') continue;
              const { status, bytes } = await run(command, { redirect, dir, file: '644' });
              got[`${program} ${how} ${path} ${redirect}`] = [status !== 0, bytes];
              want[`${program} ${how} ${path} ${redirect}`] = [true, OLD];
            }
      assert.deepEqual(got, want);
    }
  );

  test(
    `with stdout open for reading only, the file's permission decides, and WASI without O_TRUNC keeps the descriptor, in ${mode} mode (#2835)`,
    opts,
    async (t) => {
      const { run } = await boot(t, options);
      const got = {};
      const want = {};
      for (const how of ['trunc', 'plain'])
        for (const dir of ['700', '755'])
          for (const [program, command] of Object.entries(programs('/dev/fd/1', how, js))) {
            const { status, bytes } = await run(command, { redirect: '1<', dir });
            const keeps = how === 'plain' && program.startsWith('WASI');
            got[`${program} ${how} ${dir}`] = [status === 0, bytes];
            want[`${program} ${how} ${dir}`] = keeps
              ? [false, OLD]
              : [true, how === 'trunc' ? CUT : OVER];
          }
      assert.deepEqual(got, want);
    }
  );

  test(
    `stdin is read by its descriptor path in the same way, in ${mode} mode (#2835)`,
    opts,
    async (t) => {
      const { run } = await boot(t, options);
      for (const path of ['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'])
        for (const command of [`cat ${path}`, ...(js ? [`heldjs ${path} read`] : [])]) {
          const read = await run(command, { redirect: '0<', file: '644' });
          assert.deepEqual([read.status, read.stdout], [0, OLD], `${command}: ${read.stderr}`);
          const refused = await run(command, { redirect: '0<', file: '600' });
          assert.notEqual(refused.status, 0, command);
          assert.equal(refused.stdout, '', command);
        }
    }
  );

  test(
    `the open changes the file on stdout, not one that took its name, and starts at its own offset, in ${mode} mode (#2835)`,
    opts,
    async (t) => {
      const { root, bytes } = await boot(t, options);
      for (const [program, command] of Object.entries(programs('/dev/fd/1', 'trunc', js))) {
        await root(`rm -rf /tmp/d; mkdir /tmp/d; printf 'old contents\\n' > ${FILE}`);
        const script = `mv ${FILE} /tmp/d/moved; echo other > ${FILE}; echo first; ${command}; echo last`;
        const r = await root(`{ ${script}; } 1<>${FILE}`);
        assert.equal(r.stderr, '', program);
        assert.equal(await bytes(), 'other\n', program);
        assert.equal(await bytes('/tmp/d/moved'), 'new\n\0\0last\n', program);
      }
    }
  );

  test(
    `a protected file on stdout can't be opened for writing by its descriptor path, in ${mode} mode (#2835)`,
    opts,
    async (t) => {
      const protect = { paths: ['/opt/fixed'], writers: ['installer'] };
      const { kernel, root, bytes } = await boot(t, { ...options, protect });
      const made = 'mkdir -p /opt/fixed && echo fixed > /opt/fixed/f';
      assert.equal((await kernel.run(['bash', '-c', made], { tag: 'installer' })).status, 0);
      for (const how of ['trunc', 'plain'])
        for (const [program, command] of Object.entries(programs('/dev/fd/1', how, js))) {
          const r = await root(`${command} 1</opt/fixed/f`);
          assert.notEqual(r.status, 0, `${program} ${how}`);
          assert.equal(await bytes('/opt/fixed/f'), 'fixed\n', `${program} ${how}`);
        }
    }
  );

  test(
    `a reopen follows the same rules for protected files as an open by name, in ${mode} mode (#2835)`,
    opts,
    async (t) => {
      const { kernel, root, uid } = await boot(t, options);
      const path = '/etc/crontab';
      const limited = await attachKernel(await kernel.connect({ user: 'root', sudo: false }));
      const callers = {
        root: (argv) => kernel.run(argv, { cwd: '/tmp' }),
        limited: (argv) => limited.run(argv, { cwd: '/tmp' }),
        tagged: (argv) => kernel.run(argv, { cwd: '/tmp', tag: 'red' }),
      };
      const got = {};
      const want = {};
      for (const [caller, run] of Object.entries(callers))
        for (const how of ['trunc', 'plain'])
          for (const [program, command] of Object.entries({
            ...programs('/dev/fd/1', how, js),
            ...(how === 'trunc' && { name: quoted(`echo new > ${path}`) }),
          })) {
            await kernel.writeFile(path, OLD);
            const { status } = await run(['bash', '-c', `${command} 1<${path}`]);
            const text = new TextDecoder().decode(await kernel.readFile(path));
            const keeps = how === 'plain' && program.startsWith('WASI');
            const may = caller === 'root' && !keeps;
            got[`${caller} ${program} ${how}`] = [status === 0, text];
            want[`${caller} ${program} ${how}`] = [may, !may ? OLD : how === 'trunc' ? CUT : OVER];
          }
      assert.deepEqual(got, want);
      const command = '/usr/bin/held-devfd-trunc';
      for (const [mode, may] of [
        ['644', true],
        ['600', false],
      ]) {
        await root(`chmod ${mode} /node_modules/held/devfd-trunc.wasm`);
        for (const file of [command, '/dev/fd/0', '/dev/stdin']) {
          const r = await root(`exec python3 /tmp/drop.py ${uid} cat ${file} 0<${command}`);
          assert.deepEqual([r.status === 0, r.stdout !== ''], [may, may], `${mode} ${file}`);
        }
      }
    }
  );
}
