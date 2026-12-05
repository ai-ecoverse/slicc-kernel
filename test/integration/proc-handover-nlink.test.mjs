import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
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

async function booted(t, options, packages) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of packages) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  return kernel;
}

function handovers(t) {
  let pid;
  const seen = [];
  setTestSyscallHook((c) => {
    if (c.op === 'fd-detached-group' && (pid === undefined || c.pid === pid)) seen.push(c.pid);
  });
  t.after(() => setTestSyscallHook(undefined));
  return {
    seen,
    started: (p) => {
      pid = p;
    },
  };
}

const PY = [
  'import errno, json, os, subprocess, sys, threading',
  'def fails(step):',
  '    try:',
  '        step()',
  "        return 'ok'",
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  'def meta(fd):',
  '    s = os.fstat(fd)',
  '    return [oct(s.st_mode), s.st_uid, s.st_gid, s.st_nlink, s.st_size]',
  "with open('/tmp/own', 'w') as f:",
  "    f.write('x')",
  "with open('/tmp/gone', 'w') as f:",
  "    f.write('x')",
  "a = os.open('/proc/version', os.O_RDONLY)",
  'd = os.dup(a)',
  "c = os.open('/proc/self/comm', os.O_RDONLY)",
  "o = os.open('/tmp/own', os.O_RDONLY)",
  "g = os.open('/tmp/gone', os.O_RDONLY)",
  "os.unlink('/tmp/gone')",
  'fds = (a, d, c, o, g)',
  'def view():',
  '    return [meta(fd) for fd in fds]',
  'def kept():',
  "    return [fails(lambda: os.fchmod(a, 0o644)), fails(lambda: os.write(a, b'x')), os.pread(a, 6, 0).decode()]",
  "direct = [[oct(s.st_mode), s.st_uid, s.st_gid, s.st_nlink, s.st_size] for s in (os.stat('/proc/version'), os.stat('/proc/self/comm'))]",
  'before = view()',
  'mode = sys.argv[1]',
  'out = {}',
  "if mode == 'thread':",
  '    seen = []',
  '    t = threading.Thread(target=lambda: seen.append(view()))',
  '    t.start()',
  '    t.join()',
  "    out['inside'] = seen[0]",
  "elif mode == 'fork':",
  '    r, w = os.pipe()',
  '    pid = os.fork()',
  '    if pid == 0:',
  '        os.close(r)',
  '        os.write(w, json.dumps(view()).encode())',
  '        os._exit(0)',
  '    os.close(w)',
  "    out['child'] = json.loads(os.read(r, 65536))",
  '    os.waitpid(pid, 0)',
  'else:',
  "    check = 'import json, os; s = os.fstat(0); print(json.dumps([oct(s.st_mode), s.st_uid, s.st_gid, s.st_nlink, s.st_size]))'",
  "    out['child'] = [json.loads(subprocess.run([sys.executable, '-c', check], stdin=fd, capture_output=True, text=True).stdout) for fd in fds]",
  "out['after'] = view()",
  "out['kept'] = kept()",
  'os.close(d)',
  'os.dup2(g, a)',
  "out['late'] = [os.fstat(a).st_nlink, os.stat('/proc/self/fd/%d' % a).st_nlink]",
  "print(json.dumps({'direct': direct, 'before': before, **out}))",
].join('\n');

for (const [host, options] of [
  ['the sync host', {}],
  ['the async host', { blocking: 'async' }],
]) {
  for (const mode of ['thread', 'fork', 'spawn']) {
    test(`a WASIX program's open /proc files keep the link count, mode and size fstat gave when a ${mode} hands them to the kernel, on ${host}, and an unlinked file keeps 0 (#2565)`, {
      timeout: 180_000,
      skip: options.blocking !== undefined && NO_JSPI,
    }, async (t) => {
      const kernel = await booted(t, options, ['wasix-python']);
      await kernel.writeFile('/tmp/nlink.py', PY);
      const hook = handovers(t);
      const r = await kernel.run(['python3', '/tmp/nlink.py', mode], {
        cwd: '/tmp',
        user: 'cone',
        ...(mode === 'fork' && { env: { PYTHON_FORK: 'true' } }),
        onStarted: hook.started,
      });
      assert.equal(r.stderr, '');
      assert.equal(r.status, 0);
      const got = JSON.parse(r.stdout);
      const shown = (view) => view.map((m, i) => (i < 2 ? [m[0], m[3], m[4]] : m));
      const [version, comm] = got.direct;
      assert.deepEqual(got.before.slice(0, 3), [version, version, comm]);
      assert.equal(version[3], 1);
      assert.equal(got.before[3][3], 1);
      assert.equal(got.before[4][3], 0);
      for (const [name, view] of Object.entries(got).filter(([k]) =>
        ['inside', 'child', 'after'].includes(k)
      ))
        assert.deepEqual(shown(view), shown(got.before), name);
      assert.deepEqual(got.kept, ['EROFS', 'EBADF', 'Linux ']);
      assert.deepEqual(got.late, [0, 0]);
      assert.ok(hook.seen.length > 0);
    });
  }
}

