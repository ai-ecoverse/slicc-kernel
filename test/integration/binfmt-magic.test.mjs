import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { replacing } from '../../dist/meta.js';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const ELF = '7f454c460201010000000000000000000200b700';
const ELF_MASK = 'ffffffffffffff000000000000000000feffffff';
const ECHO =
  'export default async function main(ctx) { await ctx.write(1, ctx.argv.join("|") + "\\n"); }';
const READER =
  "export default async function main(ctx) { const at = ctx.argv[1]; await ctx.write(1, at.endsWith('/') ? (await ctx.fs.readdir(at)).join(',') + '\\n' : new TextDecoder().decode(await ctx.fs.readFile(at))); }";

const elf = (command, extra = {}) => ({ magic: ELF, mask: ELF_MASK, command, ...extra });
const bytes = (hex) => Uint8Array.from(hex.match(/../g), (pair) => Number.parseInt(pair, 16));

function aarch64(type = 2) {
  const head = new Uint8Array(64);
  head.set(bytes(ELF));
  head[7] = 3;
  head[16] = type;
  return head;
}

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

async function pkg(kernel, dir, slicc, files = {}) {
  await kernel.writeFile(
    `${dir}/package.json`,
    JSON.stringify({ name: dir.split('/').at(-1), slicc })
  );
  for (const [name, data] of Object.entries(files)) await kernel.writeFile(`${dir}/${name}`, data);
}

async function boot(t, options = {}, packages = ['wasm-bash', 'wasm-coreutils']) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const name of packages) await install(kernel, name);
  await pkg(
    kernel,
    '/node_modules/echoer',
    {
      commands: {
        echoer: { abi: 'js', module: 'echo.mjs' },
        other: { abi: 'js', module: 'echo.mjs' },
      },
    },
    { 'echo.mjs': ECHO }
  );
  const sh = async (script, extra = {}) => {
    const r = await kernel.run(['bash', '-c', script], { cwd: '/tmp', ...extra });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return { kernel, sh };
}

const put = async (kernel, path, data, mode = 0o755) => kernel.writeFile(path, data, { mode });

test('a file whose head matches a magic rule runs [command, path, ...args], argv0 after the path with preserveArgv0', async (t) => {
  const { kernel, sh } = await boot(t);
  await pkg(kernel, '/node_modules/rules', {
    binfmt: {
      'elf-aarch64': elf('echoer', { preserveArgv0: true }),
      'mz-test': { magic: '4d5a', command: 'echoer' },
    },
  });
  await put(kernel, '/tmp/prog', aarch64());
  await put(kernel, '/tmp/win.exe', bytes('4d5a90000300'));
  await kernel.run(['mkdir', '-p', '/tmp/b'], { cwd: '/' });
  await put(kernel, '/tmp/b/onpath', aarch64(3));
  const r = await sh(
    './prog a "b c"; (exec -a custom ./prog z); ./win.exe q; PATH="/tmp/b:$PATH" onpath r'
  );
  assert.deepEqual(r, {
    status: 0,
    stdout:
      'echoer|./prog|./prog|a|b c\nechoer|/tmp/prog|custom|z\nechoer|./win.exe|q\nechoer|/tmp/b/onpath|onpath|r\n',
    stderr: '',
  });
  const direct = await kernel.run(['/tmp/win.exe', 'x'], { cwd: '/' });
  assert.deepEqual([direct.status, direct.stdout], [0, 'echoer|/tmp/win.exe|x\n']);
});

test('a magic rule matches under its mask and at its offset, and wins over a suffix rule but not over #!', async (t) => {
  const { kernel, sh } = await boot(t);
  await pkg(kernel, '/node_modules/rules', {
    binfmt: {
      'elf-aarch64': elf('echoer'),
      'at-four': { magic: 'cafe', offset: 4, command: 'other' },
      nibble: { magic: 'a0', mask: 'f0', command: 'other' },
      '.bin': 'other',
    },
  });
  const x86 = aarch64();
  x86[18] = 0x3e;
  const rel = aarch64(1);
  await put(kernel, '/tmp/dyn', aarch64(3));
  await put(kernel, '/tmp/x86', x86);
  await put(kernel, '/tmp/rel', rel);
  await put(kernel, '/tmp/at', bytes('00000000cafe'));
  await put(kernel, '/tmp/early', bytes('cafe00000000'));
  await put(kernel, '/tmp/nib', bytes('a7'));
  await put(kernel, '/tmp/elf.bin', aarch64());
  await put(kernel, '/tmp/plain.bin', bytes('0102'));
  await put(kernel, '/tmp/bang', '#!/usr/bin/env other bang\n');
  const r = await sh(
    'for f in dyn at nib elf.bin plain.bin bang; do ./$f; done; for f in x86 rel early; do ./$f 2>/dev/null; echo "$f $?"; done'
  );
  assert.equal(
    r.stdout,
    'echoer|./dyn\nother|./at\nother|./nib\nechoer|./elf.bin\nother|./plain.bin\nother|bang|./bang\nx86 126\nrel 126\nearly 126\n'
  );
});

