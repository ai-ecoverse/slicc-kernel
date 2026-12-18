import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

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

const PY = [
  'import errno, json, os, threading',
  "own = '/tmp/own'",
  "with open(own, 'w') as f:",
  "    f.write('x')",
  'os.chmod(own, 0o444)',
  'def meta(s):',
  '    return [oct(s.st_mode), s.st_uid, s.st_gid, s.st_nlink]',
  'def fails(step):',
  '    try:',
  '        step()',
  "        return 'ok'",
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  'def row(p):',
  '    fd = os.open(p, os.O_RDONLY)',
  '    d = os.dup(fd)',
  "    got = [meta(os.stat(p)), meta(os.fstat(fd)), meta(os.fstat(d)), fails(lambda: os.write(fd, b'x')), fails(lambda: os.open(p, os.O_WRONLY))]",
  '    os.close(d)',
  '    os.close(fd)',
  '    return got',
  'def phase():',
  "    return [row('/proc/version'), row('/proc/self/comm'), row(own)]",
  'before = phase()',
  "fails(lambda: os.stat('/tmp/threaded-marker'))",
  'warm = threading.Thread(target=lambda: None)',
  'warm.start()',
  'warm.join()',
  'after = phase()',
  'print(json.dumps([os.geteuid(), os.getegid(), before, after]))',
].join('\n');

for (const [name, options] of [
  ['the sync host', {}],
  ['the async host', { blocking: 'async' }],
]) {
  test(`a threaded WASIX fstat of an open /proc file reports the mode and owner its stat does, on ${name} (#2559)`, {
    timeout: 180_000,
    skip: options.blocking !== undefined && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasix-python');
    const user = await kernel.users.add({ name: 'cone' });
    await kernel.writeFile('/tmp/fstat.py', PY);
    let pid;
    const opens = [];
    setTestSyscallHook((c) => {
      if (c.pid !== pid || c.op !== 'path-request') return;
      if (c.path === '/tmp/threaded-marker') opens.push('thread');
      else if (c.request === 'fd-open-vfs' && c.path.startsWith('/proc/')) opens.push(c.path);
    });
    t.after(() => setTestSyscallHook(undefined));
    const r = await kernel.run(['python3', '/tmp/fstat.py'], {
      cwd: '/tmp',
      user: 'cone',
      onStarted: (p) => {
        pid = p;
      },
    });
    assert.equal(r.stderr, '');
    assert.equal(r.status, 0);
    const [uid, gid, before, after] = JSON.parse(r.stdout);
    assert.deepEqual([uid, gid], [user.uid, user.gid]);
    assert.notEqual(uid, 0);
    const own = ['0o100444', uid, gid, 1];
    const want = [
      [[...Array(3)].map(() => own), 'EBADF', 'EROFS'],
      [[...Array(3)].map(() => own), 'EBADF', 'EROFS'],
      [[...Array(3)].map(() => own), 'EBADF', 'EACCES'],
    ].map(([metas, write, wronly]) => [...metas, write, wronly]);
    assert.deepEqual(before, want);
    assert.deepEqual(after, want);
    assert.deepEqual([...new Set(opens)], ['thread', '/proc/version', '/proc/self/comm']);
  });
}
