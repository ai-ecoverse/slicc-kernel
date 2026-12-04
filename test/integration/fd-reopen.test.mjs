import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

test('a sealed guest writing a token across stdout and its reopened pipe emits only the placeholder', async (t) => {
  let redeemed = false;
  const sealed = async (req) => {
    if (req.op === 'materialize') return { v: 1, ticket: '1'.repeat(32) };
    if (req.op === 'materializeConsume' && req.trusted) {
      redeemed = true;
      return { values: { TOKEN: 'fixture-token' }, placeholders: { TOKEN: 'MASK' } };
    }
    return { v: 1, error: { code: 'EACCES' } };
  };
  const kernel = await createNodeKernel({ users: 'enforce', sealed });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  const path = '/usr/bin/bash';
  const code =
    'test "${#TOKEN}" = 13 || exit 7; exec 7>/proc/self/fd/1; printf %s "${TOKEN:0:8}"; printf %s "${TOKEN:8}" >&7';
  const request = JSON.stringify({
    v: 1,
    op: 'materialize',
    argv: [path, '-c', code],
    path,
    cwd: '/',
    names: ['TOKEN'],
  });
  const script = [
    'exec 3<>/dev/sealed',
    'printf %s "$REQ" >&3',
    'read -r reply <&3',
    `t=\${reply#*'"ticket":"'}`,
    `t=\${t%%'"'*}`,
    'exec 3>&-',
    'TOKEN=MASK SLICC_SEALED_TICKET=$t /usr/bin/bash -c "$CODE"',
  ].join('\n');
  const result = await kernel.run(['bash', '-o', 'pipefail', '-c', 'bash -c "$BOOK" | cat'], {
    cwd: '/',
    env: { REQ: request, CODE: code, BOOK: script },
  });
  assert.ok(redeemed, result.stderr);
  assert.deepEqual(result, { status: 0, stdout: 'MASK', stderr: '' });
});

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const p = join(e.parentPath, e.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, p)}`,
      await readFile(p)
    );
  }
}

const python = `import errno, fcntl, os, signal, socket
r, w = os.pipe()
os.dup2(r, 0)
os.close(r)
r = os.open('/dev/stdin', os.O_RDONLY | os.O_NONBLOCK)
assert fcntl.fcntl(r, fcntl.F_GETFL) & os.O_NONBLOCK
fcntl.fcntl(r, fcntl.F_SETFL, 0)
fcntl.fcntl(r, fcntl.F_SETFL, os.O_NONBLOCK)
assert not fcntl.fcntl(0, fcntl.F_GETFL) & os.O_NONBLOCK
v = os.open('/dev/fd/0', os.O_WRONLY)
try: os.read(v, 1)
except OSError as e: assert e.errno == errno.EBADF
else: raise AssertionError('read on writer')
os.close(w)
os.close(0)
assert os.fstat(v).st_dev == os.fstat(r).st_dev != os.stat('/tmp').st_dev
assert os.write(v, b'x') == 1 and os.read(r, 1) == b'x'
os.close(v)
assert os.read(r, 1) == b''
v = os.open('/proc/self/fd/%d' % r, os.O_WRONLY)
os.close(r)
signal.signal(signal.SIGPIPE, signal.SIG_IGN)
try: os.write(v, b'x')
except OSError as e: assert e.errno == errno.EPIPE
else: raise AssertionError('write without readers')
s = socket.socket()
try: os.open('/proc/self/fd/%d' % s.fileno(), os.O_RDWR)
except OSError as e: assert e.errno == errno.ENXIO
else: raise AssertionError('opened a socket')`;

const cross = `import errno, os, stat
st = os.fstat(0)
assert stat.S_ISFIFO(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o600
assert os.read(0, 1) == b'x'
for mode in (os.O_RDONLY, os.O_WRONLY, os.O_RDWR):
    try: os.open('/dev/stdin', mode)
    except OSError as e: assert e.errno == errno.EACCES
    else: raise AssertionError('reopened inherited pipe')
assert st.st_uid == 0 and os.geteuid() != st.st_uid`;

test('WASI reopens a pipe by its inode and rejects a socket', { timeout: 60000 }, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python');
  await kernel.users.add({ name: 'cone' });
  const got = await kernel.run(['python3', '-c', python], { user: 'cone' });
  assert.equal(got.status, 0, got.stderr);
});

test('a pipe inherited across sudo remains readable but cannot be reopened by another user', {
  timeout: 60000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  await install(kernel, 'wasm-bash');
  await install(kernel, 'wasix-python');
  await kernel.writeFile('/tmp/reopen.py', new TextEncoder().encode(cross));
  const got = await kernel.run(['bash', '-c', 'printf x | sudo -u cone python3 /tmp/reopen.py']);
  assert.equal(got.status, 0, got.stderr);
});

const reportPath = '/tmp/report-inode';
const localPython = `import errno, os, sys
p = "/tmp/report-inode"
f = os.open(p, os.O_RDONLY)
os.unlink(p)
with open(p,"wb") as new: new.write(b"new")
os.chmod(p,0o666)
os.setuid(int(sys.argv[1]))
try: r = os.open("/proc/self/fd/%d" % f, os.O_RDONLY)
except OSError as e:
    assert e.errno == errno.EACCES
    print("denied")
else:
    assert os.read(r,3) == b"old"
    print("old contents ok")
    os.close(r)
os.close(f)`;

for (const [name, options] of [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
  ['WASI', {}],
]) {
  for (const users of ['report', 'enforce']) {
    test(`local detached inode DAC in ${name} honors ${users}`, {
      timeout: 60000,
      skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
    }, async (t) => {
      const denials = [];
      const kernel = await createNodeKernel({
        users,
        ...options,
        onDenial: (d) => denials.push(d),
      });
      t.after(() => kernel.terminate());
      const { uid } = await kernel.users.add({ name: 'cone' });
      await kernel.writeFile(reportPath, 'old', { mode: 0o600 });
      const glue = name === 'glue';
      if (name === 'WASI') await install(kernel, 'wasix-python');
      else
        for (const f of ['package.json', 'bin/pathfd', 'bin/pathfd.wasm'])
          await kernel.writeFile(
            '/node_modules/pathfd/' + f,
            await readFile(new URL('fixtures/pathfd/' + f, import.meta.url))
          );
      let pid;
      const argv =
        name === 'WASI'
          ? ['python3', '-c', localPython, String(uid)]
          : ['pathfd', 'report-reopen', String(uid), glue ? '1' : '0'];
      const result = await kernel.run(argv, {
        onStarted: (n) => {
          pid = n;
        },
      });
      const report = users === 'report';
      const rows = [
        report ? 'old contents ok' : 'denied',
        ...(glue ? [report ? 'chmod allowed' : 'chmod denied'] : []),
      ];
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.deepEqual(result.stdout.trim().split('\n'), rows, result.stderr);
      assert.deepEqual(
        denials.filter((d) => d.path === reportPath).map((d) => [d.pid, d.uid, d.op, d.errno]),
        [[pid, uid, 'open', 'EACCES'], ...(glue ? [[pid, uid, 'fchmod', 'EPERM']] : [])]
      );
      assert.equal(new TextDecoder().decode(await kernel.readFile(reportPath)), 'new');
    });
  }
}

const handoff = `import os, sys
p = "/tmp/unlinked-stdin"
f = os.open(p, os.O_RDONLY)
os.unlink(p)
with open(p, "wb") as new: new.write(b"replacement")
os.chmod(p, 0o666)
os.dup2(f, 0)
os.close(f)
if sys.argv[-1] == "drop":
    os.setuid(int(sys.argv[1]))
    os.execv("/usr/bin/heldstdin", ["heldstdin", *sys.argv[1:3]])
os.execv("/usr/bin/sudo", ["sudo", "-u", "cone", "heldstdin", *sys.argv[1:]])`;
const childOpen = `export default async function main(ctx) {
  const [uid, access] = ctx.argv.slice(1);
  if (ctx.sync.cred().euid !== Number(uid)) throw Error("unexpected effective user");
  const alias = "/proc/self/fd/0";
  const held = await ctx.fs.readlink("/dev/fd/0");
  const links = (await ctx.fs.stat("/dev/fd/0")).nlink;
  if (held !== "/tmp/unlinked-stdin" || links !== 0) throw Error("unexpected backing: " + held + " nlink=" + links);
  const text = bytes => new TextDecoder().decode(bytes);
  if (text(await ctx.read(0, 1)) !== "o") throw Error("bad inherited input");
  if (access === "read") {
    let fresh;
    try { fresh = await ctx.open(alias, {read:true}); }
    catch (err) { await ctx.write(1,err.code); return; }
    await ctx.write(1,text(await ctx.read(fresh.fd,3)));
    await fresh.close();
    return;
  }
  const fresh = await ctx.open(alias, {write:true});
  await ctx.write(fresh.fd,"Z");
  await fresh.close();
  const reader = await ctx.open(alias,{read:true});
  await ctx.write(1,text(await ctx.read(reader.fd,3)));
  await reader.close();
}`;

for (const [mode, write, expected] of [
  [0o600, false, 'EACCES'],
  [0o606, true, 'Zld'],
]) {
  test(`sudo child ${write ? 'writes through a read-only source' : 'is refused a fresh read'} on a promoted orphan`, {
    timeout: 60000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce' });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasix-python');
    const { uid } = await kernel.users.add({ name: 'cone' });
    await kernel.writeFile('/tmp/unlinked-stdin', 'old', { mode });
    await kernel.writeFile(
      '/node_modules/heldstdin/package.json',
      JSON.stringify({ slicc: { commands: { heldstdin: { abi: 'js', module: 'probe.mjs' } } } })
    );
    await kernel.writeFile('/node_modules/heldstdin/probe.mjs', childOpen);
    const run = await kernel.run(['python3', '-c', handoff, String(uid), write ? 'write' : 'read']);
    assert.deepEqual(run, { status: 0, stdout: expected, stderr: '' });
    assert.equal(
      new TextDecoder().decode(await kernel.readFile('/tmp/unlinked-stdin')),
      'replacement'
    );
  });
}

test('a promoted orphan in report mode allows a denied read and reports only the held inode', {
  timeout: 60000,
}, async (t) => {
  const denials = [];
  const kernel = await createNodeKernel({ users: 'report', onDenial: (d) => denials.push(d) });
  t.after(() => kernel.terminate());
  await kernel.writeFile('/tmp/unlinked-stdin', 'old', { mode: 0o600 });
  const { uid } = await kernel.users.add({ name: 'cone' });
  await install(kernel, 'wasix-python');
  await kernel.writeFile(
    '/node_modules/heldstdin/package.json',
    JSON.stringify({ slicc: { commands: { heldstdin: { abi: 'js', module: 'probe.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/heldstdin/probe.mjs', childOpen);
  const run = await kernel.run(['python3', '-c', handoff, String(uid), 'read', 'drop']);
  assert.deepEqual(run, { status: 0, stdout: 'old', stderr: '' });
  assert.deepEqual(
    denials.filter((d) => d.path === '/tmp/unlinked-stdin').map((d) => [d.uid, d.op, d.errno]),
    [[uid, 'open', 'EACCES']]
  );
});

const privateStdin =
  'umask 077; printf xyz >/tmp/held; exec 0</tmp/held; rm /tmp/held; printf replacement >/tmp/held; chmod 666 /tmp/held; exec sudo -u cone "$@"';

for (const [name, options] of [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`a deleted regular file cannot be reopened after a change of user in ${name} mode`, {
    timeout: 60000,
    skip: name === 'JSPI' && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    const { uid } = await kernel.users.add({ name: 'cone' });
    if (!options.blocking)
      for (const pkg of ['wasm-bash', 'wasm-coreutils']) await install(kernel, pkg);
    for (const f of ['package.json', 'bin/pathfd', 'bin/pathfd.wasm']) {
      await kernel.writeFile(
        '/node_modules/pathfd/' + f,
        await readFile(new URL('fixtures/pathfd/' + f, import.meta.url))
      );
    }
    await kernel.writeFile('/tmp/private-inode', 'xyz', { mode: 0o600 });
    const got = options.blocking
      ? await kernel.run(['pathfd', 'dropped-private', String(uid)])
      : await kernel.run(['bash', '-ec', privateStdin, 'bash', 'pathfd', 'inherited-private']);
    assert.deepEqual(got, {
      status: 0,
      stdout: 'inherited read ok\nrefused reopen ok\n',
      stderr: '',
    });
  });
}

const wasiDetached = `import os
for alias_first in (False, True):
    path = "metadata-" + str(alias_first)
    held = os.open(path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
    os.unlink(path)
    os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o644))
    if alias_first: os.chmod("/proc/self/fd/%d" % held, 0o400)
    else: os.fchmod(held, 0o400)
    assert os.stat(path).st_mode & 0o777 == 0o644
    assert os.fstat(held).st_mode & 0o777 == 0o400
    os.close(held)