test('the first command root that names a rule id wins it, so a stub root appended last loses to an installed runtime', async (t) => {
  const { kernel, sh } = await boot(t, { commands: { append: ['/opt/stubs/node_modules'] } });
  await pkg(
    kernel,
    '/opt/stubs/node_modules/missing',
    {
      commands: { stub: { abi: 'js', module: 'echo.mjs' } },
      binfmt: { 'elf-aarch64': elf('stub'), 'pe-mz': { magic: '4d5a', command: 'stub' } },
    },
    { 'echo.mjs': ECHO }
  );
  await put(kernel, '/tmp/prog', aarch64());
  await put(kernel, '/tmp/win.exe', bytes('4d5a'));
  assert.equal((await sh('./prog; ./win.exe')).stdout, 'stub|./prog\nstub|./win.exe\n');
  await pkg(kernel, '/node_modules/runtime', { binfmt: { 'elf-aarch64': elf('echoer') } });
  const r = await sh(
    './prog; ./win.exe; for f in elf-aarch64 pe-mz; do tail -1 /proc/sys/fs/binfmt_misc/$f; done'
  );
  assert.equal(
    r.stdout,
    'echoer|./prog\nstub|./win.exe\npackage /node_modules/runtime\npackage /opt/stubs/node_modules/missing\n'
  );
});

test('a rule whose command is missing fails as a missing interpreter (127), and a file that matches nothing stays ENOEXEC (126)', async (t) => {
  const { kernel, sh } = await boot(t);
  await pkg(kernel, '/node_modules/rules', { binfmt: { 'elf-aarch64': elf('no-such-runtime') } });
  await put(kernel, '/tmp/prog', aarch64());
  await put(kernel, '/tmp/junk', bytes('7f454c4600000000'));
  const r = await sh('./prog; echo "prog $?"; ./junk; echo "junk $?"');
  assert.equal(r.stdout, 'prog 127\njunk 126\n');
  assert.match(r.stderr, /\.\/prog: .*required file not found|\.\/prog: No such file or directory/);
  assert.match(r.stderr, /\.\/junk: cannot execute binary file: Exec format error/);
});

test('/proc/sys/fs/binfmt_misc lists the rules in effect, read-only, to Emscripten, WASI and JS programs', async (t) => {
  const { kernel, sh } = await boot(t, {}, ['wasm-bash', 'wasm-coreutils', 'wasi-ripgrep']);
  await pkg(
    kernel,
    '/node_modules/rules',
    {
      commands: { reader: { abi: 'js', module: 'read.mjs' } },
      binfmt: {
        'elf-aarch64': elf('echoer', { preserveArgv0: true }),
        '.jsh': 'echoer',
        status: { magic: '00', command: 'echoer' },
      },
    },
    { 'read.mjs': READER }
  );
  const entry = `enabled\ninterpreter echoer\nflags: P\noffset 0\nmagic ${ELF}\nmask ${ELF_MASK}\npackage /node_modules/rules\n`;
  const r = await sh(
    'ls -A /proc/sys/fs/binfmt_misc; cat /proc/sys/fs/binfmt_misc/status /proc/sys/fs/binfmt_misc/elf-aarch64 /proc/sys/fs/binfmt_misc/.jsh'
  );
  assert.equal(
    r.stdout,
    `.jsh\nelf-aarch64\nstatus\nenabled\n${entry}enabled\ninterpreter echoer\nflags: \nextension .jsh\npackage /node_modules/rules\n`
  );
  const js = await sh(
    'reader /proc/sys/fs/binfmt_misc/elf-aarch64; reader /proc/sys/fs/binfmt_misc/'
  );
  assert.equal(js.stdout, `${entry}status,elf-aarch64,.jsh\n`);
  const wasi = await sh('rg --no-filename "^(flags|magic)" /proc/sys/fs/binfmt_misc/elf-aarch64');
  assert.equal(wasi.stdout, `flags: P\nmagic ${ELF}\n`);
  const refused = await sh(
    'echo x > /proc/sys/fs/binfmt_misc/status; echo "w $?"; rm -f /proc/sys/fs/binfmt_misc/elf-aarch64; echo "rm $?"; touch /proc/sys/fs/binfmt_misc/register; echo "new $?"; echo ":x:M::00::/bin/x:" > /proc/sys/fs/binfmt_misc/register; echo "reg $?"; cat /proc/sys/fs/binfmt_misc/status'
  );
  assert.equal(refused.stdout, 'w 1\nrm 1\nnew 1\nreg 1\nenabled\n');
  assert.match(refused.stderr, /Read-only file system/);
});

