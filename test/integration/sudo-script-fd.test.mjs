import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const cwd = '/home/cone';
const path = `${cwd}/program`;
const asCone = { cwd, user: 'cone' };

async function install(kernel, name) {
  const pkg = `@ai-ecoverse/${name}`;
  const base = fileURLToPath(new URL(`../../node_modules/${pkg}/`, import.meta.url));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const host = join(entry.parentPath, entry.name);
    const at = relative(base, host);
    if (/^lib\/libpython[^/]*\.a$/.test(at)) continue;
    await kernel.writeFile(`/node_modules/${pkg}/${at}`, await readFile(host));
  }
}

async function boot(t, approve = () => 'once', env = {}, emscripten = 'glue') {
  const kernel = await createNodeKernel({ users: 'enforce', approve, env, emscripten });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash');
  await install(kernel, 'wasm-coreutils');
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd *\n', { mode: 0o440 });
  return kernel;
}

test('sudo bash runs the approved script snapshot if its pathname is overwritten after the child starts', async (t) => {
  let swapped = false;
  const kernel = await boot(t, ({ pid }) => {
    setTestSyscallHook(async (call) => {
      if (call.pid === pid || swapped) return;
      swapped = true;
      await kernel.writeFile(path, '');
    });
    return 'once';
  });
  t.after(() => setTestSyscallHook(undefined));
  await kernel.writeFile(path, '#!/bin/bash\nprintf "approved %s %s\\n" "$0" "$1"\n', {
    mode: 0o755,
  });
  const result = await kernel.run(['sudo', '-u', 'cone', path, path], asCone);
  assert.equal(swapped, true);
  assert.equal((await kernel.readFile(path)).length, 0);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^approved /, 'bash must run the captured body, not the empty file');
  assert.match(result.stdout, /^approved \/dev\/fd\/\d+ \/home\/cone\/program\n$/);
});

for (const engine of ['glue', 'kernel']) {
  test(`sudo bash can read its own $0 without consuming the interpreter's input (${engine})`, async (t) => {
    const kernel = await boot(t, undefined, {}, engine);
    const lines = [
      '#!/bin/bash',
      'echo "begin $0"',
      'IFS= read -r first < "$0"; echo "first=$first"',
      'head -c 11 "$0"; echo',
      'wc -l < "$0"',
      'echo end',
    ];
    await kernel.writeFile(path, `${lines.join('\n')}\n`, { mode: 0o755 });
    const ran = await kernel.run(['sudo', '-u', 'cone', path], asCone);
    assert.equal(ran.status, 0, ran.stderr);
    const [start, ...rest] = ran.stdout.trimEnd().split('\n');
    assert.match(start, /^begin \/dev\/fd\/\d+$/);
    assert.deepEqual(
      rest.map((s) => s.trim()),
      ['first=#!/bin/bash', '#!/bin/bash', String(lines.length), 'end']
    );
  });
}

for (const engine of ['glue', 'kernel']) {
  test(`an Emscripten write-open of the sudo script fd reports permission denied (${engine})`, async (t) => {
    const kernel = await boot(t, undefined, {}, engine);
    await kernel.writeFile(path, '#!/bin/bash\nif : > "$0"; then exit 2; fi\necho unchanged\n', {
      mode: 0o755,
    });
    const ran = await kernel.run(['sudo', '-u', 'cone', path], asCone);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, 'unchanged\n');
    assert.match(ran.stderr, /\/dev\/fd\/\d+: Permission denied/);
  });
}