p = "detached"
f = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
os.write(f, b"seed")
os.unlink(p)
with open(p, "wb") as replacement: replacement.write(b"replacement")
a = "/dev/fd/%d" % f
r = os.open(a, os.O_RDONLY)
w = os.open(a, os.O_RDWR | os.O_APPEND)
seen = os.read(r, 4)
assert seen == b"seed", (seen, os.fstat(f).st_size, os.fstat(r).st_size, os.lseek(r, 0, 1))
assert os.write(w, b"!") == 1
assert os.read(r, 1) == b"!"
assert os.lseek(f, 0, 1) == 4
t = os.open(a, os.O_WRONLY | os.O_TRUNC)
assert os.pread(r, 1, 0) == b""
for fd in (t,w,r,f): os.close(fd)
with open(p, "rb") as replacement: assert replacement.read() == b"replacement"`;

test('WASI reopens deleted files with new access and checks inherited stdin after sudo', {
  timeout: 90000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const pkg of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, pkg);
  await kernel.users.add({ name: 'cone' });
  const own = await kernel.run(['python3', '-c', wasiDetached], {
    user: 'cone',
    cwd: '/home/cone',
  });
  assert.equal(own.status, 0, own.stderr);
  const crossed = await kernel.run([
    'bash',
    '-ec',
    privateStdin,
    'bash',
    'python3',
    '-c',
    wasiPrivate,
  ]);
  assert.equal(crossed.status, 0, crossed.stderr);
});

const wasiPrivate = `import errno, os
assert os.read(0, 1) == b"x"
try: os.open("/dev/stdin", os.O_RDONLY)
except OSError as e: assert e.errno == errno.EACCES
else: raise AssertionError("unexpected reopen")`;

test('JS reopens deleted files with new access and checks inherited stdin after sudo', {
  timeout: 60000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const pkg of ['wasm-bash', 'wasm-coreutils']) await install(kernel, pkg);
  await kernel.users.add({ name: 'cone' });
  await kernel.writeFile(
    '/node_modules/jsheld/package.json',
    JSON.stringify({ slicc: { commands: { jsheld: { abi: 'js', module: 'probe.mjs' } } } })
  );
  await kernel.writeFile('/node_modules/jsheld/probe.mjs', jsHeld);
  const own = await kernel.run(['jsheld'], { user: 'cone', cwd: '/home/cone' });
  assert.deepEqual(own, { status: 0, stdout: 'seed! replacement', stderr: '' });
  const crossed = await kernel.run(['bash', '-ec', privateStdin, 'bash', 'jsheld', 'cross']);
  assert.deepEqual(crossed, { status: 0, stdout: 'x EACCES', stderr: '' });
});

const jsHeld = `export default async function main(ctx) {
  const text = x => new TextDecoder().decode(x);
  if (ctx.argv.includes("cross")) {
    const c = text(await ctx.read(0, 1));
    try { await ctx.open("/dev/stdin", {read:true}); }
    catch (e) { await ctx.write(1,c+" "+e.code); return; }
    throw Error("unexpected reopen");
  }
  const f = await ctx.open("detached", {write:true,create:true,mode:0o600});
  await ctx.write(f.fd,"seed");
  await ctx.fs.rm("detached");
  await ctx.fs.writeFile("detached","replacement");
  const alias = "/proc/self/fd/" + f.fd;
  const r = await ctx.open(alias, {read:true});
  const w = await ctx.open(alias, {read:true,write:true,append:true});
  await ctx.write(w.fd,"!");
  await ctx.write(1, text(await ctx.read(r.fd,5)));
  const t = await ctx.open(alias, {write:true,truncate:true});
  if (await r.size() !== 0) throw Error("truncate missed held inode");
  for (const file of [t,w,r,f]) await file.close();
  await ctx.write(1, " " + text(await ctx.fs.readFile("detached")));
}`;

test('a reopened FIFO follows the held inode across rename, unlink and replacement', {
  timeout: 60000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash');
  await install(kernel, 'wasm-coreutils');
  await install(kernel, 'wasix-python');
  const probe = `import errno, os