const SH = [
  'f() { stat -L -c "%h %f %u %g %s" "$@" | tr "\\n" " "; }',
  'echo x > /tmp/own',
  'exec 3</proc/version 4</proc/self/comm 5</tmp/own',
  'exec 6<&3',
  'echo "path $(f /proc/version /proc/$$/comm /tmp/own)"',
  'echo "fd $(f /dev/fd/3 /dev/fd/4 /dev/fd/5)"',
  'echo "dup $(f /dev/fd/6)"',
  'echo "stdin $(stat -c "%h %f" - <&3) $(stat -c "%h %f" - <&6) $(stat -c "%h %f" - <&5)"',
  'chmod 644 /dev/fd/3 2>/dev/null || echo "chmod refused"',
  'read -r v <&3; echo "read ${v%% *}"',
].join('\n');

for (const [name, options] of [
  ['sync', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`a kernel-mode Emscripten child sees the link count stat gives for the /proc files its shell holds open (${name}, #2565)`, {
    timeout: 180_000,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    const kernel = await booted(t, options, ['wasm-bash', 'wasm-coreutils']);
    await kernel.writeFile('/tmp/nlink.sh', SH);
    const hook = handovers(t);
    const r = await kernel.run(['bash', '/tmp/nlink.sh'], {
      cwd: '/tmp',
      user: 'cone',
      onStarted: hook.started,
    });
    assert.equal(r.stderr, '');
    const lines = Object.fromEntries(
      r.stdout
        .trim()
        .split('\n')
        .map((line) => [line.split(' ')[0], line.slice(line.indexOf(' ') + 1).trim()])
    );
    assert.equal(lines.fd, lines.path);
    assert.equal(lines.dup, lines.path.split(' ').slice(0, 5).join(' '));
    assert.match(lines.path, /^1 8124 0 0 \d+ 1 8124 1000 1000 \d+ 1 81a4 1000 1000 2$/);
    assert.equal(lines.stdin, '1 8124 1 8124 1 81a4');
    assert.equal(lines.chmod, 'refused');
    assert.equal(lines.read, 'Linux');
    assert.ok(hook.seen.length > 0);
  });
}

const JS = `export default async function main(ctx) {
  const s = ctx.sync.fs.stat('/dev/fd/0');
  await ctx.write(1, JSON.stringify([s.nlink ?? null, s.mode]));
}`;

const SPAWN = [
  'import json, os, subprocess',
  "with open('/tmp/own', 'w') as f:",
  "    f.write('x')",
  "with open('/tmp/gone', 'w') as f:",
  "    f.write('x')",
  "fds = [os.open(p, os.O_RDONLY) for p in ('/proc/version', '/tmp/own', '/tmp/gone')]",
  "os.unlink('/tmp/gone')",
  'def run(argv, fd):',
  '    return subprocess.run(argv, stdin=fd, capture_output=True, text=True).stdout.strip()',
  "print(json.dumps([[run(['stat', '-c', '%h', '-'], fd), json.loads(run(['jsfst'], fd))] for fd in fds]))",
].join('\n');

test('a glue or JS child sees the link count of a /proc file its WASIX parent holds open, as for a linked file, and 0 for an unlinked one (#2565)', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await booted(t, {}, ['wasm-coreutils', 'wasix-python']);
  await kernel.writeFile(
    '/node_modules/jsfst/package.json',
    JSON.stringify({
      name: 'jsfst',
      slicc: { commands: { jsfst: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/jsfst/main.mjs', JS);
  await kernel.writeFile('/tmp/spawn.py', SPAWN);
  const r = await kernel.run(['python3', '/tmp/spawn.py'], { cwd: '/tmp', user: 'cone' });
  assert.equal(r.stderr, '');
  const [proc, own, gone] = JSON.parse(r.stdout);
  assert.deepEqual(proc[0], own[0]);
  assert.equal(own[0], '1');
  assert.equal(proc[1][0], own[1][0]);
  assert.equal(proc[1][1] & 0o7777, 0o444);
  assert.deepEqual([gone[0], gone[1][0]], ['0', 0]);
});

test('the kernel reports a handed-over link count only from a well-formed shown field, and 0 without one (#2565)', async (t) => {
  const proc = new WasmProcess(7, new FdTable(), { fs: {} });
  t.after(() => proc.fds.closeAll());
  const group = (extra) =>
    proc.syscall({
      op: 'fd-detached-group',
      path: '/proc/version',
      orphan: { uid: 0, gid: 0, mode: 0o444, readonly: true },
      contents: new TextEncoder().encode('Linux\n'),
      descriptions: [{ flags: 0, position: 0 }],
      ...extra,
    });
  const links = async (extra) => {
    const made = await group(extra);
    assert.equal(made.ok, true);
    const [fd] = made.json;
    const full = await proc.syscall({ op: 'fd-vfs-stat', fd, full: true });
    const dup = await proc.syscall({ op: 'fd-dup', fd });
    const again = await proc.syscall({ op: 'fd-vfs-stat', fd: dup.json, full: true });
    const chmod = await proc.syscall({ op: 'fd-chmod', fd, mode: 0o644 });
    assert.deepEqual([full.json.orphan, chmod.errno], [true, 'EROFS']);
    assert.deepEqual(again.json.stat, full.json.stat);
    return full.json.stat.nlink ?? 'unset';
  };
  assert.equal(await links({}), 0);
  assert.equal(await links({ shown: {} }), 'unset');
  assert.equal(await links({ shown: { nlink: 1 } }), 1);
  assert.equal(await links({ shown: { nlink: -1 } }), 0);
  assert.equal(await links({ shown: 'linked' }), 0);
});
