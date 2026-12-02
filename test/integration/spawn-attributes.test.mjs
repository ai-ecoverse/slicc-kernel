import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const report = [
  'import json, os, signal',
  "stat = open('/proc/self/stat').read().rsplit(')', 1)[1].split()",
  'blocked = signal.pthread_sigmask(signal.SIG_BLOCK, [])',
  'print(json.dumps(dict(ids=[os.getuid(), os.geteuid(), os.getgid(), os.getegid()],',
  '    group=int(stat[2]) == os.getpid(), session=int(stat[3]) == os.getpid(),',
  '    blocked=sorted(map(int,blocked)), hup=signal.getsignal(signal.SIGHUP) == signal.SIG_IGN,',
  '    usr1=signal.getsignal(signal.SIGUSR1) == signal.SIG_IGN)))',
].join('\n');

const spawnerImage = new URL('./fixtures/spawnattrs/bin/spawnattrs.wasm', import.meta.url);
let kernel;
let uid;

before(async () => {
  kernel = await createNodeKernel({ users: 'enforce' });
  for (const pkg of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) {
    const base = new URL(`${pkg}/`, modules);
    const entries = await readdir(base, { recursive: true, withFileTypes: true });
    for (const entry of entries.filter((e) => e.isFile() && !e.name.endsWith('.a'))) {
      const file = join(entry.parentPath, entry.name);
      await kernel.writeFile(
        `/node_modules/@ai-ecoverse/${pkg}/${relative(fileURLToPath(base), file)}`,
        await readFile(file)
      );
    }
  }
  ({ uid } = await kernel.users.add({ name: 'cone' }));
  await kernel.writeFile('/tmp/report.py', report);
  await kernel.writeFile('/tmp/spawnattrs.wasm', await readFile(spawnerImage), { mode: 0o755 });
  const setup = await kernel.run(['bash', '-c', 'mkdir -m 700 /tmp/attr-dir']);
  assert.equal(setup.status, 0, setup.stderr);
});

after(() => kernel?.terminate());

async function spawn(flags, cwd = '', group = '0') {
  const got = await kernel.run(['/tmp/spawnattrs.wasm', String(flags), String(uid), cwd, group]);
  assert.equal(got.status, 0, got.stderr);
  return got.stdout.trim();
}

test('a spawn can select real IDs or inherit effective IDs', async () => {
  assert.deepEqual(JSON.parse(await spawn(1)).ids, [uid, uid, uid + 1, uid + 1]);
  assert.equal(await spawn(1, '/tmp/attr-dir'), 'errno 2');
  assert.deepEqual(JSON.parse(await spawn(0, '/tmp/attr-dir')).ids, [uid, 0, uid + 1, 0]);
});

test('a WASIX spawn from a pthread supplies standard input when starting bash', async () => {
  assert.deepEqual(await kernel.run(['bash', '-c', '/tmp/spawnattrs.wasm thread </dev/null']), {
    status: 0,
    stdout: 'thread-eof\n',
    stderr: '',
  });
});

test('a pthread passes an open device stdin to its child through both spawn imports', async () => {
  const got = await kernel.run(['bash', '-c', '/tmp/spawnattrs.wasm thread-stdin </dev/zero']);
  assert.deepEqual(got, { status: 0, stdout: 'byte 00\nbyte 00\n', stderr: '' });
});

for (const caller of ['main', 'thread']) {
  test(`a WASIX parent can open and dup device stdio and spawn a WASIX child through either import from ${caller}`, async () => {
    const got = await kernel.run(['/tmp/spawnattrs.wasm', 'open-stdio', caller]);
    assert.deepEqual(got, {
      status: 0,
      stdout: '',
      stderr: 'read=1 byte=0 written=10\n'.repeat(2),
    });
  });
}

test('a spawned child inherits O_NONBLOCK through a duplicated pipe, and clearing it changes the parent alias', async () => {
  assert.deepEqual(await kernel.run(['/tmp/spawnattrs.wasm', 'nonblock']), {
    status: 0,
    stdout: 'nonblock shared\n'.repeat(2),
    stderr: '',
  });
});

for (const mode of ['spawn', 'exec']) {
  test(`a WASIX ${mode} from a pthread inherits that thread's signal mask, not the main thread's`, async () => {
    const mask = 'mask 0000000100000800\nSigBlk:\t0000000100000800\n';
    const cleared = 'mask 0000000000000000\nSigBlk:\t0000000000000000\n';
    const got = await kernel.run(['/tmp/spawnattrs.wasm', 'thread-mask', mode]);
    assert.deepEqual(got, {
      status: 0,
      stdout: mode === 'exec' ? mask : mask + cleared,
      stderr: '',
    });
  });
}