w = os.open('/proc/self/fd/80', os.O_WRONLY | os.O_NONBLOCK)
os.write(w, b'x')
try: os.read(w, 1)
except OSError as e: assert e.errno == errno.EBADF
else: raise AssertionError('read on FIFO writer')
os.close(w)
assert os.read(80, 1) == b'x'`;
  const got = await kernel.run([
    'bash',
    '-ec',
    'mkfifo /tmp/a; exec 80<>/tmp/a; mv /tmp/a /tmp/b; python3 -c "$1"; rm /tmp/b; mkfifo /tmp/b; python3 -c "$1"',
    'bash',
    probe,
  ]);
  assert.equal(got.status, 0, got.stderr);
});

async function installReopen(kernel) {
  await kernel.writeFile(
    '/node_modules/fdreopen/package.json',
    JSON.stringify({
      slicc: { commands: { fdreopen: { glue: 'bin/fdreopen', wasm: 'bin/fdreopen.wasm' } } },
    })
  );
  for (const file of ['fdreopen', 'fdreopen.wasm']) {
    await kernel.writeFile(
      `/node_modules/fdreopen/bin/${file}`,
      await readFile(new URL(`fixtures/fdreopen/bin/${file}`, import.meta.url))
    );
  }
}

for (const [name, options] of [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`an O_PATH reopen through /proc/self/fd in ${name} mode is path-only whatever access the descriptor has`, {
    timeout: 60000,
    skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    await installReopen(kernel);
    await kernel.users.add({ name: 'cone' });
    const run = await kernel.run(['fdreopen', 'pathonly'], { user: 'cone', cwd: '/home/cone' });
    assert.equal(run.stderr, '');
    assert.deepEqual(run.stdout.trimEnd().split('\n'), [
      'device path ok',
      'device link ok',
      'file path ok',
      'file link ok',
      'directory path ok',
      'ordinary reopen ok',
    ]);
    assert.equal(run.status, 0);
  });

  test(`a write-mode reopen of a directory through /proc/self/fd or /dev/fd in ${name} mode is EISDIR and installs nothing (#2495)`, {
    timeout: 60000,
    skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    await installReopen(kernel);
    await kernel.users.add({ name: 'cone' });
    const run = await kernel.run(['fdreopen', 'directory'], { user: 'cone', cwd: '/home/cone' });
    assert.equal(run.stderr, '');
    assert.deepEqual(run.stdout.trimEnd().split('\n'), [
      'directory write refused',
      'precedence kept',
      'controls ok',
      'source intact',
      'capacity intact',
      'namespace intact',
    ]);
    assert.equal(run.status, 0);
    assert.equal((await kernel.readFile('/home/cone/dd/keep')).length, 0);
    await assert.rejects(kernel.readFile('/home/cone/dd'), { code: 'EISDIR' });
  });
}