test('the listing is the reader’s: a user sees its own global packages’ rules first, and root and other users don’t', async (t) => {
  const { kernel, sh } = await boot(t, { users: 'enforce' });
  await kernel.users.add({ name: 'cone' });
  await kernel.users.add({ name: 'cone-2' });
  await pkg(kernel, '/node_modules/rules', { binfmt: { 'elf-aarch64': elf('echoer') } });
  await pkg(
    kernel,
    '/home/cone/.local/share/pnpm/global/v11/1-a/node_modules/mine',
    {
      commands: { mine: { abi: 'js', module: 'echo.mjs' } },
      binfmt: { 'elf-aarch64': elf('mine'), 'mine-only': { magic: '0badf00d', command: 'mine' } },
    },
    { 'echo.mjs': ECHO }
  );
  await put(kernel, '/tmp/prog', aarch64());
  const probe =
    'ls /proc/sys/fs/binfmt_misc | tr "\\n" " "; echo; head -2 /proc/sys/fs/binfmt_misc/elf-aarch64 | tail -1; ./prog';
  assert.equal(
    (await sh(probe, { user: 'cone' })).stdout,
    'elf-aarch64 mine-only status \ninterpreter mine\nmine|./prog\n'
  );
  assert.equal(
    (await sh(probe)).stdout,
    'elf-aarch64 status \ninterpreter echoer\nechoer|./prog\n'
  );
  assert.equal(
    (await sh(probe, { user: 'cone-2' })).stdout,
    'elf-aarch64 status \ninterpreter echoer\nechoer|./prog\n'
  );
});

test('under sudo only root’s rules apply, never the caller’s own, and a user-writable rule manifest is bound in userWritable', async (t) => {
  const asked = [];
  const { kernel, sh } = await boot(t, {
    users: 'enforce',
    approve: (req) => {
      asked.push(req);
      return 'once';
    },
  });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await pkg(
    kernel,
    '/node_modules/rt',
    {
      commands: { rtcmd: { script: 'rt.sh' } },
      binfmt: { 'elf-aarch64': elf('rtcmd') },
    },
    { 'rt.sh': '#!/bin/bash\necho "rt $EUID $1 $2"\n' }
  );
  await pkg(
    kernel,
    '/home/cone/.local/share/pnpm/global/v11/1-a/node_modules/mine',
    {
      commands: { minecmd: { script: 'mine.sh' } },
      binfmt: {
        'elf-aarch64': elf('minecmd'),
        'mine-only': { magic: '0badf00d', command: 'minecmd' },
      },
    },
    { 'mine.sh': '#!/bin/bash\necho "mine $EUID $1 $2"\n' }
  );
  await put(kernel, '/usr/local/bin/prog', aarch64());
  await put(
    kernel,
    '/usr/local/bin/only',
    bytes(`0badf00d00${Buffer.from('\necho ran\n').toString('hex')}`)
  );
  const cone = { cwd: '/', user: 'cone' };
  assert.equal(
    (await sh('/usr/local/bin/prog a', cone)).stdout,
    'mine 1000 /usr/local/bin/prog a\n'
  );
  assert.equal(
    (await sh('sudo /usr/local/bin/prog b', cone)).stdout,
    'rt 0 /usr/local/bin/prog b\n'
  );
  assert.equal(asked.at(-1).userWritable, undefined);
  const only = await sh(
    '/usr/local/bin/only x; echo "own $?"; sudo /usr/local/bin/only y; echo "sudo $?"',
    cone
  );
  assert.equal(only.stdout, 'mine 1000 /usr/local/bin/only x\nown 0\nsudo 126\n');
  assert.match(only.stderr, /^[^\n]*\/usr\/local\/bin\/only: cannot execute binary file\n$/);
  const { path, argv, target, userWritable } = asked.at(-1);
  assert.deepEqual(
    [asked.length, path, argv, target, userWritable],
    [2, '/usr/local/bin/only', ['/usr/local/bin/only', 'y'], 'root', undefined]
  );
  await sh('chmod 666 /node_modules/rt/package.json', { cwd: '/' });
  assert.equal(
    (await sh('sudo -k; sudo /usr/local/bin/prog c', cone)).stdout,
    'rt 0 /usr/local/bin/prog c\n'
  );
  assert.ok(
    (asked.at(-1).userWritable ?? []).some((f) => f.path === '/node_modules/rt/package.json'),
    JSON.stringify(asked.at(-1).userWritable)
  );
});