test('JS cannot reopen an unlinked mode-0400 inode for write through its fd', async (t) => {
  const kernel = await boot(t);
  const pkg = '/node_modules/unlinked';
  await kernel.writeFile(
    `${pkg}/package.json`,
    JSON.stringify({ slicc: { commands: { unlinked: { abi: 'js', module: 'probe.mjs' } } } })
  );
  await kernel.writeFile(
    `${pkg}/probe.mjs`,
    `export default async function main(ctx) {
    await ctx.fs.writeFile('sample', 'data', {mode:0o400});
    const held = await ctx.open('sample', {read:true});
    try {
      await ctx.fs.unlink('sample');
      try { const f = await ctx.open('/dev/fd/' + held.fd, {write:true}); await f.close(); }
      catch (err) { await ctx.write(1, err.code + ' '); }
      await ctx.write(1, new TextDecoder().decode(await held.read(0,4)));
    } finally { await held.close(); }
  }`
  );
  assert.deepEqual(await kernel.run(['unlinked'], asCone), {
    status: 0,
    stdout: 'EACCES data',
    stderr: '',
  });
});

test('a JS interpreter gets separate cursors from async and sync opens of its approved input', async (t) => {
  const kernel = await boot(t);
  const pkg = '/node_modules/reread';
  await kernel.writeFile(
    `${pkg}/package.json`,
    JSON.stringify({
      name: 'reread',
      slicc: { commands: { reread: { abi: 'js', module: 'read.mjs' } } },
    })
  );
  await kernel.writeFile(
    `${pkg}/read.mjs`,
    `export default async function main(ctx) {
    const path = ctx.argv[1];
    const a = await ctx.open(path);
    const b = ctx.sync.open(path);
    const read = async (fd, n) => new TextDecoder().decode(await ctx.read(fd, n));
    const denied = async (options) => {
      try { const f = await ctx.open(path, options); await f.close(); return 'opened'; }
      catch (e) { return e.code; }
    };
    try { await ctx.write(1, [path, await read(a.fd, 1), await read(b.fd, 2), await read(a.fd, 1), await denied({write:true}), await denied({append:true})].join('|')); }
    finally { await a.close(); b.close(); }
  }`
  );
  await kernel.writeFile(path, '#!/usr/bin/reread\n', { mode: 0o755 });
  const ran = await kernel.run(['sudo', '-u', 'cone', path], asCone);
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^\/dev\/fd\/\d+\|#\|#!\|!\|EACCES\|EACCES$/);
});

test('sudo changes only writable script operands: a root-only script keeps its path, and a nested catalog interpreter gets a separate fd', async (t) => {
  const kernel = await boot(t);
  const source = '#!/bin/bash\nprintf "%s|%s\\n" "$0" "$1"\n';
  await kernel.writeFile('/opt/show.sh', source, { mode: 0o755 });
  await kernel.writeFile(path, source, { mode: 0o755 });
  assert.deepEqual(await kernel.run(['sudo', '/opt/show.sh', 'x'], asCone), {
    status: 0,
    stdout: '/opt/show.sh|x\n',
    stderr: '',
  });
  assert.deepEqual(await kernel.run([path, 'x'], asCone), {
    status: 0,
    stdout: `${path}|x\n`,
    stderr: '',
  });
  const pkg = '/node_modules/inner';
  await kernel.writeFile(
    `${pkg}/package.json`,
    JSON.stringify({ name: 'inner', slicc: { commands: { inner: { script: 'read.sh' } } } })
  );
  await kernel.writeFile(
    `${pkg}/read.sh`,
    '#!/bin/bash\nprintf "%s|%s|%s\\n" "$0" "$1" "$2"\nIFS= read -r head < "$1"; printf "%s\\n" "$head"\n',
    { mode: 0o777 }
  );
  await kernel.writeFile(path, '#!/usr/bin/inner\n');
  const nested = await kernel.run(['sudo', path, path], asCone);
  assert.equal(nested.status, 0, nested.stderr);
  const match =
    /^(\/dev\/fd\/\d+)\|(\/dev\/fd\/\d+)\|\/home\/cone\/program\n#!\/usr\/bin\/inner\n$/.exec(
      nested.stdout
    );
  assert.ok(match, nested.stdout);
  assert.notEqual(match[1], match[2]);
  await kernel.chmod(pkg, 0o777);
  await kernel.chmod(`${pkg}/read.sh`, 0o700);
  const unreadable = await kernel.run(['sudo', '-u', 'cone', path, path], asCone);
  assert.notEqual(unreadable.status, 0);
  assert.equal(unreadable.stdout, '');
  assert.match(unreadable.stderr, /EACCES|Permission denied/);
});