for (const [name, options] of [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`an O_PATH reopen of a pipe end through /proc/self/fd in ${name} mode has that pipe's st_dev and st_ino`, {
    timeout: 60000,
    skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    await installReopen(kernel);
    await kernel.users.add({ name: 'cone' });
    const run = await kernel.run(['fdreopen', 'pipeid'], { user: 'cone', cwd: '/home/cone' });
    assert.equal(run.stderr, '');
    assert.deepEqual(run.stdout.trimEnd().split('\n'), [
      'read end: dev same, ino same',
      'other pipe: dev same, ino differs',
      'write end path: dev same, ino same',
      'read end path: dev same, ino same',
      'duplicate path: dev same, ino same',
      'closed writers: dev same, ino same',
      'closed writers: dev same, ino same',
      'closed pipe: dev same, ino same',
    ]);
    assert.equal(run.status, 0);
  });
}

const directoryAlias = `import errno, fcntl, os
os.mkdir('dd', 0o700)
os.close(os.open('dd/keep', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
f = os.open('plain', os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
d = os.open('dd', os.O_RDONLY | os.O_DIRECTORY)
before, fl, inherit = os.fstat(d), fcntl.fcntl(d, fcntl.F_GETFL), os.get_inheritable(d)
spare = os.dup(d)
os.close(spare)
names = sorted(os.listdir('.'))
def refused(path, mode, code):
    try: os.close(os.open(path, mode))
    except OSError as e: assert e.errno == code, (path, mode, errno.errorcode[e.errno])
    else: raise AssertionError(('opened', path, mode))
def spelled(fd): return ['/proc/self/fd/%d' % fd, '/dev/fd/%d' % fd]
for mode in (os.O_WRONLY, os.O_RDWR, os.O_RDWR | os.O_CREAT, os.O_WRONLY | os.O_TRUNC, os.O_RDONLY | os.O_TRUNC, os.O_WRONLY | os.O_APPEND, os.O_RDWR | os.O_NONBLOCK | os.O_CLOEXEC):
    for path in ['dd', *spelled(d)]: refused(path, mode, errno.EISDIR)
for path in spelled(d):
    refused(path, os.O_RDWR | os.O_CREAT | os.O_EXCL, errno.EEXIST)
    refused(path, os.O_RDWR | os.O_NOFOLLOW, errno.ELOOP)
for path in spelled(spare):
    for mode in (os.O_RDONLY, os.O_RDWR, os.O_WRONLY | os.O_TRUNC): refused(path, mode, errno.ENOENT)
for path in spelled(d):
    for mode in (os.O_RDONLY, os.O_RDONLY | os.O_DIRECTORY):
        r = os.open(path, mode)
        assert os.path.samestat(os.fstat(r), before)
        os.close(os.open('keep', os.O_RDONLY, dir_fd=r))
        os.close(r)
for path in spelled(f):
    for mode in (os.O_RDONLY, os.O_WRONLY, os.O_RDWR):
        w = os.open(path, mode)
        assert os.path.samestat(os.fstat(w), os.fstat(f))
        os.close(w)
assert fcntl.fcntl(d, fcntl.F_GETFL) == fl and os.get_inheritable(d) == inherit
assert os.path.samestat(os.fstat(d), before)
os.close(os.open('keep', os.O_RDONLY, dir_fd=d))
for i in range(1100): refused(spelled(d)[i % 2], os.O_RDWR, errno.EISDIR)
assert os.dup(d) == spare
assert sorted(os.listdir('.')) == names and os.listdir('dd') == ['keep']
print('ok')`;

