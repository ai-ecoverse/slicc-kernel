import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
  await put(kernel, '/usr/local/bin/only', bytes('0badf00d00'));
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
  assert.equal(only.stdout, 'mine 1000 /usr/local/bin/only x\nown 0\nsudo 1\n');
  assert.match(
    only.stderr,
    /sudo: \/usr\/local\/bin\/only: command not found|cannot execute binary file/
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