test('SETSIGMASK and an inherited mask preserve signals 1–64 except KILL and STOP, in sigmask_set and SigBlk', async () => {
  for (const [lo, hi, want] of [
    ['ffffffff', 'ffffffff', 'fffffffffffbfeff'],
    ['80000000', '0', '0000000080000000'],
    ['0', '80000001', '8000000100000000'],
  ]) {
    const got = await kernel.run(['/tmp/spawnattrs.wasm', 'mask-children', lo, hi]);
    const line = `mask ${want}\nSigBlk:\t${want}\n`;
    assert.deepEqual(got, { status: 0, stdout: line + line, stderr: '' });
  }
});

test('a WASIX spawn with a close action on stdin starts Python with an empty input device', async () => {
  assert.deepEqual(await kernel.run(['/tmp/spawnattrs.wasm', 'close'], { stdin: 'parent input' }), {
    status: 0,
    stdout: 'closed-eof\n',
    stderr: '',
  });
});

test('spawn attributes select the process group, session and signal mask and reject unsupported flags before acting', async () => {
  const grouped = JSON.parse(await spawn(2 | 4 | 8));
  assert.deepEqual(
    [grouped.group, grouped.session, grouped.blocked, grouped.hup, grouped.usr1],
    [true, false, [12], false, true]
  );
  const session = JSON.parse(await spawn(128));
  assert.deepEqual([session.group, session.session, session.blocked], [true, true, []]);
  assert.equal(await spawn(256, '/absent'), 'errno 28');
  assert.equal(await spawn(16), 'errno 58');
  assert.equal(await spawn(2 | 128), 'errno 63');
});

test('an attribute spawn searches its supplied PATH from the action cwd, even for a catalog name', async () => {
  const cwd = '/tmp/attr-path';
  for (const [name, text] of [
    ['true', 'cwd'],
    ['bin/true', 'bin'],
    ['bin/path-only', 'found'],
  ]) {
    await kernel.writeFile(`${cwd}/${name}`, `#!/bin/sh\necho ${text}\n`, { mode: 0o755 });
  }
  const run = (search, path, name) =>
    kernel.run(['/tmp/spawnattrs.wasm', 'path', String(search), cwd, path, name], { cwd: '/' });
  assert.deepEqual(await run(1, 'bin:/usr/bin', 'true'), {
    status: 0,
    stdout: 'bin\n',
    stderr: '',
  });
  assert.deepEqual(await run(1, '', 'true'), { status: 0, stdout: 'cwd\n', stderr: '' });
  assert.deepEqual(await run(1, 'bin', 'path-only'), { status: 0, stdout: 'found\n', stderr: '' });
  assert.deepEqual(await run(0, 'bin', 'path-only'), { status: 44, stdout: '', stderr: '' });
});

test('proc_spawn3 and posix_spawn1 report the same open-action results', async () => {
  const setup = await kernel.run(['bash', '-c', 'ln -s /tmp/attr-loop /tmp/attr-loop']);
  assert.equal(setup.status, 0, setup.stderr);
  for (const [path, oflags, errno] of [
    ['/dev/null', 0, 0],
    ['/tmp/report.py', 0, 0],
    ['/tmp/report.py', 2, 54],
    ['/tmp', 8, 31],
    ['/tmp/attr-dir/inner', 0, 2],
    ['/tmp/attr-loop', 0, 32],
    ['a'.repeat(4096), 0, 37],
  ]) {
    const got = await kernel.run(['/tmp/spawnattrs.wasm', 'open', path, String(oflags)], {
      user: 'cone',
      cwd: '/tmp',
    });
    assert.deepEqual(got, { status: 0, stdout: String(errno) + ' ' + errno + '\n', stderr: '' });
  }
});

test('the async WASIX host uses the same open-action checks for both spawn imports', {
  skip: typeof WebAssembly.Suspending !== 'function',
}, async (t) => {
  const k = await createNodeKernel({ users: 'enforce', blocking: 'async' });
  t.after(() => k.terminate());
  await k.writeFile('/tmp/tool.wasm', await readFile(spawnerImage), { mode: 0o755 });
  const got = await k.run(['/tmp/tool.wasm', 'open', '/tmp/tool.wasm', '2']);
  assert.deepEqual(got, { status: 0, stdout: '54 54\n', stderr: '' });
});

test('a stock posix_spawn resets only the signal dispositions requested by SETSIGDEF', async () => {
  const program = [
    'import os, signal',
    'for sig in [signal.SIGHUP, signal.SIGUSR1]: signal.signal(sig, signal.SIG_IGN)',
    "p = os.posix_spawn('/usr/bin/python3', ['python3', '/tmp/report.py'], dict(os.environ), setsigdef=(signal.SIGHUP,))",
    'assert os.waitpid(p, 0)[1] == 0',
  ].join('\n');
  const got = await kernel.run(['python3', '-c', program]);
  assert.equal(got.status, 0, got.stderr);
  const child = JSON.parse(got.stdout);
  assert.deepEqual([child.hup, child.usr1], [false, true]);
});