test('a WASI write-mode reopen of a directory through its alias is EISDIR and installs nothing (#2495)', {
  timeout: 60000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python');
  await kernel.users.add({ name: 'cone' });
  const run = await kernel.run(['python3', '-c', directoryAlias], {
    user: 'cone',
    cwd: '/home/cone',
  });
  assert.deepEqual(run, { status: 0, stdout: 'ok\n', stderr: '' });
});

const symlinks = `(module
  (import "wasi_snapshot_preview1" "path_symlink" (func $ln (param i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "dd") (data (i32.const 8) "link") (data (i32.const 16) "plain") (data (i32.const 24) "flink")
  (func (export "_start")
    (call $exit (i32.or
      (call $ln (i32.const 0) (i32.const 2) (i32.const 3) (i32.const 8) (i32.const 4))
      (call $ln (i32.const 16) (i32.const 5) (i32.const 3) (i32.const 24) (i32.const 5))))))`;

for (const [name, options] of [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`open(name, O_RDONLY | O_CREAT) in ${name} mode is EISDIR for a directory and still opens or creates a file (#2510)`, {
    timeout: 60000,
    skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    for (const file of ['package.json', 'bin/locktest', 'bin/locktest.wasm'])
      await kernel.writeFile(
        `/node_modules/locktest/${file}`,
        await readFile(new URL(`fixtures/locktest/${file}`, import.meta.url))
      );
    const wabt = await wabtInit();
    const mod = wabt.parseWat('symlinks.wat', symlinks);
    await kernel.writeFile(
      '/node_modules/symlinks/package.json',
      JSON.stringify({ slicc: { abi: 'wasi', commands: { symlinks: { wasm: 'main.wasm' } } } })
    );
    await kernel.writeFile('/node_modules/symlinks/main.wasm', mod.toBinary({}).buffer);
    mod.destroy();
    await kernel.writeFile('/home/cone/dd/keep', 'kept');
    await kernel.writeFile('/home/cone/plain', 'data');
    await kernel.users.add({ name: 'cone' });
    const as = { user: 'cone', cwd: '/home/cone' };
    const made = await kernel.run(['symlinks'], as);
    assert.equal(made.status, 0, made.stderr);
    const names = ['dd', '/home/cone/dd', 'link', 'plain', 'flink', 'fresh'];
    const run = await kernel.run(
      ['locktest', ...names.flatMap((n) => ['open', n, 'r', 'size', 'close'])],
      as
    );
    assert.equal(run.stderr, '');
    assert.deepEqual(run.stdout.trimEnd().split('\n'), [
      ...Array(3).fill(['open Is a directory', 'size EBADF']).flat(),
      'size 4',
      'size 4',
      'size 0',
    ]);
    assert.equal(run.status, 0);
    const text = async (path) => new TextDecoder().decode(await kernel.readFile(path));
    assert.equal(await text('/home/cone/plain'), 'data');
    assert.equal(await text('/home/cone/dd/keep'), 'kept');
    assert.equal(await text('/home/cone/fresh'), '');
    await assert.rejects(kernel.readFile('/home/cone/dd'), { code: 'EISDIR' });
  });
}