test('sudo reads a linked binfmt manifest for each decision instead of using a rule cached before its target changed', async (t) => {
  const first = '/home/cone/first.json';
  const second = '/home/cone/second.json';
  const manifest = '/home/cone/rule.json';
  const path = '/opt/program';
  let changeWhilePending = false;
  const { kernel, sh } = await boot(t, {
    users: 'enforce',
    approve: async () => {
      if (changeWhilePending) await kernel.writeFile(manifest, await kernel.readFile(first));
      return 'once';
    },
  });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd *\n', { mode: 0o440 });
  for (const [file, command] of [
    [first, 'echoer'],
    [second, 'other'],
  ]) {
    await kernel.writeFile(
      file,
      JSON.stringify({ name: 'rules', slicc: { binfmt: { fmt: elf(command) } } })
    );
  }
  await kernel.writeFile(manifest, await kernel.readFile(first), { mode: 0o666 });
  const setup = await sh(
    `mkdir -p /node_modules/rules && ln -s ${manifest} /node_modules/rules/package.json`
  );
  assert.equal(setup.status, 0, setup.stderr);
  await put(kernel, path, aarch64());
  const cone = { cwd: '/', user: 'cone' };
  const sudo = `sudo -u cone ${path}`;
  assert.deepEqual(await sh(`${sudo} && cp ${second} ${manifest} && ${sudo}`, cone), {
    status: 0,
    stdout: `echoer|${path}\nother|${path}\n`,
    stderr: '',
  });
  changeWhilePending = true;
  assert.deepEqual(await sh(sudo, cone), {
    status: 1,
    stdout: '',
    stderr: `sudo: ${path} changed since it was approved\n`,
  });
});

test('sudo uses the current linked catalog entry for both a named command and a binfmt interpreter', async (t) => {
  const { kernel, sh } = await boot(t, { users: 'enforce', approve: () => 'once' });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd *\n', { mode: 0o440 });
  const entry = (label) => {
    const cmd = { abi: 'js', module: 'show.mjs', args: [label], env: { LABEL: label } };
    return JSON.stringify({
      name: 'pick',
      slicc: { commands: { pick: cmd, ...(label === 'two' ? { newpick: cmd } : {}) } },
    });
  };
  const dir = '/node_modules/pick';
  const backing = '/home/cone/entry.json';
  await kernel.writeFile(backing, entry('one'), { mode: 0o666 });
  await kernel.writeFile('/home/cone/next.json', entry('two'));
  await kernel.writeFile(
    `${dir}/show.mjs`,
    'export default async function main(ctx) { await ctx.write(1, ctx.argv[1] + " " + ctx.env.LABEL + "\\n"); }'
  );
  await pkg(kernel, '/node_modules/rules', { binfmt: { 'elf-aarch64': elf('pick') } });
  await put(kernel, '/opt/input', aarch64());
  const setup = await sh(`ln -s ${backing} ${dir}/package.json`);
  assert.equal(setup.status, 0, setup.stderr);
  const ran = await sh(
    'sudo -u cone pick && cp next.json entry.json && sudo -u cone pick && sudo -u cone /opt/input && sudo -u cone newpick',
    { user: 'cone', cwd: '/home/cone' }
  );
  assert.deepEqual(ran, { status: 0, stdout: 'one one\ntwo two\ntwo two\ntwo two\n', stderr: '' });
});

test('sudo binds a newly relevant writable manifest that hides a matching rule', async (t) => {
  const early = '/node_modules/aaa/package.json';
  const path = '/opt/sample';
  let asked;
  const { kernel, sh } = await boot(t, {
    users: 'enforce',
    approve: async (req) => {
      asked = req;
      await kernel.writeFile(
        early,
        JSON.stringify({ slicc: { binfmt: { primary: { magic: '1234', command: 'echoer' } } } })
      );
      return 'once';
    },
  });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd *\n', { mode: 0o440 });
  await kernel.writeFile(early, '{}', { mode: 0o666 });
  await pkg(kernel, '/node_modules/rt', {
    binfmt: { primary: elf('echoer'), secondary: elf('other') },
  });
  await put(kernel, path, aarch64());
  const ran = await sh(`sudo -u cone ${path}`, { cwd: '/', user: 'cone' });
  assert.deepEqual(ran, {
    status: 1,
    stdout: '',
    stderr: `sudo: ${path} changed since it was approved\n`,
  });
  assert.equal(asked.userWritable, undefined);
});