test('sudoRun passes wasix-python a read-only script fd that can be duplicated and read after a fork', {
  timeout: 180000,
}, async (t) => {
  let saved;
  const kernel = await boot(
    t,
    (req) => {
      saved = req;
      return 'deny';
    },
    { PYTHON_FORK: 'true' }
  );
  await install(kernel, 'wasix-python');
  const program = [
    '#!/usr/bin/python3 -u',
    'import errno, os, sys',
    'print(sys.argv[0], sys.argv[1], flush=True)',
    'fd = int(sys.argv[0].rsplit("/", 1)[1])',
    'with open(sys.argv[0], "rb", buffering=0) as a, open(sys.argv[0], "rb", buffering=0) as b:',
    '    assert a.read(1) == b"#" and b.read(2) == b"#!" and a.read(1) == b"!"',
    'for alias in (sys.argv[0], f"/proc/self/fd/{fd}"):',
    '    try: os.open(alias, os.O_WRONLY)',
    '    except OSError as e: assert e.errno == errno.EACCES, e',
    '    else: raise AssertionError("writable reopen")',
    'os.lseek(fd, 0, os.SEEK_SET)',
    'kept = os.dup(fd)',
    'assert os.read(fd, 1) == b"#" and os.read(kept, 1) == b"!"',
    'os.close(fd)',
    'try: os.write(kept, b"x")',
    'except OSError as e: assert e.errno == errno.EBADF',
    'else: raise AssertionError("descriptor is writable")',
    'pid = os.fork()',
    'if pid == 0:',
    '    assert os.pread(kept, 2, 0) == b"#!"',
    '    os._exit(0)',
    'assert os.waitpid(pid, 0)[1] == 0',
    'print("snapshot intact")',
  ].join('\n');
  await kernel.writeFile(path, program, { mode: 0o755 });
  const ask = await kernel.run(['sudo', '-u', 'cone', path, 'keep-me'], asCone);
  assert.equal(ask.status, 1, ask.stderr);
  assert.equal(saved.path, path);
  const output = `${cwd}/stdout`;
  const errors = `${cwd}/stderr`;
  const run = await kernel.sudoRun(saved, { stdout: output, stderr: errors });
  const text = async (at) => new TextDecoder().decode(await kernel.readFile(at));
  assert.equal((await run.ended).status, 0, await text(errors));
  assert.match(await text(output), /^\/dev\/fd\/\d+ keep-me\nsnapshot intact\n$/);
});

test('sudo help explains the descriptor path and the effect on dirname "$0"', async (t) => {
  const kernel = await boot(t);
  const result = await kernel.run(['sudo', '--help'], asCone);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\$0 is \/dev\/fd\/N/);
  assert.match(result.stdout, /dirname "\$0" does not locate the script directory/);
  assert.match(result.stdout, /exec "\$0"/);
  assert.match(result.stdout, /bash "\$0"/);
  const script =
    '#!/bin/bash\nif [[ $1 == child ]]; then echo reopened; else bash "$0" child; fi\n';
  await kernel.writeFile(path, script, { mode: 0o755 });
  assert.deepEqual(await kernel.run(['sudo', '-u', 'cone', path], asCone), {
    status: 0,
    stdout: 'reopened\n',
    stderr: '',
  });
});

for (const users of ['off', 'report']) {
  test(`sudo help omits the script descriptor warning when users are ${users}`, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    const help = await kernel.run(['sudo', '-h'], { cwd: '/' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^usage: sudo /);
    assert.doesNotMatch(help.stdout, /\/dev\/fd\/|\$0/);
  });
}