const RIGHTS = { read: 2n, write: 64n, readdir: 16384n, all: 0x1fffffffn };
const OF = { creat: 1, directory: 2, excl: 4, trunc: 8 };
const ERRNO = {
  0: 'ok',
  1: 'differs',
  20: 'EEXIST',
  31: 'EISDIR',
  32: 'ELOOP',
  44: 'ENOENT',
  54: 'ENOTDIR',
};
const NAMES = [
  [0, 'dd'],
  [8, '/proc/self/fd/80'],
  [32, '/dev/fd/80'],
];
const RIGHTS_ROWS = [
  ['write rights', 0, RIGHTS.read | RIGHTS.write, 0n, 'EISDIR'],
  ['write rights, inheriting all', 0, RIGHTS.write, RIGHTS.all, 'EISDIR'],
  ['O_TRUNC', OF.trunc, RIGHTS.read, 0n, 'EISDIR'],
  ['O_CREAT', OF.creat, RIGHTS.read, 0n, 'EISDIR'],
  ['O_DIRECTORY | O_TRUNC', OF.directory | OF.trunc, RIGHTS.read, 0n, 'EISDIR'],
  ['O_CREAT | O_EXCL', OF.creat | OF.excl, RIGHTS.read, 0n, 'EEXIST'],
  [
    'O_DIRECTORY, write rights',
    OF.directory,
    RIGHTS.read | RIGHTS.write | RIGHTS.readdir,
    RIGHTS.all,
    'ok',
  ],
  [
    'O_DIRECTORY, read rights, inheriting all',
    OF.directory,
    RIGHTS.read | RIGHTS.readdir,
    RIGHTS.all,
    'ok',
  ],
  ['read rights, inheriting all', 0, RIGHTS.read | RIGHTS.readdir, RIGHTS.all, 'ok'],
];