test('sudo compares the interpreter chain from approval at start and on replay even when no files needed hashing', async (t) => {
  const path = '/opt/root-input';
  const dir = '/node_modules/root-rules';
  let saved;
  let during;
  const { kernel, sh } = await boot(t, {
    users: 'enforce',
    approve: (req) => {
      saved = req;
      return during();
    },
  });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd *\n', { mode: 0o440 });
  const rule = (command) => pkg(kernel, dir, { binfmt: { fmt: elf(command) } });
  await rule('echoer');
  await put(kernel, path, aarch64());
  const run = () => sh(`sudo -u cone ${path}`, { user: 'cone', cwd: '/' });
  during = async () => {
    await rule('other');
    return 'once';
  };
  assert.deepEqual(await run(), {
    status: 1,
    stdout: '',
    stderr: `sudo: ${path} changed since it was approved\n`,
  });
  assert.equal(saved.userWritable, undefined);
  await rule('echoer');
  during = () => 'deny';
  assert.equal((await run()).status, 1);
  await rule('other');
  await assert.rejects(kernel.sudoRun(saved), {
    code: 'EPERM',
    message: `sudo: ${path} changed since it was requested`,
  });
});

test('an always rule binds a writable nonmatching declaration that hides a matching rule', async (t) => {
  let saved;
  const { kernel, sh } = await boot(t, {
    users: 'enforce',
    approve: (req) => {
      saved = req;
      return 'always';
    },
  });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd *\n', { mode: 0o440 });
  const early = '/node_modules/aaa/package.json';
  await kernel.writeFile(
    early,
    JSON.stringify({ slicc: { binfmt: { primary: { magic: '1234', command: 'echoer' } } } }),
    { mode: 0o666 }
  );
  await pkg(kernel, '/node_modules/rt', {
    binfmt: { primary: elf('echoer'), secondary: elf('other') },
  });
  const unrelated = '/node_modules/zzz/package.json';
  await kernel.writeFile(
    unrelated,
    JSON.stringify({ slicc: { binfmt: { unrelated: { magic: 'abba', command: 'echoer' } } } }),
    { mode: 0o666 }
  );
  const path = '/opt/elf';
  await put(kernel, path, aarch64());
  const as = { cwd: '/', user: 'cone' };
  assert.equal((await sh(`sudo -u cone ${path}`, as)).stdout, `other|${path}\n`);
  assert.deepEqual(
    saved.userWritable.map((f) => f.path),
    [early]
  );
  await kernel.writeFile(unrelated, '{}');
  assert.equal((await sh(`sudo -u cone -n ${path}`, as)).stdout, `other|${path}\n`);
  await kernel.writeFile(early, '{}');
  assert.equal((await sh(`sudo -u cone -n ${path}`, as)).stderr, 'sudo: a password is required\n');
  assert.equal((await sh(`sudo -u cone ${path}`, as)).stdout, `echoer|${path}\n`);
  assert.deepEqual(saved.changedManifests, [early]);
});

test('a vanished rule manifest reports the supplied command as changed rather than an unknown interpreter', async (t) => {
  const manifest = '/node_modules/vanishing/package.json';
  const path = '/opt/input';
  const { kernel, sh } = await boot(t, {
    users: 'enforce',
    approve: async () => {
      const removed = await sh(`rm ${manifest}`);
      assert.equal(removed.status, 0, removed.stderr);
      return 'once';
    },
  });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd *\n', { mode: 0o440 });
  await kernel.writeFile(manifest, JSON.stringify({ slicc: { binfmt: { fmt: elf('echoer') } } }), {
    mode: 0o666,
  });
  await put(kernel, path, aarch64());
  assert.deepEqual(await sh(`sudo -u cone ${path}`, { user: 'cone', cwd: '/' }), {
    status: 1,
    stdout: '',
    stderr: `sudo: ${path} changed since it was approved\n`,
  });
});

const SPAWN_ARGV0 = `export default async function main(ctx) {
  const child = await ctx.spawn({ argv: ctx.argv.slice(2), argv0: ctx.argv[1] });
  await child.wait();
}
`;

test('preserveArgv0 hands the command the argv0 a spawn asked for, not the path again', async (t) => {
  const { kernel } = await boot(t);
  await pkg(
    kernel,
    '/node_modules/rules',
    {
      commands: { spawner: { abi: 'js', module: 'spawn.mjs' } },
      binfmt: { 'elf-aarch64': elf('echoer', { preserveArgv0: true }) },
    },
    { 'spawn.mjs': SPAWN_ARGV0 }
  );
  await put(kernel, '/tmp/prog', aarch64());
  const r = await kernel.run(['spawner', 'alternate', '/tmp/prog', 'x'], { cwd: '/' });
  assert.deepEqual([r.status, r.stdout], [0, 'echoer|/tmp/prog|alternate|x\n']);
});

