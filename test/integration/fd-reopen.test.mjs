import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