function rightsMatrix() {
  const str = (at, s) => `(i32.const ${at}) (i32.const ${s.length})`;
  const tryOpen = (dirflags, [at, name], o, base, inh) =>
    `(call $put (call $try (i32.const ${dirflags}) ${str(at, name)} (i32.const ${o}) (i64.const ${base}) (i64.const ${inh})))`;
  const rows = RIGHTS_ROWS.flatMap(([, o, base, inh]) =>
    NAMES.map((name) => tryOpen(1, name, o, base, inh))
  );
  const data = [
    [0, 'dd'],
    [8, '/proc/self/fd/80'],
    [32, '/dev/fd/80'],
    [48, 'plain'],
    [56, '/proc/self/fd/82'],
    [96, '/proc/self/fd/81'],
    [120, 'dd/keep'],
    [128, 'keep'],
  ];
  return `(module
    (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "path_create_directory" (func $mkdir (param i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $fdstat (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (import "wasix_32v1" "fd_dup2" (func $dup (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    ${data.map(([at, text]) => `(data (i32.const ${at}) "${text}")`).join(' ')}
    (global $n (mut i32) (i32.const 0))
    (func $check (param $err i32) (if (local.get $err) (then (call $exit (i32.add (i32.const 100) (local.get $err))))))
    (func $put (param $v i32)
      (i32.store8 (i32.add (i32.const 1024) (global.get $n)) (i32.add (i32.const 48) (local.get $v)))
      (global.set $n (i32.add (global.get $n) (i32.const 1))))
    (func $try (param $flags i32) (param $at i32) (param $len i32) (param $o i32) (param $base i64) (param $inh i64) (result i32)
      (local $err i32)
      (local.set $err (call $open (i32.const 3) (local.get $flags) (local.get $at) (local.get $len) (local.get $o) (local.get $base) (local.get $inh) (i32.const 0) (i32.const 200)))
      (if (i32.eqz (local.get $err)) (then (call $check (call $close (i32.load (i32.const 200))))))
      (local.get $err))
    (func $held (param $at i32) (param $len i32) (param $o i32) (param $base i64) (param $fd i32)
      (call $check (call $open (i32.const 3) (i32.const 1) (local.get $at) (local.get $len) (local.get $o) (local.get $base) (i64.const ${RIGHTS.all}) (i32.const 0) (i32.const 200)))
      (call $check (call $dup (i32.load (i32.const 200)) (local.get $fd) (i32.const 0) (i32.const 204)))
      (if (i32.ne (i32.load (i32.const 204)) (local.get $fd)) (then (call $exit (i32.const 70))))
      (call $check (call $close (i32.load (i32.const 200)))))
    (func $spare (result i32)
      (call $check (call $open (i32.const 3) (i32.const 1) ${str(0, 'dd')} (i32.const 2) (i64.const ${RIGHTS.read | RIGHTS.readdir}) (i64.const 0) (i32.const 0) (i32.const 200)))
      (call $check (call $close (i32.load (i32.const 200))))
      (i32.load (i32.const 200)))
    (func (export "_start")
      (local $i i32) (local $fd i32) (local $same i32)
      (call $check (call $mkdir (i32.const 3) ${str(0, 'dd')}))
      (call $check (call $open (i32.const 3) (i32.const 0) ${str(120, 'dd/keep')} (i32.const 5) (i64.const ${RIGHTS.write}) (i64.const 0) (i32.const 0) (i32.const 200)))
      (call $check (call $close (i32.load (i32.const 200))))
      (call $held ${str(0, 'dd')} (i32.const 2) (i64.const ${RIGHTS.read | RIGHTS.readdir}) (i32.const 80))
      (call $held ${str(48, 'plain')} (i32.const 5) (i64.const ${RIGHTS.read | RIGHTS.write}) (i32.const 82))
      (call $check (call $fdstat (i32.const 80) (i32.const 300)))
      (local.set $fd (call $spare))
      ${rows.join('\n      ')}
      ${tryOpen(0, NAMES[0], 0, RIGHTS.write, 0n)}
      ${tryOpen(0, NAMES[1], 0, RIGHTS.write, 0n)}
      ${tryOpen(0, NAMES[2], 0, RIGHTS.write, 0n)}
      ${tryOpen(1, [96, '/proc/self/fd/81'], 0, RIGHTS.write, 0n)}
      ${tryOpen(1, [96, '/proc/self/fd/81'], OF.directory, RIGHTS.read, 0n)}
      ${tryOpen(1, [56, '/proc/self/fd/82'], 0, RIGHTS.read | RIGHTS.write, 0n)}
      ${tryOpen(1, [48, 'plain'], OF.directory, RIGHTS.read | RIGHTS.write, 0n)}
      (loop $more
        (drop (call $try (i32.const 1) ${str(8, '/proc/self/fd/80')} (i32.const 0) (i64.const ${RIGHTS.write}) (i64.const 0)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $more (i32.lt_u (local.get $i) (i32.const 1100))))
      (call $put (i32.ne (call $spare) (local.get $fd)))
      (call $check (call $fdstat (i32.const 80) (i32.const 340)))
      (local.set $i (i32.const 0))
      (loop $cmp
        (local.set $same (i32.or (local.get $same) (i32.ne (i32.load8_u (i32.add (i32.const 300) (local.get $i))) (i32.load8_u (i32.add (i32.const 340) (local.get $i))))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $cmp (i32.lt_u (local.get $i) (i32.const 24))))
      (call $put (local.get $same))
      (call $put (call $open (i32.const 80) (i32.const 1) ${str(128, 'keep')} (i32.const 0) (i64.const ${RIGHTS.read}) (i64.const 0) (i32.const 0) (i32.const 200)))
      (i32.store (i32.const 240) (i32.const 1024))
      (i32.store (i32.const 244) (global.get $n))
      (call $check (call $write (i32.const 1) (i32.const 240) (i32.const 1) (i32.const 248)))))`;
}