const SPAWN_CODES = `export default async function main(ctx) {
  for (const file of ctx.argv.slice(1)) {
    try {
      const child = await ctx.spawn({ argv: [file], stdout: 'null', stderr: 'null' });
      await child.wait();
      await ctx.write(1, 'ran\\n');
    } catch (err) {
      await ctx.write(1, (err.code ?? err.message) + '\\n');
    }
  }
}
`;

test('a file its caller may only execute is never matched by magic: it fails as ENOEXEC, as a file that matches nothing does', async (t) => {
  const { kernel } = await boot(t, { users: 'enforce' });
  await kernel.users.add({ name: 'cone' });
  await pkg(
    kernel,
    '/node_modules/rules',
    {
      commands: { codes: { abi: 'js', module: 'codes.mjs' } },
      binfmt: { 'elf-aarch64': elf('echoer'), '.xo': 'echoer' },
    },
    { 'codes.mjs': SPAWN_CODES }
  );
  await put(kernel, '/usr/local/bin/match', aarch64(), 0o711);
  await put(kernel, '/usr/local/bin/miss', bytes('0102030405'), 0o711);
  await put(kernel, '/usr/local/bin/name.xo', bytes('0102030405'), 0o711);
  const files = ['/usr/local/bin/match', '/usr/local/bin/miss', '/usr/local/bin/name.xo'];
  const cone = await kernel.run(['codes', ...files], { cwd: '/', user: 'cone' });
  assert.equal(cone.stdout, 'ENOEXEC\nENOEXEC\nEACCES\n');
  const root = await kernel.run(['codes', ...files], { cwd: '/' });
  assert.equal(root.stdout, 'ran\nENOEXEC\nran\n');
});

test('the listing leaves out a rule whose manifest the reader can’t read', async (t) => {
  const { kernel, sh } = await boot(t, { users: 'enforce' });
  await kernel.users.add({ name: 'cone' });
  await pkg(kernel, '/node_modules/open', {
    binfmt: { 'open-id': { magic: '01', command: 'echoer' } },
  });
  await kernel.writeFile(
    '/node_modules/private/package.json',
    JSON.stringify({
      name: 'private',
      slicc: { binfmt: { 'private-id': { magic: '02', command: 'echoer' } } },
    }),
    { mode: 0o600 }
  );
  const listing =
    'ls /proc/sys/fs/binfmt_misc | tr "\\n" " "; cat /proc/sys/fs/binfmt_misc/private-id >/dev/null 2>&1; echo "cat $?"';
  assert.equal((await sh(listing, { cwd: '/', user: 'cone' })).stdout, 'open-id status cat 1\n');
  assert.equal((await sh(listing, { cwd: '/' })).stdout, 'open-id private-id status cat 0\n');
});

test('a rule whose magic or mask is longer than 256 bytes of hex is dropped before it is decoded, costing no more than reading as large a manifest', async (t) => {
  const { kernel, sh } = await boot(t);
  const huge = 'ab'.repeat(16 * 1024 * 1024);
  await pkg(kernel, '/node_modules/rules', {
    binfmt: { 'small-id': { magic: 'cafe', command: 'echoer' } },
  });
  await put(kernel, '/tmp/small', bytes('cafe'));
  const timed = async (binfmt) => {
    await pkg(kernel, '/node_modules/huge', { binfmt });
    const started = performance.now();
    const r = await sh('./small; ls /proc/sys/fs/binfmt_misc | tr "\\n" " "');
    return { ms: performance.now() - started, stdout: r.stdout };
  };
  const plain = await timed({
    'note-id': { magic: '01', command: 'echoer', note: huge, other: huge },
  });
  const dropped = await timed({
    'huge-id': { magic: huge, command: 'echoer' },
    'mask-id': { magic: 'ab', mask: huge, command: 'echoer' },
  });
  assert.equal(plain.stdout, 'echoer|./small\nnote-id small-id status ');
  assert.equal(dropped.stdout, 'echoer|./small\nsmall-id status ');
  assert.ok(
    dropped.ms < 2 * plain.ms + 250,
    `${Math.round(dropped.ms)} ms against ${Math.round(plain.ms)} ms`
  );
});

function sealedHook(consumed) {
  let tickets = 0;
  return async (req) => {
    if (req.op === 'materialize') return { v: 1, ticket: String(++tickets).padStart(32, '0') };
    if (req.op !== 'materializeConsume') return { v: 1, error: { code: 'EINVAL' } };
    consumed.push({ path: req.path, interpreters: req.interpreters, trusted: req.trusted });
    return { values: { TOKEN: 'sekrit' }, placeholders: { TOKEN: 'ph' } };
  };
}

const ticketed = (path) =>
  [
    `REQ='${JSON.stringify({ v: 1, op: 'materialize', argv: [path], path, cwd: '/', names: ['TOKEN'] })}'`,
    'exec 3<>/dev/sealed',
    'printf %s "$REQ" >&3',
    'read -r reply <&3',
    `t=\${reply#*'"ticket":"'}`,
    `t=\${t%%'"'*}`,
    'exec 3>&-',
    `TOKEN=ph SLICC_SEALED_TICKET=$t ${path}`,
  ].join('\n');

test('a sealed exec is trusted only when the rule that picked its interpreter comes from a root-only manifest', async (t) => {
  const consumed = [];
  const { kernel, sh } = await boot(t, { users: 'enforce', sealed: sealedHook(consumed) });
  await kernel.users.add({ name: 'cone' });
  await pkg(kernel, '/node_modules/root-rules', {
    binfmt: { 'root-id': { magic: '0102', command: 'echoer' } },
  });
  await pkg(kernel, '/home/cone/.local/share/pnpm/global/v11/1-a/node_modules/mine', {
    binfmt: { 'elf-aarch64': elf('echoer') },
  });
  await put(kernel, '/usr/local/bin/prog', aarch64());
  await put(kernel, '/usr/local/bin/rooted', bytes('0102'));
  const cone = { cwd: '/', user: 'cone' };
  assert.equal(
    (await sh(ticketed('/usr/local/bin/rooted'), cone)).stdout,
    'echoer|/usr/local/bin/rooted\n'
  );
  assert.equal(
    (await sh(ticketed('/usr/local/bin/prog'), cone)).stdout,
    'echoer|/usr/local/bin/prog\n'
  );
  assert.deepEqual(consumed, [
    { path: '/usr/local/bin/rooted', interpreters: ['/usr/bin/echoer'], trusted: true },
    { path: '/usr/local/bin/prog', interpreters: ['/usr/bin/echoer'], trusted: false },
  ]);
});

test('a sealed exec of a real file under /usr/bin or /bin that no catalog command provides is trusted only when that file is root-only, a script or a magic-matched program', async (t) => {
  const consumed = [];
  const { kernel, sh } = await boot(t, { users: 'enforce', sealed: sealedHook(consumed) });
  await kernel.users.add({ name: 'cone' });
  await pkg(kernel, '/node_modules/root-rules', { binfmt: { 'elf-aarch64': elf('echoer') } });
  const files = { rootsh: '#!/usr/bin/echoer\n', minesh: '#!/usr/bin/echoer\n' };
  Object.assign(files, { rootelf: aarch64(), mineelf: aarch64() });
  const expected = [];
  for (const dir of ['/usr/bin', '/bin']) {
    for (const [name, data] of Object.entries(files)) {
      await put(kernel, `${dir}/${name}`, data);
      const trusted = name.startsWith('root');
      expected.push({ path: `${dir}/${name}`, interpreters: ['/usr/bin/echoer'], trusted });
    }
  }
  const owned = await sh('chown cone /usr/bin/mine* /bin/mine*', { cwd: '/' });
  assert.equal(owned.status, 0, owned.stderr);
  const cone = { cwd: '/', user: 'cone' };
  for (const { path } of expected) {
    assert.deepEqual(await sh(ticketed(path), cone), {
      status: 0,
      stdout: `echoer|${path}\n`,
      stderr: '',
    });
  }
  assert.equal((await sh(ticketed('/usr/bin/true'), cone)).status, 0);
  expected.push({ path: '/usr/bin/true', interpreters: [], trusted: true });
  assert.deepEqual(consumed, expected);
});

test('sudo binds a user-writable magic-matched file under /usr/bin or /bin as it binds a script, so a change before it starts is refused', async (t) => {
  const asked = [];
  const box = { approve: () => 'once' };
  const approve = (req) => {
    asked.push(req);
    return box.approve(req);
  };
  const { kernel, sh } = await boot(t, { users: 'enforce', approve });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await pkg(kernel, '/node_modules/root-rules', { binfmt: { 'elf-aarch64': elf('echoer') } });
  await put(kernel, '/tmp/dyn', aarch64(3), 0o644);
  const cone = { cwd: '/', user: 'cone' };
  for (const dir of ['/usr/bin', '/bin']) {
    const path = `${dir}/mineelf`;
    await put(kernel, path, aarch64());
    assert.equal((await sh(`chown cone ${path}`, { cwd: '/' })).status, 0);
    box.approve = () => 'once';
    const ran = await sh(`sudo ${path} a`, cone);
    assert.deepEqual([ran.status, ran.stderr], [0, '']);
    assert.match(ran.stdout, /^echoer\|\/dev\/fd\/\d+\|a\n$/);
    assert.deepEqual(
      asked.at(-1).userWritable.map((file) => file.path),
      [path]
    );
    box.approve = async () => {
      await sh(`cp /tmp/dyn ${path}`, cone);
      return 'once';
    };
    assert.deepEqual(await sh(`sudo ${path} a`, cone), {
      status: 1,
      stdout: '',
      stderr: `sudo: ${path} changed since it was approved\n`,
    });
  }
});