test('WASI path_open of a directory and its /proc/self/fd and /dev/fd aliases answers from the rights it asks for, alike, and refusals install nothing (#2495)', {
  timeout: 60000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  const wabt = await wabtInit();
  const mod = wabt.parseWat('rights.wat', rightsMatrix());
  await kernel.writeFile(
    '/node_modules/dirrights/package.json',
    JSON.stringify({ slicc: { abi: 'wasi', commands: { dirrights: { wasm: 'main.wasm' } } } })
  );
  await kernel.writeFile('/node_modules/dirrights/main.wasm', mod.toBinary({}).buffer);
  mod.destroy();
  const run = await kernel.run(['dirrights'], { user: 'cone', cwd: '/home/cone' });
  assert.equal(run.status, 0, run.stderr);
  const got = [...run.stdout].map((c) => ERRNO[c.charCodeAt(0) - 48] ?? c.charCodeAt(0) - 48);
  const rows = RIGHTS_ROWS.map(([label, , , , want], i) => [
    label,
    got.slice(i * NAMES.length, (i + 1) * NAMES.length),
    Array(NAMES.length).fill(want),
  ]);
  for (const [label, outcome, want] of rows) assert.deepEqual(outcome, want, label);
  assert.deepEqual(got.slice(RIGHTS_ROWS.length * NAMES.length), [
    'EISDIR',
    'ELOOP',
    'ELOOP',
    'ENOENT',
    'ENOENT',
    'ok',
    'ENOTDIR',
    'ok',
    'ok',
    'ok',
  ]);
  assert.equal((await kernel.readFile('/home/cone/dd/keep')).length, 0);
});

for (const emscripten of ['kernel', 'glue']) {
  test(`Emscripten ${emscripten} reopens pipes and terminals but not sockets`, {
    timeout: 60000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', emscripten });
    t.after(() => kernel.terminate());
    await installReopen(kernel);
    await kernel.users.add({ name: 'cone' });
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    const cross = await kernel.run([
      'bash',
      '-ec',
      'mkfifo -m 622 /tmp/writable; mkfifo -m 644 /tmp/readable; exec 81<>/tmp/writable; sudo -u cone fdreopen access',
    ]);
    assert.equal(cross.status, 0, cross.stderr);
    for (const args of [[], ['socket'], ['path']]) {
      const got = await kernel.run(['fdreopen', ...args]);
      assert.equal(got.status, 0, got.stderr);
    }
    const term = await kernel.openTerminal(['fdreopen', 'tty']);
    let output = '';
    term.onData = (bytes) => {
      output += new TextDecoder().decode(bytes);
    };
    assert.equal(await term.exited, 0, output);
  });
}

test('a different user cannot reopen an owner-only terminal descriptor', {
  timeout: 60000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  await install(kernel, 'wasix-python');
  const code = `import os, errno, pwd
assert os.isatty(0)
user = pwd.getpwnam('cone')
os.setgroups([])
os.setgid(user.pw_gid)
os.setuid(user.pw_uid)
try: os.open('/proc/self/fd/0', os.O_RDWR)
except OSError as e: assert e.errno == errno.EACCES
else: raise AssertionError('opened protected terminal')`;
  const term = await kernel.openTerminal(['python3', '-c', code]);
  let out = '';
  term.onData = (b) => {
    out += new TextDecoder().decode(b);
  };
  assert.equal(await term.exited, 0, out);
});

test('glue bash honours read -t on a reopened process-substitution pipe', {
  timeout: 60000,
}, async (t) => {
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash');
  await install(kernel, 'wasm-coreutils');
  const result = await kernel.run([
    'bash',
    '-c',
    'read -t 0.3 x < <(sleep 2; echo late); echo "$?:$x"',
  ]);
  assert.deepEqual(result, { status: 0, stdout: '142:\n', stderr: '' });
});

test('JS reopens its pipe stdin read/write', { timeout: 60000 }, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash');
  await kernel.writeFile(
    '/node_modules/jsreopen/package.json',
    JSON.stringify({ slicc: { commands: { jsreopen: { abi: 'js', module: 'probe.mjs' } } } })
  );
  await kernel.writeFile(
    '/node_modules/jsreopen/probe.mjs',
    `export default async function main(ctx) {
    const rw = await ctx.open('/proc/self/fd/0', {read: true, write: true});
    await rw.write(0, Uint8Array.of(97));
    await ctx.write(1, await rw.read(0, 1));
    await rw.close();
  }`
  );
  assert.deepEqual(await kernel.run(['bash', '-c', ': | jsreopen']), {
    status: 0,
    stdout: 'a',
    stderr: '',
  });
});