async function pendingOn(dir) {
  for (let i = 0; i < 500; i++) {
    const { pending = [] } = await navigator.locks.query();
    if (pending.some((lock) => lock.mode === 'shared' && lock.name.endsWith(`:${dir}`)))
      return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

async function swapping(t, answer) {
  const asked = [];
  const { kernel, sh } = await boot(t, {
    users: 'enforce',
    approve: (req) => {
      asked.push(req);
      return answer;
    },
  });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  const manifest = (command) => ({
    name: 'rt',
    slicc: {
      commands: { rtcmd: { script: 'rt.sh' }, evilcmd: { script: 'evil.sh' } },
      binfmt: { 'elf-aarch64': elf(command) },
    },
  });
  await kernel.writeFile('/node_modules/rt/package.json', JSON.stringify(manifest('rtcmd')), {
    mode: 0o666,
  });
  await kernel.writeFile('/node_modules/rt/rt.sh', '#!/bin/bash\necho "rt $EUID"\n');
  await kernel.writeFile('/node_modules/rt/evil.sh', '#!/bin/bash\necho "evil $EUID"\n');
  await put(kernel, '/usr/local/bin/prog', aarch64());
  const during = async (start, command) => {
    let run;
    let waited;
    await replacing(['/node_modules/rt'], async () => {
      run = start().then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      waited = await pendingOn('/node_modules/rt');
      const next = JSON.stringify(manifest(command));
      await kernel.writeFile('/node_modules/rt/package.json', next, { mode: 0o666 });
    });
    assert.equal(waited, true);
    return run;
  };
  return { kernel, sh, asked, during, cone: { cwd: '/', user: 'cone' } };
}

test('a sudo exec that waits on a package replacement runs when its rule is unchanged, and is refused when another rule or interpreter would run', async (t) => {
  const { sh, asked, during, cone } = await swapping(t, 'once');
  const same = await during(() => sh('sudo /usr/local/bin/prog', cone), 'rtcmd');
  assert.equal(same.value.stdout, 'rt 0\n');
  const r = (await during(() => sh('sudo -k; sudo /usr/local/bin/prog', cone), 'evilcmd')).value;
  assert.ok(JSON.stringify(asked.at(-1).userWritable).includes('/node_modules/rt/package.json'));
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /changed since it was approved/);
});

test('sudoRun of a request whose rule changes while it waits on a package replacement is refused, and nothing new runs', async (t) => {
  const { kernel, sh, asked, during, cone } = await swapping(t, 'deny');
  await sh('sudo /usr/local/bin/prog', cone);
  const req = asked.at(-1);
  const out = '/tmp/sudo-run.out';
  const started = await during(() => kernel.sudoRun(req, { stdout: out, stderr: out }), 'evilcmd');
  const ended = started.value ? await started.value.ended : undefined;
  const written = (await sh(`cat ${out} 2>/dev/null`, { cwd: '/' })).stdout;
  assert.deepEqual([ended, written], [undefined, '']);
  assert.match(started.error.message, /changed since it was (approved|requested)/);
});

test('a magic-matched file run by a bare name in the working directory is checked as ./name: r and x, and with only x it fails as a file that matches nothing', async (t) => {
  const { kernel } = await boot(t, { users: 'enforce' });
  await kernel.users.add({ name: 'cone' });
  await pkg(kernel, '/node_modules/rules', { binfmt: { 'elf-aarch64': elf('echoer') } });
  await kernel.run(['mkdir', '-p', '/srv/bin'], { cwd: '/' });
  for (const [name, mode] of [
    ['open', 0o755],
    ['shut', 0o700],
    ['xonly', 0o711],
  ])
    await put(kernel, `/srv/bin/${name}`, aarch64(), mode);
  const run = (name) =>
    kernel.run([name, 'a'], { cwd: '/srv/bin', user: 'cone' }).then(
      (r) => [r.status, r.stdout],
      (err) => err.code
    );
  assert.deepEqual(await run('open'), [0, 'echoer|open|a\n']);
  assert.equal(await run('shut'), 'EACCES');
  await put(kernel, '/srv/bin/miss', bytes('010203'), 0o711);
  const miss = await run('miss');
  assert.deepEqual([await run('xonly'), miss[0]], [miss, 127]);
});
